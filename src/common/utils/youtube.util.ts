// PHASE 02 — YouTube URL handling (pure, no I/O). Nothing is downloaded or re-hosted: we only recognise a YouTube
// link, extract its 11-character video id, and build the standard, privacy-friendly embed / thumbnail URLs for it.
// The id is validated against a strict pattern and every output URL is BUILT from that id on a fixed host, so
// nothing from the pasted URL (path, query, fragment, credentials) is ever reflected into an iframe or a request.
//
// The frontend keeps a mirror of these rules in src/lib/productVideo.ts (same hosts, same id pattern, same shapes).

export interface YouTubeVideo {
  id: string;
  watchUrl: string;
  embedUrl: string;
  thumbnailUrl: string;
}

export const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
export const MAX_VIDEO_URL_LENGTH = 2048;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);
const YOUTUBE_SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);
const ID_PATH_KINDS = new Set(['embed', 'shorts', 'live', 'v']);

function toUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_VIDEO_URL_LENGTH) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  return u;
}

function normalisedHost(u: URL): string {
  return u.hostname.toLowerCase().replace(/\.$/, '');
}

/** True when the URL points at a YouTube host, whether or not it names a valid video. */
export function isYouTubeHost(raw: unknown): boolean {
  const u = toUrl(raw);
  if (!u) return false;
  const host = normalisedHost(u);
  return YOUTUBE_HOSTS.has(host) || YOUTUBE_SHORT_HOSTS.has(host);
}

/** True when the URL embeds credentials (user:pass@host) — never acceptable for a stored video link. */
export function hasUrlCredentials(raw: unknown): boolean {
  const u = toUrl(raw);
  return !!u && (u.username !== '' || u.password !== '');
}

export function buildYouTubeVideo(id: string): YouTubeVideo {
  return {
    id,
    watchUrl: `https://www.youtube.com/watch?v=${id}`,
    embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    thumbnailUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  };
}

/** Extracts and validates the video id; returns null for anything that is not a single YouTube video link. */
export function extractYouTubeId(raw: unknown): string | null {
  const u = toUrl(raw);
  if (!u) return null;
  // credentials or a non-default port are never part of a real YouTube share link
  if (u.username || u.password || u.port) return null;
  const host = normalisedHost(u);

  if (YOUTUBE_SHORT_HOSTS.has(host)) {
    const id = u.pathname.split('/').filter(Boolean)[0];
    return id && YOUTUBE_ID_PATTERN.test(id) ? id : null;
  }
  if (!YOUTUBE_HOSTS.has(host)) return null;

  const v = u.searchParams.get('v');
  if (v && YOUTUBE_ID_PATTERN.test(v)) return v;
  const [kind, id] = u.pathname.split('/').filter(Boolean);
  if (kind && ID_PATH_KINDS.has(kind) && id && YOUTUBE_ID_PATTERN.test(id)) return id;
  return null;
}

export function parseYouTubeUrl(raw: unknown): YouTubeVideo | null {
  const id = extractYouTubeId(raw);
  return id ? buildYouTubeVideo(id) : null;
}

export type VideoUrlCheck =
  | { ok: true; kind: 'youtube'; video: YouTubeVideo }
  | { ok: true; kind: 'other' }
  | { ok: false; reason: string };

/**
 * Admin-input check for a product video link: any http(s) link without credentials is accepted, EXCEPT a link that
 * claims to be YouTube but does not name a valid video (that would silently degrade into a dead "Watch video" link).
 * A blank value is the caller's business ("" clears the saved video) — it is reported as ok/other here.
 */
export function checkVideoUrl(raw: unknown): VideoUrlCheck {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, kind: 'other' };
  }
  if (typeof raw !== 'string') return { ok: false, reason: 'Video link must be text' };
  if (raw.trim().length > MAX_VIDEO_URL_LENGTH) {
    return { ok: false, reason: `Video link is too long (max ${MAX_VIDEO_URL_LENGTH} characters)` };
  }
  const u = toUrl(raw);
  if (!u) return { ok: false, reason: 'Must be a valid http(s) URL' };
  if (u.username || u.password) {
    return { ok: false, reason: 'Video link must not contain a username or password' };
  }
  if (isYouTubeHost(raw)) {
    const video = parseYouTubeUrl(raw);
    if (!video) {
      return {
        ok: false,
        reason:
          'This looks like a YouTube link but does not point to a single video. Use a link like https://www.youtube.com/watch?v=VIDEO_ID or https://youtu.be/VIDEO_ID',
      };
    }
    return { ok: true, kind: 'youtube', video };
  }
  return { ok: true, kind: 'other' };
}

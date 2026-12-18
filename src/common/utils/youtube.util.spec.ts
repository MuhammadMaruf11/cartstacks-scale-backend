import {
  buildYouTubeVideo,
  checkVideoUrl,
  extractYouTubeId,
  hasUrlCredentials,
  isYouTubeHost,
  parseYouTubeUrl,
} from './youtube.util';

const ID = 'dQw4w9WgXcQ';

describe('youtube.util — video id extraction (PHASE 02)', () => {
  it.each([
    [`https://www.youtube.com/watch?v=${ID}`],
    [`https://youtube.com/watch?v=${ID}&t=42s&list=PLabc`],
    [`http://m.youtube.com/watch?v=${ID}`],
    [`https://music.youtube.com/watch?v=${ID}`],
    [`https://youtu.be/${ID}`],
    [`https://youtu.be/${ID}?si=abcdef`],
    [`https://www.youtube.com/embed/${ID}`],
    [`https://www.youtube-nocookie.com/embed/${ID}`],
    [`https://www.youtube.com/shorts/${ID}`],
    [`https://www.youtube.com/live/${ID}?feature=share`],
    [`https://www.youtube.com/v/${ID}`],
    [`  https://www.youtube.com/watch?v=${ID}  `],
    [`https://WWW.YOUTUBE.COM/watch?v=${ID}`],
  ])('accepts %s', (url) => {
    expect(extractYouTubeId(url)).toBe(ID);
  });

  it.each([
    ['https://www.youtube.com/watch?v=short'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQtoolong'],
    ['https://www.youtube.com/watch?v=dQw4w9WgXc!'],
    ['https://www.youtube.com/watch'],
    ['https://www.youtube.com/playlist?list=PLabcdefghijk'],
    ['https://www.youtube.com/@somechannel'],
    ['https://www.youtube.com/'],
    ['https://youtu.be/'],
    ['https://youtu.be/abc'],
    ['https://www.youtube.com/embed/'],
    ['https://www.youtube.com/user/dQw4w9WgXcQ'],
    ['https://notyoutube.com/watch?v=dQw4w9WgXcQ'],
    ['https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ'],
    ['https://evil.com/youtube.com/watch?v=dQw4w9WgXcQ'],
    ['https://evil.com/?u=https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['https://www.youtube.com@evil.com/watch?v=dQw4w9WgXcQ'],
    ['https://user:pw@www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ'],
    ['javascript:alert(1)'],
    ['data:text/html,<iframe src=https://www.youtube.com/embed/dQw4w9WgXcQ>'],
    ['ftp://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['//www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['not a url'],
    [''],
    ['   '],
  ])('rejects %s', (url) => {
    expect(extractYouTubeId(url)).toBeNull();
  });

  it('rejects non-string input without throwing', () => {
    expect(extractYouTubeId(undefined)).toBeNull();
    expect(extractYouTubeId(null)).toBeNull();
    expect(extractYouTubeId(42)).toBeNull();
    expect(extractYouTubeId({})).toBeNull();
  });

  it('rejects a link longer than 2048 characters', () => {
    const long = `https://www.youtube.com/watch?v=${ID}&x=${'a'.repeat(2100)}`;
    expect(extractYouTubeId(long)).toBeNull();
  });

  it('builds every output URL from the id on a fixed host (nothing from the pasted URL is reflected)', () => {
    const v = parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&autoplay=1&"onload="alert(1)`);
    expect(v).toEqual(buildYouTubeVideo(ID));
    expect(v!.embedUrl).toBe(`https://www.youtube-nocookie.com/embed/${ID}`);
    expect(v!.thumbnailUrl).toBe(`https://i.ytimg.com/vi/${ID}/hqdefault.jpg`);
    expect(v!.watchUrl).toBe(`https://www.youtube.com/watch?v=${ID}`);
  });
});

describe('youtube.util — host detection and admin input check', () => {
  it('isYouTubeHost is true for YouTube hosts even without a valid video, false for others', () => {
    expect(isYouTubeHost('https://www.youtube.com/watch?v=bad')).toBe(true);
    expect(isYouTubeHost('https://youtu.be/x')).toBe(true);
    expect(isYouTubeHost('https://vimeo.com/123')).toBe(false);
    expect(isYouTubeHost('https://youtube.com.evil.com/')).toBe(false);
    expect(isYouTubeHost('nope')).toBe(false);
  });

  it('hasUrlCredentials detects user:pass@', () => {
    expect(hasUrlCredentials('https://u:p@example.com/x.mp4')).toBe(true);
    expect(hasUrlCredentials('https://example.com/x.mp4')).toBe(false);
  });

  it('checkVideoUrl: blank is fine (clears the video)', () => {
    expect(checkVideoUrl('').ok).toBe(true);
    expect(checkVideoUrl('   ').ok).toBe(true);
    expect(checkVideoUrl(undefined).ok).toBe(true);
    expect(checkVideoUrl(null).ok).toBe(true);
  });

  it('checkVideoUrl: valid YouTube → kind youtube with the parsed video', () => {
    const r: any = checkVideoUrl(`https://youtu.be/${ID}`);
    expect(r.ok).toBe(true);
    expect(r.kind).toBe('youtube');
    expect(r.video.id).toBe(ID);
  });

  it('checkVideoUrl: a YouTube-host link without a valid video is rejected (no dead "Watch video" link)', () => {
    const r: any = checkVideoUrl('https://www.youtube.com/watch?v=abc');
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/YouTube/);
    expect(checkVideoUrl('https://www.youtube.com/@channel').ok).toBe(false);
  });

  it('checkVideoUrl: other http(s) links and direct files are accepted', () => {
    expect((checkVideoUrl('https://vimeo.com/123456') as any).kind).toBe('other');
    expect(checkVideoUrl('https://cdn.example.com/video.mp4').ok).toBe(true);
    expect(checkVideoUrl('http://example.com/v.webm').ok).toBe(true);
  });

  it('checkVideoUrl: unsafe / malformed input is rejected', () => {
    expect(checkVideoUrl('javascript:alert(1)').ok).toBe(false);
    expect(checkVideoUrl('data:text/html;base64,AAAA').ok).toBe(false);
    expect(checkVideoUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkVideoUrl('ftp://example.com/a.mp4').ok).toBe(false);
    expect(checkVideoUrl('https://user:pass@example.com/a.mp4').ok).toBe(false);
    expect(checkVideoUrl('not a url').ok).toBe(false);
    expect(checkVideoUrl(`https://example.com/${'a'.repeat(2100)}`).ok).toBe(false);
    expect(checkVideoUrl(123 as any).ok).toBe(false);
  });
});

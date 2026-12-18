export type SniffedImage = 'jpeg' | 'png' | 'webp';

// Identifies an image by its actual bytes (magic numbers), not by the client-supplied
// Content-Type or file name, which an attacker controls. Only formats we accept are returned.
export function sniffImage(buf: Buffer): SniffedImage | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

// PHASE 02 — the full set the Media Center accepts, identified from the file's real bytes.
// `sniffImage` above stays JPEG/PNG/WebP only (customer review photos). The Media Center also takes GIF and AVIF.
export type UploadImageKind = 'jpeg' | 'png' | 'webp' | 'gif' | 'avif';
export interface SniffedUploadImage {
  kind: UploadImageKind;
  mime: string;
  /** canonical lower-case extension / Cloudinary "format" */
  ext: string;
}
const KIND_INFO: Record<UploadImageKind, { mime: string; ext: string }> = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  png: { mime: 'image/png', ext: 'png' },
  webp: { mime: 'image/webp', ext: 'webp' },
  gif: { mime: 'image/gif', ext: 'gif' },
  avif: { mime: 'image/avif', ext: 'avif' },
};

export function sniffUploadImage(buf: Buffer | undefined | null): SniffedUploadImage | null {
  if (!buf || buf.length < 12) return null;
  let kind: UploadImageKind | null = sniffImage(buf);
  if (!kind) {
    const head = buf.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') kind = 'gif';
    else if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
      // ISO-BMFF: the major brand (bytes 8-12) says avif / avis (animated AVIF)
      const brand = buf.subarray(8, 12).toString('ascii');
      if (brand === 'avif' || brand === 'avis') kind = 'avif';
    }
  }
  return kind ? { kind, ...KIND_INFO[kind] } : null;
}

// Cloudinary delivers transformed variants by inserting a transformation segment after
// "/upload/". Non-Cloudinary / unexpected URLs are returned unchanged.
export function cloudinaryVariant(url: string, transformation: string): string {
  const marker = '/upload/';
  const i = url.indexOf(marker);
  if (i === -1 || !url.includes('res.cloudinary.com')) return url;
  return url.slice(0, i + marker.length) + transformation + '/' + url.slice(i + marker.length);
}

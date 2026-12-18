import { sniffImage, sniffUploadImage } from './image-sniff.util';

const pad = (head: number[] | Buffer, total = 64) => {
  const h = Buffer.isBuffer(head) ? head : Buffer.from(head);
  return Buffer.concat([h, Buffer.alloc(Math.max(0, total - h.length))]);
};
const JPEG = pad([0xff, 0xd8, 0xff, 0xe0]);
const PNG = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = pad(Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBP')]));
const GIF = pad(Buffer.from('GIF89a'));
const GIF87 = pad(Buffer.from('GIF87a'));
const AVIF = pad(Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif')]));
const AVIS = pad(Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavis')]));

describe('sniffUploadImage — detects the real type from the bytes (PHASE 02)', () => {
  it('identifies every accepted format', () => {
    expect(sniffUploadImage(JPEG)).toEqual({ kind: 'jpeg', mime: 'image/jpeg', ext: 'jpg' });
    expect(sniffUploadImage(PNG)).toEqual({ kind: 'png', mime: 'image/png', ext: 'png' });
    expect(sniffUploadImage(WEBP)).toEqual({ kind: 'webp', mime: 'image/webp', ext: 'webp' });
    expect(sniffUploadImage(GIF)).toEqual({ kind: 'gif', mime: 'image/gif', ext: 'gif' });
    expect(sniffUploadImage(GIF87)!.kind).toBe('gif');
    expect(sniffUploadImage(AVIF)).toEqual({ kind: 'avif', mime: 'image/avif', ext: 'avif' });
    expect(sniffUploadImage(AVIS)!.kind).toBe('avif');
  });

  it('rejects content that is not one of those images, whatever its name or claimed type', () => {
    expect(sniffUploadImage(pad(Buffer.from('<?php system($_GET["c"]); ?>')))).toBeNull();
    expect(sniffUploadImage(pad(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')))).toBeNull();
    expect(sniffUploadImage(pad(Buffer.from('<!doctype html><html></html>')))).toBeNull();
    expect(sniffUploadImage(pad(Buffer.from('MZ\u0090\u0000\u0003')))).toBeNull(); // Windows executable
    expect(sniffUploadImage(pad(Buffer.from('%PDF-1.7')))).toBeNull();
    expect(sniffUploadImage(pad(Buffer.from('PK\u0003\u0004')))).toBeNull(); // zip
    // other ISO-BMFF brands (mp4 / heic) are not accepted
    expect(sniffUploadImage(pad(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42')])))).toBeNull();
    expect(sniffUploadImage(pad(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic')])))).toBeNull();
    // RIFF that is not WebP (e.g. WAV / AVI)
    expect(sniffUploadImage(pad(Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WAVE')])))).toBeNull();
  });

  it('rejects empty, tiny and missing buffers without throwing', () => {
    expect(sniffUploadImage(Buffer.alloc(0))).toBeNull();
    expect(sniffUploadImage(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull();
    expect(sniffUploadImage(undefined)).toBeNull();
    expect(sniffUploadImage(null)).toBeNull();
  });

  it('keeps the existing sniffImage contract (JPEG/PNG/WebP only) unchanged', () => {
    expect(sniffImage(JPEG)).toBe('jpeg');
    expect(sniffImage(PNG)).toBe('png');
    expect(sniffImage(WEBP)).toBe('webp');
    expect(sniffImage(GIF)).toBeNull();
    expect(sniffImage(AVIF)).toBeNull();
  });
});

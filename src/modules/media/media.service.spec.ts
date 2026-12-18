/* eslint-disable @typescript-eslint/no-explicit-any */
import { MediaService } from './media.service';

// PHASE 02 — Media Center service behaviour with Prisma / Cloudinary / HTTP faked. Covers upload validation (by
// real content), batch rollback, in-use delete protection, listing hardening and the YouTube preview.

const pad = (head: Buffer, total = 64) => Buffer.concat([head, Buffer.alloc(Math.max(0, total - head.length))]);
const JPEG = pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
const PNG = pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const AVIF = pad(Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif')]));
const HTML = pad(Buffer.from('<html><script>alert(1)</script></html>'));
const PHP = pad(Buffer.from('<?php system($_GET["c"]); ?>'));

const file = (buffer: Buffer, over: Record<string, unknown> = {}): any => ({
  originalname: 'photo.jpg',
  mimetype: 'image/jpeg',
  size: buffer.length,
  buffer,
  ...over,
});

function build(opts: { refs?: Partial<Record<string, number>>; maxMb?: number } = {}) {
  const refs = opts.refs ?? {};
  const count = (key: string) => async () => refs[key] ?? 0;
  const prisma: any = {
    media: {
      create: jest.fn(async ({ data }: any) => ({ id: `m-${data.publicId}`, ...data })),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      findUnique: jest.fn(async () => null),
      findUniqueOrThrow: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 1 })),
      deleteMany: jest.fn(async () => ({ count: 1 })),
      delete: jest.fn(),
    },
    product: { count: jest.fn(async (a: any) => (a?.where?.thumbnail ? refs.thumbnail ?? 0 : a?.where?.metaImage ? refs.metaImage ?? 0 : refs.description ?? 0)) },
    productVariation: { count: jest.fn(count('variation')) },
    banner: { count: jest.fn(count('banner')) },
    categoryBanner: { count: jest.fn(count('categoryBanner')) },
    popupModal: { count: jest.fn(count('popup')) },
    campaign: { count: jest.fn(count('campaign')) },
    category: { count: jest.fn(count('category')) },
    sizeChart: { count: jest.fn(count('sizeChart')) },
    brand: { count: jest.fn(count('brand')) },
    store: { count: jest.fn(count('store')) },
    attributeOption: { count: jest.fn(count('option')) },
    $queryRaw: jest.fn(async (strings: any) => {
      const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
      if (sql.includes('"gallery"')) return [{ n: BigInt(refs.gallery ?? 0) }];
      if (sql.includes('product_attribute_values')) return [{ n: BigInt(refs.spec ?? 0) }];
      return [{ n: BigInt(refs.settings ?? 0) }];
    }),
  };
  let seq = 0;
  const cloudinary: any = {
    uploadBuffer: jest.fn(async () => {
      seq += 1;
      return { publicId: `ecommerce/misc/img${seq}`, url: `http://x/${seq}`, secureUrl: `https://x/${seq}`, format: 'jpg', width: 10, height: 10, bytes: 99 };
    }),
    destroy: jest.fn(async () => 'ok'),
    getAsset: jest.fn(async () => ({ publicId: 'ecommerce/a', url: 'u', secureUrl: 'su', thumbUrl: 't', folder: 'ecommerce', filename: 'a' })),
    listAssets: jest.fn(),
    listFolders: jest.fn(),
  };
  const values: Record<string, unknown> = {
    'media.maxFileSizeMb': opts.maxMb ?? 5,
    'cloudinary.mediaPrefixes': ['ecommerce', 'legacy'],
  };
  const config: any = { get: (k: string) => values[k] };
  const service = new MediaService(prisma, cloudinary, config);
  return { service, prisma, cloudinary };
}

async function thrown(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
}

describe('MediaService.uploadOne — validates the real content (PHASE 02)', () => {
  it('stores a real JPEG and records the DETECTED type', async () => {
    const { service, prisma, cloudinary } = build();
    const rec: any = await service.uploadOne(file(JPEG), 'products', 'u1');
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(1);
    expect(rec.mimeType).toBe('image/jpeg');
    expect(rec.uploadedById).toBe('u1');
    expect(prisma.media.create).toHaveBeenCalledTimes(1);
  });

  it('accepts AVIF even when the browser reported a generic Content-Type, and records image/avif', async () => {
    const { service } = build();
    const rec: any = await service.uploadOne(file(AVIF, { mimetype: 'application/octet-stream', originalname: 'a.avif' }));
    expect(rec.mimeType).toBe('image/avif');
  });

  it('rejects HTML/PHP disguised as an image (spoofed Content-Type + .jpg name) and never calls Cloudinary', async () => {
    const { service, cloudinary, prisma } = build();
    for (const evil of [HTML, PHP]) {
      const err = await thrown(service.uploadOne(file(evil, { mimetype: 'image/png', originalname: 'cute.png' })));
      expect(err).not.toBeNull();
      expect(err.status).toBe(400);
      expect(String(err.message)).toMatch(/Unsupported or corrupted/);
    }
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(0);
    expect(prisma.media.create).toHaveBeenCalledTimes(0);
  });

  it('rejects an SVG (scriptable) even though the name says .png', async () => {
    const { service, cloudinary } = build();
    const svg = pad(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'));
    const err = await thrown(service.uploadOne(file(svg, { mimetype: 'image/png', originalname: 'x.png' })));
    expect(err.status).toBe(400);
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(0);
  });

  it('rejects missing, empty and over-limit files', async () => {
    const { service, cloudinary } = build({ maxMb: 1 });
    expect((await thrown(service.uploadOne(undefined as any))).status).toBe(400);
    expect(String((await thrown(service.uploadOne(file(Buffer.alloc(0))))).message)).toMatch(/empty/);
    const big = Buffer.concat([JPEG, Buffer.alloc(1024 * 1024)]);
    expect(String((await thrown(service.uploadOne(file(big)))).message)).toMatch(/too large/);
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(0);
  });

  it('the size limit follows media.maxFileSizeMb (not a hard-coded value)', async () => {
    const { service } = build({ maxMb: 6 });
    const sixMbMinus = Buffer.concat([JPEG, Buffer.alloc(5.5 * 1024 * 1024)]);
    const rec: any = await service.uploadOne(file(sixMbMinus));
    expect(rec.sizeBytes).toBe(sixMbMinus.length); // size comes from the real buffer, not the client's number
  });

  it('stores only a safe display name (no path segments, no control characters)', async () => {
    const { service } = build();
    expect(((await service.uploadOne(file(JPEG, { originalname: '../../etc/passwd\u0000.jpg' }))) as any).fileName).toBe('passwd.jpg');
    expect(((await service.uploadOne(file(JPEG, { originalname: 'C:\\Users\\bob\\pic.jpg' }))) as any).fileName).toBe('pic.jpg');
    expect(((await service.uploadOne(file(JPEG, { originalname: 'a'.repeat(400) + '.jpg' }))) as any).fileName.length).toBeLessThanOrEqual(200);
    expect(((await service.uploadOne(file(JPEG, { originalname: '' }))) as any).fileName).toBeNull();
  });

  it('sanitises the folder so it cannot escape the base folder', async () => {
    const { service, cloudinary } = build();
    await service.uploadOne(file(JPEG), '../../secret/../x');
    const folder = cloudinary.uploadBuffer.mock.calls[0][1] as string;
    expect(folder.includes('..')).toBe(false);
    expect(/^[a-z0-9\-_/]+$/.test(folder)).toBe(true);
    expect(folder.startsWith('/')).toBe(false);
    await service.uploadOne(file(JPEG), 'Products/Summer Sale!');
    expect(cloudinary.uploadBuffer.mock.calls[1][1]).toBe('products/summer-sale-');
  });

  it('removes the Cloudinary asset when the Media record cannot be saved (no orphan)', async () => {
    const { service, prisma, cloudinary } = build();
    prisma.media.create.mockImplementation(async () => {
      throw new Error('db down');
    });
    const err = await thrown(service.uploadOne(file(JPEG)));
    expect(err.message).toBe('db down');
    expect(cloudinary.destroy).toHaveBeenCalledTimes(1);
  });

  it('a Cloudinary failure surfaces and nothing is recorded', async () => {
    const { service, prisma, cloudinary } = build();
    cloudinary.uploadBuffer.mockImplementation(async () => {
      throw new Error('boom');
    });
    expect(await thrown(service.uploadOne(file(JPEG)))).not.toBeNull();
    expect(prisma.media.create).toHaveBeenCalledTimes(0);
  });
});

describe('MediaService.uploadMany — all-or-nothing (PHASE 02)', () => {
  it('400 when no files arrive (instead of a 500 on undefined.forEach)', async () => {
    const { service } = build();
    expect((await thrown(service.uploadMany(undefined as any))).status).toBe(400);
    expect((await thrown(service.uploadMany([]))).status).toBe(400);
  });

  it('one invalid file rejects the whole batch BEFORE anything is uploaded', async () => {
    const { service, cloudinary } = build();
    const err = await thrown(service.uploadMany([file(JPEG), file(HTML, { mimetype: 'image/jpeg' }), file(PNG)]));
    expect(err.status).toBe(400);
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(0);
  });

  it('uploads every file when all are valid', async () => {
    const { service } = build();
    const out: any[] = (await service.uploadMany([file(JPEG), file(PNG), file(AVIF)])) as any;
    expect(out.length).toBe(3);
  });

  it('a mid-batch Cloudinary failure rolls back the files this request already stored', async () => {
    const { service, prisma, cloudinary } = build();
    let n = 0;
    const real = cloudinary.uploadBuffer.getMockImplementation()!;
    cloudinary.uploadBuffer.mockImplementation(async (...a: any[]) => {
      n += 1;
      if (n === 2) throw new Error('cloudinary 500');
      return real(...a);
    });
    const err = await thrown(service.uploadMany([file(JPEG), file(PNG), file(JPEG)]));
    expect(err.message).toBe('cloudinary 500');
    // two uploads succeeded → both removed from Cloudinary AND from the Media table
    expect(cloudinary.destroy).toHaveBeenCalledTimes(2);
    expect(prisma.media.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('if the rollback itself cannot delete an asset, its record is KEPT (stays visible, never an invisible orphan)', async () => {
    const { service, prisma, cloudinary } = build();
    let n = 0;
    const real = cloudinary.uploadBuffer.getMockImplementation()!;
    cloudinary.uploadBuffer.mockImplementation(async (...a: any[]) => {
      n += 1;
      if (n === 2) throw new Error('cloudinary 500');
      return real(...a);
    });
    cloudinary.destroy.mockImplementation(async () => {
      throw new Error('destroy failed');
    });
    expect((await thrown(service.uploadMany([file(JPEG), file(PNG)]))).message).toBe('cloudinary 500');
    expect(prisma.media.deleteMany).toHaveBeenCalledTimes(0);
  });
});

describe('MediaService.findAll — listing hardening (PHASE 02)', () => {
  it('clamps page/limit (no negative or zero take, max 100) and defaults sensibly', async () => {
    const { service, prisma } = build();
    await service.findAll({ limit: -5, page: -3 });
    expect(prisma.media.findMany.mock.calls[0][0].take).toBe(20);
    expect(prisma.media.findMany.mock.calls[0][0].skip).toBe(0);
    await service.findAll({ limit: 100000, page: 3 });
    expect(prisma.media.findMany.mock.calls[1][0].take).toBe(100);
    expect(prisma.media.findMany.mock.calls[1][0].skip).toBe(200);
    await service.findAll({ limit: 'abc' as any, page: 'x' as any });
    expect(prisma.media.findMany.mock.calls[2][0].take).toBe(20);
  });

  it('filters by folder, format and a trimmed search term', async () => {
    const { service, prisma } = build();
    await service.findAll({ folder: 'banners', format: 'PNG', search: '  hero  ' });
    const where = prisma.media.findMany.mock.calls[0][0].where;
    expect(where.folder).toBe('banners');
    expect(where.format).toBe('png');
    expect(where.OR[0].fileName.contains).toBe('hero');
  });

  it('rejects a malformed format filter', async () => {
    const { service } = build();
    expect((await thrown(service.findAll({ format: 'png; DROP TABLE' }))).status).toBe(400);
  });
});

describe('MediaService delete protection (PHASE 02)', () => {
  it.each([
    ['thumbnail'], ['metaImage'], ['variation'], ['banner'], ['categoryBanner'], ['popup'], ['campaign'],
    ['category'], ['sizeChart'], ['brand'], ['store'], ['option'], ['gallery'], ['spec'], ['settings'],
  ])('refuses to delete an asset still used as %s (409 ASSET_IN_USE) and touches nothing', async (where) => {
    const { service, cloudinary, prisma } = build({ refs: { [where]: 1 } });
    const err = await thrown(service.deleteAsset('ecommerce/products/a'));
    expect(err).not.toBeNull();
    expect(err.status).toBe(409);
    expect(err.getResponse().code).toBe('ASSET_IN_USE');
    expect(err.getResponse().references.length).toBe(1);
    expect(cloudinary.destroy).toHaveBeenCalledTimes(0);
    expect(prisma.media.deleteMany).toHaveBeenCalledTimes(0);
  });

  it('deletes an unreferenced asset: Cloudinary first, then the record', async () => {
    const { service, cloudinary, prisma } = build();
    const out: any = await service.deleteAsset('ecommerce/products/free');
    expect(out.deleted).toBe(true);
    expect(out.databaseCleanup).toBe('removed');
    expect(cloudinary.destroy).toHaveBeenCalledTimes(1);
    expect(prisma.media.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('force=true deletes a referenced asset and reports forced + the references it broke', async () => {
    const { service, cloudinary } = build({ refs: { banner: 2 } });
    const out: any = await service.deleteAsset('ecommerce/banners/b', true);
    expect(out.forced).toBe(true);
    expect(out.references).toEqual(['banner (2)']);
    expect(cloudinary.destroy).toHaveBeenCalledTimes(1);
  });

  it('if Cloudinary cannot delete, the Media record is NOT removed (nothing half-deleted)', async () => {
    const { service, cloudinary, prisma } = build();
    cloudinary.destroy.mockImplementation(async () => {
      throw new Error('net');
    });
    expect((await thrown(service.deleteAsset('ecommerce/products/a'))).status).toBe(502);
    expect(prisma.media.deleteMany).toHaveBeenCalledTimes(0);
    cloudinary.destroy.mockImplementation(async () => 'error');
    expect((await thrown(service.deleteAsset('ecommerce/products/a'))).status).toBe(502);
    expect(prisma.media.deleteMany).toHaveBeenCalledTimes(0);
  });

  it('refuses ids outside the managed folders and path-traversal ids', async () => {
    const { service, cloudinary } = build();
    for (const bad of ['secret/file', 'ecommerce/../other/x', '../ecommerce/x', 'ecommerce', '', 'other/ecommerce/x']) {
      expect((await thrown(service.deleteAsset(bad))).status).toBe(400);
    }
    expect(cloudinary.destroy).toHaveBeenCalledTimes(0);
  });

  it('DELETE /media/:id on an in-use record is refused the same way', async () => {
    const { service, prisma, cloudinary } = build({ refs: { thumbnail: 3 } });
    prisma.media.findUnique.mockImplementation(async () => ({ id: 'm1', provider: 'cloudinary', publicId: 'ecommerce/products/a' }));
    const err = await thrown(service.remove('m1'));
    expect(err.status).toBe(409);
    expect(cloudinary.destroy).toHaveBeenCalledTimes(0);
  });

  it('an unknown media id is a 404', async () => {
    const { service } = build();
    expect((await thrown(service.remove('nope'))).status).toBe(404);
  });
});

describe('MediaService.replaceAsset validates content too (PHASE 02)', () => {
  it('rejects a spoofed replacement and leaves the existing image untouched', async () => {
    const { service, cloudinary } = build();
    const err = await thrown(service.replaceAsset('ecommerce/products/a', file(HTML, { mimetype: 'image/png' })));
    expect(err.status).toBe(400);
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(0);
  });

  it('refuses a public id outside the managed folders', async () => {
    const { service, cloudinary } = build();
    expect((await thrown(service.replaceAsset('other/x', file(JPEG)))).status).toBe(400);
    expect(cloudinary.uploadBuffer).toHaveBeenCalledTimes(0);
  });

  it('syncs the record with the DETECTED mime type', async () => {
    const { service, prisma } = build();
    await service.replaceAsset('ecommerce/products/a', file(PNG, { mimetype: 'application/octet-stream' }));
    expect(prisma.media.updateMany.mock.calls[0][0].data.mimeType).toBe('image/png');
  });
});

describe('MediaService.previewYoutube (PHASE 02)', () => {
  const ID = 'dQw4w9WgXcQ';
  const setFetch = (svc: any, impl: (url: string, init?: any) => Promise<any>) => {
    const f = jest.fn(impl);
    svc.httpFetch = f;
    return f;
  };
  const ok = (body: unknown) => async () => ({ status: 200, json: async () => body });
  const status = (code: number) => async () => ({ status: code, json: async () => ({}) });

  it('rejects blank, malformed, non-YouTube and unsafe links with 400 and makes NO request', async () => {
    const { service } = build();
    const f = setFetch(service, ok({}));
    for (const bad of [undefined, '', '  ', 'nope', 'javascript:alert(1)', 'https://vimeo.com/1', 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/@chan', 'https://u:p@www.youtube.com/watch?v=' + ID]) {
      expect((await thrown(service.previewYoutube(bad as any))).status).toBe(400);
    }
    expect(f).toHaveBeenCalledTimes(0);
  });

  it('available video → ids, safe URLs built from the id, cleaned title/author', async () => {
    const { service } = build();
    setFetch(service, ok({ title: 'Never\u0000 Gonna', author_name: 'Rick', thumbnail_url: 'https://evil.example/x.jpg' }));
    const out: any = await service.previewYoutube(`https://youtu.be/${ID}?si=zzz`);
    expect(out.data.status).toBe('available');
    expect(out.data.id).toBe(ID);
    expect(out.data.embedUrl).toBe(`https://www.youtube-nocookie.com/embed/${ID}`);
    expect(out.data.thumbnailUrl).toBe(`https://i.ytimg.com/vi/${ID}/hqdefault.jpg`);
    expect(out.data.title).toBe('Never Gonna');
    expect(out.data.author).toBe('Rick');
    expect(JSON.stringify(out)).not.toContain('evil.example'); // the provider's thumbnail URL is never reflected
  });

  it('only ever calls the fixed YouTube oEmbed host, with a URL rebuilt from the id (SSRF-safe)', async () => {
    const { service } = build();
    const f = setFetch(service, ok({ title: 't' }));
    await service.previewYoutube(`https://www.youtube.com/watch?v=${ID}&redirect=http://169.254.169.254/`);
    const called = f.mock.calls[0][0] as string;
    expect(called.startsWith('https://www.youtube.com/oembed?')).toBe(true);
    expect(called).toContain(encodeURIComponent(`https://www.youtube.com/watch?v=${ID}`));
    expect(called).not.toContain('169.254');
    expect(f.mock.calls[0][1].redirect).toBe('manual');
  });

  it('404 → unavailable, 401/403 → embedding_disabled, 429/5xx → unknown', async () => {
    for (const [code, expected] of [[404, 'unavailable'], [401, 'embedding_disabled'], [403, 'embedding_disabled'], [429, 'unknown'], [500, 'unknown']] as const) {
      const { service } = build();
      setFetch(service, status(code));
      expect(((await service.previewYoutube(`https://youtu.be/${ID}`)) as any).data.status).toBe(expected);
    }
  });

  it('network failure / timeout → unknown (never throws, never blocks saving) and is NOT cached', async () => {
    const { service } = build();
    const f = setFetch(service, async () => {
      throw new Error('ETIMEDOUT');
    });
    expect(((await service.previewYoutube(`https://youtu.be/${ID}`)) as any).data.status).toBe('unknown');
    expect(((await service.previewYoutube(`https://youtu.be/${ID}`)) as any).data.status).toBe('unknown');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('caches a definite answer so repeated previews do not hammer YouTube', async () => {
    const { service } = build();
    const f = setFetch(service, ok({ title: 't' }));
    await service.previewYoutube(`https://youtu.be/${ID}`);
    await service.previewYoutube(`https://www.youtube.com/watch?v=${ID}`);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

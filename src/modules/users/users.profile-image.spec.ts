import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { v2 as cloudinaryV2 } from 'cloudinary';
import { UsersService } from './users.service';
import { CloudinaryService } from '../../common/services/cloudinary.service';
import { ownProfileImagePublicId } from './profile-image.core';

// MINI PHASE 00E1 - customer profile image. Runs the REAL UsersService + REAL CloudinaryService (real size / real-bytes
// format validation); only Prisma and the Cloudinary SDK network calls are faked.
// Real Jest: `npx jest users.profile-image`; offline: `npm run test:00e1-profile-image`.
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 2),
]);
const file = (buffer: Buffer, mimetype = 'image/png') =>
  ({ buffer, size: buffer.length, mimetype, originalname: 'me.png' }) as any;

const BASE = 'testbase';
const cfg: any = {
  get: (k: string) =>
    ({ 'media.maxFileSizeMb': 5, 'cloudinary.baseFolder': BASE })[k],
};

function make(users: any[]) {
  const sdk = {
    uploads: [] as any[],
    destroyed: [] as string[],
    failNextUpload: false,
    n: 0,
  };
  (cloudinaryV2.uploader as any).upload_stream = (opts: any, cb: any) => ({
    end: (buf: Buffer) => {
      sdk.uploads.push({ opts, bytes: buf.length });
      if (sdk.failNextUpload) {
        sdk.failNextUpload = false;
        return cb(new Error('boom'));
      }
      const id = `${opts.folder}/img${++sdk.n}`;
      cb(null, {
        secure_url: `https://res.cloudinary.com/demo/image/upload/v1/${id}.png`,
        public_id: id,
      });
    },
  });
  (cloudinaryV2.uploader as any).destroy = async (id: string) => {
    sdk.destroyed.push(id);
    return { result: 'ok' };
  };
  const writes: any[] = [];
  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) =>
        users.find((u) => u.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        writes.push({ where, data });
        const u = users.find((x) => x.id === where.id);
        Object.assign(u, data);
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          image: u.image,
          role: u.role,
        };
      },
    },
  };
  const cloud = new CloudinaryService(cfg);
  return { sdk, writes, users, svc: new UsersService(prisma, cloud, cfg) };
}
const mk = () => [
  { id: 'a', name: 'Ann', email: 'a@x.com', role: 'CUSTOMER', image: null },
  {
    id: 'b',
    name: 'Bob',
    email: 'b@x.com',
    role: 'CUSTOMER',
    image: 'https://lh3.googleusercontent.com/bob-google-photo',
  },
];
const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

describe('00E1 customer profile image', () => {
  it('authenticated customer uploads an image and gets the profile back with the URL', async () => {
    const { svc, sdk, users } = make(mk());
    const profile = await svc.setOwnProfileImage('a', file(PNG));
    expect(profile.image).toMatch(
      /^https:\/\/res\.cloudinary\.com\/demo\/image\/upload\/v1\/testbase\/customer-profiles\/img1\.png$/,
    );
    expect(profile.id).toBe('a');
    expect(users[0].image).toBe(profile.image);
    expect(sdk.uploads).toHaveLength(1);
    expect(sdk.uploads[0].opts.folder).toBe('testbase/customer-profiles');
  });

  it('customer updates an existing image; the old asset we created is removed, a Google picture URL never is', async () => {
    const { svc, sdk, users } = make(mk());
    await svc.setOwnProfileImage('a', file(PNG));
    const first = users[0].image;
    const again = await svc.setOwnProfileImage('a', file(JPEG, 'image/jpeg'));
    expect(again.image).not.toBe(first);
    expect(users[0].image).toBe(again.image);
    expect(sdk.destroyed).toEqual(['testbase/customer-profiles/img1']);
    // Bob currently has a Google picture: replacing it must not try to delete anything at Google/other hosts
    sdk.destroyed.length = 0;
    await svc.setOwnProfileImage('b', file(PNG));
    expect(sdk.destroyed).toHaveLength(0);
  });

  it('only ever removes assets inside <base>/customer-profiles on Cloudinary', () => {
    const own = `https://res.cloudinary.com/demo/image/upload/v9/${BASE}/customer-profiles/abc.jpg`;
    expect(ownProfileImagePublicId(own, BASE)).toBe(
      `${BASE}/customer-profiles/abc`,
    );
    expect(
      ownProfileImagePublicId(
        `https://res.cloudinary.com/demo/image/upload/v9/${BASE}/products/abc.jpg`,
        BASE,
      ),
    ).toBeNull();
    expect(
      ownProfileImagePublicId('https://lh3.googleusercontent.com/x', BASE),
    ).toBeNull();
    expect(
      ownProfileImagePublicId(
        'https://evil.example/res.cloudinary.com/image/upload/testbase/customer-profiles/a.jpg',
        BASE,
      ),
    ).toBeNull();
    expect(ownProfileImagePublicId(null, BASE)).toBeNull();
  });

  it('a customer can only change their OWN image: the write is keyed by the token id and nobody else changes', async () => {
    const { svc, writes, users } = make(mk());
    await svc.setOwnProfileImage('a', file(PNG));
    expect(writes).toHaveLength(1);
    expect(writes[0].where).toEqual({ id: 'a' });
    expect(users[1].image).toBe(
      'https://lh3.googleusercontent.com/bob-google-photo',
    ); // Bob untouched
    expect(svc.setOwnProfileImage.length).toBe(2); // (id, file) - no target-user parameter exists
    const ctl = src('src/modules/users/users.controller.ts');
    const handler = ctl.slice(
      ctl.indexOf("@Post('me/image')"),
      ctl.indexOf("@Patch('me/password')"),
    );
    expect(handler).toContain("@CurrentUser('id') userId: string");
    expect(/@Param|@Body|@Query/.test(handler)).toBe(false);
    expect(/(Post|Patch|Put)\(['"][^'"]*:id[^'"]*image/.test(ctl)).toBe(false); // no /users/:id/image route
  });

  it('unauthenticated upload is rejected and the current-user route permits customer and dashboard roles', () => {
    const app = src('src/app.module.ts');
    expect(app).toContain('{ provide: APP_GUARD, useClass: JwtAuthGuard }');
    expect(app).toContain('{ provide: APP_GUARD, useClass: RolesGuard }');
    const ctl = src('src/modules/users/users.controller.ts');
    expect(/@Public\(/.test(ctl)).toBe(false);
    const handler = ctl.slice(
      ctl.indexOf('// MINI PHASE 00E1'),
      ctl.indexOf("@Patch('me/password')"),
    );
    expect(handler).toContain('@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF, Role.CUSTOMER)');
    // the guard itself: no valid user => 401, never "true"
    const guard = src('src/common/guards/jwt-auth.guard.ts');
    expect(guard).toContain('if (err || !user)');
    expect(guard).toContain('UnauthorizedException');
  });

  it('service refuses a request that has no authenticated user id (defence in depth) and uploads nothing', async () => {
    const { svc, sdk, writes } = make(mk());
    await expect(
      svc.setOwnProfileImage(undefined as any, file(PNG)),
    ).rejects.toThrow('User not found');
    expect(sdk.uploads).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('invalid image format is rejected (by real bytes, whatever the Content-Type says); nothing uploaded or saved', async () => {
    const { svc, sdk, writes } = make(mk());
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 3)]);
    const html = Buffer.from(
      '<html><script>alert(1)</script></html>' + ' '.repeat(40),
    );
    for (const bad of [
      file(pdf, 'application/pdf'),
      file(html, 'image/png'),
      file(Buffer.alloc(0)),
    ]) {
      await expect(svc.setOwnProfileImage('a', bad)).rejects.toThrow();
    }
    await expect(svc.setOwnProfileImage('a', undefined)).rejects.toThrow(
      'No image uploaded',
    );
    expect(sdk.uploads).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('oversized image is rejected with the existing 5 MB limit; nothing uploaded or saved', async () => {
    const { svc, sdk, writes } = make(mk());
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024, 4)]);
    await expect(svc.setOwnProfileImage('a', file(big))).rejects.toThrow(
      '5 MB or smaller',
    );
    expect(sdk.uploads).toHaveLength(0);
    expect(writes).toHaveLength(0);
    const ctl = src('src/modules/users/users.controller.ts');
    expect(ctl).toMatch(
      /FileInterceptor\(\s*'file',\s*\{\s*limits:\s*\{\s*fileSize:\s*5\s*\*\s*1024\s*\*\s*1024,\s*files:\s*1,?\s*\},?\s*\},?\s*\)/,
    ); // multer stops it earlier too; whitespace does not affect the configured limits
  });

  it('a storage failure leaves the profile unchanged; a DB failure removes only the asset this request uploaded', async () => {
    const m = make(mk());
    m.sdk.failNextUpload = true;
    await expect(m.svc.setOwnProfileImage('a', file(PNG))).rejects.toThrow(
      'Image upload failed',
    );
    expect(m.writes).toHaveLength(0);

    const m2 = make(mk());
    const prismaUpdate = (m2.svc as any).prisma.user.update;
    (m2.svc as any).prisma.user.update = async () => {
      throw new Error('db down');
    };
    await expect(m2.svc.setOwnProfileImage('a', file(PNG))).rejects.toThrow(
      'db down',
    );
    expect(m2.sdk.destroyed).toEqual(['testbase/customer-profiles/img1']);
    (m2.svc as any).prisma.user.update = prismaUpdate;
  });

  it('profile reads expose the image, and the self-service PATCH still cannot set it directly', () => {
    expect(src('src/modules/users/users.service.ts')).toMatch(
      /SAFE_SELECT = \{[\s\S]*?image: true/,
    );
    expect(src('src/modules/users/dto/update-profile.dto.ts')).not.toMatch(
      /\bimage\b/,
    );
    expect(src('src/modules/users/dto/create-users.dto.ts')).not.toMatch(
      /\bimage\b/,
    );
  });
});

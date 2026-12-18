import { BadGatewayException } from '@nestjs/common';
import { ProductsService } from './products.service';

/**
 * Regression: a product create/update that fails part-way (one upload of several
 * fails, or the DB write fails) must remove ONLY the Cloudinary assets that this
 * request uploaded — never existing/reused image URLs.
 */
describe('ProductsService — Cloudinary orphan cleanup', () => {
  const file = (n: string) => ({ buffer: Buffer.from(n), originalname: n });

  function build(opts: {
    failUploadFor?: string[];
    failTransaction?: boolean;
  }) {
    const uploadImageDetailed = jest.fn(async (f: any) => {
      if (opts.failUploadFor?.includes(f.originalname)) {
        throw new BadGatewayException('Image upload failed. Please try again.');
      }
      return {
        url: `https://res.cloudinary.com/x/image/upload/${f.originalname}.jpg`,
        publicId: `ecommerce/products/${f.originalname}`,
      };
    });
    const cloudinary = {
      assertValidImages: jest.fn(),
      uploadImage: jest.fn(),
      uploadImageDetailed,
      deleteUploadedImages: jest.fn().mockResolvedValue(undefined),
    };
    const prisma: any = {
      product: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn(),
      },
      productAttribute: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async () => {
        if (opts.failTransaction) throw new Error('db down');
        return 'p1';
      }),
    };
    const redis = {
      del: jest.fn(),
      getOrSet: jest.fn(async (_k: string, _t: number, fn: () => unknown) => fn()),
    };
    const attrs = {
      plan: jest.fn().mockResolvedValue({
        engaged: false,
        variations: [],
        variationAttributeIds: [],
      }),
      applyProductLevel: jest.fn(),
    };
    const stores = { assertProductFitsStores: jest.fn() };
    const service = new ProductsService(
      prisma,
      redis as any,
      cloudinary as any,
      {} as any,
      attrs as any,
      stores as any,
      {} as any,
    );
    // Post-commit read is irrelevant here.
    (service as any).findOne = jest.fn().mockResolvedValue({ data: { slug: 's' } });
    (service as any).invalidateListCache = jest.fn();
    return { service, cloudinary, prisma };
  }

  const dto = (extra: object = {}) =>
    ({ name: 'P', slug: 's', categoryId: undefined, ...extra }) as any;

  it('create: when one of several uploads fails, the siblings that succeeded are removed', async () => {
    const { service, cloudinary } = build({ failUploadFor: ['g2'] });
    await expect(
      service.create(dto(), {
        thumbnail: [file('t')],
        gallery: [file('g1'), file('g2'), file('g3')],
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);

    expect(cloudinary.deleteUploadedImages).toHaveBeenCalledTimes(1);
    const removed = cloudinary.deleteUploadedImages.mock.calls[0][0] as string[];
    expect([...removed].sort()).toEqual([
      'ecommerce/products/g1',
      'ecommerce/products/g3',
      'ecommerce/products/t',
    ]);
  });

  it('create: when the DB transaction fails, every uploaded asset is removed', async () => {
    const { service, cloudinary } = build({ failTransaction: true });
    await expect(
      service.create(dto(), {
        thumbnail: [file('t')],
        metaImage: [file('m')],
        gallery: [file('g1')],
      }),
    ).rejects.toThrow('db down');
    const removed = cloudinary.deleteUploadedImages.mock.calls[0][0] as string[];
    expect([...removed].sort()).toEqual([
      'ecommerce/products/g1',
      'ecommerce/products/m',
      'ecommerce/products/t',
    ]);
  });

  it('create: existing/reused URLs sent as text are never passed to cleanup', async () => {
    const { service, cloudinary } = build({ failTransaction: true });
    await expect(
      service.create(
        dto({
          thumbnail: 'https://res.cloudinary.com/x/image/upload/existing-thumb.jpg',
          gallery: ['https://res.cloudinary.com/x/image/upload/existing-g.jpg'],
        }),
        { gallery: [file('new1')] },
      ),
    ).rejects.toThrow('db down');
    const removed = cloudinary.deleteUploadedImages.mock.calls[0][0] as string[];
    expect(removed).toEqual(['ecommerce/products/new1']);
  });

  it('create: a request with no new files never calls cleanup', async () => {
    const { service, cloudinary } = build({ failTransaction: true });
    await expect(service.create(dto({ thumbnail: 'https://x/y.jpg' }), {})).rejects.toThrow('db down');
    expect(cloudinary.deleteUploadedImages).not.toHaveBeenCalled();
  });

  it('create: success does not remove anything', async () => {
    const { service, cloudinary } = build({});
    await service.create(dto(), { thumbnail: [file('t')] });
    expect(cloudinary.deleteUploadedImages).not.toHaveBeenCalled();
  });

  it('update: a failed variation-image upload removes the already-uploaded thumbnail/gallery', async () => {
    const { service, cloudinary } = build({ failUploadFor: ['v1'] });
    await expect(
      service.update('p1', dto(), {
        thumbnail: [file('t')],
        gallery: [file('g1')],
        variationImages: [file('v1')],
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);
    const removed = cloudinary.deleteUploadedImages.mock.calls[0][0] as string[];
    expect([...removed].sort()).toEqual([
      'ecommerce/products/g1',
      'ecommerce/products/t',
    ]);
  });

  it('update: when the DB transaction fails, uploaded assets are removed but the saved ones are untouched', async () => {
    const { service, cloudinary } = build({ failTransaction: true });
    await expect(
      service.update(
        'p1',
        dto({ thumbnail: 'https://res.cloudinary.com/x/image/upload/saved.jpg' }),
        { gallery: [file('g1')] },
      ),
    ).rejects.toThrow('db down');
    expect(cloudinary.deleteUploadedImages).toHaveBeenCalledWith(['ecommerce/products/g1']);
  });
});

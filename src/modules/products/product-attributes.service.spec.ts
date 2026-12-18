/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/require-await */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */

import { describe, it, expect } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { ProductAttributesService } from './product-attributes.service';

// plan() is pure validation: it only READS attribute definitions and what the
// product already uses. A hand-rolled fake Prisma is enough.
const opt = (id: string, label: string, isActive = true) => ({
  id,
  label,
  value: label.toLowerCase(),
  isActive,
});
const def = (id: string, over: any = {}) => ({
  id,
  name: over.name ?? id,
  inputType: 'SELECT',
  usage: 'VARIATION',
  isRequired: false,
  isActive: true,
  config: {},
  options: [],
  ...over,
});

function makeService(
  defs: any[],
  existing: {
    links?: string[];
    specOptionIds?: string[];
    varOptionIds?: string[];
    variationAttrCount?: number;
  } = {},
) {
  const prisma: any = {
    attribute: {
      findMany: async ({ where }: any) =>
        defs.filter((d) => where.id.in.includes(d.id)),
    },
    productAttribute: {
      findMany: async () =>
        (existing.links ?? []).map((attributeId) => ({ attributeId })),
      count: async () => existing.variationAttrCount ?? 0,
    },
    productAttributeValue: {
      findMany: async () =>
        (existing.specOptionIds ?? []).map((optionId) => ({ optionId })),
    },
    productVariationAttributeValue: {
      findMany: async () =>
        (existing.varOptionIds ?? []).map((optionId) => ({ optionId })),
    },
  };
  return new ProductAttributesService(prisma);
}

const color = def('color', {
  name: 'Color',
  options: [opt('c1', 'Red'), opt('c2', 'Blue')],
});
const size = def('size', {
  name: 'Size',
  options: [opt('s1', 'S'), opt('s2', 'M')],
});
const ram = def('ram', { name: 'RAM', inputType: 'NUMBER' });

const attrs = (...ids: string[]) => ids.map((attributeId) => ({ attributeId }));
const v = (...vals: any[]) => ({ attributeValues: vals });

describe('ProductAttributesService.plan', () => {
  it('is not engaged when the request carries no attribute data', async () => {
    const svc = makeService([]);
    const plan = await svc.plan({
      productId: null,
      attributes: undefined,
      variations: [{ sku: 'x' }],
    });
    expect(plan.engaged).toBe(false);
  });

  it('rejects variation values sent without the attributes list', async () => {
    const svc = makeService([]);
    await expect(
      svc.plan({
        productId: null,
        attributes: undefined,
        variations: [v({ attributeId: 'color', optionId: 'c1' })],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('builds one combination key per variation, independent of value order', async () => {
    const svc = makeService([color, size]);
    const plan = await svc.plan({
      productId: null,
      attributes: attrs('color', 'size'),
      variations: [
        v(
          { attributeId: 'size', optionId: 's1' },
          { attributeId: 'color', optionId: 'c1' },
        ),
        v(
          { attributeId: 'color', optionId: 'c2' },
          { attributeId: 'size', optionId: 's1' },
        ),
      ],
    });
    expect(plan.variations[0].combinationKey).toBe('color:c1|size:s1');
    expect(plan.variations[1].combinationKey).toBe('color:c2|size:s1');
  });

  it('rejects duplicate combinations', async () => {
    const svc = makeService([color, size]);
    const same = () =>
      v(
        { attributeId: 'color', optionId: 'c1' },
        { attributeId: 'size', optionId: 's1' },
      );
    await expect(
      svc.plan({
        productId: null,
        attributes: attrs('color', 'size'),
        variations: [same(), same()],
      }),
    ).rejects.toThrow(/same combination/);
  });

  it('treats equivalent free values as duplicates ("8" vs 8)', async () => {
    const svc = makeService([ram]);
    await expect(
      svc.plan({
        productId: null,
        attributes: attrs('ram'),
        variations: [
          v({ attributeId: 'ram', value: '8' }),
          v({ attributeId: 'ram', value: 8 }),
        ],
      }),
    ).rejects.toThrow(/same combination/);
  });

  it('rejects an incomplete variation', async () => {
    const svc = makeService([color, size]);
    await expect(
      svc.plan({
        productId: null,
        attributes: attrs('color', 'size'),
        variations: [v({ attributeId: 'color', optionId: 'c1' })],
      }),
    ).rejects.toThrow(/choose a value for "Size"/);
  });

  it('rejects an option that belongs to another attribute', async () => {
    const svc = makeService([color, size]);
    await expect(
      svc.plan({
        productId: null,
        attributes: attrs('color', 'size'),
        variations: [
          v(
            { attributeId: 'color', optionId: 's1' },
            { attributeId: 'size', optionId: 's1' },
          ),
        ],
      }),
    ).rejects.toThrow(/valid option/);
  });

  it('rejects values for an attribute that is not a variation attribute of the product', async () => {
    const svc = makeService([color, size]);
    await expect(
      svc.plan({
        productId: null,
        attributes: attrs('color'),
        variations: [
          v(
            { attributeId: 'color', optionId: 'c1' },
            { attributeId: 'size', optionId: 's1' },
          ),
        ],
      }),
    ).rejects.toThrow(/not a variation attribute/);
  });

  it('allows only one variation when no variation attribute is selected', async () => {
    const svc = makeService([]);
    await expect(
      svc.plan({ productId: null, attributes: [], variations: [{}, {}] }),
    ).rejects.toThrow(/only have one variation/);
    const ok = await svc.plan({
      productId: null,
      attributes: [],
      variations: [{}],
    });
    expect(ok.variations[0].combinationKey).toBeNull();
  });

  it('refuses to newly add an inactive attribute, but keeps one the product already has', async () => {
    const inactive = def('old', {
      isActive: false,
      usage: 'SPECIFICATION',
      inputType: 'SHORT_TEXT',
      name: 'Old',
    });
    await expect(
      makeService([inactive]).plan({
        productId: 'p1',
        attributes: [{ attributeId: 'old', value: 'x' }],
        variations: [],
      }),
    ).rejects.toThrow(/inactive/);
    const plan = await makeService([inactive], { links: ['old'] }).plan({
      productId: 'p1',
      attributes: [{ attributeId: 'old', value: 'x' }],
      variations: [],
    });
    expect(plan.specValues[0].value).toBe('x');
  });

  it('refuses a newly chosen inactive option, but keeps one already used by the product', async () => {
    const dormant = def('color', {
      name: 'Color',
      options: [opt('c1', 'Red', false)],
    });
    await expect(
      makeService([dormant]).plan({
        productId: 'p1',
        attributes: attrs('color'),
        variations: [v({ attributeId: 'color', optionId: 'c1' })],
      }),
    ).rejects.toThrow(/inactive/);
    const plan = await makeService([dormant], {
      links: ['color'],
      varOptionIds: ['c1'],
    }).plan({
      productId: 'p1',
      attributes: attrs('color'),
      variations: [v({ attributeId: 'color', optionId: 'c1' })],
    });
    expect(plan.variations[0].combinationKey).toBe('color:c1');
  });

  it('enforces required specification attributes and single-choice limits', async () => {
    const material = def('mat', {
      name: 'Material',
      usage: 'SPECIFICATION',
      isRequired: true,
      options: [opt('m1', 'Cotton'), opt('m2', 'Wool')],
    });
    await expect(
      makeService([material]).plan({
        productId: null,
        attributes: [{ attributeId: 'mat', optionIds: [] }],
        variations: [],
      }),
    ).rejects.toThrow(/required/);
    await expect(
      makeService([material]).plan({
        productId: null,
        attributes: [{ attributeId: 'mat', optionIds: ['m1', 'm2'] }],
        variations: [],
      }),
    ).rejects.toThrow(/only one value/);
  });

  it('stores option specs one row per option and scalar specs as typed JSON', async () => {
    const feats = def('feat', {
      name: 'Features',
      usage: 'SPECIFICATION',
      inputType: 'MULTI_SELECT',
      options: [opt('f1', 'A'), opt('f2', 'B')],
    });
    const weight = def('w', {
      name: 'Weight',
      usage: 'SPECIFICATION',
      inputType: 'MEASUREMENT',
      config: { units: ['kg', 'g'] },
    });
    const plan = await makeService([feats, weight]).plan({
      productId: null,
      attributes: [
        { attributeId: 'feat', optionIds: ['f1', 'f2'] },
        { attributeId: 'w', value: { value: 2, unit: 'KG' } },
      ],
      variations: [],
    });
    expect(
      plan.specValues.filter((s) => s.attributeId === 'feat'),
    ).toHaveLength(2);
    expect(plan.specValues.find((s) => s.attributeId === 'w')!.value).toEqual({
      value: 2,
      unit: 'kg',
    });
  });

  it('rejects a duplicated attribute in the selection', async () => {
    await expect(
      makeService([color]).plan({
        productId: null,
        attributes: attrs('color', 'color'),
        variations: [],
      }),
    ).rejects.toThrow(/twice/);
  });
});

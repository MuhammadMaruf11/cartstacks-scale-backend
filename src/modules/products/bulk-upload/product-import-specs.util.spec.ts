/* eslint-disable @typescript-eslint/no-explicit-any */
import { escapeListItem, parseSpecPairs, splitEscaped, PRODUCT_CSV_COLUMNS, TEMPLATE_COLUMNS, SUPPORTED_COLUMNS, fieldGuide, sampleCsv } from './product-import.util';
import { existingSpecSignatures, optionSignature, resolveSpecAttributes, scalarSignature, specAttributesText, stableJson } from './product-import-specs.util';
import { exportHeader, productToRecords } from './product-export.util';

const tricky = ['plain', 'a;b', 'c|d', 'e=f', 'back\\slash', 'end\\', '\\;', ';;|', ' spaced '];

describe('escape-aware list helpers (Phase 12A-FIX)', () => {
  it('escape -> join -> split returns every original value (trimmed), for any text', () => {
    const joined = tricky.map(escapeListItem).join(';');
    expect(splitEscaped(joined, ';|')).toEqual(tricky.map((t) => t.trim()));
  });

  it('parseSpecPairs reads Name=Value pairs, | separated options and escaped characters', () => {
    const r = parseSpecPairs('Material=Leather; Certs=DOT|ECE; Note=a\\;b \\= c \\| d \\\\');
    expect(r.errors).toEqual([]);
    expect(r.pairs).toEqual([
      { name: 'Material', values: ['Leather'] },
      { name: 'Certs', values: ['DOT', 'ECE'] },
      { name: 'Note', values: ['a;b = c | d \\'] },
    ]);
    expect(parseSpecPairs('NoEquals').errors[0]).toContain('must look like Name=Value');
    expect(parseSpecPairs('A=1; a=2').errors[0]).toContain('twice');
    expect(parseSpecPairs('=x').errors).toHaveLength(1);
    expect(parseSpecPairs('A=').errors).toHaveLength(1);
  });
});

describe('specification attribute text + signatures', () => {
  const link = (id: string, name: string, inputType: string, usage = 'SPECIFICATION', sortOrder = 0) => ({ sortOrder, attribute: { id, name, usage, inputType } });
  it('variation attributes and empty links never appear; order follows the product; options are sorted', () => {
    const links = [link('v', 'Color', 'SELECT', 'VARIATION', 0), link('b', 'Zed', 'SHORT_TEXT', 'SPECIFICATION', 2), link('a', 'Cert', 'MULTI_SELECT', 'SPECIFICATION', 1), link('e', 'Empty', 'SHORT_TEXT', 'SPECIFICATION', 3)];
    const values: any[] = [
      { attributeId: 'a', optionId: 'o2', option: { label: 'ECE' } }, { attributeId: 'a', optionId: 'o1', option: { label: 'DOT' } },
      { attributeId: 'b', optionId: null, value: 'x;y' },
    ];
    expect(specAttributesText(links, values)).toBe('Cert=DOT|ECE; Zed=x\\;y');
    expect(specAttributesText([], [])).toBe('');
    expect(specAttributesText(undefined, undefined)).toBe('');
  });

  it('signatures ignore option order and jsonb key order', () => {
    expect(optionSignature(['b', 'a', 'a'])).toBe(optionSignature(['a', 'b']));
    expect(scalarSignature({ unit: 'kg', value: 1.4 })).toBe(scalarSignature({ value: 1.4, unit: 'kg' }));
    expect(stableJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[1,{"c":2,"d":1}]}');
    const m = existingSpecSignatures([{ attributeId: 'a', optionId: 'o1' }, { attributeId: 'a', optionId: 'o2' }, { attributeId: 'c', optionId: null, value: false }, { attributeId: 'd', optionId: null, value: null }]);
    expect([...m.keys()].sort()).toEqual(['a', 'c']); // false is a value, null is not
    expect(m.get('c')).toBe('s:false');
  });

  it('resolves against the real definitions: inactive attributes / options are only allowed when the product already holds them', () => {
    const defs: any[] = [
      { id: 'm', name: 'Material', code: 'material', inputType: 'SELECT', isActive: true, config: {}, options: [{ id: 'o1', label: 'Leather', value: 'leather', isActive: true }, { id: 'o2', label: 'Old', value: 'old', isActive: false }] },
      { id: 'x', name: 'Retired', code: 'retired', inputType: 'SHORT_TEXT', isActive: false, config: {}, options: [] },
    ];
    const run = (raw: string, allow = {}) => resolveSpecAttributes(parseSpecPairs(raw).pairs, defs, allow);
    expect(run('Material=Leather').entries[0]).toMatchObject({ attributeId: 'm', optionIds: ['o1'] });
    expect(run('Material=Old').errors[0]).toContain('inactive');
    expect(run('Material=Old', { optionIds: new Set(['o2']) }).errors).toEqual([]);
    expect(run('Retired=x').errors[0]).toContain('inactive');
    expect(run('Retired=x', { attributeIds: new Set(['x']) }).errors).toEqual([]);
    expect(run('MATERIAL=leather').errors).toEqual([]); // name / value match ignores case
    expect(run('material=Leather').entries).toHaveLength(1);
  });
});

describe('column registry covers the Product CRUD fields (Phase 12A-FIX)', () => {
  const REQUIRED = ['sizeChartId', 'sizeChartTitle', 'hasWarranty', 'warrantyMonths', 'metaTags', 'metaImageUrl', 'canonicalUrl', 'specAttributes'];
  it('every required column is registered, product-level, accepted on upload, in the template and in the field guide', () => {
    for (const c of REQUIRED) {
      const col = PRODUCT_CSV_COLUMNS.find((x) => x.name === c)!;
      expect(col).toBeTruthy();
      expect(col.level).toBe('product');
      expect(SUPPORTED_COLUMNS.has(c)).toBe(true);
      expect(TEMPLATE_COLUMNS).toContain(c);
      expect(exportHeader({ includePurchasePrice: true })).toContain(c);
      expect(fieldGuide().columns.map((x) => x.name)).toContain(c);
    }
  });

  it('never exposes immutable / system-managed Product fields', () => {
    for (const banned of ['id', 'createdAt', 'updatedAt', 'importRowId', 'stock', 'quantity', 'inventory', 'rating', 'reviewCount', 'deletedAt']) {
      expect(TEMPLATE_COLUMNS).not.toContain(banned);
    }
  });

  it('every column an export can write is a documented template column, and every record key is in the header', () => {
    const rec = productToRecords({ id: 'p', sku: 'S', name: 'N', slug: 'n', isActive: true, isPublished: true, isFeatured: false, isNew: false, isBestSelling: false }, { includeVariations: true })[0];
    for (const k of Object.keys(rec)) expect(TEMPLATE_COLUMNS).toContain(k);
    for (const c of REQUIRED) expect(c in rec).toBe(true);
  });

  it('the stock rules say exactly what happens: no quantity / ledger change; a new variation only gets a zero-quantity inventory row', () => {
    const text = fieldGuide().rules.stock.join(' ');
    expect(text).toContain('never changes an existing inventory quantity');
    expect(text).toContain('never creates a stock-ledger movement');
    expect(text).toContain('inventory row with a quantity of 0');
    expect(text).not.toContain('starts with 0 stock');
    expect(fieldGuide().rules.specifications.join(' ')).toContain('REPLACES');
  });

  it('the sample row shows the new warranty / tag columns', () => {
    const csv = sampleCsv([{ name: 'x', hasWarranty: 'true', warrantyMonths: '12', metaTags: 'a; b' }]);
    expect(csv).toContain('true,12');
  });
});

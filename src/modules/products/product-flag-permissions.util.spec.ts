import { hasAnyFlag, requiredFlagPermissions } from './product-flag-permissions.util';

// The ORIGINAL inline rule in ProductsService.updateFlags, reproduced verbatim, so
// the extracted helper can be shown to be behaviour-identical for every combination.
function original(dto: Record<string, boolean | undefined>): string[] {
  const s = new Set<string>();
  if (dto.isPublished !== undefined) s.add('products.publish');
  if (dto.isBestSelling !== undefined) s.add('products.manage_best_selling');
  if (dto.isActive !== undefined || dto.isNew !== undefined || dto.isFeatured !== undefined) s.add('products.manage_flags');
  return [...s];
}

describe('requiredFlagPermissions (extracted from updateFlags)', () => {
  it('is identical to the original rule for all 32 flag-presence combinations', () => {
    const keys = ['isActive', 'isPublished', 'isNew', 'isFeatured', 'isBestSelling'];
    for (let mask = 0; mask < 32; mask++) {
      const dto: Record<string, boolean | undefined> = {};
      keys.forEach((k, i) => { if (mask & (1 << i)) dto[k] = (mask % 2) === 0; });
      expect(requiredFlagPermissions(dto).sort()).toEqual(original(dto).sort());
      expect(hasAnyFlag(dto)).toBe(mask !== 0);
    }
  });
  it('false values still require the permission (presence, not truthiness)', () => {
    expect(requiredFlagPermissions({ isPublished: false })).toEqual(['products.publish']);
  });
});

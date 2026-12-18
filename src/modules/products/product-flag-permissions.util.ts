// Single definition of "which permission does each product flag need", shared by
// ProductsService.updateFlags (one product) and ProductsBulkService (many), so the
// two paths cannot drift apart. Behaviour is unchanged from the original inline
// mapping in updateFlags.
export interface FlagFields {
  isActive?: boolean;
  isPublished?: boolean;
  isNew?: boolean;
  isFeatured?: boolean;
  isBestSelling?: boolean;
}

export const FLAG_KEYS = ['isActive', 'isPublished', 'isNew', 'isFeatured', 'isBestSelling'] as const;

export function hasAnyFlag(dto: FlagFields): boolean {
  return FLAG_KEYS.some((k) => dto[k] !== undefined);
}

export function requiredFlagPermissions(dto: FlagFields): string[] {
  const required = new Set<string>();
  if (dto.isPublished !== undefined) required.add('products.publish');
  if (dto.isBestSelling !== undefined) required.add('products.manage_best_selling');
  if (dto.isActive !== undefined || dto.isNew !== undefined || dto.isFeatured !== undefined) {
    required.add('products.manage_flags');
  }
  return [...required];
}

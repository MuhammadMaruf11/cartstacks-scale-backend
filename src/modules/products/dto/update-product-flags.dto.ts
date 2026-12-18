import { IsBoolean, IsOptional } from 'class-validator';

// PRODUCT TABLE FLAGS (Product & Catalog phase, sections C1/C2) — a
// deliberately narrow, JSON-only DTO for toggling a table-row switch,
// separate from UpdateProductDto's full multipart form. Every field is
// optional; ProductsService.updateFlags() only requires the specific
// permission that corresponds to whichever field(s) are actually present
// (see that method's comment for the mapping) rather than one broad
// "can edit products" permission — publish/delete/activate are treated as
// more sensitive than an ordinary field edit per section D.
export class UpdateProductFlagsDto {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;

  @IsOptional()
  @IsBoolean()
  isNew?: boolean;

  // Pre-existing flag from before this phase (not one of the four
  // concepts section C1 explicitly calls out — Active, Draft/Published,
  // New, Best Selling — but the admin table already had a working toggle
  // for it, and C2 requires preserving existing functionality), bucketed
  // under the same products.manage_flags permission as isActive/isNew.
  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  @IsOptional()
  @IsBoolean()
  isBestSelling?: boolean;
}

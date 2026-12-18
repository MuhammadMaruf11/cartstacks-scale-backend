import {
  IsOptional,
  IsString,
  IsUUID,
  IsNumberString,
  IsBooleanString,
  IsIn,
  IsDateString,
} from 'class-validator';

// PRODUCT-LIST-FILTERS FEATURE (see emergency audit, Part 24-26): every
// filter/sort option below is backed by a real, existing schema field —
// nothing here is a "filter for the sake of having filters." All filtering
// and sorting happens server-side in ProductsService.findAll (see the
// `where` builder there) — the admin list page never fetches the whole
// product table to filter it in the browser.
export class QueryProductsDto {
  @IsUUID()
  @IsOptional()
  categoryId?: string;

  // SHOP ECOSYSTEM (Prompt 3.2) — real relations, resolved in the DB:
  // products assigned to a shop (by id, or by slug of an ACTIVE shop), by
  // brand (id / slug of an active brand), or assigned to ANY active shop
  // (used by public brand pages so unrelated/unassigned products never show).
  @IsUUID()
  @IsOptional()
  storeId?: string;

  @IsString()
  @IsOptional()
  storeSlug?: string;

  @IsUUID()
  @IsOptional()
  brandId?: string;

  @IsString()
  @IsOptional()
  brandSlug?: string;

  @IsBooleanString()
  @IsOptional()
  inActiveStore?: string;

  @IsString()
  @IsOptional()
  search?: string;

  // Comma-separated product ids (max 100 used). Narrows the normal list — all
  // public visibility rules still apply — and lets the wishlist reuse the exact
  // same card shaping as every other public list.
  @IsString()
  @IsOptional()
  ids?: string;

  @IsNumberString()
  @IsOptional()
  minPrice?: string;

  @IsNumberString()
  @IsOptional()
  maxPrice?: string;

  // Sale-price range is deliberately separate from minPrice/maxPrice
  // (which filter on the regular `price`) — an admin asking "show me
  // everything currently on sale under ৳500" needs to filter on
  // `salePrice` specifically, not the regular price.
  @IsNumberString()
  @IsOptional()
  minSalePrice?: string;

  @IsNumberString()
  @IsOptional()
  maxSalePrice?: string;

  @IsBooleanString()
  @IsOptional()
  isFeatured?: string;

  // PRODUCT & CATALOG PHASE, section C5 — admin Best Selling page filter.
  @IsBooleanString()
  @IsOptional()
  isBestSelling?: string;

  @IsBooleanString()
  @IsOptional()
  isNew?: string;

  // Published/visibility state — maps directly to Product.isActive.
  @IsBooleanString()
  @IsOptional()
  isActive?: string;

  // Derived from Inventory.quantity (the authoritative stock source) /
  // Inventory.lowStockThreshold at query time — never a second stock
  // figure of its own.
  @IsIn(['in_stock', 'out_of_stock', 'low_stock'])
  @IsOptional()
  stockStatus?: 'in_stock' | 'out_of_stock' | 'low_stock';

  // Products currently linked to any campaign / flash sale at all
  // (regardless of whether that campaign/sale is currently active) — an
  // admin managing promotions wants to find "everything I've attached to
  // a campaign", not just what's live on the storefront right now.
  @IsBooleanString()
  @IsOptional()
  hasCampaign?: string;

  @IsBooleanString()
  @IsOptional()
  hasFlashSale?: string;

  // More than one variation (i.e. the product actually varies by
  // color/size/etc.), vs. exactly one (a "simple" product).
  @IsBooleanString()
  @IsOptional()
  hasMultipleVariations?: string;

  @IsDateString()
  @IsOptional()
  createdFrom?: string;

  @IsDateString()
  @IsOptional()
  createdTo?: string;

  @IsDateString()
  @IsOptional()
  updatedFrom?: string;

  @IsDateString()
  @IsOptional()
  updatedTo?: string;

  // 'newest'/'oldest'/'name_asc'/'name_desc'/'updated_desc'/'best_selling'
  // are ordered at the database level. 'price_asc'/'price_desc' sort by
  // each product's true effective price (see ProductsService.effectivePrice
  // — the same resolver used everywhere else, not a second calculation).
  // 'stock_asc'/'stock_desc' sort by each product's lowest-stock variation.
  // Prisma can't ORDER BY either of those aggregates across a to-many
  // relation directly, so those four are computed and paginated in the
  // service layer instead of via a DB orderBy; the API still only returns
  // one page either way.
  @IsIn([
    'newest',
    'oldest',
    'name_asc',
    'name_desc',
    'price_asc',
    'price_desc',
    'stock_asc',
    'stock_desc',
    'updated_desc',
    'best_selling',
  ])
  @IsOptional()
  sortBy?:
    | 'newest'
    | 'oldest'
    | 'name_asc'
    | 'name_desc'
    | 'price_asc'
    | 'price_desc'
    | 'stock_asc'
    | 'stock_desc'
    | 'updated_desc'
    | 'best_selling';

  // Offset-based Pagination Properties
  @IsNumberString()
  @IsOptional()
  page?: string;

  @IsNumberString()
  @IsOptional()
  limit?: string;

  // Cursor-based Pagination Properties
  @IsString()
  @IsOptional()
  cursor?: string; // last product id from previous page

  @IsNumberString()
  @IsOptional()
  take?: string;
}

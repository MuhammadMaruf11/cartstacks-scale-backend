import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
  Sse,
  MessageEvent,
  BadRequestException,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { ProductsService } from './products.service';
import { ProductLiveService } from './product-live.service';
import { CreateProductDto } from './dto/create-products.dto';
import { UpdateProductDto } from './dto/update-products.dto';
import { UpdateProductFlagsDto } from './dto/update-product-flags.dto';
import { InlinePriceDto, InlineStockDto } from './dto/inline-edit.dto';
import { ProductInlineEditService } from './product-inline-edit.service';
import { QueryProductsDto } from './dto/query-products.dto';
import { PickerProductsDto } from './dto/picker-products.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { FlattenBracketFieldsInterceptor } from '../../common/interceptors/flatten-bracket-fields.interceptor';
import { Role } from '@prisma/client';

// PRODUCT-DESCRIPTION-LENGTH FIX (see audit report, "Product Description"
// section): this was the actual root cause of "Long/Short Description
// limit too restrictive" — there was no length limit in the DTO, the
// Prisma schema (unbounded `TEXT`), or the frontend zod schema. But this
// endpoint's `FileFieldsInterceptor` had no `limits` option at all, and
// Multer/Busboy's *default* limit for a non-file text field
// (`limits.fieldSize`) is 1 MiB — silently truncating (not rejecting) any
// text field over that, which every one of `longDescription`,
// `shortDescription`, `variations`, and `seo` passes through as plain
// multipart text fields, not JSON body. A rich-text `longDescription` with
// normal formatting plus a few embedded images was a realistic way to
// exceed 1 MiB and get silently cut off mid-save. Matches the 5 MB file
// -size convention already used in media.controller.ts.
const MAX_TEXT_FIELD_BYTES = 5 * 1024 * 1024;

@ApiTags('Products')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('products')
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly productLive: ProductLiveService,
    private readonly inlineEdit: ProductInlineEditService,
  ) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.create')
  @ApiConsumes('multipart/form-data', 'application/json')
  @Post()
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'thumbnail', maxCount: 1 },
        { name: 'gallery', maxCount: 10 },
        { name: 'variationImages', maxCount: 10 },
        { name: 'metaImage', maxCount: 1 }, // SEO / Open Graph image
      ],
      { limits: { fieldSize: MAX_TEXT_FIELD_BYTES } },
    ),
    // Must run after FileFieldsInterceptor (which is what populates
    // req.body in the first place) and before the ValidationPipe — see
    // FlattenBracketFieldsInterceptor for why this is needed for `seo[...]`.
    FlattenBracketFieldsInterceptor,
  )
  create(
    @Body() dto: CreateProductDto,
    @UploadedFiles()
    files?: {
      thumbnail?: any[];
      gallery?: any[];
      variationImages?: any[];
      metaImage?: any[];
    },
  ) {
    return this.productsService.create(dto, files);
  }

  // PUBLIC PRODUCT ENDPOINT EXPOSURE (FINAL V1 POLISH PASS, section 9) —
  // this returned the full admin-oriented product shape (every column,
  // including internal-only fields the lightweight `public` projection
  // deliberately omits — see buildPublicListSelect() in
  // products.service.ts) and was marked @Public(), meaning literally
  // anyone, unauthenticated, could pull the full admin product payload for
  // every product. The storefront never actually calls this route — it
  // uses GET /products/public (see endpoints.products.publicList /
  // getAllProducts()/getProductsWithMeta() in productService.ts) — only the
  // admin panel does (fetchAdminProducts(), always called from an
  // authenticated admin session via clientApi). Removing @Public() here
  // restores the class-level @UseGuards(JwtAuthGuard) this route was
  // otherwise bypassing; admin panel calls are unaffected since they always
  // carry the admin JWT already.
  // Admin product picker (lightweight, paginated, full-catalog search). Declared before
  // ':idOrSlug' so "picker" is not taken for a product slug.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view')
  @Get('picker')
  findForPicker(@Query() query: PickerProductsDto) {
    return this.productsService.findForPicker(query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view')
  @Get()
  findAll(@Query() query: QueryProductsDto) {
    return this.productsService.findAll(query);
  }

  // LIGHTWEIGHT PUBLIC READ PATH (see latest audit, "Task 1") — separate
  // routes rather than branching the existing ones on a query flag, so the
  // admin panel's calls to GET /products and GET /products/:idOrSlug (which
  // still need the full admin shape to populate the edit form) are
  // completely unaffected. Must be registered before the `:idOrSlug` route
  // below, or Nest would match "public" as an idOrSlug value instead.
  // LIVE PRICE / STOCK (Prompt 3.4) — public Server-Sent Events stream for ONE
  // product. It only ever carries "this product changed" (see
  // ProductLiveService); the page then re-reads the product normally.
  // Two path segments, so it cannot collide with `public/:idOrSlug` or `:idOrSlug`.
  @Public()
  @Sse('live/stream')
  liveStream(@Query('productId') productId?: string): Observable<MessageEvent> {
    if (!productId || productId.length > 64) {
      throw new BadRequestException('productId is required');
    }
    return this.productLive.streamFor(productId);
  }

  @Public()
  @Get('public')
  findAllPublic(@Query() query: QueryProductsDto) {
    return this.productsService.findAll(query, { publicOnly: true });
  }

  // Storefront rankings: real review ratings / real recent sales. Declared before
  // 'public/:idOrSlug' so "ranked" is not read as a product slug.
  @Public()
  @Get('public/ranked/:kind')
  findRanked(@Param('kind') kind: string, @Query('limit') limit?: string) {
    if (kind !== 'top-rated' && kind !== 'trending') throw new BadRequestException('Unknown ranking');
    return this.productsService.findRanked(kind, limit);
  }

  @Public()
  @Get('public/:idOrSlug')
  findOnePublic(@Param('idOrSlug') idOrSlug: string) {
    return this.productsService.findOnePublic(idOrSlug);
  }

  // Same reasoning as findAll() above — full admin shape, admin-panel-only
  // consumer (fetchProductBySlug()/useProductDetail(), used to populate the
  // product edit form), so this must require auth rather than being
  // @Public(). GET /products/public/:idOrSlug above remains the storefront
  // path and is unaffected.
  // BEST SELLING MANAGEMENT (section C5) — suggested products based on
  // actual sales data; the admin's currently-marked best-sellers are just
  // GET /products?isBestSelling=true (see findAll() above), so no separate
  // "list current" endpoint is needed.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.manage_best_selling', 'products.view')
  @Get('best-selling/suggestions')
  getBestSellingSuggestions(@Query('limit') limit?: number) {
    return this.productsService.getBestSellingSuggestions(
      limit ? Number(limit) : undefined,
    );
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view')
  @Get(':idOrSlug')
  findOne(@Param('idOrSlug') idOrSlug: string) {
    return this.productsService.findOne(idOrSlug);
  }

  // VARIATION BULK MANAGEMENT — how many purchase / order / cart records point
  // at each of this product's variations, so the product form can warn (or
  // block) before a bulk delete. Read-only; deletion itself still goes through
  // the normal product update, which keeps purchase-referenced variations.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.view')
  @Get(':id/variation-references')
  getVariationReferences(@Param('id') id: string) {
    return this.productsService.getVariationReferences(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('products.update')
  @ApiConsumes('multipart/form-data', 'application/json')
  @Patch(':id')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'thumbnail', maxCount: 1 },
        { name: 'gallery', maxCount: 10 },
        { name: 'variationImages', maxCount: 10 },
        { name: 'metaImage', maxCount: 1 }, // SEO / Open Graph image
      ],
      { limits: { fieldSize: MAX_TEXT_FIELD_BYTES } },
    ),
    FlattenBracketFieldsInterceptor,
  )
  update(
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
    @UploadedFiles()
    files?: {
      thumbnail?: any[];
      gallery?: any[];
      variationImages?: any[];
      metaImage?: any[];
    },
  ) {
    return this.productsService.update(id, dto, files);
  }

  // PRODUCT TABLE FLAGS (sections C1/C2/D) — see
  // ProductsService.updateFlags()'s own comment for the full reasoning.
  // The controller-level @RequirePermissions() below is a coarse
  // "has at least one of the flag-related permissions" OR-gate; the
  // service enforces the exact permission required for whichever
  // specific field(s) are in the request body.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions(
    'products.publish',
    'products.manage_flags',
    'products.manage_best_selling',
  )
  @Patch(':id/flags')
  updateFlags(
    @Param('id') id: string,
    @Body() dto: UpdateProductFlagsDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.productsService.updateFlags(id, dto, actorId);
  }

  // MINI PHASE 10 - Product List inline edits. Separate, narrow JSON endpoints (not the multipart product form). ALL listed
  // permissions are required, enforced by PermissionsGuard on the server whatever the UI shows: price needs the existing
  // pricing permission; stock needs the existing stock permission AND inventory.adjust because it writes a stock ledger row.
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.view', 'products.manage_price')
  @Patch(':id/variations/:variationId/price')
  updateVariationPrice(
    @Param('id') id: string,
    @Param('variationId') variationId: string,
    @Body() dto: InlinePriceDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.inlineEdit.updatePrice(id, variationId, dto, actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequireAllPermissions('products.view', 'products.manage_stock', 'inventory.adjust')
  @Patch(':id/variations/:variationId/stock')
  updateVariationStock(
    @Param('id') id: string,
    @Param('variationId') variationId: string,
    @Body() dto: InlineStockDto,
    @CurrentUser('id') actorId: string,
  ) {
    return this.inlineEdit.updateStock(id, variationId, dto, actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @RequirePermissions('products.delete')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.productsService.remove(id);
  }
}

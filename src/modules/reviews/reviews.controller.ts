import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ReviewsService } from './reviews.service';
import {
  AdminQueryReviewsDto,
  CreateReviewDto,
  QueryReviewsDto,
  SetReviewImageStatusDto,
  SetReviewVisibilityDto,
  UpdateReviewDto,
} from './dto/review.dto';

// REVIEWS (Prompt 5–6). Route order matters: literal paths (`my`, `product/…`)
// are declared before the `:id` routes so they are never swallowed by them.
@ApiTags('Reviews')
@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  // ---- public: visible reviews + rating summary of a PUBLIC product -------
  @Public()
  @Get('product/:productId')
  listForProduct(
    @Param('productId', ParseUUIDPipe) productId: string,
    @Query() query: QueryReviewsDto,
  ) {
    return this.reviews.listForProduct(productId, query);
  }

  // ---- customer (any authenticated user; ownership is checked in the service)
  @ApiBearerAuth()
  @Get('product/:productId/eligibility')
  eligibility(
    @CurrentUser('id') customerId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
  ) {
    return this.reviews.getEligibility(customerId, productId);
  }

  @ApiBearerAuth()
  @Get('my')
  mine(@CurrentUser('id') customerId: string, @Query() query: QueryReviewsDto) {
    return this.reviews.listMine(customerId, query);
  }

  @ApiBearerAuth()
  @Get('my/pending')
  pending(@CurrentUser('id') customerId: string) {
    return this.reviews.pendingForCustomer(customerId);
  }

  @ApiBearerAuth()
  @Post()
  create(@CurrentUser('id') customerId: string, @Body() dto: CreateReviewDto) {
    return this.reviews.create(customerId, dto);
  }

  @ApiBearerAuth()
  @Patch('my/:id')
  updateOwn(
    @CurrentUser('id') customerId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateReviewDto,
  ) {
    return this.reviews.updateOwn(customerId, id, dto);
  }

  // Photos for the customer's own review. Content (magic bytes), size and count are validated
  // in the service; the multer limits stop oversized bodies before they are buffered further.
  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('my/:id/images')
  @UseInterceptors(FilesInterceptor('files', 4, { limits: { fileSize: 3 * 1024 * 1024, files: 4 } }))
  addImages(
    @CurrentUser('id') customerId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    return this.reviews.addImages(customerId, id, files);
  }

  @ApiBearerAuth()
  @Delete('my/:id/images/:imageId')
  removeOwnImage(
    @CurrentUser('id') customerId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
  ) {
    return this.reviews.removeOwnImage(customerId, id, imageId);
  }

  // ---- admin moderation ---------------------------------------------------
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('reviews.moderate')
  @ApiBearerAuth()
  @Patch('images/:imageId/status')
  setImageStatus(@Param('imageId', ParseUUIDPipe) imageId: string, @Body() dto: SetReviewImageStatusDto) {
    return this.reviews.setImageStatus(imageId, dto.status);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('reviews.view')
  @ApiBearerAuth()
  @Get()
  listAdmin(@Query() query: AdminQueryReviewsDto) {
    return this.reviews.listAdmin(query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('reviews.moderate')
  @ApiBearerAuth()
  @Patch(':id/visibility')
  setVisibility(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SetReviewVisibilityDto) {
    return this.reviews.setVisibility(id, dto.isVisible);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('reviews.moderate')
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.reviews.remove(id);
  }
}

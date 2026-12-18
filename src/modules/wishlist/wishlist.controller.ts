import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { WishlistService } from './wishlist.service';
import { AddWishlistItemDto, QueryWishlistDto } from './dto/wishlist.dto';

// WISHLIST (Prompt 5–6) — every route requires a logged-in user (the global
// JwtAuthGuard; no @Public) and only ever touches that user's own rows.
@ApiTags('Wishlist')
@ApiBearerAuth()
@Controller('wishlist')
export class WishlistController {
  constructor(private readonly wishlist: WishlistService) {}

  @Get('ids')
  ids(@CurrentUser('id') customerId: string) {
    return this.wishlist.ids(customerId);
  }

  @Get()
  list(@CurrentUser('id') customerId: string, @Query() query: QueryWishlistDto) {
    return this.wishlist.list(customerId, query);
  }

  @Post()
  add(@CurrentUser('id') customerId: string, @Body() dto: AddWishlistItemDto) {
    return this.wishlist.add(customerId, dto.productId);
  }

  @Delete(':productId')
  remove(
    @CurrentUser('id') customerId: string,
    @Param('productId', ParseUUIDPipe) productId: string,
  ) {
    return this.wishlist.remove(customerId, productId);
  }
}

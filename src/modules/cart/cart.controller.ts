import { Controller, Get, Post, Body, Delete, Param, Query, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiQuery } from '@nestjs/swagger';
import { CartService } from './cart.service';
import { AddCartItemDto } from './dto/create-cart.dto';
import { UpdateCartItemDto } from './dto/update-cart.dto';
import { Public } from '../../common/decorators/public.decorator';

// The storefront cart is entirely guest/session based (see the Cart model —
// keyed by sessionId, no user relation), so every route here is public.
@ApiTags('Cart')
@Public()
@Controller('cart')
export class CartController {
  constructor(private readonly cartService: CartService) {}

  @Get()
  @ApiQuery({ name: 'sessionId', required: true, type: String })
  findBySession(@Query('sessionId') sessionId: string) {
    return this.cartService.findBySession(sessionId);
  }

  @Post('add')
  addItem(@Body() dto: AddCartItemDto) {
    return this.cartService.addItem(dto);
  }

  @Post('update')
  updateItem(@Body() dto: UpdateCartItemDto) {
    return this.cartService.updateItem(dto);
  }

  @Delete(':id')
  @ApiQuery({ name: 'sessionId', required: true, type: String })
  removeItem(@Param('id') id: string, @Query('sessionId') sessionId?: string) {
    if (!sessionId) throw new BadRequestException('sessionId is required');
    return this.cartService.removeItem(sessionId, id);
  }

  @Post('clear')
  clear(@Body('sessionId') sessionId: string) {
    return this.cartService.clear(sessionId);
  }
}

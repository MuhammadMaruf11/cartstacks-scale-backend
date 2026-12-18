import { IsString, IsNotEmpty } from 'class-validator';

// GUEST ORDER TRACKING FIX (see latest audit, item 6): the storefront's
// "Track Your Order" link previously pointed guests at the authenticated
// customer account order page (/account/orders/:id), which requires a
// login they may not have — a broken link for anyone who checked out as a
// guest. This is the verification pair for the new, narrow, public
// tracking lookup: order number (given to the customer at checkout) AND
// their own phone number (which they entered on that same order) — both
// must match, so guessing/incrementing an order number alone reveals
// nothing.
export class TrackOrderDto {
  @IsString()
  @IsNotEmpty()
  orderNumber!: string;

  @IsString()
  @IsNotEmpty()
  phone!: string;
}

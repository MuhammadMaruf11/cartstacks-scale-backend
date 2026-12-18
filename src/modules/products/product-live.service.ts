import { Injectable, MessageEvent } from '@nestjs/common';
import { Observable, Subject, filter, interval, map, merge } from 'rxjs';

/**
 * LIVE PRODUCT UPDATES (Prompt 3.4) — price / stock changes pushed to the
 * storefront over Server-Sent Events, the same mechanism the notification
 * stream already uses (no WebSocket infrastructure added).
 *
 * The event is deliberately tiny — "product X changed". The browser then
 * re-reads the product through the normal public endpoint, so the numbers it
 * shows (price, campaign/flash-sale price, `Inventory.quantity`) are computed by
 * exactly the same code as a page load. No pricing logic is duplicated here and
 * nothing besides a product id ever travels over the stream.
 *
 * In-memory Subject: events reach clients connected to THIS server process
 * (fine for a single instance; with several instances a Redis pub/sub bridge
 * would be needed).
 */
export interface ProductLiveEvent {
  type: 'product.changed';
  productId: string;
  at: string;
}

@Injectable()
export class ProductLiveService {
  private readonly events$ = new Subject<ProductLiveEvent>();

  /** Call AFTER the change is committed and the product caches were busted. */
  publish(productId: string) {
    if (!productId) return;
    this.events$.next({
      type: 'product.changed',
      productId,
      at: new Date().toISOString(),
    });
  }

  /** Same contract as publish(), for promotion changes that touch many products. */
  publishMany(productIds: Iterable<string>) {
    for (const id of new Set(productIds)) this.publish(id);
  }

  /** Stream for ONE product + a 25 s heartbeat so proxies keep the connection open. */
  streamFor(productId: string): Observable<MessageEvent> {
    const changes = this.events$.pipe(
      filter((e) => e.productId === productId),
      map((e) => ({ data: e }) as MessageEvent),
    );
    const heartbeat = interval(25_000).pipe(
      map(() => ({ data: { type: 'ping' } }) as MessageEvent),
    );
    return merge(changes, heartbeat);
  }
}

import { Controller, Get, Headers, Param, ParseUUIDPipe, Query, Sse, MessageEvent } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Observable } from 'rxjs';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { NewsletterEventsHub } from './newsletter-events.hub';
import { NewsletterService } from './newsletter.service';
import { RequireModule } from '../platform-features/module-enabled.decorator';

/**
 * Live campaign monitoring (SSE) and recipient history.
 * Authorization: the same global JWT + Roles + Permissions chain as every admin route (Bearer token in the
 * Authorization header; the token is never put in the URL). `newsletter.view` is required to watch a campaign;
 * the stream is scoped to the ONE campaign in the path (unknown id => 404 before any stream opens) and carries
 * record ids only: no e-mail addresses, no message content, no claim tokens.
 */
@ApiTags('Newsletter')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@RequireModule('newsletter')
@Controller('newsletter')
export class NewsletterEventsController {
  constructor(
    private readonly hub: NewsletterEventsHub,
    private readonly service: NewsletterService,
  ) {}

  // Reconnect: the browser/fetch client sends `Last-Event-ID` (or `?after=`) and receives every missed event.
  @Sse('campaigns/:id/events')
  @RequirePermissions('newsletter.view')
  async stream(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('last-event-id') lastEventId?: string,
    @Query('after') after?: string,
  ): Promise<Observable<MessageEvent>> {
    await this.service.findOne(id); // 404 for an unknown campaign
    return this.hub.subscribe(id, lastEventId || after) as Observable<MessageEvent>;
  }

  // Durable recovery without a stream: ordered events after a cursor (also the recipient audit history).
  @Get('campaigns/:id/history')
  @RequirePermissions('newsletter.view_audit')
  history(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('after') after?: string,
    @Query('limit') limit?: string,
    @Query('recipientId') recipientId?: string,
  ) {
    const n = limit ? Math.min(500, Math.max(1, parseInt(limit, 10) || 100)) : 100;
    return this.service.listEvents(id, { after, limit: n, recipientId });
  }
}

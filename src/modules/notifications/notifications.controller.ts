import {
  Controller,
  Get,
  Patch,
  Param,
  Query,
  Sse,
  MessageEvent,
  DefaultValuePipe,
  ParseIntPipe,
  ParseBoolPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { Observable, map } from 'rxjs';
import { NotificationsService } from './notifications.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';

@ApiTags('Notifications')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  @RequirePermissions('notifications.view')
  @Get()
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'isRead', required: false, type: Boolean })
  findAll(
    @CurrentUser('id') userId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('isRead', new ParseBoolPipe({ optional: true })) isRead?: boolean,
  ) {
    return this.service.findAll(userId, { page, limit, isRead });
  }

  @RequirePermissions('notifications.view')
  @Get('unread-count')
  unreadCount(@CurrentUser('id') userId: string) {
    return this.service.unreadCount(userId);
  }

  @RequirePermissions('notifications.mark_read')
  @Patch(':id/read')
  markRead(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.service.markRead(userId, id);
  }

  // MARK AS UNREAD (section 14) — the old system had no way to do this.
  @RequirePermissions('notifications.mark_unread')
  @Patch(':id/unread')
  markUnread(@Param('id') id: string, @CurrentUser('id') userId: string) {
    return this.service.markUnread(userId, id);
  }

  @RequirePermissions('notifications.mark_read')
  @Patch('read-all')
  markAllRead(@CurrentUser('id') userId: string) {
    return this.service.markAllRead(userId);
  }

  // REAL-TIME NOTIFICATION ARCHITECTURE (section 15) — SSE chosen over
  // WebSocket per the spec's own default for this use case (server → admin
  // browser, one-directional). @Sse() handles the `text/event-stream`
  // response/keep-alive plumbing; NotificationsService.streamFor() already
  // filters server-side to this admin's own userId, so this endpoint can
  // never leak another user's notification, and — same as every other
  // route in this controller — a request without notifications.view never
  // even reaches here.
  @RequirePermissions('notifications.view')
  @Sse('stream')
  stream(@CurrentUser('id') userId: string): Observable<MessageEvent> {
    return this.service.streamFor(userId).pipe(
      map((notification) => ({ data: notification }) as MessageEvent),
    );
  }
}

import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { QuestionsService } from './questions.service';
import {
  AdminCreateQuestionDto,
  AdminQuestionsQueryDto,
  AdminUpdateQuestionDto,
  AskQuestionDto,
  PublicQuestionsQueryDto,
} from './dto/question.dto';

@ApiTags('Questions')
@Controller('questions')
export class QuestionsController {
  constructor(private readonly questions: QuestionsService) {}

  // ---- public ------------------------------------------------------------
  @Public()
  @Get('public')
  listPublic(@Query() query: PublicQuestionsQueryDto) {
    return this.questions.listPublic(query);
  }

  // Guests may still ask (that is how this endpoint has always worked), so it stays @Public(); the optional
  // guard attaches req.user when a valid customer token is sent, and the question is then linked to that account.
  // The identity comes from the JWT, never from the request body. Tight per-IP limit (the global limiter is far looser).
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Post('public')
  ask(
    @Body() dto: AskQuestionDto,
    @CurrentUser('id') userId?: string,
    @CurrentUser('email') userEmail?: string,
  ) {
    return this.questions.ask(dto, userId ? { id: userId, email: userEmail } : null);
  }

  // ---- admin -------------------------------------------------------------
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('questions.view')
  @ApiBearerAuth()
  @Get()
  listAdmin(@Query() query: AdminQuestionsQueryDto) {
    return this.questions.listAdmin(query);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('questions.manage')
  @ApiBearerAuth()
  @Post()
  create(@Body() dto: AdminCreateQuestionDto, @CurrentUser('id') adminId?: string) {
    return this.questions.create(dto, adminId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('questions.manage')
  @ApiBearerAuth()
  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminUpdateQuestionDto,
    @CurrentUser('id') adminId?: string,
  ) {
    return this.questions.update(id, dto, adminId);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.STAFF)
  @RequirePermissions('questions.manage')
  @ApiBearerAuth()
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.questions.remove(id);
  }
}

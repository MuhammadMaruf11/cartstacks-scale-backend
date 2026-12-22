import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notifications.contract';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, QuestionSource, QuestionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  AdminCreateQuestionDto,
  AdminQuestionsQueryDto,
  AdminUpdateQuestionDto,
  AskQuestionDto,
  PublicQuestionsQueryDto,
} from './dto/question.dto';
import { ADMIN_FAQ_ASKER_NAME, validateAsk } from './questions.util';

/** The signed-in customer behind a submission (from the optional JWT guard); null/undefined = guest. */
export interface QuestionAsker {
  id: string;
  email?: string | null;
}

const PUBLIC_TTL_SECONDS = 120;
const CACHE_PATTERN = 'qa:*';

@Injectable()
export class QuestionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
  ) {}

  // Exactly one of productId / categoryId, and the target must exist.
  private async resolveTarget(
    dto: { productId?: string; categoryId?: string },
    publicOnly: boolean,
  ) {
    if (dto.productId && dto.categoryId) {
      throw new BadRequestException(
        'A question belongs to a product OR a category, not both',
      );
    }
    if (!dto.productId && !dto.categoryId)
      return { productId: null, categoryId: null }; // global FAQ
    if (dto.productId) {
      const p = await this.prisma.product.findFirst({
        where: {
          id: dto.productId,
          ...(publicOnly ? { isActive: true, isPublished: true } : {}),
        },
        select: { id: true },
      });
      if (!p) throw new NotFoundException('Product not found');
      return { productId: p.id, categoryId: null };
    }
    const c = await this.prisma.category.findFirst({
      where: { id: dto.categoryId, ...(publicOnly ? { isActive: true } : {}) },
      select: { id: true },
    });
    if (!c) throw new NotFoundException('Category not found');
    return { productId: null, categoryId: c.id };
  }

  // ------------------------------------------------------------------ public

  /** Approved AND answered questions only, newest first. Cached briefly (single-flight). */
  async listPublic(q: PublicQuestionsQueryDto) {
    if (q.productId && q.categoryId) {
      throw new BadRequestException(
        'Provide a productId or a categoryId, not both',
      );
    }
    const page = q.page ?? 1;
    const limit = q.limit ?? 10;
    const key = `qa:${q.productId ? `p:${q.productId}` : q.categoryId ? `c:${q.categoryId}` : 'g'}:${q.source ?? 'all'}:${page}:${limit}`;
    return this.redis.getOrSet(key, PUBLIC_TTL_SECONDS, async () => {
      const where: Prisma.QuestionWhereInput = {
        status: QuestionStatus.APPROVED,
        answer: { not: null },
        ...(q.source ? { source: q.source } : {}),
        // exactly one scope: that product, that category, or the GLOBAL FAQ (neither)
        ...(q.productId
          ? { productId: q.productId }
          : q.categoryId
            ? { categoryId: q.categoryId }
            : { productId: null, categoryId: null }),
      };
      const [data, total] = await Promise.all([
        this.prisma.question.findMany({
          where,
          orderBy: [{ answeredAt: 'desc' }, { createdAt: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
          // never the asker's e-mail
          select: {
            id: true,
            question: true,
            answer: true,
            askerName: true,
            source: true,
            answeredAt: true,
            createdAt: true,
          },
        }),
        this.prisma.question.count({ where }),
      ]);
      return {
        data,
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      };
    });
  }

  /**
   * A shopper asks a question. Guests may ask (as they always could); a signed-in customer's account is
   * linked to the question. The result is ALWAYS source=CUSTOMER and status=PENDING: nothing a client
   * sends can make a question public, official or pre-answered.
   */
  async ask(dto: AskQuestionDto, asker?: QuestionAsker | null) {
    // Honeypot: pretend success, store nothing.
    if (dto.website) return { submitted: true };
    // Re-validate after cleaning control / zero-width characters, and refuse names that impersonate the shop.
    const checked = validateAsk({ question: dto.question, name: dto.name });
    if (!checked.ok) throw new BadRequestException(checked.message);
    const target = await this.resolveTarget(dto, true);

    // Same question for the same target within 24 h is a duplicate/spam retry.
    const dup = await this.prisma.question.findFirst({
      where: {
        source: QuestionSource.CUSTOMER,
        productId: target.productId,
        categoryId: target.categoryId,
        question: { equals: checked.question, mode: 'insensitive' },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (!dup) {
      const q = await this.prisma.question.create({
        data: {
          ...target,
          question: checked.question,
          askerName: checked.name,
          askerEmail: dto.email || asker?.email || null,
          askerUserId: asker?.id ?? null,
          source: QuestionSource.CUSTOMER,
          status: QuestionStatus.PENDING,
        },
      });
      await this.notifications.notifyBestEffort({
        type: NOTIFICATION_TYPES.question,
        message: `New ${target.productId ? 'product' : target.categoryId ? 'category' : 'FAQ'} question`,
        relatedType: 'question',
        relatedId: q.id,
        link: '/admin/products/questions',
        permission: 'questions.view',
        dedupeKey: `question:${q.id}`,
      });
    }
    return { submitted: true };
  }

  // ------------------------------------------------------------------- admin

  async listAdmin(q: AdminQuestionsQueryDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const where: Prisma.QuestionWhereInput = {
      ...(q.target === 'product' ? { productId: { not: null } } : {}),
      ...(q.target === 'category' ? { categoryId: { not: null } } : {}),
      ...(q.target === 'global' ? { productId: null, categoryId: null } : {}),
      ...(q.productId ? { productId: q.productId } : {}),
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.source ? { source: q.source } : {}),
      ...(q.unanswered ? { OR: [{ answer: null }, { answer: '' }] } : {}),
      ...(q.search
        ? {
            AND: [
              {
                OR: [
                  { question: { contains: q.search, mode: 'insensitive' } },
                  { answer: { contains: q.search, mode: 'insensitive' } },
                  { askerName: { contains: q.search, mode: 'insensitive' } },
                ],
              },
            ],
          }
        : {}),
    };
    const [data, total, unansweredCount] = await Promise.all([
      this.prisma.question.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          product: { select: { id: true, name: true, slug: true } },
          category: { select: { id: true, name: true, slug: true } },
        },
      }),
      this.prisma.question.count({ where }),
      this.prisma.question.count({
        where: { OR: [{ answer: null }, { answer: '' }] },
      }),
    ]);
    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        unanswered: unansweredCount,
      },
    };
  }

  async create(dto: AdminCreateQuestionDto, adminId?: string) {
    const target = await this.resolveTarget(dto, false);
    const status = dto.status ?? QuestionStatus.APPROVED;
    const created = await this.prisma.question.create({
      data: {
        ...target,
        question: dto.question,
        answer: dto.answer,
        askerName: ADMIN_FAQ_ASKER_NAME,
        source: QuestionSource.ADMIN_FAQ,
        status,
        answeredAt: new Date(),
        answeredById: adminId ?? null,
      },
    });
    await this.redis.delByPattern(CACHE_PATTERN);
    return created;
  }

  async update(id: string, dto: AdminUpdateQuestionDto, adminId?: string) {
    const existing = await this.prisma.question.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Question not found');

    const answer =
      dto.answer !== undefined ? dto.answer.trim() || null : existing.answer;
    let status = dto.status ?? existing.status;
    // Answering a pending question publishes it, unless the admin chose another status.
    if (
      dto.status === undefined &&
      existing.status === QuestionStatus.PENDING &&
      answer
    ) {
      status = QuestionStatus.APPROVED;
    }
    if (status === QuestionStatus.APPROVED && !answer) {
      throw new BadRequestException(
        'Write an answer before approving a question',
      );
    }
    const updated = await this.prisma.question.update({
      where: { id },
      data: {
        ...(dto.question !== undefined ? { question: dto.question } : {}),
        answer,
        status,
        ...(dto.answer !== undefined && answer !== existing.answer
          ? {
              answeredAt: answer ? new Date() : null,
              answeredById: answer ? (adminId ?? null) : null,
            }
          : {}),
      },
    });
    await this.redis.delByPattern(CACHE_PATTERN);
    return updated;
  }

  async remove(id: string) {
    const existing = await this.prisma.question.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('Question not found');
    await this.prisma.question.delete({ where: { id } });
    await this.redis.delByPattern(CACHE_PATTERN);
    return { id };
  }
}

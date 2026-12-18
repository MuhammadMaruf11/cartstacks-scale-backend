import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CreateAttributeCategoryDto } from './dto/create-attribute-categories.dto';
import { UpdateAttributeCategoryDto } from './dto/update-attribute-categories.dto';
import { QueryAttributeCategoriesDto } from './dto/query-attribute-categories.dto';

// Attribute GROUPS (the table keeps its historical name, attribute_categories,
// to avoid a pointless rename): an organizational bucket such as "Apparel",
// "Electronics" or "Physical specs" that attributes live under.
@Injectable()
export class AttributeCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private async assertNameFree(name: string, ignoreId?: string) {
    const clash = await this.prisma.attributeCategory.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        ...(ignoreId ? { NOT: { id: ignoreId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException(
        'An attribute group with this name already exists',
      );
    }
  }

  async create(dto: CreateAttributeCategoryDto) {
    await this.assertNameFree(dto.name);
    try {
      return await this.prisma.attributeCategory.create({ data: dto });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'An attribute group with this name already exists',
        );
      }
      throw err;
    }
  }

  async findAll(query: QueryAttributeCategoriesDto = {}) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const where: Prisma.AttributeCategoryWhereInput = {
      ...(query.search
        ? { name: { contains: query.search, mode: 'insensitive' } }
        : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.attributeCategory.findMany({
        where,
        include: { _count: { select: { attributes: true } } },
        skip,
        take: limit,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.attributeCategory.count({ where }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const record = await this.prisma.attributeCategory.findUnique({
      where: { id },
      include: {
        attributes: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
      },
    });
    if (!record) throw new NotFoundException('Attribute group not found');
    return record;
  }

  async update(id: string, dto: UpdateAttributeCategoryDto) {
    await this.findOne(id);
    if (dto.name) await this.assertNameFree(dto.name, id);
    const updated = await this.prisma.attributeCategory.update({
      where: { id },
      data: dto,
    });
    // Cached product payloads embed the group name — drop them.
    await this.redis.delByPattern('product:*');
    return updated;
  }

  // A group that still holds attributes cannot be deleted: previously this
  // silently orphaned them (onDelete: SetNull). Deactivate the group, or move
  // / delete its attributes first.
  async remove(id: string) {
    await this.findOne(id);
    const count = await this.prisma.attribute.count({
      where: { attributeCategoryId: id },
    });
    if (count > 0) {
      throw new ConflictException(
        `This group still contains ${count} attribute(s). Move or delete them first, or deactivate the group instead.`,
      );
    }
    return this.prisma.attributeCategory.delete({ where: { id } });
  }
}

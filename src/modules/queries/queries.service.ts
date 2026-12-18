import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateQueryDto } from './dto/create-queries.dto';
import { UpdateQueryDto } from './dto/update-queries.dto';

@Injectable()
export class QueriesService {
  constructor(private readonly prisma: PrismaService) {}

  create(dto: CreateQueryDto) {
    return this.prisma.query.create({ data: dto });
  }

  async findAll(params?: { page?: number; limit?: number; isActive?: boolean }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 50;
    const skip = (page - 1) * limit;
    const where = params?.isActive !== undefined ? { isActive: params.isActive } : {};

    const [data, total] = await Promise.all([
      this.prisma.query.findMany({ where, skip, take: limit, orderBy: { sortOrder: 'asc' } }),
      this.prisma.query.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const record = await this.prisma.query.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('FAQ entry not found');
    return record;
  }

  async update(id: string, dto: UpdateQueryDto) {
    await this.findOne(id);
    return this.prisma.query.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.query.delete({ where: { id } });
  }
}

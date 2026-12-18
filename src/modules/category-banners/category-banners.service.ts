import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateCategoryBannerDto } from './dto/create-category-banners.dto';
import { UpdateCategoryBannerDto } from './dto/update-category-banners.dto';

@Injectable()
export class CategoryBannersService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateCategoryBannerDto) {
    const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId } });
    if (!category) throw new BadRequestException('Category not found');
    return this.prisma.categoryBanner.create({ data: dto });
  }

  async findAll(params?: { page?: number; limit?: number; categoryId?: string }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;
    const where = params?.categoryId ? { categoryId: params.categoryId } : {};

    const [data, total] = await Promise.all([
      this.prisma.categoryBanner.findMany({
        where,
        include: { category: { select: { id: true, name: true, slug: true } } },
        skip,
        take: limit,
      }),
      this.prisma.categoryBanner.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const record = await this.prisma.categoryBanner.findUnique({
      where: { id },
      include: { category: { select: { id: true, name: true, slug: true } } },
    });
    if (!record) throw new NotFoundException('Category banner not found');
    return record;
  }

  async update(id: string, dto: UpdateCategoryBannerDto) {
    await this.findOne(id);
    if (dto.categoryId) {
      const category = await this.prisma.category.findUnique({ where: { id: dto.categoryId } });
      if (!category) throw new BadRequestException('Category not found');
    }
    return this.prisma.categoryBanner.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.categoryBanner.delete({ where: { id } });
  }
}

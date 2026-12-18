/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateSizeChartDto } from './dto/create-size-charts.dto';
import { UpdateSizeChartDto } from './dto/update-size-charts.dto';
import { CloudinaryService } from '../../common/services/cloudinary.service';

@Injectable()
export class SizeChartsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  async create(dto: CreateSizeChartDto, file?: any) {
    let imageUrl = '';
    if (file) {
      imageUrl = await this.cloudinary.uploadImage(file, 'size-charts');
    }

    return this.prisma.sizeChart.create({
      data: {
        title: dto.title,
        image: imageUrl || null,
        metadata: dto.metadata ? JSON.parse(dto.metadata) : undefined,
        isActive: dto.isActive !== undefined ? dto.isActive : true,
      },
    });
  }

  async findAll(params?: { page?: number; limit?: number; search?: string }) {
    const page = Number(params?.page) || 1;
    const limit = Number(params?.limit) || 10;
    const skip = (page - 1) * limit;

    const where = params?.search
      ? { title: { contains: params.search, mode: 'insensitive' as const } }
      : {};

    const [data, total] = await Promise.all([
      this.prisma.sizeChart.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.sizeChart.count({ where }),
    ]);

    // ক্যাটাগরি এবং কালারের মতো স্ট্যান্ডার্ড ফরম্যাটে রিটার্ন করা হলো
    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string) {
    const record = await this.prisma.sizeChart.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('Size chart not found');
    return { data: record };
  }

  async update(id: string, dto: UpdateSizeChartDto, file?: any) {
    await this.findOne(id);
    let imageUrl;

    if (file) {
      imageUrl = await this.cloudinary.uploadImage(file, 'size-charts');
    }

    return this.prisma.sizeChart.update({
      where: { id },
      data: {
        ...dto,
        ...(imageUrl && { image: imageUrl }),
        ...(dto.metadata && { metadata: JSON.parse(dto.metadata) }),
      },
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.sizeChart.delete({ where: { id } });
  }
}

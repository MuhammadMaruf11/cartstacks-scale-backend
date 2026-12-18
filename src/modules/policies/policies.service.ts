import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreatePolicyDto } from './dto/create-policies.dto';
import { UpdatePolicyDto } from './dto/update-policies.dto';
import { sanitizeDescriptionHtml } from '../../common/utils/description-sanitizer.util';

// P6: policy pages (terms, privacy, refund, booking) are rendered with
// dangerouslySetInnerHTML on the public site but the content was stored
// exactly as submitted (stored XSS). Same allow-list as product descriptions.
const clean = (html: string | undefined) => sanitizeDescriptionHtml(html) ?? '';

@Injectable()
export class PoliciesService {
  constructor(private readonly prisma: PrismaService) {}

  create(dto: CreatePolicyDto) {
    return this.prisma.policy.upsert({
      where: { type: dto.type },
      update: { content: clean(dto.content) },
      create: { ...dto, content: clean(dto.content) },
    });
  }

  async findAll() {
    const data = await this.prisma.policy.findMany({ orderBy: { type: 'asc' } });
    return { data, meta: { total: data.length } };
  }

  async findOne(id: string) {
    const record = await this.prisma.policy.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('Policy not found');
    return record;
  }

  async findByType(type: string) {
    const record = await this.prisma.policy.findUnique({ where: { type } });
    if (!record) throw new NotFoundException(`Policy '${type}' not found`);
    return record;
  }

  async update(id: string, dto: UpdatePolicyDto) {
    await this.findOne(id);
    return this.prisma.policy.update({
      where: { id },
      data: dto.content === undefined ? dto : { ...dto, content: clean(dto.content) },
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.policy.delete({ where: { id } });
  }
}

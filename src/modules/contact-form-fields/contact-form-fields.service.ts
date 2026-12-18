import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateContactFormFieldDto } from './dto/create-contact-form-fields.dto';
import { UpdateContactFormFieldDto } from './dto/update-contact-form-fields.dto';

@Injectable()
export class ContactFormFieldsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateContactFormFieldDto) {
    const existing = await this.prisma.contactFormField.findUnique({ where: { fieldKey: dto.fieldKey } });
    if (existing) throw new ConflictException('Field key already exists');
    return this.prisma.contactFormField.create({ data: dto });
  }

  async findAll() {
    const data = await this.prisma.contactFormField.findMany({ orderBy: { sortOrder: 'asc' } });
    return { data, meta: { total: data.length } };
  }

  async findOne(id: string) {
    const record = await this.prisma.contactFormField.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('Contact form field not found');
    return record;
  }

  async update(id: string, dto: UpdateContactFormFieldDto) {
    await this.findOne(id);
    return this.prisma.contactFormField.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.contactFormField.delete({ where: { id } });
  }
}

import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreatePopupModalDto } from './dto/create-popup-modal.dto';
import { UpdatePopupModalDto } from './dto/update-popup-modal.dto';

@Injectable()
export class PopupModalService {
  constructor(private readonly prisma: PrismaService) {}

  // POPUP VALIDATION FIX (see latest audit, item 2): `endsAt` was only
  // checked to be a valid date *string* (class-validator's @IsDateString),
  // never that it made sense — nothing stopped saving an endsAt already in
  // the past, or an endsAt before startsAt, via a direct API request
  // (PopupModalService.findActive() already correctly hides an expired
  // popup from the storefront regardless, but that's a read-side guard,
  // not something that should let obviously-wrong data get saved in the
  // first place). Needs the *effective* startsAt/endsAt — for an update
  // that only changes one of the two, the other must be read from the
  // existing record before comparing them.
  private validateDateWindow(startsAt?: Date | null, endsAt?: Date | null) {
    if (endsAt) {
      if (Number.isNaN(endsAt.getTime())) {
        throw new BadRequestException('endsAt is not a valid date');
      }
      if (endsAt.getTime() <= Date.now()) {
        throw new BadRequestException('endsAt must be in the future');
      }
      if (startsAt && !Number.isNaN(startsAt.getTime()) && endsAt.getTime() <= startsAt.getTime()) {
        throw new BadRequestException('endsAt must be after startsAt');
      }
    }
  }

  create(dto: CreatePopupModalDto) {
    this.validateDateWindow(
      dto.startsAt ? new Date(dto.startsAt) : null,
      dto.endsAt ? new Date(dto.endsAt) : null,
    );
    return this.prisma.popupModal.create({ data: dto });
  }

  async findAll(params?: { page?: number; limit?: number }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.popupModal.findMany({ skip, take: limit, orderBy: { id: 'desc' } }),
      this.prisma.popupModal.count(),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  // Returns the currently active popup (within its date window), if any — used by the storefront.
  async findActive() {
    const now = new Date();
    return this.prisma.popupModal.findFirst({
      where: {
        isActive: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
        ],
      },
    });
  }

  async findOne(id: string) {
    const record = await this.prisma.popupModal.findUnique({ where: { id } });
    if (!record) throw new NotFoundException('Popup modal not found');
    return record;
  }

  async update(id: string, dto: UpdatePopupModalDto) {
    const existing = await this.findOne(id);
    // Effective window after this update = whichever of startsAt/endsAt the
    // dto actually changes, falling back to what's already saved for the
    // one it doesn't touch — see validateDateWindow's comment above.
    const effectiveStartsAt =
      dto.startsAt !== undefined
        ? dto.startsAt
          ? new Date(dto.startsAt)
          : null
        : existing.startsAt;
    const effectiveEndsAt =
      dto.endsAt !== undefined
        ? dto.endsAt
          ? new Date(dto.endsAt)
          : null
        : existing.endsAt;
    this.validateDateWindow(effectiveStartsAt, effectiveEndsAt);
    return this.prisma.popupModal.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.popupModal.delete({ where: { id } });
  }
}

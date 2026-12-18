import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttributeInputType, AttributeUsage, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  CreateAttributeDto,
  AttributeOptionInputDto,
} from './dto/create-attributes.dto';
import { UpdateAttributeDto } from './dto/update-attributes.dto';
import {
  CatalogAttributesDto,
  QueryAttributesDto,
} from './dto/query-attributes.dto';
import {
  assertUsageAllowed,
  isOptionType,
  normalizeHex,
  normalizeKey,
  sanitizeConfig,
  slugify,
  validateDefaultValue,
} from './attribute-engine.util';

const OPTION_ORDER = {
  orderBy: [{ sortOrder: 'asc' as const }, { label: 'asc' as const }],
};

const ATTRIBUTE_INCLUDE = {
  attributeCategory: { select: { id: true, name: true, isActive: true } },
  options: OPTION_ORDER,
  _count: { select: { productLinks: true, options: true } },
} satisfies Prisma.AttributeInclude;

interface CleanOption {
  id?: string;
  label: string;
  colorHex: string | null;
  imageUrl: string | null;
  sortOrder: number;
  isActive: boolean;
}

@Injectable()
export class AttributesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // Cached product payloads embed attribute/option labels, colors and
  // activity flags — drop them whenever a definition changes so renames and
  // deactivations show up immediately instead of after the cache TTL.
  private async invalidateProductCaches() {
    await this.redis.delByPattern('product:*');
  }

  // -------------------------------------------------------------------------
  // Create
  // -------------------------------------------------------------------------
  async create(dto: CreateAttributeDto) {
    const inputType = dto.inputType;
    const usage = dto.usage ?? AttributeUsage.SPECIFICATION;
    assertUsageAllowed(inputType, usage);

    if (dto.attributeCategoryId) {
      await this.assertGroupExists(dto.attributeCategoryId);
    }
    await this.assertNameFree(dto.name, dto.attributeCategoryId ?? null);

    const config = sanitizeConfig(inputType, dto.config);
    const options = this.cleanOptions(inputType, dto.options);
    this.assertOptionsPresent(inputType, options);

    const defaultValue = this.resolveDefault(
      { inputType, name: dto.name, config },
      dto.defaultValue,
      options,
    );

    const code = dto.code
      ? await this.assertCodeFree(dto.code)
      : await this.generateCode(dto.name);

    try {
      const createdId = await this.prisma.$transaction(async (tx) => {
        const attribute = await tx.attribute.create({
          data: {
            name: dto.name,
            code,
            inputType,
            usage,
            isRequired:
              inputType === AttributeInputType.CHECKBOX
                ? false
                : !!dto.isRequired,
            placeholder: dto.placeholder?.trim() || null,
            helpText: dto.helpText?.trim() || null,
            defaultValue: this.toJson(defaultValue),
            config: config as Prisma.InputJsonValue,
            isActive: dto.isActive ?? true,
            sortOrder: dto.sortOrder ?? 0,
            attributeCategoryId: dto.attributeCategoryId || null,
          },
        });
        if (options.length > 0) {
          await tx.attributeOption.createMany({
            data: this.withUniqueValues(options, []).map((o) => ({
              attributeId: attribute.id,
              label: o.label,
              value: o.value,
              colorHex: o.colorHex,
              imageUrl: o.imageUrl,
              sortOrder: o.sortOrder,
              isActive: o.isActive,
            })),
          });
        }
        return attribute.id;
      });
      return await this.findOne(createdId);
    } catch (err) {
      this.rethrowUnique(err);
    }
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------
  async findAll(query: QueryAttributesDto = {}) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: Prisma.AttributeWhereInput = {
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { code: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(query.attributeCategoryId
        ? { attributeCategoryId: query.attributeCategoryId }
        : {}),
      ...(query.usage ? { usage: query.usage } : {}),
      ...(query.inputType ? { inputType: query.inputType } : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.attribute.findMany({
        where,
        include: ATTRIBUTE_INCLUDE,
        skip,
        take: limit,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.attribute.count({ where }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Everything the product form's attribute picker needs in ONE request: all
   * active attributes (plus any inactive ones the product already uses) with
   * their options and group. Bounded — a catalog beyond 500 attributes should
   * be searched, not listed.
   */
  async catalog(query: CatalogAttributesDto = {}) {
    const includeIds = (query.includeIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const data = await this.prisma.attribute.findMany({
      where: {
        AND: [
          includeIds.length > 0
            ? { OR: [{ isActive: true }, { id: { in: includeIds } }] }
            : { isActive: true },
          query.search
            ? {
                OR: [
                  { name: { contains: query.search, mode: 'insensitive' } },
                  { code: { contains: query.search, mode: 'insensitive' } },
                ],
              }
            : {},
        ],
      },
      include: {
        attributeCategory: { select: { id: true, name: true, isActive: true } },
        options: OPTION_ORDER,
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      take: 500,
    });
    return { data };
  }

  async findOne(id: string) {
    const record = await this.prisma.attribute.findUnique({
      where: { id },
      include: ATTRIBUTE_INCLUDE,
    });
    if (!record) throw new NotFoundException('Attribute not found');
    return record;
  }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------
  async update(id: string, dto: UpdateAttributeDto) {
    const existing = await this.prisma.attribute.findUnique({
      where: { id },
      include: { options: true, _count: { select: { productLinks: true } } },
    });
    if (!existing) throw new NotFoundException('Attribute not found');

    const usedBy = existing._count.productLinks;
    const inputType = dto.inputType ?? existing.inputType;
    const usage = dto.usage ?? existing.usage;

    if (usedBy > 0 && inputType !== existing.inputType) {
      throw new ConflictException(
        `This attribute is used by ${usedBy} product(s), so its input type cannot be changed. Create a new attribute instead.`,
      );
    }
    if (usedBy > 0 && usage !== existing.usage) {
      throw new ConflictException(
        `This attribute is used by ${usedBy} product(s), so it cannot switch between variation and specification. Create a new attribute instead.`,
      );
    }
    if (dto.code !== undefined && dto.code !== existing.code) {
      if (usedBy > 0) {
        throw new ConflictException(
          'The code of an attribute that is in use cannot be changed.',
        );
      }
      await this.assertCodeFree(dto.code, id);
    }

    assertUsageAllowed(inputType, usage);

    const nextGroupId =
      dto.attributeCategoryId !== undefined
        ? dto.attributeCategoryId || null
        : existing.attributeCategoryId;
    if (dto.attributeCategoryId) {
      await this.assertGroupExists(dto.attributeCategoryId);
    }

    const nextName = dto.name ?? existing.name;
    if (dto.name !== undefined || dto.attributeCategoryId !== undefined) {
      await this.assertNameFree(nextName, nextGroupId, id);
    }

    const config = sanitizeConfig(
      inputType,
      dto.config !== undefined ? dto.config : existing.config,
    );

    // `options` undefined => untouched; array => the full desired list.
    const syncOptions = dto.options !== undefined;
    const desiredOptions: CleanOption[] = syncOptions
      ? this.cleanOptions(inputType, dto.options)
      : existing.options.map((o) => ({
          id: o.id,
          label: o.label,
          colorHex: o.colorHex,
          imageUrl: o.imageUrl,
          sortOrder: o.sortOrder,
          isActive: o.isActive,
        }));
    if (syncOptions) this.assertOptionsPresent(inputType, desiredOptions);

    const defaultProvided = dto.defaultValue !== undefined;
    const defaultValue = defaultProvided
      ? this.resolveDefault(
          { inputType, name: nextName, config },
          dto.defaultValue,
          desiredOptions,
          existing.options,
        )
      : undefined;

    try {
      await this.prisma.$transaction(async (tx) => {
        if (syncOptions) {
          await this.syncOptions(tx, id, existing.options, desiredOptions);
        }
        await tx.attribute.update({
          where: { id },
          data: {
            ...(dto.name !== undefined && { name: dto.name }),
            ...(dto.code !== undefined && { code: dto.code }),
            ...(dto.inputType !== undefined && { inputType }),
            ...(dto.usage !== undefined && { usage }),
            isRequired:
              inputType === AttributeInputType.CHECKBOX
                ? false
                : dto.isRequired !== undefined
                  ? dto.isRequired
                  : existing.isRequired,
            ...(dto.placeholder !== undefined && {
              placeholder: dto.placeholder?.trim() || null,
            }),
            ...(dto.helpText !== undefined && {
              helpText: dto.helpText?.trim() || null,
            }),
            ...(defaultProvided && { defaultValue: this.toJson(defaultValue) }),
            config: config as Prisma.InputJsonValue,
            ...(dto.isActive !== undefined && { isActive: dto.isActive }),
            ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
            ...(dto.attributeCategoryId !== undefined && {
              attributeCategoryId: dto.attributeCategoryId || null,
            }),
          },
        });
      });
      await this.invalidateProductCaches();
      return await this.findOne(id);
    } catch (err) {
      this.rethrowUnique(err);
    }
  }

  // -------------------------------------------------------------------------
  // Delete
  // -------------------------------------------------------------------------
  async remove(id: string) {
    const existing = await this.prisma.attribute.findUnique({
      where: { id },
      select: { id: true, name: true },
    });
    if (!existing) throw new NotFoundException('Attribute not found');

    const [links, specValues, variationValues] = await Promise.all([
      this.prisma.productAttribute.count({ where: { attributeId: id } }),
      this.prisma.productAttributeValue.count({ where: { attributeId: id } }),
      this.prisma.productVariationAttributeValue.count({
        where: { attributeId: id },
      }),
    ]);
    if (links + specValues + variationValues > 0) {
      throw new ConflictException(
        `"${existing.name}" is used by ${links} product(s) and cannot be deleted. Deactivate it instead — existing products keep working and it stops appearing for new products.`,
      );
    }
    await this.prisma.attribute.delete({ where: { id } });
    return { id, deleted: true };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private toJson(v: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    return v === null || v === undefined
      ? Prisma.JsonNull
      : (v as Prisma.InputJsonValue);
  }

  private async assertGroupExists(id: string) {
    const g = await this.prisma.attributeCategory.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!g) throw new BadRequestException('Attribute group not found');
  }

  private async assertNameFree(
    name: string,
    groupId: string | null,
    ignoreId?: string,
  ) {
    const clash = await this.prisma.attribute.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        attributeCategoryId: groupId,
        ...(ignoreId ? { NOT: { id: ignoreId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException(
        `An attribute named "${name}" already exists in this group.`,
      );
    }
  }

  private async assertCodeFree(code: string, ignoreId?: string) {
    const clash = await this.prisma.attribute.findFirst({
      where: { code, ...(ignoreId ? { NOT: { id: ignoreId } } : {}) },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException(
        `The code "${code}" is already used by another attribute.`,
      );
    }
    return code;
  }

  private async generateCode(name: string): Promise<string> {
    const base = slugify(name) || 'attribute';
    const taken = await this.prisma.attribute.findMany({
      where: { code: { startsWith: base } },
      select: { code: true },
    });
    const set = new Set(taken.map((t) => t.code));
    if (!set.has(base)) return base;
    for (let i = 2; i < 1000; i++) {
      if (!set.has(`${base}-${i}`)) return `${base}-${i}`;
    }
    return `${base}-${Date.now()}`;
  }

  private cleanOptions(
    inputType: AttributeInputType,
    raw?: AttributeOptionInputDto[],
  ): CleanOption[] {
    const list = raw ?? [];
    if (!isOptionType(inputType)) {
      if (list.length > 0) {
        throw new BadRequestException(
          'This input type does not use an option list.',
        );
      }
      return [];
    }
    const seen = new Set<string>();
    return list.map((o, index) => {
      const label = (o.label ?? '').trim();
      if (!label) {
        throw new BadRequestException(`Option ${index + 1}: label is required.`);
      }
      const labelKey = normalizeKey(label);
      if (seen.has(labelKey)) {
        throw new BadRequestException(
          `Duplicate option "${label}". Each option must be unique.`,
        );
      }
      seen.add(labelKey);

      let colorHex: string | null = null;
      let imageUrl: string | null = null;
      if (inputType === AttributeInputType.COLOR) {
        colorHex = normalizeHex(o.colorHex);
        if (!colorHex) {
          throw new BadRequestException(`Option "${label}": pick a color.`);
        }
      } else if (inputType === AttributeInputType.SWATCH) {
        imageUrl = o.imageUrl?.trim() || null;
        colorHex = normalizeHex(o.colorHex);
        if (!imageUrl) {
          throw new BadRequestException(
            `Option "${label}": an image is required for swatch options.`,
          );
        }
        if (!/^(https?:\/\/|\/)/i.test(imageUrl)) {
          throw new BadRequestException(
            `Option "${label}": image must be an uploaded image URL.`,
          );
        }
      }
      return {
        id: o.id,
        label,
        colorHex,
        imageUrl,
        sortOrder: index,
        isActive: o.isActive ?? true,
      };
    });
  }

  private assertOptionsPresent(
    inputType: AttributeInputType,
    options: CleanOption[],
  ) {
    if (isOptionType(inputType) && options.length === 0) {
      throw new BadRequestException(
        'Add at least one option for this input type.',
      );
    }
  }

  /** Assigns a stable, unique `value` key to each NEW option. */
  private withUniqueValues(
    options: CleanOption[],
    takenValues: string[],
  ): (CleanOption & { value: string })[] {
    const taken = new Set(takenValues);
    return options.map((o) => {
      const base = slugify(o.label) || 'option';
      let value = base;
      let i = 2;
      while (taken.has(value)) value = `${base}-${i++}`;
      taken.add(value);
      return { ...o, value };
    });
  }

  /**
   * Validates a default value. Option-based defaults reference option VALUE
   * keys (the stable slug) — new options get theirs from their label, so the
   * label's slug is accepted too.
   */
  private resolveDefault(
    def: { inputType: AttributeInputType; name: string; config: unknown },
    raw: unknown,
    options: { label: string }[],
    existingOptions: { value: string }[] = [],
  ): unknown {
    if (raw === undefined || raw === null || raw === '') return null;
    if (isOptionType(def.inputType)) {
      const arr = Array.isArray(raw) ? raw.map(String) : [String(raw)];
      if (arr.length === 0) return null;
      if (def.inputType !== AttributeInputType.MULTI_SELECT && arr.length > 1) {
        throw new BadRequestException(
          `${def.name}: only one default option is allowed.`,
        );
      }
      const valid = new Set<string>(existingOptions.map((o) => o.value));
      for (const o of options) valid.add(slugify(o.label) || 'option');
      for (const v of arr) {
        if (!valid.has(v)) {
          throw new BadRequestException(
            `${def.name}: default "${v}" is not one of the options.`,
          );
        }
      }
      return def.inputType === AttributeInputType.MULTI_SELECT ? arr : arr[0];
    }
    return validateDefaultValue(
      { id: '', name: def.name, inputType: def.inputType, config: def.config },
      raw,
    );
  }

  private async syncOptions(
    tx: Prisma.TransactionClient,
    attributeId: string,
    existing: { id: string; value: string; label: string }[],
    desired: CleanOption[],
  ) {
    const existingById = new Map(existing.map((o) => [o.id, o]));
    for (const d of desired) {
      if (d.id && !existingById.has(d.id)) {
        throw new BadRequestException(
          `Option "${d.label}" does not belong to this attribute.`,
        );
      }
    }
    const keepIds = new Set(
      desired.filter((d) => d.id).map((d) => d.id as string),
    );
    const removed = existing.filter((o) => !keepIds.has(o.id));

    if (removed.length > 0) {
      const used: string[] = [];
      for (const o of removed) {
        const [a, b] = await Promise.all([
          tx.productAttributeValue.count({ where: { optionId: o.id } }),
          tx.productVariationAttributeValue.count({ where: { optionId: o.id } }),
        ]);
        if (a + b > 0) used.push(o.label);
      }
      if (used.length > 0) {
        throw new ConflictException(
          `Cannot remove option(s) already used by products: ${used.join(', ')}. Mark them inactive instead.`,
        );
      }
      await tx.attributeOption.deleteMany({
        where: { id: { in: removed.map((o) => o.id) } },
      });
    }

    for (const d of desired.filter((x) => x.id)) {
      await tx.attributeOption.update({
        where: { id: d.id as string },
        data: {
          label: d.label,
          colorHex: d.colorHex,
          imageUrl: d.imageUrl,
          sortOrder: d.sortOrder,
          isActive: d.isActive,
        },
      });
    }

    const fresh = desired.filter((x) => !x.id);
    if (fresh.length > 0) {
      const takenValues = existing
        .filter((o) => keepIds.has(o.id))
        .map((o) => o.value);
      await tx.attributeOption.createMany({
        data: this.withUniqueValues(fresh, takenValues).map((o) => ({
          attributeId,
          label: o.label,
          value: o.value,
          colorHex: o.colorHex,
          imageUrl: o.imageUrl,
          sortOrder: o.sortOrder,
          isActive: o.isActive,
        })),
      });
    }
  }

  private rethrowUnique(err: unknown): never {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      throw new ConflictException(
        'An attribute or option with the same code/name already exists.',
      );
    }
    throw err;
  }
}

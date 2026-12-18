/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { BadRequestException, Injectable } from '@nestjs/common';
import { AttributeUsage, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AttributeConfig,
  buildCombinationKey,
  buildVariantLabel,
  formatSpecValue,
  isEmptySpecValue,
  isOptionType,
  normalizeFreeVariationValue,
  normalizeSpecScalarValue,
  SINGLE_OPTION_TYPES,
} from '../attributes/attribute-engine.util';

// Shared Prisma include fragments (admin read path).
export const OPTION_ORDER = {
  orderBy: [{ sortOrder: 'asc' as const }, { label: 'asc' as const }],
};

export const PRODUCT_ATTRIBUTE_INCLUDE = {
  attributes: {
    orderBy: [{ sortOrder: 'asc' as const }],
    include: {
      attribute: {
        include: {
          options: OPTION_ORDER,
          attributeCategory: { select: { id: true, name: true } },
        },
      },
    },
  },
  attributeValues: { include: { option: true } },
} satisfies Prisma.ProductInclude;

export const VARIATION_ATTRIBUTE_VALUES_INCLUDE = {
  attributeValues: {
    include: {
      option: {
        select: { id: true, label: true, value: true, colorHex: true, imageUrl: true, isActive: true },
      },
      attribute: {
        select: { id: true, name: true, code: true, inputType: true, sortOrder: true },
      },
    },
  },
} satisfies Prisma.ProductVariationInclude;

export interface ProductAttributeInput {
  attributeId: string;
  sortOrder?: number;
  optionIds?: string[];
  value?: unknown;
}

export interface VariationAttributeValueInput {
  attributeId: string;
  optionId?: string;
  value?: unknown;
}

export interface PlannedVariationValue {
  attributeId: string;
  optionId: string | null;
  customValue: string | null;
  valueKey: string;
}

export interface AttributePlan {
  /** false => the request did not carry attribute data; nothing is touched. */
  engaged: boolean;
  variationAttributeIds: string[];
  productAttributes: { attributeId: string; sortOrder: number }[];
  specValues: {
    attributeId: string;
    optionId: string | null;
    value: Prisma.InputJsonValue | null;
    valueKey: string;
  }[];
  /** Parallel to the submitted variations array. */
  variations: {
    combinationKey: string | null;
    values: PlannedVariationValue[];
  }[];
}

const NOT_ENGAGED: AttributePlan = {
  engaged: false,
  variationAttributeIds: [],
  productAttributes: [],
  specValues: [],
  variations: [],
};

@Injectable()
export class ProductAttributesService {
  constructor(private readonly prisma: PrismaService) {}

  // =========================================================================
  // PLAN — validate everything BEFORE any write
  // =========================================================================
  async plan(args: {
    productId: string | null;
    attributes: ProductAttributeInput[] | undefined;
    variations: any[];
  }): Promise<AttributePlan> {
    const { productId, attributes } = args;
    const variations = Array.isArray(args.variations) ? args.variations : [];

    if (attributes === undefined) {
      // The request carries no attribute data (e.g. a programmatic caller such
      // as the legacy bulk upload). Variations must not try to set values.
      if (variations.some((v) => Array.isArray(v?.attributeValues) && v.attributeValues.length > 0)) {
        throw new BadRequestException(
          'Variation attribute values were sent without the product "attributes" list.',
        );
      }
      if (productId && variations.length > 0) {
        const withVariationAttrs = await this.prisma.productAttribute.count({
          where: { productId, attribute: { usage: AttributeUsage.VARIATION } },
        });
        if (withVariationAttrs > 0) {
          throw new BadRequestException(
            'This product uses variation attributes. Submit the "attributes" list together with its variations.',
          );
        }
      }
      return NOT_ENGAGED;
    }

    // ---- 1. resolve the selected attribute definitions --------------------
    const seen = new Set<string>();
    for (const a of attributes) {
      if (seen.has(a.attributeId)) {
        throw new BadRequestException('The same attribute was added to the product twice.');
      }
      seen.add(a.attributeId);
    }
    const ids = [...seen];
    const defs = ids.length
      ? await this.prisma.attribute.findMany({
          where: { id: { in: ids } },
          include: { options: true },
        })
      : [];
    const defById = new Map(defs.map((d) => [d.id, d]));
    for (const id of ids) {
      if (!defById.has(id)) throw new BadRequestException('One of the selected attributes no longer exists.');
    }

    // What this product already uses (so deactivated attributes/options it
    // already holds are never rejected or dropped).
    const usage = productId
      ? await this.loadExistingUsage(productId)
      : { attached: new Set<string>(), optionIds: new Set<string>() };
    const alreadyAttached = usage.attached;
    const alreadyUsedOptionIds = usage.optionIds;

    for (const d of defs) {
      if (!d.isActive && !alreadyAttached.has(d.id)) {
        throw new BadRequestException(
          `"${d.name}" is inactive and cannot be added to a product. Reactivate it first.`,
        );
      }
    }

    const variationDefs = attributes
      .map((a) => defById.get(a.attributeId)!)
      .filter((d) => d.usage === AttributeUsage.VARIATION);
    const specInputs = attributes.filter(
      (a) => defById.get(a.attributeId)!.usage === AttributeUsage.SPECIFICATION,
    );

    // ---- 2. specification values -----------------------------------------
    const specValues: AttributePlan['specValues'] = [];
    for (const input of specInputs) {
      const def = defById.get(input.attributeId)!;
      const cfg = (def.config ?? {}) as unknown as AttributeConfig;

      if (isOptionType(def.inputType)) {
        const optionIds = Array.from(new Set(input.optionIds ?? []));
        if (optionIds.length === 0) {
          if (def.isRequired) throw new BadRequestException(`"${def.name}" is required.`);
          continue;
        }
        if (SINGLE_OPTION_TYPES.includes(def.inputType) && optionIds.length > 1) {
          throw new BadRequestException(`"${def.name}" accepts only one value.`);
        }
        if (cfg.minSelections !== undefined && optionIds.length < cfg.minSelections) {
          throw new BadRequestException(`"${def.name}": choose at least ${cfg.minSelections}.`);
        }
        if (cfg.maxSelections !== undefined && optionIds.length > cfg.maxSelections) {
          throw new BadRequestException(`"${def.name}": choose at most ${cfg.maxSelections}.`);
        }
        for (const optionId of optionIds) {
          const opt = def.options.find((o) => o.id === optionId);
          if (!opt) {
            throw new BadRequestException(`"${def.name}": the selected option is not valid.`);
          }
          if (!opt.isActive && !alreadyUsedOptionIds.has(opt.id)) {
            throw new BadRequestException(`"${def.name}": option "${opt.label}" is inactive.`);
          }
          specValues.push({ attributeId: def.id, optionId, value: null, valueKey: optionId });
        }
      } else {
        if (isEmptySpecValue(input.value)) {
          if (def.isRequired && def.inputType !== 'CHECKBOX') {
            throw new BadRequestException(`"${def.name}" is required.`);
          }
          if (def.inputType !== 'CHECKBOX') continue;
          // an untouched checkbox is stored as an explicit "No"
          specValues.push({ attributeId: def.id, optionId: null, value: false, valueKey: '_' });
          continue;
        }
        const normalized = normalizeSpecScalarValue(def, input.value);
        specValues.push({
          attributeId: def.id,
          optionId: null,
          value: normalized as Prisma.InputJsonValue,
          valueKey: '_',
        });
      }
    }

    // ---- 3. variations ----------------------------------------------------
    const variationAttributeIds = variationDefs.map((d) => d.id);
    const variationPlans: AttributePlan['variations'] = [];

    if (variationDefs.length === 0) {
      if (variations.some((v) => Array.isArray(v?.attributeValues) && v.attributeValues.length > 0)) {
        throw new BadRequestException(
          'Variations carry attribute values but no variation attribute is selected for this product.',
        );
      }
      if (variations.length > 1) {
        throw new BadRequestException(
          'Without a variation attribute a product can only have one variation. Select a variation attribute to create several.',
        );
      }
      variations.forEach(() => variationPlans.push({ combinationKey: null, values: [] }));
    } else {
      const firstIndexByKey = new Map<string, number>();
      variations.forEach((v, index) => {
        const label = `Variation #${index + 1}`;
        const submitted: VariationAttributeValueInput[] = Array.isArray(v?.attributeValues)
          ? v.attributeValues
          : [];

        const bySubmitted = new Map<string, VariationAttributeValueInput>();
        for (const s of submitted) {
          if (bySubmitted.has(s.attributeId)) {
            throw new BadRequestException(`${label}: the same attribute is set twice.`);
          }
          if (!variationAttributeIds.includes(s.attributeId)) {
            throw new BadRequestException(
              `${label}: it carries a value for an attribute that is not a variation attribute of this product.`,
            );
          }
          bySubmitted.set(s.attributeId, s);
        }

        const values: PlannedVariationValue[] = [];
        for (const def of variationDefs) {
          const s = bySubmitted.get(def.id);
          if (!s) {
            throw new BadRequestException(`${label}: choose a value for "${def.name}".`);
          }
          if (isOptionType(def.inputType)) {
            const opt = def.options.find((o) => o.id === s.optionId);
            if (!opt) {
              throw new BadRequestException(`${label}: "${def.name}" needs a valid option.`);
            }
            if (!opt.isActive && !alreadyUsedOptionIds.has(opt.id)) {
              throw new BadRequestException(`${label}: option "${opt.label}" of "${def.name}" is inactive.`);
            }
            values.push({ attributeId: def.id, optionId: opt.id, customValue: null, valueKey: opt.id });
          } else {
            const n = normalizeFreeVariationValue(def, s.value);
            values.push({
              attributeId: def.id,
              optionId: null,
              customValue: n.customValue,
              valueKey: n.valueKey,
            });
          }
        }

        const combinationKey = buildCombinationKey(values) as string;
        const earlier = firstIndexByKey.get(combinationKey);
        if (earlier !== undefined) {
          const readable = values
            .map((val) => {
              const def = defById.get(val.attributeId)!;
              return val.optionId
                ? def.options.find((o) => o.id === val.optionId)?.label
                : val.customValue;
            })
            .join(' / ');
          throw new BadRequestException(
            `Variations #${earlier + 1} and #${index + 1} have the same combination (${readable}). Each combination can exist only once.`,
          );
        }
        firstIndexByKey.set(combinationKey, index);
        variationPlans.push({ combinationKey, values });
      });
    }

    return {
      engaged: true,
      variationAttributeIds,
      productAttributes: attributes.map((a, i) => ({
        attributeId: a.attributeId,
        sortOrder: a.sortOrder ?? i,
      })),
      specValues,
      variations: variationPlans,
    };
  }

  /** Attributes/options this product already holds (inactive ones stay valid). */
  private async loadExistingUsage(productId: string) {
    const [links, specOptions, variationOptions] = await Promise.all([
      this.prisma.productAttribute.findMany({
        where: { productId },
        select: { attributeId: true },
      }),
      this.prisma.productAttributeValue.findMany({
        where: { productId, optionId: { not: null } },
        select: { optionId: true },
      }),
      this.prisma.productVariationAttributeValue.findMany({
        where: { variation: { productId }, optionId: { not: null } },
        select: { optionId: true },
      }),
    ]);
    return {
      attached: new Set(links.map((l) => l.attributeId)),
      optionIds: new Set<string>([
        ...specOptions.map((r) => r.optionId as string),
        ...variationOptions.map((r) => r.optionId as string),
      ]),
    };
  }

  // =========================================================================
  // APPLY — inside the caller's transaction
  // =========================================================================

  /** Writes the product's attribute selection + specification values. */
  async applyProductLevel(
    tx: Prisma.TransactionClient,
    productId: string,
    plan: AttributePlan,
  ) {
    if (!plan.engaged) return;
    const keepIds = plan.productAttributes.map((p) => p.attributeId);

    // Detaching an attribute only removes this product's link — the global
    // attribute definition is never touched.
    await tx.productAttribute.deleteMany({
      where: { productId, attributeId: { notIn: keepIds } },
    });
    await tx.productAttributeValue.deleteMany({ where: { productId } });

    for (const pa of plan.productAttributes) {
      await tx.productAttribute.upsert({
        where: { productId_attributeId: { productId, attributeId: pa.attributeId } },
        update: { sortOrder: pa.sortOrder },
        create: { productId, attributeId: pa.attributeId, sortOrder: pa.sortOrder },
      });
    }
    if (plan.specValues.length > 0) {
      await tx.productAttributeValue.createMany({
        data: plan.specValues.map((v) => ({
          productId,
          attributeId: v.attributeId,
          optionId: v.optionId,
          value: v.value === null ? Prisma.JsonNull : v.value,
          valueKey: v.valueKey,
        })),
      });
    }
  }

  /** Replaces one variation's attribute values (combinationKey is set by the caller). */
  async applyVariationValues(
    tx: Prisma.TransactionClient,
    variationId: string,
    values: PlannedVariationValue[],
  ) {
    await tx.productVariationAttributeValue.deleteMany({ where: { variationId } });
    if (values.length > 0) {
      await tx.productVariationAttributeValue.createMany({
        data: values.map((v) => ({
          variationId,
          attributeId: v.attributeId,
          optionId: v.optionId,
          customValue: v.customValue,
          valueKey: v.valueKey,
        })),
      });
    }
  }

  // =========================================================================
  // SHAPE — read payloads
  // =========================================================================

  /** Admin product detail: selected attributes (with definition + current values). */
  shapeAdminProduct<P extends Record<string, any>>(product: P): P {
    const links: any[] = product.attributes ?? [];
    const values: any[] = product.attributeValues ?? [];
    const { attributeValues: _drop, ...rest } = product;
    return {
      ...rest,
      attributes: links.map((pa) => {
        const vals = values.filter((v) => v.attributeId === pa.attributeId);
        return {
          id: pa.id,
          attributeId: pa.attributeId,
          sortOrder: pa.sortOrder,
          attribute: pa.attribute,
          optionIds: vals.filter((v) => v.optionId).map((v) => v.optionId),
          value: vals.find((v) => !v.optionId)?.value ?? null,
        };
      }),
    } as unknown as P;
  }

  /**
   * Storefront product detail: variation attribute values are already inline
   * on each variation; specification attributes become a flat, display-ready
   * list. Internal ids/config are not exposed beyond what rendering needs.
   */
  shapePublicProduct<P extends Record<string, any>>(product: P): P {
    const links: any[] = product.attributes ?? [];
    const values: any[] = product.attributeValues ?? [];
    const { attributeValues: _drop, attributes: _drop2, ...rest } = product;

    const specifications = links
      .filter((pa) => pa.attribute?.usage === AttributeUsage.SPECIFICATION)
      .map((pa) => {
        const def = pa.attribute;
        const vals = values.filter((v) => v.attributeId === pa.attributeId);
        let text = '';
        if (isOptionType(def.inputType)) {
          text = vals
            .filter((v) => v.option)
            .map((v) => v.option.label)
            .join(', ');
        } else {
          text = formatSpecValue(def, vals.find((v) => !v.optionId)?.value);
        }
        return {
          id: def.id,
          name: def.name,
          inputType: def.inputType,
          value: text,
          // lets the storefront render swatches / links without re-fetching
          colors: isOptionType(def.inputType)
            ? vals.filter((v) => v.option?.colorHex).map((v) => v.option.colorHex)
            : [],
        };
      })
      .filter((s) => s.value !== '');

    return { ...rest, specifications } as unknown as P;
  }

  /** "Red / XL" label for a variation row (admin lists, inventory, alerts). */
  variantLabel(variation: { attributeValues?: any[] | null }): string {
    return buildVariantLabel(variation.attributeValues as any);
  }
}

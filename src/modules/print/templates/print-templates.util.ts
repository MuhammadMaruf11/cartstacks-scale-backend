// PHASE 12CB - the template / paper registry. Pure and dependency free (shared by the API, the PDF renderers and the tests).
//
// A "document type" says WHAT is printed (an invoice, a packing checklist, a courier label); a "template" says HOW it looks.
// They are separate things: a packing checklist is not an invoice and a courier label is not an invoice.
//
//   INVOICE         STANDARD_INVOICE      professional branded sales invoice            A4
//                   MARKETPLACE_SUMMARY   marketplace-style purchase summary            A4 | A5
//   PICKING_LIST    PACKING_CHECKLIST     consolidated checklist with product images    A4 | A5
//   SHIPPING_LABEL  COURIER_LABEL         courier shipping label                        4x6 in | 100x150 mm | A6 | thermal 80 / 58 mm | custom
//
// The documentType names are unchanged on purpose (print history rows, permissions and older clients keep working).

export const PRINT_DOCUMENT_TYPES = ['INVOICE', 'PICKING_LIST', 'SHIPPING_LABEL'] as const;
export type PrintDocumentType = (typeof PRINT_DOCUMENT_TYPES)[number];

export type PaperId = 'A4' | 'A5' | 'LABEL_4X6' | 'LABEL_100X150' | 'A6' | 'THERMAL_80' | 'THERMAL_58' | 'CUSTOM';

const MM = 72 / 25.4;
export const mmToPt = (mm: number) => mm * MM;

export interface PaperSpec {
  id: PaperId;
  label: string;
  /** page size in PDF points, portrait */
  width: number;
  height: number;
}

export const PAPERS: Record<Exclude<PaperId, 'CUSTOM'>, PaperSpec> = {
  A4: { id: 'A4', label: 'A4 (210 x 297 mm)', width: 595.28, height: 841.89 },
  A5: { id: 'A5', label: 'A5 (148 x 210 mm)', width: 419.53, height: 595.28 },
  LABEL_4X6: { id: 'LABEL_4X6', label: '4 x 6 in label', width: 288, height: 432 },
  LABEL_100X150: { id: 'LABEL_100X150', label: '100 x 150 mm label', width: 283.46, height: 425.2 },
  A6: { id: 'A6', label: 'A6 (105 x 148 mm)', width: 297.64, height: 419.53 },
  THERMAL_80: { id: 'THERMAL_80', label: 'Thermal 80 mm roll (80 x 120 mm)', width: 226.77, height: 340.16 },
  THERMAL_58: { id: 'THERMAL_58', label: 'Thermal 58 mm roll (58 x 100 mm)', width: 164.41, height: 283.46 },
};

/** Bounds of a custom label size (mm). Anything outside is rejected, never clamped silently. */
export const CUSTOM_LABEL_LIMITS = { minWidthMm: 40, maxWidthMm: 150, minHeightMm: 50, maxHeightMm: 250 } as const;

export type PrintTemplateId = 'STANDARD_INVOICE' | 'MARKETPLACE_SUMMARY' | 'PACKING_CHECKLIST' | 'COURIER_LABEL';

export interface PrintTemplateDef {
  id: PrintTemplateId;
  documentType: PrintDocumentType;
  label: string;
  description: string;
  papers: PaperId[];
  defaultPaper: PaperId;
  /** true when the renderer may fetch product images (the checklist) */
  usesImages?: boolean;
}

export const PRINT_TEMPLATES: PrintTemplateDef[] = [
  {
    id: 'STANDARD_INVOICE',
    documentType: 'INVOICE',
    label: 'Standard sales invoice',
    description: 'Branded customer invoice (the same document as the invoice download): business identity, customer and delivery details, itemised table, totals, paid / due and amount in words. A4.',
    papers: ['A4'],
    defaultPaper: 'A4',
  },
  {
    id: 'MARKETPLACE_SUMMARY',
    documentType: 'INVOICE',
    label: 'Marketplace purchase summary',
    description: 'Seller-centre style summary: order and invoice ids, deliver-to and bill-to blocks, ordered items with SKUs, paid price, price and item total, then subtotal, shipping, voucher and total.',
    papers: ['A4', 'A5'],
    defaultPaper: 'A4',
  },
  {
    id: 'PACKING_CHECKLIST',
    documentType: 'PICKING_LIST',
    label: 'Packing checklist',
    description: 'One consolidated checklist for every selected order: identical products grouped by SKU and variation, total packing quantity, all order numbers kept for traceability, product images.',
    papers: ['A4', 'A5'],
    defaultPaper: 'A4',
    usesImages: true,
  },
  {
    id: 'COURIER_LABEL',
    documentType: 'SHIPPING_LABEL',
    label: 'Courier shipping label',
    description: 'One label per order: barcode, QR code, tracking, COD amount, weight, recipient, routing area, sender and item quantity. Only stored courier data is printed; nothing is invented.',
    papers: ['LABEL_4X6', 'LABEL_100X150', 'A6', 'THERMAL_80', 'THERMAL_58', 'CUSTOM'],
    defaultPaper: 'LABEL_4X6',
  },
];

export const DEFAULT_TEMPLATE: Record<PrintDocumentType, PrintTemplateId> = {
  INVOICE: 'STANDARD_INVOICE',
  PICKING_LIST: 'PACKING_CHECKLIST',
  SHIPPING_LABEL: 'COURIER_LABEL',
};

export function templatesFor(type: PrintDocumentType): PrintTemplateDef[] {
  return PRINT_TEMPLATES.filter((t) => t.documentType === type);
}

export interface TemplateSelectionInput {
  templateId?: unknown;
  paper?: unknown;
  customWidthMm?: unknown;
  customHeightMm?: unknown;
}

export interface ResolvedTemplate {
  template: PrintTemplateDef;
  paper: PaperSpec;
}

export class TemplateSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateSelectionError';
  }
}

/**
 * Validates a template + paper choice for a document type. Missing values fall back to the defaults. A template that belongs to
 * another document type, a paper the template does not support, or an out-of-range custom size is an error (never silently changed).
 */
export function resolveTemplate(type: PrintDocumentType, input: TemplateSelectionInput = {}): ResolvedTemplate {
  const id = input.templateId === undefined || input.templateId === null || input.templateId === '' ? DEFAULT_TEMPLATE[type] : input.templateId;
  const template = PRINT_TEMPLATES.find((t) => t.id === id);
  if (!template) throw new TemplateSelectionError(`Unknown template "${String(id)}"`);
  if (template.documentType !== type) throw new TemplateSelectionError(`Template ${template.id} is not a ${type} template`);
  const paperId = (input.paper === undefined || input.paper === null || input.paper === '' ? template.defaultPaper : input.paper) as PaperId;
  if (!template.papers.includes(paperId)) {
    throw new TemplateSelectionError(`Paper "${String(paperId)}" is not available for ${template.label} (choose ${template.papers.join(', ')})`);
  }
  if (paperId === 'CUSTOM') {
    const w = Number(input.customWidthMm);
    const h = Number(input.customHeightMm);
    const L = CUSTOM_LABEL_LIMITS;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < L.minWidthMm || w > L.maxWidthMm || h < L.minHeightMm || h > L.maxHeightMm) {
      throw new TemplateSelectionError(`Custom label size must be ${L.minWidthMm}-${L.maxWidthMm} mm wide and ${L.minHeightMm}-${L.maxHeightMm} mm high`);
    }
    return { template, paper: { id: 'CUSTOM', label: `Custom ${w} x ${h} mm`, width: mmToPt(w), height: mmToPt(h) } };
  }
  return { template, paper: PAPERS[paperId] };
}

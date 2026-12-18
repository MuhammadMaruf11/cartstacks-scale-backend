import { loadLogo } from '../../invoices/invoice-logo.util';
import type { CanvasImage } from './canvas';

// PHASE 12CB - product thumbnails for the packing checklist. Reuses the hardened logo loader (https + allow-listed hosts only,
// no redirects, 4 s timeout per image, 2 MB cap, PNG / JPEG magic-byte check, Cloudinary delivery converted to a bounded PNG)
// and adds: de-duplication, a small concurrency pool and an overall time budget so a slow image host can never hold up (or fail)
// a print. Every failure is `null` - the checklist then shows "No image" for that row.

export const IMAGE_CONCURRENCY = 6;
export const IMAGE_TOTAL_BUDGET_MS = 12_000;
export const THUMB_WIDTH = 240;

export async function loadProductImages(
  urls: Array<string | null | undefined>,
  deps: {
    load?: (url: string) => Promise<CanvasImage | null>;
    now?: () => number;
    budgetMs?: number;
    concurrency?: number;
  } = {},
): Promise<Map<string, CanvasImage | null>> {
  const load =
    deps.load ??
    (async (url: string): Promise<CanvasImage | null> => {
      const img = await loadLogo(url, process.env, THUMB_WIDTH);
      return img ? { buffer: img.buffer, width: img.width, height: img.height } : null;
    });
  const now = deps.now ?? Date.now;
  const started = now();
  const budget = deps.budgetMs ?? IMAGE_TOTAL_BUDGET_MS;
  const distinct = [...new Set(urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0).map((u) => u.trim()))];
  const out = new Map<string, CanvasImage | null>();
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= distinct.length) return;
      const url = distinct[i];
      if (now() - started > budget) {
        out.set(url, null);
        continue;
      }
      try {
        out.set(url, await load(url));
      } catch {
        out.set(url, null);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(deps.concurrency ?? IMAGE_CONCURRENCY, distinct.length || 1)) }, worker));
  return out;
}

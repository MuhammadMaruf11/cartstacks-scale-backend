// Test-only module-resolution hook: lets plain Node (type stripping) load the pure `*.util.ts` / `*.plan.ts` modules whose
// relative imports are extensionless, the way the Nest/TypeScript build writes them. Used by `npm run test:orders-pure`.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(m?js|cjs|ts|json)$/.test(specifier) && context.parentURL) {
    const base = new URL(specifier, context.parentURL);
    const file = fileURLToPath(base);
    if (existsSync(`${file}.ts`)) return nextResolve(`${base.href}.ts`, context);
    if (existsSync(`${file}/index.ts`)) return nextResolve(`${base.href}/index.ts`, context);
  }
  return nextResolve(specifier, context);
}

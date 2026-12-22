/**
 * V1.1.0 Task 08 - the ONE registry of platform modules and feature flags. Pure module (no Nest / Prisma imports).
 *
 * Four concepts, evaluated separately (never one ambiguous boolean):
 *   A. rollout flag     (FlagDefinition.kind 'rollout')      gradual availability of a specific optional capability.
 *   B. kill switch      (FlagDefinition.kind 'kill_switch')  operator pause of an optional capability; value true = capability ALLOWED.
 *   C. module enablement (ModuleDefinition)                  whether an optional business module accepts new operations.
 *   D. UI visibility    (config.ui[moduleId].visible)        navigation only. NOT a security boundary; RBAC stays on the backend.
 *
 * Rules enforced by assertRegistryValid() (and pinned by tests):
 *  - every module defaults to enabled (backward compatibility); protected modules can never be disabled;
 *  - a module is DISABLEABLE only when it is optional AND its enforcement is actually wired (`enforcement.wired`), so nothing can be
 *    "disabled" in the API while the backend still serves it;
 *  - dependencies reference registered modules, contain no cycles, and a protected module never requires an optional one;
 *  - no flag may attach to a protected module (core operations cannot be switched off).
 */
export type ModuleCategory = 'core' | 'optional';
export type FlagKind = 'rollout' | 'kill_switch';

export interface ModuleEnforcement {
  /** true only when the backend really stops NEW module-specific operations (routes and/or workers) when the module is disabled. */
  wired: boolean;
  /** what is enforced when disabled (documentation + API) */
  routes?: string;
  workers?: string;
  /** what keeps working even when the module is disabled */
  alwaysAvailable?: string;
}

export interface ModuleDefinition {
  id: string;
  name: string;
  description: string;
  category: ModuleCategory;
  protected: boolean;
  /** Always true today: every existing module stays enabled unless an operator explicitly disables an eligible one. */
  defaultEnabled: true;
  /** modules that must be enabled for this one to be enabled */
  requires: readonly string[];
  /** why a protected module is protected (shown to administrators) */
  protectedReason?: string;
  enforcement: ModuleEnforcement;
  /** frontend navigation implications (informational; the frontend decides how to render) */
  nav?: { keys: readonly string[]; hideable: boolean };
  /** exposed (as booleans only) in the authenticated client config */
  clientVisible: boolean;
  /** behaviour when the module is disabled / its state cannot be read */
  fallback: string;
}

export interface FlagDefinition {
  id: string;
  kind: FlagKind;
  name: string;
  description: string;
  /** owning optional module (the flag is effective only while that module is enabled) */
  module: string;
  /** kill switches: true = allowed (default). rollout: default off unless stated. */
  defaultValue: boolean;
  clientVisible: boolean;
  fallback: string;
}

const P = (
  id: string,
  name: string,
  description: string,
  protectedReason: string,
  requires: string[] = [],
): ModuleDefinition => ({
  id,
  name,
  description,
  category: 'core',
  protected: true,
  defaultEnabled: true,
  requires,
  protectedReason,
  enforcement: { wired: false },
  clientVisible: false,
  fallback:
    'Always enabled; cannot be changed through the module enablement API.',
});

export const MODULES: readonly ModuleDefinition[] = [
  // ------------------------------------------------------------------ protected core
  P(
    'auth',
    'Authentication',
    'Admin and customer login, JWT/session/CSRF/OAuth.',
    'Identity and session security; disabling it would lock everyone out.',
  ),
  P(
    'users',
    'Users & accounts',
    'Staff/admin accounts and customer accounts.',
    'Account management is required to recover access.',
    ['auth'],
  ),
  P(
    'rbac',
    'Roles & permissions',
    'RBAC catalogue, roles, permission checks and the audit log.',
    'Authorization source of truth; includes audit logging.',
    ['auth'],
  ),
  P(
    'settings',
    'Settings & platform configuration',
    'Site settings, integration vault and this feature configuration.',
    'Platform configuration; the feature system itself is stored here.',
    ['rbac'],
  ),
  P(
    'audit',
    'Audit logging',
    'AuditLogService history.',
    'Accountability for every configuration change.',
    ['rbac'],
  ),
  P(
    'catalog',
    'Catalog',
    'Categories, brands, stores, attributes, size charts and delivery charges.',
    'Referenced by products and by checkout pricing.',
  ),
  P(
    'products',
    'Products & variations',
    'Product and variation data, pricing, stock fields.',
    'Source data for orders and the stock ledger.',
    ['catalog'],
  ),
  P(
    'inventory',
    'Inventory',
    'Stock increment/decrement, adjustments and the stock ledger.',
    'Order-driven stock deduction and restoration must always work.',
    ['products'],
  ),
  P(
    'customers',
    'Customers',
    'Customer records.',
    'Referenced by orders and payments.',
    ['users'],
  ),
  P(
    'cart',
    'Cart & checkout',
    'Cart and checkout submission.',
    'Core ordering path.',
    ['products'],
  ),
  P(
    'coupons',
    'Coupons',
    'Coupon validation at checkout and coupon administration.',
    'OrdersModule consumes coupons while an order is created; in-flight checkouts must not break.',
    ['orders'],
  ),
  P(
    'orders',
    'Orders',
    'Order creation, editing, status workflow, stock side effects.',
    'Core business workflow.',
    ['products', 'inventory', 'payments'],
  ),
  P(
    'payments',
    'Payments',
    'Payment records, verification, callbacks, refunds.',
    'Core business workflow (money).',
    ['orders'],
  ),
  P(
    'invoices',
    'Invoices & printing',
    'Invoice issue/export/send and print documents.',
    'Issued invoices are permanent records consumed by orders and payments.',
    ['orders'],
  ),
  P(
    'accounting',
    'Accounting',
    'Financial reports and expenses computed from orders and payments.',
    'Financial records; order offloading and reports consume it, and safe disablement cannot be guaranteed.',
    ['payments'],
  ),
  P(
    'notifications',
    'Admin notifications',
    'Admin notification feed.',
    'Consumed by orders, backups, contact and questions.',
  ),
  P(
    'email',
    'Email delivery',
    'Transactional email delivery.',
    'Used by authentication and order emails.',
  ),
  P(
    'media',
    'Media center',
    'Media storage and Cloudinary assets.',
    'Referenced by products, banners and reviews.',
  ),
  P(
    'data_retention',
    'Order offloading & archives',
    'Order offloading, CSV archives, backups and restore rehearsal.',
    'Data-safety operations with their own settings/env switches; never disabled by a flag.',
  ),
  P(
    'infrastructure',
    'Database & infrastructure',
    'Prisma, Redis, queues, health.',
    'Platform runtime.',
  ),

  // ------------------------------------------------------------------ optional modules
  {
    id: 'newsletter',
    name: 'Newsletter / email marketing',
    description:
      'Subscribers, consent, campaigns and the durable newsletter dispatcher.',
    category: 'optional',
    protected: false,
    defaultEnabled: true,
    requires: ['email', 'rbac'],
    enforcement: {
      wired: true,
      routes:
        'Admin newsletter, manual-recipient and subscriber-event routes answer 403 MODULE_DISABLED.',
      workers:
        'The dispatcher stops claiming NEW recipients; stale-claim recovery still runs and PENDING rows stay in the database.',
      alwaysAvailable:
        'Public unsubscribe and consent withdrawal, stored subscribers and campaigns (never deleted).',
    },
    nav: { keys: ['newsletter'], hideable: true },
    clientVisible: true,
    fallback:
      'Disabled: no new admin operations or sends; data kept. State unreadable: enabled.',
  },
  {
    id: 'abandoned_carts',
    name: 'Abandoned-cart recovery',
    description:
      'Abandoned-cart dashboard and recovery e-mails (needs marketing consent from Newsletter).',
    category: 'optional',
    protected: false,
    defaultEnabled: true,
    requires: ['newsletter', 'cart'],
    enforcement: {
      wired: true,
      routes: 'Admin /abandoned-carts routes answer 403 MODULE_DISABLED.',
      workers:
        'The dispatcher stops claiming NEW recovery e-mails; lease recovery and unfinished-send retry still run.',
      alwaysAvailable:
        'Customer-facing cart sync / recovery-link redeem, existing carts and e-mail history.',
    },
    nav: { keys: ['abandoned-carts'], hideable: true },
    clientVisible: true,
    fallback:
      'Disabled: no new admin operations or recovery sends; data kept. State unreadable: enabled.',
  },
  {
    id: 'incomplete_checkouts',
    name: 'Incomplete-checkout recovery',
    description: 'Incomplete-checkout dashboard and recovery e-mails.',
    category: 'optional',
    protected: false,
    defaultEnabled: true,
    requires: ['newsletter', 'abandoned_carts', 'orders'],
    enforcement: {
      wired: true,
      routes: 'Admin /incomplete-checkouts routes answer 403 MODULE_DISABLED.',
      workers:
        'The dispatcher stops claiming NEW recovery e-mails; the data-minimisation scrub, lease recovery and retries still run.',
      alwaysAvailable:
        'Customer-facing tracking/redeem endpoints, checkout itself, existing attempts and history.',
    },
    nav: { keys: ['incomplete-checkouts'], hideable: true },
    clientVisible: true,
    fallback:
      'Disabled: no new admin operations or recovery sends; data kept. State unreadable: enabled.',
  },
  // optional but enforcement is NOT wired in Task 08: registered for visibility, not disableable
  ...[
    [
      'campaigns',
      'Campaigns & flash sales',
      'Campaign and flash-sale pricing windows (storefront price computation depends on them).',
      ['products'],
    ],
    [
      'reviews',
      'Reviews',
      'Customer product reviews and moderation.',
      ['products'],
    ],
    ['questions', 'Customer questions', 'Product/category Q&A.', ['products']],
    ['wishlist', 'Wishlist', 'Customer wishlists.', ['products']],
    [
      'banners',
      'Banners & popups',
      'Storefront banners, category banners and popup modals.',
      [],
    ],
    [
      'contact',
      'Contact & queries',
      'Contact form, form fields and queries.',
      ['notifications'],
    ],
    [
      'analytics',
      'Analytics & reports',
      'Visitor analytics, dashboard and reports.',
      ['orders'],
    ],
  ].map(([id, name, description, requires]): ModuleDefinition => ({
    id: id as string,
    name: name as string,
    description: description as string,
    category: 'optional',
    protected: false,
    defaultEnabled: true,
    requires: requires as string[],
    enforcement: { wired: false },
    nav: undefined,
    clientVisible: false,
    fallback:
      'Always enabled in Task 08: backend enforcement is not wired, so it cannot be disabled through the API.',
  })),
];

export const FLAGS: readonly FlagDefinition[] = [
  {
    id: 'newsletter.dispatch',
    kind: 'kill_switch',
    module: 'newsletter',
    defaultValue: true,
    clientVisible: false,
    name: 'Newsletter outbound dispatch',
    description:
      'Operator pause of newsletter sending. false = the dispatcher claims no new recipients (PENDING rows are kept and resume when re-enabled).',
    fallback:
      'State unreadable: sending continues (fail-open, unchanged legacy behaviour).',
  },
  {
    id: 'abandoned_carts.dispatch',
    kind: 'kill_switch',
    module: 'abandoned_carts',
    defaultValue: true,
    clientVisible: false,
    name: 'Abandoned-cart recovery dispatch',
    description:
      'Operator pause of abandoned-cart recovery e-mails. false = no new e-mails are claimed; nothing is cancelled.',
    fallback: 'State unreadable: sending continues.',
  },
  {
    id: 'incomplete_checkouts.dispatch',
    kind: 'kill_switch',
    module: 'incomplete_checkouts',
    defaultValue: true,
    clientVisible: false,
    name: 'Incomplete-checkout recovery dispatch',
    description:
      'Operator pause of incomplete-checkout recovery e-mails. false = no new e-mails are claimed; nothing is cancelled.',
    fallback: 'State unreadable: sending continues.',
  },
  // No rollout flags are registered: Task 08 does not invent flags for roadmap features. Add them here, with a consumer.
];

// ---------------------------------------------------------------------------------------------------------------------
export type Registry = {
  modules: readonly ModuleDefinition[];
  flags: readonly FlagDefinition[];
};
export const DEFAULT_REGISTRY: Registry = { modules: MODULES, flags: FLAGS };

export const ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/;

export const moduleDisableable = (m: ModuleDefinition): boolean =>
  !m.protected && m.category === 'optional' && m.enforcement.wired;

/** Returns every problem found (empty = valid). Pure; used at boot (throws) and by tests. */
export function validateRegistry(reg: Registry): string[] {
  const errors: string[] = [];
  const byId = new Map<string, ModuleDefinition>();
  for (const m of reg.modules) {
    if (!ID_PATTERN.test(m.id)) errors.push(`module id '${m.id}' is malformed`);
    if (byId.has(m.id)) errors.push(`duplicate module id '${m.id}'`);
    byId.set(m.id, m);
    if (m.defaultEnabled !== true)
      errors.push(`module '${m.id}' must default to enabled`);
    if (m.protected && m.category !== 'core')
      errors.push(`protected module '${m.id}' must be category core`);
    if (m.category === 'core' && !m.protected)
      errors.push(`core module '${m.id}' must be protected`);
    if (m.protected && m.enforcement.wired)
      errors.push(
        `protected module '${m.id}' must not declare disable enforcement`,
      );
    if (m.protected && !m.protectedReason)
      errors.push(`protected module '${m.id}' needs a protectedReason`);
  }
  for (const m of reg.modules) {
    for (const d of m.requires) {
      const dep = byId.get(d);
      if (!dep) errors.push(`module '${m.id}' requires unknown module '${d}'`);
      else if (m.protected && !dep.protected)
        errors.push(
          `protected module '${m.id}' must not require optional module '${d}'`,
        );
    }
  }
  // cycles among modules (declared dependencies are allowed to be mutual ONLY among protected modules, which can never change state)
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      const cyc = [...path.slice(path.indexOf(id)), id];
      if (cyc.some((x) => !byId.get(x)?.protected))
        errors.push(`dependency cycle: ${cyc.join(' -> ')}`);
      return;
    }
    state.set(id, 1);
    for (const d of byId.get(id)?.requires ?? [])
      if (byId.has(d)) visit(d, [...path, id]);
    state.set(id, 2);
  };
  for (const m of reg.modules) visit(m.id, []);
  const flagIds = new Set<string>();
  for (const f of reg.flags) {
    if (!ID_PATTERN.test(f.id)) errors.push(`flag id '${f.id}' is malformed`);
    if (flagIds.has(f.id)) errors.push(`duplicate flag id '${f.id}'`);
    flagIds.add(f.id);
    if (byId.has(f.id))
      errors.push(`flag id '${f.id}' collides with a module id`);
    const owner = byId.get(f.module);
    if (!owner)
      errors.push(`flag '${f.id}' belongs to unknown module '${f.module}'`);
    else if (owner.protected)
      errors.push(
        `flag '${f.id}' must not attach to protected module '${f.module}'`,
      );
    if (f.kind === 'kill_switch' && f.defaultValue !== true)
      errors.push(`kill switch '${f.id}' must default to allowed (true)`);
  }
  return errors;
}

// ---------------------------------------------------------------------------------------------------------------------
// Stored configuration (only OVERRIDES of defaults are stored) and pure evaluation
export interface FeatureConfig {
  v: 1;
  revision: number;
  updatedAt?: string;
  modules: Record<string, { enabled: boolean }>;
  flags: Record<string, boolean>;
  ui: Record<string, { visible: boolean }>;
}
export const EMPTY_CONFIG: FeatureConfig = Object.freeze({
  v: 1,
  revision: 0,
  modules: {},
  flags: {},
  ui: {},
});

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o: object, k: string): boolean => Object.hasOwn(o, k);

/** Tolerant reader for the stored JSON: anything malformed or unknown is dropped (=> defaults), never thrown. */
export function parseStoredConfig(
  raw: unknown,
  reg: Registry = DEFAULT_REGISTRY,
): FeatureConfig {
  if (!isObj(raw)) return EMPTY_CONFIG;
  const mods = new Set(reg.modules.map((m) => m.id));
  const flags = new Set(reg.flags.map((f) => f.id));
  const out: FeatureConfig = {
    v: 1,
    revision:
      Number.isInteger(raw.revision) && (raw.revision as number) >= 0
        ? (raw.revision as number)
        : 0,
    modules: {},
    flags: {},
    ui: {},
  };
  if (typeof raw.updatedAt === 'string') out.updatedAt = raw.updatedAt;
  if (isObj(raw.modules))
    for (const [k, v] of Object.entries(raw.modules))
      if (mods.has(k) && isObj(v) && typeof v.enabled === 'boolean')
        out.modules[k] = { enabled: v.enabled };
  if (isObj(raw.flags))
    for (const [k, v] of Object.entries(raw.flags))
      if (flags.has(k) && typeof v === 'boolean') out.flags[k] = v;
  if (isObj(raw.ui))
    for (const [k, v] of Object.entries(raw.ui))
      if (mods.has(k) && isObj(v) && typeof v.visible === 'boolean')
        out.ui[k] = { visible: v.visible };
  return out;
}

export type EvalSource =
  'default' | 'override' | 'protected' | 'module_disabled' | 'unknown';
export interface Evaluation {
  enabled: boolean;
  source: EvalSource;
}

export function evaluateModule(
  cfg: FeatureConfig,
  id: string,
  reg: Registry = DEFAULT_REGISTRY,
): Evaluation {
  const def = reg.modules.find((m) => m.id === id);
  if (!def) return { enabled: true, source: 'unknown' }; // unknown module: never disables anything
  if (def.protected || !moduleDisableable(def))
    return { enabled: true, source: def.protected ? 'protected' : 'default' };
  if (hasOwn(cfg.modules, id))
    return { enabled: cfg.modules[id].enabled, source: 'override' };
  return { enabled: def.defaultEnabled, source: 'default' };
}

export function evaluateFlag(
  cfg: FeatureConfig,
  id: string,
  reg: Registry = DEFAULT_REGISTRY,
): Evaluation {
  const def = reg.flags.find((f) => f.id === id);
  if (!def) return { enabled: false, source: 'unknown' }; // unknown flag: not on
  if (!evaluateModule(cfg, def.module, reg).enabled)
    return { enabled: false, source: 'module_disabled' };
  if (hasOwn(cfg.flags, id))
    return { enabled: cfg.flags[id], source: 'override' };
  return { enabled: def.defaultValue, source: 'default' };
}

/** UI visibility: a module's nav is shown when the module is enabled and not explicitly hidden. Never a security control. */
export function evaluateVisibility(
  cfg: FeatureConfig,
  id: string,
  reg: Registry = DEFAULT_REGISTRY,
): boolean {
  const def = reg.modules.find((m) => m.id === id);
  if (!def) return true;
  if (!evaluateModule(cfg, id, reg).enabled) return false;
  if (def.protected || !def.nav?.hideable) return true;
  return cfg.ui[id]?.visible !== false;
}

/** Dependency-aware validation of a candidate config (what an administrator is asking for). Empty = acceptable. */
export function validateConfig(
  cfg: FeatureConfig,
  reg: Registry = DEFAULT_REGISTRY,
): string[] {
  const errors: string[] = [];
  for (const m of reg.modules) {
    const own = hasOwn(cfg.modules, m.id) ? cfg.modules[m.id].enabled : true;
    if (!own) {
      if (!moduleDisableable(m))
        errors.push(
          `Module '${m.id}' cannot be disabled${m.protected ? ` (protected: ${m.protectedReason})` : ': backend enforcement is not available for it'}`,
        );
      continue;
    }
    for (const d of m.requires) {
      const depOn = evaluateModule(cfg, d, reg).enabled;
      if (!depOn)
        errors.push(
          `Module '${m.id}' is enabled but requires '${d}', which is disabled`,
        );
    }
  }
  return errors;
}

/** Removes overrides that equal the default so "set back to default" is a true no-op and the document stays minimal. */
export function normalizeConfig(
  cfg: FeatureConfig,
  reg: Registry = DEFAULT_REGISTRY,
): FeatureConfig {
  const out: FeatureConfig = { ...cfg, modules: {}, flags: {}, ui: {} };
  for (const [k, v] of Object.entries(cfg.modules))
    if (v.enabled !== true) out.modules[k] = { enabled: v.enabled };
  for (const f of reg.flags)
    if (hasOwn(cfg.flags, f.id) && cfg.flags[f.id] !== f.defaultValue)
      out.flags[f.id] = cfg.flags[f.id];
  for (const [k, v] of Object.entries(cfg.ui))
    if (v.visible !== true) out.ui[k] = { visible: v.visible };
  return out;
}

/** Stable comparison of the override content only (revision / timestamp ignored). */
export const configContentKey = (cfg: FeatureConfig): string => {
  const sort = (o: Record<string, unknown>) =>
    Object.keys(o)
      .sort()
      .map((k) => [k, o[k]]);
  return JSON.stringify([sort(cfg.modules), sort(cfg.flags), sort(cfg.ui)]);
};

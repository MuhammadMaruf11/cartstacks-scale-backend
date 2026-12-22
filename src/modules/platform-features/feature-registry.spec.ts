/* PURE tests: the real registry and real evaluation functions, no mocks. */
import {
  DEFAULT_REGISTRY,
  EMPTY_CONFIG,
  FeatureConfig,
  FlagDefinition,
  ModuleDefinition,
  Registry,
  evaluateFlag,
  evaluateModule,
  evaluateVisibility,
  moduleDisableable,
  normalizeConfig,
  parseStoredConfig,
  validateConfig,
  validateRegistry,
} from './feature-registry';

const cfg = (over: Partial<FeatureConfig> = {}): FeatureConfig => ({
  ...EMPTY_CONFIG,
  modules: {},
  flags: {},
  ui: {},
  ...over,
});
const mod = (
  id: string,
  over: Partial<ModuleDefinition> = {},
): ModuleDefinition => ({
  id,
  name: id,
  description: id,
  category: 'optional',
  protected: false,
  defaultEnabled: true,
  requires: [],
  enforcement: { wired: true },
  clientVisible: false,
  fallback: '',
  ...over,
});

describe('registry definition', () => {
  it('the shipped registry is valid', () =>
    expect(validateRegistry(DEFAULT_REGISTRY)).toEqual([]));
  it('every module defaults to enabled (backward compatibility)', () => {
    expect(
      DEFAULT_REGISTRY.modules.every((m) => m.defaultEnabled === true),
    ).toBe(true);
    for (const m of DEFAULT_REGISTRY.modules)
      expect(evaluateModule(EMPTY_CONFIG, m.id).enabled).toBe(true);
  });
  it('kill switches default to allowed', () => {
    for (const f of DEFAULT_REGISTRY.flags.filter(
      (x) => x.kind === 'kill_switch',
    ))
      expect(f.defaultValue).toBe(true);
  });
  it('the protected set covers the mandatory core areas', () => {
    const prot = new Set(
      DEFAULT_REGISTRY.modules.filter((m) => m.protected).map((m) => m.id),
    );
    for (const id of [
      'auth',
      'users',
      'rbac',
      'settings',
      'audit',
      'orders',
      'payments',
      'inventory',
      'infrastructure',
    ])
      expect(prot.has(id)).toBe(true);
  });
  it('protected modules are never disableable; only wired optional modules are', () => {
    const disableable = DEFAULT_REGISTRY.modules
      .filter(moduleDisableable)
      .map((m) => m.id)
      .sort();
    expect(disableable).toEqual([
      'abandoned_carts',
      'incomplete_checkouts',
      'newsletter',
    ]);
  });
  it('no flag attaches to a protected module, and every flag belongs to a registered module', () => {
    for (const f of DEFAULT_REGISTRY.flags) {
      const m = DEFAULT_REGISTRY.modules.find((x) => x.id === f.module);
      expect(m && !m.protected).toBe(true);
    }
  });
  it('rejects duplicate ids, unknown dependencies and malformed ids', () => {
    const r: Registry = {
      modules: [
        mod('a'),
        mod('a'),
        mod('b', { requires: ['zzz'] }),
        mod('Bad-Id'),
      ],
      flags: [],
    };
    const errs = validateRegistry(r).join('|');
    expect(errs).toMatch(/duplicate module id 'a'/);
    expect(errs).toMatch(/unknown module 'zzz'/);
    expect(errs).toMatch(/malformed/);
  });
  it('detects dependency cycles between optional modules', () => {
    const r: Registry = {
      modules: [
        mod('a', { requires: ['b'] }),
        mod('b', { requires: ['c'] }),
        mod('c', { requires: ['a'] }),
      ],
      flags: [],
    };
    expect(
      validateRegistry(r).some((e) => e.startsWith('dependency cycle: ')),
    ).toBe(true);
  });
  it('a protected module must not require an optional one, and a protected module cannot declare enforcement', () => {
    const r: Registry = {
      modules: [
        mod('opt'),
        mod('core1', {
          category: 'core',
          protected: true,
          protectedReason: 'x',
          requires: ['opt'],
          enforcement: { wired: true },
        }),
      ],
      flags: [],
    };
    const errs = validateRegistry(r).join('|');
    expect(errs).toMatch(/must not require optional module/);
    expect(errs).toMatch(/must not declare disable enforcement/);
  });
  it('rejects a flag on a protected module, a flag on an unknown module and a kill switch that defaults to blocked', () => {
    const flag = (over: Partial<FlagDefinition>): FlagDefinition => ({
      id: 'a.f',
      kind: 'kill_switch',
      name: 'n',
      description: 'd',
      module: 'a',
      defaultValue: true,
      clientVisible: false,
      fallback: '',
      ...over,
    });
    const base = [
      mod('a'),
      mod('core1', {
        category: 'core',
        protected: true,
        protectedReason: 'x',
        enforcement: { wired: false },
      }),
    ];
    expect(
      validateRegistry({
        modules: base,
        flags: [flag({ module: 'core1' })],
      }).join(),
    ).toMatch(/protected module/);
    expect(
      validateRegistry({
        modules: base,
        flags: [flag({ module: 'nope' })],
      }).join(),
    ).toMatch(/unknown module/);
    expect(
      validateRegistry({
        modules: base,
        flags: [flag({ defaultValue: false })],
      }).join(),
    ).toMatch(/must default to allowed/);
  });
});

describe('evaluation and safe fallbacks', () => {
  it('missing configuration (no stored record) keeps everything enabled', () => {
    expect(evaluateModule(EMPTY_CONFIG, 'newsletter')).toEqual({
      enabled: true,
      source: 'default',
    });
    expect(evaluateFlag(EMPTY_CONFIG, 'newsletter.dispatch')).toEqual({
      enabled: true,
      source: 'default',
    });
  });
  it('unknown module -> enabled (never disables anything); unknown flag -> off; nothing is created', () => {
    expect(evaluateModule(EMPTY_CONFIG, 'made_up')).toEqual({
      enabled: true,
      source: 'unknown',
    });
    expect(evaluateFlag(EMPTY_CONFIG, 'made_up.flag')).toEqual({
      enabled: false,
      source: 'unknown',
    });
    expect(DEFAULT_REGISTRY.modules.some((m) => m.id === 'made_up')).toBe(
      false,
    );
  });
  it('an override disables an eligible module and its flags follow', () => {
    const c = cfg({ modules: { newsletter: { enabled: false } } });
    expect(evaluateModule(c, 'newsletter')).toEqual({
      enabled: false,
      source: 'override',
    });
    expect(evaluateFlag(c, 'newsletter.dispatch')).toEqual({
      enabled: false,
      source: 'module_disabled',
    });
  });
  it('a kill switch override pauses only its capability, not the module', () => {
    const c = cfg({ flags: { 'newsletter.dispatch': false } });
    expect(evaluateModule(c, 'newsletter').enabled).toBe(true);
    expect(evaluateFlag(c, 'newsletter.dispatch')).toEqual({
      enabled: false,
      source: 'override',
    });
  });
  it('stored overrides can NEVER disable a protected or non-wired module (even if the row was edited by hand)', () => {
    const c = cfg({
      modules: {
        orders: { enabled: false },
        payments: { enabled: false },
        reviews: { enabled: false },
      },
    });
    expect(evaluateModule(c, 'orders')).toEqual({
      enabled: true,
      source: 'protected',
    });
    expect(evaluateModule(c, 'payments').enabled).toBe(true);
    expect(evaluateModule(c, 'reviews').enabled).toBe(true);
  });
  it('parseStoredConfig drops malformed, unknown and wrongly typed entries instead of throwing', () => {
    expect(parseStoredConfig(null)).toBe(EMPTY_CONFIG);
    expect(parseStoredConfig('x')).toBe(EMPTY_CONFIG);
    const p = parseStoredConfig({
      revision: 3,
      modules: {
        newsletter: { enabled: false },
        ghost: { enabled: false },
        orders: 'no',
      },
      flags: { 'newsletter.dispatch': 'yes', ghost: true },
      ui: { newsletter: { visible: false }, ghost: { visible: false } },
    });
    expect(p.revision).toBe(3);
    expect(p.modules).toEqual({ newsletter: { enabled: false } });
    expect(p.flags).toEqual({});
    expect(p.ui).toEqual({ newsletter: { visible: false } });
    expect(parseStoredConfig({ revision: -4 }).revision).toBe(0);
  });
});

describe('UI visibility is separate from enablement and from security', () => {
  it('hiding the navigation of an enabled module leaves the module enabled', () => {
    const c = cfg({ ui: { newsletter: { visible: false } } });
    expect(evaluateVisibility(c, 'newsletter')).toBe(false);
    expect(evaluateModule(c, 'newsletter').enabled).toBe(true);
  });
  it('a disabled module is not shown; protected modules are always shown; unknown is shown', () => {
    expect(
      evaluateVisibility(
        cfg({ modules: { newsletter: { enabled: false } } }),
        'newsletter',
      ),
    ).toBe(false);
    expect(
      evaluateVisibility(cfg({ ui: { orders: { visible: false } } }), 'orders'),
    ).toBe(true);
    expect(evaluateVisibility(EMPTY_CONFIG, 'whatever')).toBe(true);
  });
});

describe('dependency-aware validation', () => {
  it('disabling a module that an enabled module requires is rejected, naming the dependent', () => {
    const errs = validateConfig(
      cfg({ modules: { newsletter: { enabled: false } } }),
    );
    expect(errs.join('|')).toMatch(
      /'abandoned_carts' is enabled but requires 'newsletter'/,
    );
    expect(errs.join('|')).toMatch(
      /'incomplete_checkouts' is enabled but requires 'newsletter'/,
    );
  });
  it('disabling the dependents first makes the dependency disableable (no cascade is ever applied)', () => {
    const ok = cfg({
      modules: {
        incomplete_checkouts: { enabled: false },
        abandoned_carts: { enabled: false },
        newsletter: { enabled: false },
      },
    });
    expect(validateConfig(ok)).toEqual([]);
  });
  it('enabling a module whose dependency is disabled is rejected', () => {
    const bad = cfg({
      modules: {
        newsletter: { enabled: false },
        abandoned_carts: { enabled: true },
      },
    });
    expect(validateConfig(bad).join('|')).toMatch(/requires 'newsletter'/);
  });
  it('protected and non-wired modules cannot be disabled', () => {
    expect(
      validateConfig(cfg({ modules: { orders: { enabled: false } } })).join(),
    ).toMatch(/protected/);
    expect(
      validateConfig(cfg({ modules: { reviews: { enabled: false } } })).join(),
    ).toMatch(/enforcement is not available/);
  });
  it('normalizeConfig removes overrides equal to the default', () => {
    const n = normalizeConfig(
      cfg({
        modules: { newsletter: { enabled: true } },
        flags: { 'newsletter.dispatch': true },
        ui: { newsletter: { visible: true } },
      }),
    );
    expect(n.modules).toEqual({});
    expect(n.flags).toEqual({});
    expect(n.ui).toEqual({});
  });
});

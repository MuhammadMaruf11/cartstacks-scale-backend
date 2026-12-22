import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ModuleEnabledGuard } from './module-enabled.guard';

export const REQUIRE_MODULE_KEY = 'platformRequiredModule';
export const ALWAYS_AVAILABLE_KEY = 'platformAlwaysAvailable';

/**
 * Route-level (opt-in) module availability check. It does NOT replace @Roles / @RequirePermissions: the global JWT, roles and
 * permission guards run first (so an unauthenticated caller still gets 401), and this guard then answers 403 MODULE_DISABLED
 * when the optional module is disabled. Never applied globally.
 */
export const RequireModule = (moduleId: string) =>
  applyDecorators(
    SetMetadata(REQUIRE_MODULE_KEY, moduleId),
    UseGuards(ModuleEnabledGuard),
  );

/** Handler-level exemption for compliance actions that must keep working while the module is disabled (e.g. consent withdrawal). */
export const AlwaysAvailable = () => SetMetadata(ALWAYS_AVAILABLE_KEY, true);

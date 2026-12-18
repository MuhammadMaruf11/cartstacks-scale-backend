import { SetMetadata } from '@nestjs/common';

export const PERMISSIONS_KEY = 'requiredPermissions';

// API DESIGN (section 24) — reusable, declarative, matches the existing
// @Roles()/RolesGuard pattern in this codebase rather than introducing a
// new authorization framework. Any of the listed permissions is sufficient
// (OR semantics) — same "any-of" convention @Roles() already uses.
//
// Deliberately separate from @Roles(): @Roles() gates by the legacy
// account-tier enum (is this even an admin/staff token at all); this gates
// by a specific granular capability within that tier. A route can carry
// both.
export const RequirePermissions = (...keys: string[]) =>
  SetMetadata(PERMISSIONS_KEY, keys);

// ALL-of semantics for actions that must hold every listed permission (e.g. resolving an unknown e-mail outcome needs
// both the audit-evidence permission and the send permission). Additive: @RequirePermissions keeps its any-of meaning.
export const ALL_PERMISSIONS_KEY = 'requiredAllPermissions';
export const RequireAllPermissions = (...keys: string[]) =>
  SetMetadata(ALL_PERMISSIONS_KEY, keys);

import { Module } from '@nestjs/common';
import { PermissionsService } from './permissions.service';
import { RolesService } from './roles.service';
import { AuditLogService } from './audit-log.service';
import { RbacController } from './rbac.controller';

// Exported (not @Global()) — imported explicitly by AppModule so
// PermissionsGuard (registered as a global APP_GUARD in app.module.ts) can
// resolve its PermissionsService dependency, and by OrdersModule so
// OrdersService can check the orders.force_process permission directly
// (see section 7).
@Module({
  controllers: [RbacController],
  providers: [PermissionsService, RolesService, AuditLogService],
  exports: [PermissionsService, RolesService, AuditLogService],
})
export class RbacModule {}

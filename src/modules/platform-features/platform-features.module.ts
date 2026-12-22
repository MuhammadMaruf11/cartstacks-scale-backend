import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { ModuleEnabledGuard } from './module-enabled.guard';
import { PlatformFeaturesController } from './platform-features.controller';
import { DEFAULT_REGISTRY } from './feature-registry';
import {
  FEATURE_REGISTRY_TOKEN,
  PlatformFeaturesService,
} from './platform-features.service';

// PrismaService and RedisService are global. RbacModule exports AuditLogService. Import this module wherever @RequireModule(...)
// or the service is used (explicit import, not @Global, so the dependency stays visible).
@Module({
  imports: [RbacModule],
  controllers: [PlatformFeaturesController],
  providers: [
    PlatformFeaturesService,
    ModuleEnabledGuard,
    { provide: FEATURE_REGISTRY_TOKEN, useValue: DEFAULT_REGISTRY },
  ],
  exports: [PlatformFeaturesService, ModuleEnabledGuard],
})
export class PlatformFeaturesModule {}

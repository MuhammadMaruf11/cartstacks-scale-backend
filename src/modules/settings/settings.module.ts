import { Module } from '@nestjs/common';
import { SettingsService } from './settings.service';
import { SettingsController } from './settings.controller';
import { RbacModule } from '../rbac/rbac.module';
import { IntegrationVaultModule } from '../integration-vault/integration-vault.module';

@Module({
  imports: [RbacModule, IntegrationVaultModule], // AuditLogService (history) + the credential vault (opt-in, VAULT_ENABLED)
  controllers: [SettingsController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}

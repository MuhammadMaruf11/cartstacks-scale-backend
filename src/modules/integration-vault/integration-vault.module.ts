import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { IntegrationVaultController } from './integration-vault.controller';
import { IntegrationVaultService } from './integration-vault.service';

@Module({
  imports: [RbacModule], // exports AuditLogService
  controllers: [IntegrationVaultController],
  providers: [IntegrationVaultService],
  exports: [IntegrationVaultService],
})
export class IntegrationVaultModule {}

import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { DbBackupController } from './db-backup.controller';
import { DbBackupService } from './db-backup.service';
import { DbBackupVerificationController } from './db-backup-verification.controller';
import { DbBackupVerificationService } from './db-backup.verification.service';

// PHASE 09B. Independent of the legacy `backups` module (its scheduler, retention and routes are untouched).
// PHASE 09CB adds the verification controller/service (read-only; no database access).
@Module({ imports: [RbacModule], controllers: [DbBackupController, DbBackupVerificationController], providers: [DbBackupService, DbBackupVerificationService] })
export class DbBackupModule {}

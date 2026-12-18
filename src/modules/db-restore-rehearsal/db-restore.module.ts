import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { DbRestoreRehearsalController } from './db-restore.controller';
import { DbRestoreRehearsalService } from './db-restore.service';

// PHASE 09DBA. Independent of the legacy `backups` module and of scripts/backup/restore-rehearsal.sh. It is the ONLY application module that
// uses the 09DA restore harness (src/common/restore-env). No Prisma: it never touches the application database.
@Module({ imports: [RbacModule], controllers: [DbRestoreRehearsalController], providers: [DbRestoreRehearsalService] })
export class DbRestoreRehearsalModule {}

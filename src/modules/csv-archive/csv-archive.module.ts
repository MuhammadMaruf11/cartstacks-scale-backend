import { Module } from '@nestjs/common';
import { RbacModule } from '../rbac/rbac.module';
import { CsvArchiveController } from './csv-archive.controller';
import { CsvArchiveService } from './csv-archive.service';
import { CsvArchiveVerificationController } from './csv-archive-verification.controller';
import { CsvArchiveVerificationService } from './csv-archive.verification.service';

@Module({ imports: [RbacModule], controllers: [CsvArchiveController, CsvArchiveVerificationController], providers: [CsvArchiveService, CsvArchiveVerificationService] })
export class CsvArchiveModule {}

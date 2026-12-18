import { Module } from '@nestjs/common';
import { MediaService } from './media.service';
import { MediaController } from './media.controller';
import { MediaStorageModule } from '../../media-storage/media-storage.module';
import { RbacModule } from '../rbac/rbac.module';

@Module({
  // RbacModule: MediaController checks media.force_delete directly.
  imports: [MediaStorageModule, RbacModule],
  controllers: [MediaController],
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}

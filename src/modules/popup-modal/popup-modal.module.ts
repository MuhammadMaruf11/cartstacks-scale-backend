import { Module } from '@nestjs/common';
import { PopupModalService } from './popup-modal.service';
import { PopupModalController } from './popup-modal.controller';

@Module({
  controllers: [PopupModalController],
  providers: [PopupModalService],
  exports: [PopupModalService],
})
export class PopupModalModule {}

import { Module } from '@nestjs/common';
import { ContactFormFieldsService } from './contact-form-fields.service';
import { ContactFormFieldsController } from './contact-form-fields.controller';

@Module({
  controllers: [ContactFormFieldsController],
  providers: [ContactFormFieldsService],
  exports: [ContactFormFieldsService],
})
export class ContactFormFieldsModule {}

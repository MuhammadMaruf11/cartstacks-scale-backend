// src/common/modules/cloudinary.module.ts
import { Global, Module } from '@nestjs/common';
import { CloudinaryService } from '../services/cloudinary.service';
import { ConfigModule } from '@nestjs/config';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [CloudinaryService],
  exports: [CloudinaryService],
})
export class CloudinaryModule {}

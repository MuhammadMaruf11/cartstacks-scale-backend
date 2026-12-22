import { Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { CloudinaryModule } from '../../common/modules/cloudinary.module';
import { RbacModule } from '../rbac/rbac.module';

@Module({
  imports: [CloudinaryModule, RbacModule], // RbacModule exports AuditLogService
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}

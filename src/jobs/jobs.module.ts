import { Global, Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { JobsService } from './jobs.service';

// QueueModule.forRoot() registers BullMQ (queues + workers) only when Redis is configured; otherwise it is empty and
// JobsService runs on the PostgreSQL queue alone.
@Global()
@Module({
  imports: [QueueModule.forRoot()],
  providers: [JobsService],
  exports: [JobsService],
})
export class JobsModule {}

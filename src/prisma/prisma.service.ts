/* eslint-disable @typescript-eslint/no-unsafe-argument */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { prismaLogLevels } from './prisma-logging';

// Single shared Prisma client for the whole app.
// - SQL query logging is opt-in via PRISMA_LOG_QUERIES; warnings and errors stay enabled.
// - For 90k-150k monthly visitors, keep default connection pool but tune
//   `connection_limit` / `pool_timeout` via DATABASE_URL query params, and
//   consider PgBouncer in front of Postgres for serverless/high-concurrency setups.
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      log: prismaLogLevels(process.env),
    });
  }

  async onModuleInit() {
    await this.$connect();
    this.logger.log('Prisma connected to PostgreSQL');
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  // Helper for soft "transaction" style batch operations from services.
  async withTransaction<T>(
    fn: (
      tx: Omit<
        PrismaService,
        | '$connect'
        | '$disconnect'
        | '$on'
        | '$transaction'
        | '$use'
        | '$extends'
      >,
    ) => Promise<T>,
  ): Promise<T> {
    return this.$transaction((tx) => fn(tx as any));
  }
}

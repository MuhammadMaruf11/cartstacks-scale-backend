import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

// FOUNDATION-PHASE AUDIT LOG (section 23) — intentionally minimal: records
// enough to answer "who changed what RBAC thing, when" later. Not building
// the analytics/browsing UI for this yet (explicitly deferred — see final
// report), just the write path and the schema to support one.
@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async record(entry: {
    actorId: string | null;
    action: string;
    module: string;
    entityId?: string | null;
    before?: unknown;
    after?: unknown;
  }) {
    await this.prisma.auditLog.create({
      data: {
        actorId: entry.actorId,
        action: entry.action,
        module: entry.module,
        entityId: entry.entityId ?? null,
        before: entry.before as any,
        after: entry.after as any,
      },
    });
  }
}

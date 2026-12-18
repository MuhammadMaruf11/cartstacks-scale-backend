// PHASE 06C — campaign overlap detection. PURE (no Nest, no Prisma client).
//
// WHY: the storefront shows ONE campaign at a time (CampaignService.findActive picks the latest start), while product pricing
// still uses every active campaign (lowest campaign price wins, see resolveEffectivePrice). Two campaigns that are live at the
// same time therefore make the banner / campaign page disagree with the prices — silently. This reports such overlaps to the
// admin. It is advisory only: nothing is blocked, no price rule or stored data changes.
//
// OVERLAP RULE: both campaigns are switched on (isActive), neither has already ended, and their [startsAt, endsAt) windows
// intersect. Inactive and expired campaigns never count. Back-to-back windows (one ends exactly when the next starts) do not overlap.
export interface OverlapWindow {
  id: string;
  name: string;
  isActive: boolean;
  startsAt: Date;
  endsAt: Date;
}
export interface OverlapRef {
  id: string;
  name: string;
}

function counts(c: OverlapWindow, now: Date): boolean {
  return c.isActive && c.endsAt.getTime() >= now.getTime();
}

/** Campaigns (other than `target`) that overlap `target`. Empty when `target` itself is inactive or already ended. */
export function overlapsOf(target: OverlapWindow, others: readonly OverlapWindow[], now: Date = new Date()): OverlapRef[] {
  if (!counts(target, now)) return [];
  return others
    .filter(
      (o) =>
        o.id !== target.id &&
        counts(o, now) &&
        target.startsAt.getTime() < o.endsAt.getTime() &&
        o.startsAt.getTime() < target.endsAt.getTime(),
    )
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || (a.id < b.id ? -1 : 1))
    .map((o) => ({ id: o.id, name: o.name }));
}

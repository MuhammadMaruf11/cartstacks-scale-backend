import {
  BULK_ORDER_TARGETS,
  buildBulkResult,
  classifyOrderForBulk,
  dedupeIds,
} from './bulk.util';

describe('dedupeIds', () => {
  it('removes duplicates and blanks, keeps first-seen order, counts duplicates', () => {
    const r = dedupeIds(['a', 'b', 'a', ' ', '', 'c', 'b', ' a ']);
    expect(r.unique).toEqual(['a', 'b', 'c']);
    expect(r.duplicates).toBe(5);
  });
  it('empty in -> empty out', () => {
    expect(dedupeIds([])).toEqual({ unique: [], duplicates: 0 });
  });
});

describe('buildBulkResult', () => {
  it('summarises every outcome and never drops a record', () => {
    const r = buildBulkResult({
      dryRun: false, requested: 6, unique: 4,
      results: [
        { id: '1', outcome: 'updated' }, { id: '2', outcome: 'unchanged' },
        { id: '3', outcome: 'skipped', reason: 'x' }, { id: '4', outcome: 'failed', reason: 'y' },
      ],
    });
    expect(r.summary).toEqual({ updated: 1, unchanged: 1, skipped: 1, failed: 1 });
    expect(r.duplicatesIgnored).toBe(2);
    expect(r.results.length).toBe(4);
  });
});

describe('classifyOrderForBulk — one forward step only', () => {
  it('allows each normal forward step', () => {
    expect(classifyOrderForBulk('PENDING', 'CONFIRMED').kind).toBe('eligible');
    expect(classifyOrderForBulk('CONFIRMED', 'PROCESSING').kind).toBe('eligible');
    expect(classifyOrderForBulk('PROCESSING', 'READY_TO_SHIP').kind).toBe('eligible');
    expect(classifyOrderForBulk('READY_TO_SHIP', 'SHIPPED').kind).toBe('eligible');
  });
  it('already at target is "unchanged" (this is what makes a repeated submit safe)', () => {
    expect(classifyOrderForBulk('SHIPPED', 'SHIPPED').kind).toBe('unchanged');
  });
  it('refuses jumps, backwards moves and terminal states', () => {
    for (const [from, to] of [['PENDING', 'PROCESSING'], ['PENDING', 'SHIPPED'], ['SHIPPED', 'PROCESSING'], ['COMPLETED', 'SHIPPED'], ['CANCELLED', 'CONFIRMED'], ['RETURNED', 'PROCESSING']]) {
      expect(classifyOrderForBulk(from, to).kind).toBe('skipped');
    }
  });
  it('money/stock-moving targets are never bulkable', () => {
    for (const t of ['CANCELLED', 'COMPLETED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY', 'PENDING']) {
      expect(BULK_ORDER_TARGETS.includes(t)).toBe(false);
      expect(classifyOrderForBulk('PROCESSING', t).kind).toBe('skipped');
    }
  });
});

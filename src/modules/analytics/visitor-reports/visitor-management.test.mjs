import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bulkVisitorDeleteConfirmation, canonicalVisitorIds } from './visitor-management.policy.ts';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');

test('visitor management endpoints are Super Admin and visitor analytics permission protected', () => {
  const controller = read('./visitor-management.controller.ts');
  assert.match(controller, /@Roles\(Role\.SUPER_ADMIN\)/);
  assert.match(controller, /@RequirePermissions\('visitor_analytics\.view'\)/);
  assert.match(controller, /@Delete\('visitors\/:id'\)/);
  assert.match(controller, /@Post\('bulk-delete\/preview'\)/);
  assert.match(controller, /@Post\('bulk-delete'\)/);
  const dataController = read('./visitor-data.controller.ts');
  assert.match(dataController, /@Roles\(Role\.SUPER_ADMIN\)/);
  assert.match(dataController, /@Post\('retention\/cleanup'\)/);
  assert.match(dataController, /@Post\('data-export\/audit'\)/);
});

test('management list has bounded empty-state response metadata and page limits', () => {
  const service = read('./visitor-management.service.ts');
  assert.match(service, /data,\s*meta: \{ page: page\.page, pageSize: page\.pageSize, total, totalPages: Math\.max\(1, Math\.ceil\(total \/ page\.pageSize\)\), returned: data\.length, complete: page\.offset \+ data\.length >= total \}/);
  assert.match(service, /resolvePage\(q\.page, q\.pageSize\)/);
  assert.match(read('./visitor-report.policy.ts'), /MAX_PAGE_SIZE/);
});

test('individual deletion is count-confirmed, transactional, audited and retry-safe', () => {
  const service = read('./visitor-management.service.ts');
  assert.match(service, /this\.prisma\.\$transaction\(async \(tx\)/);
  assert.match(service, /visitor data changed after preview/i);
  assert.match(service, /visitor_analytics\.visitor_delete/);
  assert.match(service, /if \(prior\) return \{ success: true, deleted: prior\.after, alreadyApplied: true \}/);
  assert.match(service, /tx\.analyticsVisitor\.delete\(\{ where: \{ id: visitorId \} \}\)/);
});

test('selected visitor deletion is bounded, exact-count confirmed, cascaded and retry-safe', () => {
  const dto = read('./dto/visitor-management-query.dto.ts');
  const service = read('./visitor-management.service.ts');
  assert.match(dto, /@ArrayMaxSize\(50\).*@IsUUID\('4', \{ each: true \}\)/s);
  assert.match(service, /previewBulkDelete/);
  assert.match(service, /bulkVisitorDeleteConfirmation/);
  assert.match(service, /visitor_analytics\.visitor_bulk_delete/);
  assert.match(service, /tx\.analyticsVisitor\.deleteMany\(\{ where: \{ id: \{ in: visitorIds \} \} \}\)/);
  assert.match(service, /if \(prior\) return \{ success: true, deleted: prior\.after, alreadyApplied: true \}/);
  assert.match(service, /counts\.visitors !== visitorIds\.length/);
});

test('bulk confirmation is stable for the same sorted selection and binds exact related-record counts', () => {
  const counts = { visitors: 2, sessions: 3, pageViews: 8, events: 11 };
  const first = bulkVisitorDeleteConfirmation(['b', 'a'], counts);
  assert.equal(first, bulkVisitorDeleteConfirmation(['a', 'b'], counts));
  assert.notEqual(first, bulkVisitorDeleteConfirmation(['a', 'b'], { ...counts, events: 12 }));
  assert.deepEqual(canonicalVisitorIds(['b', 'a']), ['a', 'b']);
  assert.throws(() => canonicalVisitorIds(['a', 'a']), /invalid_visitor_selection/);
  assert.throws(() => canonicalVisitorIds([]), /invalid_visitor_selection/);
  assert.throws(() => canonicalVisitorIds(Array.from({ length: 51 }, (_, i) => String(i))), /invalid_visitor_selection/);
});

test('page-view and event date filters use their own activity timestamp, not session start', () => {
  const service = read('./visitor-management.service.ts');
  const exporter = read('./visitor-data-export.service.ts');
  assert.match(service, /viewedAt: \{ gte: range\.from, lt: range\.to \}, session: \{ is: attributionWhere \}/);
  assert.match(service, /occurredAt: \{ gte: range\.from, lt: range\.to \}, session: \{ is: attributionWhere \}/);
  assert.match(exporter, /viewedAt: w, session: \{ is: attributionFilter \}/);
  assert.match(exporter, /occurredAt: w, session: \{ is: attributionFilter \}/);
});

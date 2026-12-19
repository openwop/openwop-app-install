/**
 * ADR 0566 — notification retention: bounded rows, with open HITL approvals exempt.
 *
 * unique-kill: backend/typescript/src/notifications/retention.ts — dropping the open-interrupt / pending-approval exemption in `linkStateOf`, or the 2× dangling grace in `isExempt`, deletes rows this file keeps; no other test reaches this leg.
 *
 * On the SQLite store (`memory://`), through the same entry points the
 * retention tick and its dry run use (`pruneEngineTables`,
 * `reportRetentionDryRun`) plus the leg itself (`pruneNotificationRetention`):
 *  - OFF BY DEFAULT: with neither env knob set, nothing is deleted and nothing
 *    is audited, however old or numerous the rows;
 *  - the age window deletes rows past it, any status, and keeps fresh rows;
 *  - a row linked to an OPEN interrupt or a PENDING approval is never deleted,
 *    by either leg; once the link is resolved the row goes;
 *  - a DANGLING link (interrupt or approval gone) keeps the row only until it
 *    is twice the window old;
 *  - the cap evicts archived rows first, then read rows, oldest first, and
 *    NEVER an unread row, even when unread rows alone exceed the cap;
 *  - a held tenant's rows are untouched;
 *  - the dry run reports the same counts and deletes nothing;
 *  - every tenant that loses rows gets a `governance.retention.purged` audit
 *    row with feature `notifications`.
 *
 * Sabotage that turns it red (each run on this branch, see the PR's witnesses):
 * dropping `open = true` for an unresolved interrupt or a pending approval in
 * `linkStateOf`; replacing the dangling grace with `return false`; removing the
 * `x.status IN ('archived', 'read')` filter or flipping the archived-first CASE
 * in the SQLite cap query; defaulting either knob to a non-zero value.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { NotificationRecord, NotificationStatus } from '../src/types.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { setRetentionHold } from '../src/host/retentionHold.js';
import { pruneEngineTables, reportRetentionDryRun } from '../src/host/retentionSweepDaemon.js';
import { countNotificationRetention, pruneNotificationRetention } from '../src/notifications/retention.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * DAY).toISOString();
const KNOBS = ['OPENWOP_NOTIFICATIONS_RETENTION_DAYS', 'OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT', 'OPENWOP_RUN_RETENTION_DAYS', 'OPENWOP_WEBHOOK_DELIVERY_RETENTION_DAYS'];

let storage: Storage;
/** approvalId → its row, for the approvals lookup seam. */
let approvals: Map<string, { tenantId: string; status: string }>;
const lookupApproval = async (id: string) => approvals.get(id) ?? null;

function note(id: string, daysAgo: number, over: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    notificationId: id, tenantId: 't-1', type: 'system', priority: 'normal', status: 'read' as NotificationStatus,
    title: 't', message: 'm', createdAt: iso(daysAgo), ...over,
  };
}

async function seed(...rows: NotificationRecord[]): Promise<void> {
  for (const r of rows) await storage.insertNotification(r);
}

async function present(ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) if (await storage.getNotification(id)) out.push(id);
  return out;
}

/** An interrupt on a real run; `resolved` stamps it. */
async function interrupt(interruptId: string, resolved: boolean): Promise<void> {
  const runId = `run-${interruptId}`;
  await storage.insertRun({ runId, workflowId: 'wf', tenantId: 't-1', status: 'running', inputs: {}, metadata: {}, configurable: {}, createdAt: iso(1), updatedAt: iso(1) });
  await storage.insertInterrupt({ interruptId, runId, nodeId: 'gate', kind: 'approval', token: `tok-${interruptId}`, data: {}, createdAt: iso(1) });
  if (resolved) await storage.resolveInterrupt(interruptId, { action: 'accept' }, iso(0));
}

beforeEach(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  approvals = new Map();
  for (const k of KNOBS) delete process.env[k];
});
afterEach(() => { for (const k of KNOBS) delete process.env[k]; });

describe('off by default', () => {
  it('with neither knob set, pruneEngineTables deletes no notification and writes no audit row', async () => {
    await seed(note('ancient', 4000), note('arch', 400, { status: 'archived' }));
    for (let i = 0; i < 30; i++) await seed(note(`bulk-${i}`, 300 + i));

    const res = await pruneEngineTables({ storage }, NOW);
    expect(res.notifications).toBe(0);
    expect(await present(['ancient', 'arch', 'bulk-0', 'bulk-29'])).toEqual(['ancient', 'arch', 'bulk-0', 'bulk-29']);
    expect(await storage.listAudit({ actionPrefix: 'governance.retention.purged' })).toEqual([]);
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(0);
    expect((await reportRetentionDryRun({ storage }, NOW)).notifications).toBeNull();
  });

  it('a zero or junk value is off too', async () => {
    await seed(note('ancient', 4000));
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '0';
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = 'lots';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(0);
    expect(await present(['ancient'])).toEqual(['ancient']);
  });
});

describe('the age window', () => {
  it('deletes rows past the window whatever their status, keeps fresh ones, and audits per tenant', async () => {
    await seed(
      note('old-read', 200), note('old-unread', 190, { status: 'unread' }), note('old-arch', 181, { status: 'archived' }),
      note('fresh', 179), note('other-tenant-old', 300, { tenantId: 't-2' }),
    );
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';

    const res = await pruneEngineTables({ storage }, NOW);
    expect(res.notifications).toBe(4);
    expect(await present(['old-read', 'old-unread', 'old-arch', 'fresh', 'other-tenant-old'])).toEqual(['fresh']);

    const audit = await storage.listAudit({ actionPrefix: 'governance.retention.purged' });
    const byTenant = Object.fromEntries(audit.map((a) => [(a.payload as { tenantId: string }).tenantId, a]));
    expect(Object.keys(byTenant).sort()).toEqual(['t-1', 't-2']);
    expect(byTenant['t-1']).toMatchObject({
      resource: 'governance:t-1', outcome: 'success',
      payload: { feature: 'notifications', deleted: 3, byAge: 3, byCap: 0, cutoffIso: iso(180) },
    });
  });

  it('pages through more rows than one batch', async () => {
    for (let i = 0; i < 1203; i++) await seed(note(`n-${String(i).padStart(4, '0')}`, 400 + (i % 7)));
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1203);
  });

  it('never touches a held tenant', async () => {
    await seed(note('held-old', 400, { tenantId: 't-held' }), note('free-old', 400));
    await setRetentionHold('t-held', 'litigation');
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
    expect(await present(['held-old', 'free-old'])).toEqual(['held-old']);
  });
});

describe('the open-approval exemption', () => {
  it('keeps a row whose interrupt is open or whose approval is pending; deletes it once resolved', async () => {
    await interrupt('i-open', false);
    await interrupt('i-done', true);
    approvals.set('appr:pending', { tenantId: 't-1', status: 'pending' });
    approvals.set('appr:approved', { tenantId: 't-1', status: 'approved' });
    await seed(
      note('open-int', 500, { interruptId: 'i-open', status: 'unread' }),
      note('done-int', 500, { interruptId: 'i-done' }),
      note('open-appr', 500, { metadata: { approvalId: 'appr:pending' } }),
      note('done-appr', 500, { metadata: { approvalId: 'appr:approved' } }),
    );
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';

    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(2);
    expect(await present(['open-int', 'done-int', 'open-appr', 'done-appr'])).toEqual(['open-int', 'open-appr']);

    // The decision lands: now both go.
    await storage.resolveInterrupt('i-open', { action: 'accept' }, iso(0));
    approvals.set('appr:pending', { tenantId: 't-1', status: 'rejected' });
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(2);
    expect(await present(['open-int', 'open-appr'])).toEqual([]);
  });

  it('an approval of ANOTHER tenant does not protect the row (treated as dangling)', async () => {
    approvals.set('appr:x', { tenantId: 't-other', status: 'pending' });
    await seed(note('cross', 400, { metadata: { approvalId: 'appr:x' } }));
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
  });

  it('a lookup that throws keeps the row this tick', async () => {
    await seed(note('unknown', 500, { metadata: { approvalId: 'appr:boom' } }));
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';
    const boom = async (): Promise<never> => { throw new Error('approvals store down'); };
    expect(await pruneNotificationRetention({ storage, lookupApproval: boom }, NOW)).toBe(0);
    expect(await present(['unknown'])).toEqual(['unknown']);
  });
});

describe('the dangling-pointer grace (2 × the window)', () => {
  it('keeps a row whose link is gone until it is twice the window old', async () => {
    await seed(
      note('dangling-young', 300, { interruptId: 'i-gone' }),          // past 180, inside 360
      note('dangling-old', 361, { interruptId: 'i-gone-too' }),        // past 360
      note('dangling-appr-young', 359, { metadata: { approvalId: 'appr:gone' } }),
      note('dangling-appr-old', 400, { metadata: { approvalId: 'appr:gone' } }),
    );
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(2);
    expect(await present(['dangling-young', 'dangling-old', 'dangling-appr-young', 'dangling-appr-old']))
      .toEqual(['dangling-young', 'dangling-appr-young']);
  });
});

describe('the per-recipient cap', () => {
  it('evicts archived first, then read, oldest first; never unread', async () => {
    // u1: 3 unread + 2 read + 2 archived = 7 rows. Lowering the cap one row at a
    // time shows the order: both archived (oldest first), then the read rows.
    await seed(
      note('u1-unread-old', 50, { recipientUserId: 'u1', status: 'unread' }),
      note('u1-unread-2', 40, { recipientUserId: 'u1', status: 'unread' }),
      note('u1-unread-3', 30, { recipientUserId: 'u1', status: 'unread' }),
      note('u1-read-old', 45, { recipientUserId: 'u1', status: 'read' }),
      note('u1-read-new', 5, { recipientUserId: 'u1', status: 'read' }),
      note('u1-arch-new', 2, { recipientUserId: 'u1', status: 'archived' }),
      note('u1-arch-old', 20, { recipientUserId: 'u1', status: 'archived' }),
      // u2 is under the cap: untouched.
      note('u2-read', 90, { recipientUserId: 'u2' }),
    );
    // One over at a time would reveal the order: cap 6 → 1 over → the OLDEST ARCHIVED goes.
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '6';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
    expect(await present(['u1-arch-old'])).toEqual([]);
    // cap 5 → 1 over → the remaining archived row (newer than both read rows) goes before any read row.
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '5';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
    expect(await present(['u1-arch-new', 'u1-read-old', 'u1-read-new'])).toEqual(['u1-read-old', 'u1-read-new']);
    // cap 4 → the OLDER read row.
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '4';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
    expect(await present(['u1-read-old', 'u1-read-new'])).toEqual(['u1-read-new']);

    // cap 1 → 3 unread + 1 read = 3 over, but only the read row is evictable.
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '1';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
    expect(await present(['u1-unread-old', 'u1-unread-2', 'u1-unread-3', 'u1-read-new', 'u2-read']))
      .toEqual(['u1-unread-old', 'u1-unread-2', 'u1-unread-3', 'u2-read']);
    // A second tick finds nothing it may evict.
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(0);
  });

  it('skips an exempt row and takes the next one in eviction order', async () => {
    approvals.set('appr:pending', { tenantId: 't-1', status: 'pending' });
    await seed(
      note('arch-linked', 30, { recipientUserId: 'u1', status: 'archived', metadata: { approvalId: 'appr:pending' } }),
      note('arch-plain', 10, { recipientUserId: 'u1', status: 'archived' }),
      note('read-1', 20, { recipientUserId: 'u1' }),
    );
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '2';
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(1);
    expect(await present(['arch-linked', 'arch-plain', 'read-1'])).toEqual(['arch-linked', 'read-1']);
  });
});

describe('the dry run', () => {
  it('reports what both legs would delete and the exempt count, and deletes nothing', async () => {
    approvals.set('appr:pending', { tenantId: 't-1', status: 'pending' });
    await seed(
      note('old-1', 400), note('old-2', 300, { status: 'unread' }),
      note('old-exempt', 300, { metadata: { approvalId: 'appr:pending' } }),
      // u1: 4 rows (all fresh), cap 2 → 2 over: the archived one, then the read one.
      note('u1-a', 10, { recipientUserId: 'u1', status: 'archived' }),
      note('u1-r', 9, { recipientUserId: 'u1', status: 'read' }),
      note('u1-u1', 8, { recipientUserId: 'u1', status: 'unread' }),
      note('u1-u2', 7, { recipientUserId: 'u1', status: 'unread' }),
    );
    process.env.OPENWOP_NOTIFICATIONS_RETENTION_DAYS = '180';
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '2';

    const dry = await countNotificationRetention({ storage, lookupApproval }, NOW);
    expect(dry).toEqual({ ageWouldDelete: 2, capWouldDelete: 2, exempt: 1, tenants: 1, capped: false });
    // The tick's report carries the leg (the default approvals lookup finds no
    // such approval, so the linked row reads as dangling-but-young: still exempt).
    expect((await reportRetentionDryRun({ storage }, NOW)).notifications).toEqual({ ageWouldDelete: 2, capWouldDelete: 2, exempt: 1, tenants: 1, capped: false });
    expect(await present(['old-1', 'old-2', 'old-exempt', 'u1-a', 'u1-r', 'u1-u1', 'u1-u2']))
      .toEqual(['old-1', 'old-2', 'old-exempt', 'u1-a', 'u1-r', 'u1-u1', 'u1-u2']);
    expect(await storage.listAudit({ actionPrefix: 'governance.retention.purged' })).toEqual([]);

    // The real sweep then deletes exactly what was reported.
    expect(await pruneNotificationRetention({ storage, lookupApproval }, NOW)).toBe(4);
    expect(await present(['old-exempt', 'u1-u1', 'u1-u2'])).toEqual(['old-exempt', 'u1-u1', 'u1-u2']);
  });

  it('a knob that is off reports null for its leg', async () => {
    process.env.OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT = '2000';
    expect(await countNotificationRetention({ storage, lookupApproval }, NOW)).toEqual({ ageWouldDelete: null, capWouldDelete: 0, exempt: 0, tenants: 0, capped: false });
  });
});

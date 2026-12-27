/**
 * ADR 1178 — the data-subject request log and its deadline watch.
 *
 * Red when: a request is not due 30 days after receipt, or not flagged at 20 (1);
 * the watch misses a due request or flags a closed one (2); the answering export
 * or erasure opens a second row instead of completing the logged one, or the
 * completed row keeps the subject key (3); an answer nobody logged first is not
 * recorded (3); the eraser deletes the proof instead of dropping the key (4); the
 * console routes skip the admin check, accept a future receipt date, or the
 * admin export does not complete the logged request (5); ADR 1170 P4: a due
 * request does not notify the workspace's admins in the app, notifies while the
 * consent feature (the console's page) is off, notifies again every hour instead
 * of once per threshold, misses the overdue threshold, addresses a shared
 * workspace's notice to anyone but its admins, or carries the subject key (6).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  openDsarRequest, completeDsarRequest, listDsarRequests, checkDsarDeadlines, eraseSubjectDsarRequests, dsarSubjectHash, DSAR_DUE_DAYS,
  DSAR_PARTIAL_KEY_GRACE_DAYS,
} from '../src/host/dsarRequestLog.js';
import { subjectRightsCheck } from '../src/features/data-health/service.js';

const DAY = 86_400_000;
const uniq = (): string => `t1178-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

describe('ADR 1178 — the log', () => {
  beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });

  it('1. due 30 days after receipt; flagged from day 20; overdue after day 30', async () => {
    const T = uniq();
    const received = '2026-11-01T09:00:00.000Z';
    const r = await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:ann', channel: 'email', receivedAt: received });
    expect(r.dueAt).toBe(new Date(Date.parse(received) + DSAR_DUE_DAYS * DAY).toISOString());
    const at = (days: number): number => Date.parse(received) + days * DAY;
    expect((await listDsarRequests(T, at(5)))[0]?.urgency).toBe('ok');
    expect((await listDsarRequests(T, at(21)))[0]?.urgency).toBe('due-soon');
    expect((await listDsarRequests(T, at(31)))[0]?.urgency).toBe('overdue');
  });

  it('2. the watch counts open requests past day 20, never closed ones', async () => {
    const T = uniq();
    const received = new Date(Date.now() - 25 * DAY).toISOString();
    await openDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:bea', channel: 'email', receivedAt: received });
    const closed = await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:cal', channel: 'email', receivedAt: received });
    await completeDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:cal', channel: 'admin', ok: true });
    const mine = (await listDsarRequests(T)).filter((r) => r.urgency === 'due-soon' || r.urgency === 'overdue');
    expect(mine.map((r) => r.kind)).toEqual(['erasure']);
    expect((await listDsarRequests(T)).find((r) => r.id === closed.id)?.urgency).toBe('closed');
    expect(await checkDsarDeadlines()).toBeGreaterThanOrEqual(1);
  });

  it('2b. ADR 1227 D7: the subject-rights check counts requests past day 20 and overdue ones, counts only', async () => {
    const before = await subjectRightsCheck();
    const T = uniq();
    await openDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:dee', channel: 'email', receivedAt: new Date(Date.now() - 25 * DAY).toISOString() });
    await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:eve', channel: 'email', receivedAt: new Date(Date.now() - 35 * DAY).toISOString() });
    const after = await subjectRightsCheck();
    expect(after).toMatchObject({ id: 'subject-rights', status: 'attention', code: 'requests-due' });
    expect(after.params?.uncovered).toBe(0);
    expect(Number(after.params?.dueSoon)).toBe(Number(before.params?.dueSoon) + 1);
    expect(Number(after.params?.overdue)).toBe(Number(before.params?.overdue) + 1);
    // Past one page of 500: every request is counted, not only the first page.
    const received = new Date(Date.now() - 35 * DAY).toISOString();
    for (let i = 0; i < 501; i++) await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: `user:n${i}`, channel: 'email', receivedAt: received });
    expect(Number((await subjectRightsCheck()).params?.overdue)).toBe(Number(after.params?.overdue) + 501);
    // Counts only: no tenant id or subject key reaches the check.
    expect(JSON.stringify(after)).not.toContain(T);
    expect(JSON.stringify(after)).not.toContain('user:dee');
    // Before any request is due, the check reports the workspace-only stores, never `clean` while some exist.
    const early = await subjectRightsCheck(Date.parse('2000-01-01T00:00:00.000Z'));
    expect(early).toMatchObject({ status: 'info', code: 'tenant-only' });
    expect(Number(early.params?.tenantOnly)).toBeGreaterThan(0);
  });

  it('3. the answer completes the logged request and drops the key; an unlogged answer is recorded', async () => {
    const T = uniq();
    const logged = await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:dee', channel: 'email' });
    const done = await completeDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:dee', channel: 'admin', ok: true, rows: 12, failed: 0 });
    expect(done?.id).toBe(logged.id);
    expect(done).toMatchObject({ status: 'completed', outcome: { rows: 12, failed: 0 }, subjectHash: dsarSubjectHash(T, 'user:dee') });
    expect(done && 'subjectKey' in done).toBe(false);
    const fresh = await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:dee', channel: 'admin', ok: false, failed: 2 });
    expect(fresh?.id).not.toBe(logged.id);
    expect(fresh).toMatchObject({ status: 'partial', kind: 'erasure' });
    expect((await listDsarRequests(T)).length).toBe(2);
  });

  it('3b. DSAR-7: a partial answer keeps the key and stays owed by its due date; answering it again completes the same row', async () => {
    const T = uniq();
    const received = new Date(Date.now() - 25 * DAY).toISOString();
    const logged = await openDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:fay', channel: 'email', receivedAt: received });
    const partial = await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:fay', channel: 'admin', ok: false, failed: 1 });
    expect(partial).toMatchObject({ id: logged.id, status: 'partial', subjectKey: 'user:fay' });
    // Still owed: due soon by its date (day 25 of 30), never `closed`, and on the watch.
    const [row] = await listDsarRequests(T);
    expect(row).toMatchObject({ status: 'partial', urgency: 'due-soon', subjectKey: 'user:fay' });
    expect((await listDsarRequests(T, Date.parse(logged.dueAt) + 1))[0]?.urgency).toBe('overdue');
    const needAction = (rows: Awaited<ReturnType<typeof listDsarRequests>>): number => rows.filter((r) => r.status === 'open' || r.status === 'partial').length;
    expect(needAction(await listDsarRequests(T))).toBe(1);
    // A second partial answer updates the same row; a full answer completes it and drops the key.
    expect((await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:fay', channel: 'admin', ok: false, failed: 1 }))?.id).toBe(logged.id);
    const done = await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:fay', channel: 'admin', ok: true, rows: 3 });
    expect(done).toMatchObject({ id: logged.id, status: 'completed' });
    expect(done && 'subjectKey' in done).toBe(false);
    const after = await listDsarRequests(T);
    expect(after).toHaveLength(1);
    expect(needAction(after)).toBe(0);
    expect(after[0]?.urgency).toBe('closed');
  });

  it('3c. review #6455: a self-serve partial export is not owed and keeps no key; one an admin logged is', async () => {
    const T = uniq();
    const self = await completeDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:gus', channel: 'self', ok: false, rows: 4, failed: 1 });
    expect(self).toMatchObject({ status: 'partial', channel: 'self' });
    expect(self && 'subjectKey' in self).toBe(false);
    expect((await listDsarRequests(T, Date.now() + 40 * DAY))[0]?.urgency).toBe('closed');
    // An admin answer later does not complete the self-serve row: it records its own.
    const admin = await completeDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:gus', channel: 'admin', ok: true });
    expect(admin?.id).not.toBe(self?.id);
    // A request an admin logged and the person then exported partly is still owed, with the key.
    const logged = await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:hal', channel: 'email' });
    const answered = await completeDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:hal', channel: 'self', ok: false, failed: 1 });
    expect(answered).toMatchObject({ id: logged.id, status: 'partial', subjectKey: 'user:hal' });
    expect((await listDsarRequests(T, Date.parse(logged.dueAt) + 1)).find((r) => r.id === logged.id)?.urgency).toBe('overdue');
  });

  it('3d. review #6455: the watch drops a partial row\'s key 30 days past its due date, and the row stays owed', async () => {
    const T = uniq();
    const received = new Date(Date.now() - 100 * DAY).toISOString();
    const logged = await openDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:ivy', channel: 'email', receivedAt: received });
    await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:ivy', channel: 'admin', ok: false, failed: 1 });
    const due = Date.parse(logged.dueAt);
    await checkDsarDeadlines(due + (DSAR_PARTIAL_KEY_GRACE_DAYS - 1) * DAY);
    expect((await listDsarRequests(T))[0]).toMatchObject({ status: 'partial', subjectKey: 'user:ivy' });
    await checkDsarDeadlines(due + DSAR_PARTIAL_KEY_GRACE_DAYS * DAY + 1);
    const [row] = await listDsarRequests(T);
    expect(row).toMatchObject({ id: logged.id, status: 'partial', urgency: 'overdue', subjectHash: dsarSubjectHash(T, 'user:ivy') });
    expect(row && 'subjectKey' in row).toBe(false);
    // A later full answer still finds the row by hash and completes it.
    expect((await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey: 'user:ivy', channel: 'admin', ok: true }))?.id).toBe(logged.id);
  });

  it('4. the eraser drops the subject key and keeps the row', async () => {
    const T = uniq();
    await openDsarRequest({ tenantId: T, kind: 'access', subjectKey: 'user:eve', channel: 'email' });
    expect(await eraseSubjectDsarRequests(T, 'user:eve')).toEqual({ rowsTouched: 1 });
    const [row] = await listDsarRequests(T);
    expect(row?.subjectKey).toBeUndefined();
    expect(row?.subjectHash).toBe(dsarSubjectHash(T, 'user:eve'));
  });
});

interface Res<T> { status: number; body: T | undefined }
type Call = <T>(path: string, body?: unknown) => Promise<Res<T>>;

describe('ADR 1178 — the console routes', () => {
  let server: http.Server;
  let BASE = '';
  const client = (): { get: Call; post: Call } => {
    let cookie = '';
    const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const h = res.headers as { getSetCookie?: () => string[] };
      for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
      const text = res.status === 204 ? '' : await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as T) : undefined };
    };
    return { get: (p, b) => call('GET', p, b), post: (p, b) => call('POST', p, b) };
  };

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    const { createApp } = await import('../src/index.js');
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  }, 300_000);
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  it('5. log an emailed request, answer it with the export, see it completed; strangers and future dates refused', async () => {
    const owner = client();
    const login = await owner.post<{ user?: { userId?: string } }>('/host/openwop-app/test/login', { email: `dsar-log-${Date.now()}@acme.test` });
    expect(login.status).toBe(201);
    const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
    const base = `/host/openwop-app/consent/orgs/${org.body!.orgId}`;
    const subjectKey = 'person@example.test';

    const future = await owner.post(`${base}/dsar-requests`, { kind: 'access', subjectKey, receivedAt: new Date(Date.now() + 5 * DAY).toISOString() });
    expect(future.status).toBe(400);
    const bad = await owner.post(`${base}/dsar-requests`, { kind: 'rectify', subjectKey });
    expect(bad.status).toBe(400);
    const created = await owner.post<{ request: { id: string; status: string } }>(`${base}/dsar-requests`, { kind: 'access', subjectKey });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body?.request.status).toBe('open');

    const exp = await owner.get(`${base}/subjects/${encodeURIComponent(subjectKey)}/export`);
    expect(exp.status).toBe(200);
    const list = await owner.get<{ requests: Array<{ id: string; status: string; urgency: string; subjectKey?: string }> }>(`${base}/dsar-requests`);
    expect(list.status).toBe(200);
    const row = list.body?.requests.find((r) => r.id === created.body?.request.id);
    expect(row).toMatchObject({ status: 'completed', urgency: 'closed' });
    expect(row?.subjectKey).toBeUndefined();

    const stranger = client();
    await stranger.post('/host/openwop-app/test/login', { email: `dsar-stranger-${Date.now()}@acme.test` });
    expect([403, 404]).toContain((await stranger.get(`${base}/dsar-requests`)).status);
    expect([403, 404]).toContain((await stranger.post(`${base}/dsar-requests`, { kind: 'access', subjectKey })).status);
  });

  it('6. ADR 1170 P4: a due request notifies the admins once per threshold, only while the consent console is on, never naming the person', async () => {
    const { hostExtStorage } = await import('../src/host/hostExtPersistence.js');
    const { installDsarDueNotifier, DSAR_DUE_NOTICE_TYPE } = await import('../src/host/dsarDueNotify.js');
    const { setDsarDueNotifier } = await import('../src/host/dsarRequestLog.js');
    const { saveConfig } = await import('../src/host/featureToggles/service.js');
    const { getToggleDefault } = await import('../src/host/featureToggles/registry.js');
    const storage = hostExtStorage();
    installDsarDueNotifier(storage);
    const consent = getToggleDefault('consent')!;
    try {
      const T = `ws:t1170p4-${Date.now().toString(36)}`;
      const P = `user:t1170p4-${Date.now().toString(36)}`;
      const subjectKey = 'secret-person@example.test';
      const received = new Date(Date.now() - 25 * DAY).toISOString();
      const req = await openDsarRequest({ tenantId: T, kind: 'erasure', subjectKey, channel: 'email', receivedAt: received });
      await openDsarRequest({ tenantId: P, kind: 'access', subjectKey, channel: 'email', receivedAt: received });
      const notices = async (t: string) => (await storage.listNotifications({ tenantId: t, includeArchived: true })).filter((n) => n.type === DSAR_DUE_NOTICE_TYPE);

      // The console is off (the default): the log line only, no notice.
      await saveConfig({ ...consent, status: 'off' }, 'test');
      expect(await checkDsarDeadlines()).toBeGreaterThanOrEqual(2);
      expect(await notices(T)).toEqual([]);

      // On: one `due-soon` notice, to the shared workspace's admins; the next hours add none.
      await saveConfig({ ...consent, status: 'on' }, 'test');
      await checkDsarDeadlines();
      await checkDsarDeadlines();
      let rows = await notices(T);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ recipientRole: 'admin', priority: 'normal', actionUrl: '/consent', metadata: { requestId: req.id, kind: 'erasure', threshold: 'due-soon' } });
      expect(rows[0]!.recipientUserId).toBeUndefined();
      // A personal workspace's notice goes to its owner (the personal broadcast).
      const personal = await notices(P);
      expect(personal).toHaveLength(1);
      expect(personal[0]!.recipientRole).toBeUndefined();

      // Past the due date: one `overdue` notice more, high priority; then none again.
      const later = Date.parse(req.dueAt) + DAY;
      await checkDsarDeadlines(later);
      await checkDsarDeadlines(later + 3_600_000);
      rows = await notices(T);
      expect(rows.map((n) => (n.metadata as { threshold?: string }).threshold).sort()).toEqual(['due-soon', 'overdue']);
      expect(rows.find((n) => (n.metadata as { threshold?: string }).threshold === 'overdue')?.priority).toBe('high');
      // Nothing about the person: not in the title, the message or the metadata.
      expect(JSON.stringify([...rows, ...personal])).not.toContain(subjectKey);
      expect(JSON.stringify(rows)).not.toContain(req.subjectHash);

      // An answered request is not announced.
      await completeDsarRequest({ tenantId: T, kind: 'erasure', subjectKey, channel: 'admin', ok: true });
      await checkDsarDeadlines(later + 2 * 3_600_000);
      expect(await notices(T)).toHaveLength(2);
    } finally {
      setDsarDueNotifier(null);
      await saveConfig({ ...consent }, 'test');
    }
  });
});

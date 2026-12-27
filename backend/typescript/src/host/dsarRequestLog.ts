/**
 * ADR 1178 — the data-subject request log (GDPR Art. 12(3): answer within one
 * month).
 *
 * Every access request (ADR 1170 export) and erasure request (the consent
 * console's erase door) is recorded here per workspace, with when it was
 * received and when it is due. A request that arrived by email is logged by an
 * admin first and is completed by the export or erasure that answers it. An
 * hourly watch logs `dsar_request_due` for every open request older than
 * `DSAR_ALERT_AFTER_DAYS`, so a forgotten request is noticed before the
 * deadline, not after. ADR 1170 P4: the same tick also notifies the
 * workspace's admins in the app (`dsarDueNotify.ts`), once per threshold.
 *
 * Personal data: the row keeps the subject key only while the request is open
 * or partly answered (DSAR-7: a partial answer is still owed, and the admin
 * needs the key to answer it again), because the admin needs it to answer.
 * Full completion drops it and keeps the
 * tenant-salted hash, so the log can prove a request was answered without
 * naming the person afterwards. A subject erasure drops the key from every row
 * for that person (`eraseSubjectDsarRequests`).
 *
 * Review of #6455 (ADR 1178 correction, 2026-11-30): only a request an admin
 * logged or answered is owed after a partial answer. A self-serve partial
 * export is recorded `partial` without the key and is closed, as before
 * DSAR-7. And the deadline watch drops the key from a partial row once it is
 * `DSAR_PARTIAL_KEY_GRACE_DAYS` past its due date, so a request nobody
 * finishes does not keep the key for ever.
 */
import { randomUUID } from 'node:crypto';
import { dsarSubjectHash } from './dsarSubjectHash.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { createLogger } from '../observability/logger.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { subjectKeyForms } from './subjectErasureRedaction.js';

const log = createLogger('host.dsarRequestLog');
const DAY_MS = 86_400_000;

/** The statutory answer window. */
export const DSAR_DUE_DAYS = 30;
/** Alert once a request has been open this long. */
export const DSAR_ALERT_AFTER_DAYS = 20;
/** A partial row keeps its subject key at most this long past its due date. */
export const DSAR_PARTIAL_KEY_GRACE_DAYS = 30;

export type DsarKind = 'access' | 'erasure';
export type DsarChannel = 'self' | 'admin' | 'email';

export interface DsarRequest {
  id: string;
  tenantId: string;
  kind: DsarKind;
  channel: DsarChannel;
  /** Tenant-salted SHA-256 prefix; stays after completion. */
  subjectHash: string;
  /** Present only while the request is open, or partly answered and still owed
   *  (DSAR-7; never on a self-serve partial), and at most
   *  `DSAR_PARTIAL_KEY_GRACE_DAYS` past the due date. */
  subjectKey?: string;
  receivedAt: string;
  dueAt: string;
  status: 'open' | 'completed' | 'partial';
  completedAt?: string;
  /** What the answer did, without personal data. */
  outcome?: { rows?: number; failed?: number };
}

/** Same derivation as the consent feature's `hashSubjectKey` (moved to its own
 *  module so the erasure fan-out can log it without an import cycle). */
export { dsarSubjectHash };

const requests = new DurableCollection<DsarRequest>('dsar:request', (r) => `${r.tenantId}:${r.id}`, undefined, (r) => r.tenantId);
declareCollection('dsar:request', { // ADR 1169 P2
  owner: 'host', description: 'A data-subject access or erasure request: when it arrived, when it is due, and how it was answered', tenantKey: 'indexed', pii: ['subjectKey'], erasure: 'eraser',
  eraser: 'eraseSubjectDsarRequests',
  retention: { kind: 'permanent', reason: 'kept as proof the request was answered; the subject key is dropped on completion or erasure' },
});

export interface DsarStatusView extends DsarRequest {
  /** `due-soon` once open past the alert threshold, `overdue` past the due date. */
  urgency: 'ok' | 'due-soon' | 'overdue' | 'closed';
}

/** Still owed: open, or partly answered on a request an admin logged or
 *  answered. A self-serve partial export is not an owed request (review of
 *  #6455): the person can export again, and nobody logged a request. */
function isOwed(r: DsarRequest): boolean {
  return r.status === 'open' || (r.status === 'partial' && r.channel !== 'self');
}

function urgencyOf(r: DsarRequest, now: number): DsarStatusView['urgency'] {
  // DSAR-7 — a partly answered request is still owed by its due date.
  if (!isOwed(r)) return 'closed';
  if (now >= Date.parse(r.dueAt)) return 'overdue';
  if (now >= Date.parse(r.receivedAt) + DSAR_ALERT_AFTER_DAYS * DAY_MS) return 'due-soon';
  return 'ok';
}

/** Log a request as received (open). Used for requests that arrive outside the
 *  app (email, post); the answering export or erasure completes it. */
export async function openDsarRequest(input: { tenantId: string; kind: DsarKind; subjectKey: string; channel: DsarChannel; receivedAt?: string }): Promise<DsarRequest> {
  const receivedMs = input.receivedAt ? Date.parse(input.receivedAt) : Date.now();
  if (!Number.isFinite(receivedMs)) throw new Error('openDsarRequest: receivedAt is not a date');
  const row: DsarRequest = {
    id: randomUUID(),
    tenantId: input.tenantId,
    kind: input.kind,
    channel: input.channel,
    subjectHash: dsarSubjectHash(input.tenantId, input.subjectKey),
    subjectKey: input.subjectKey,
    receivedAt: new Date(receivedMs).toISOString(),
    dueAt: new Date(receivedMs + DSAR_DUE_DAYS * DAY_MS).toISOString(),
    status: 'open',
  };
  await requests.put(row);
  return row;
}

/**
 * Record that a request was answered: completes the oldest open or partly
 * answered (DSAR-7) request of this kind for this subject in this tenant, or
 * records a new, already-completed one
 * when nobody logged it first (a self-serve export, an erasure from the
 * console). Returns the row written. Never throws into the caller's response:
 * a log failure is logged, the answer stands.
 */
export async function completeDsarRequest(input: {
  tenantId: string; kind: DsarKind; subjectKey: string; channel: DsarChannel; ok: boolean; rows?: number; failed?: number;
}): Promise<DsarRequest | null> {
  try {
    const hash = dsarSubjectHash(input.tenantId, input.subjectKey);
    const now = new Date().toISOString();
    const open = (await requests.listByPrefix(`${input.tenantId}:`))
      .filter((r) => isOwed(r) && r.kind === input.kind && r.subjectHash === hash)
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const base: DsarRequest = open[0] ?? {
      id: randomUUID(), tenantId: input.tenantId, kind: input.kind, channel: input.channel, subjectHash: hash,
      receivedAt: now, dueAt: new Date(Date.now() + DSAR_DUE_DAYS * DAY_MS).toISOString(), status: 'open',
    };
    const { subjectKey: _drop, ...rest } = base;
    // DSAR-7 — a partial answer keeps the key, so the request can be answered
    // again; only a full answer drops it. Not on a self-serve partial, which
    // is not owed (`isOwed`): its row keeps only the hash, as before DSAR-7.
    const keepKey = !input.ok && rest.channel !== 'self';
    const done: DsarRequest = {
      ...rest,
      ...(keepKey ? { subjectKey: input.subjectKey } : {}),
      status: input.ok ? 'completed' : 'partial',
      completedAt: now,
      outcome: { ...(input.rows !== undefined ? { rows: input.rows } : {}), ...(input.failed !== undefined ? { failed: input.failed } : {}) },
    };
    await requests.put(done);
    return done;
  } catch (err) {
    log.warn('dsar_request_log_failed', { tenantId: input.tenantId, kind: input.kind, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** A tenant's requests, newest first, with urgency. */
export async function listDsarRequests(tenantId: string, now: number = Date.now()): Promise<DsarStatusView[]> {
  const rows = await requests.listByPrefix(`${tenantId}:`);
  return rows.map((r) => ({ ...r, urgency: urgencyOf(r, now) })).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

/** Every open request past the alert threshold, of the rows one watch tick read. */
function dueDsarRequests(rows: readonly DsarRequest[], now: number): DsarStatusView[] {
  return rows
    .map((r) => ({ ...r, urgency: urgencyOf(r, now) }))
    .filter((r) => r.urgency === 'due-soon' || r.urgency === 'overdue');
}

/** Review of #6455 — drop the subject key from every partial row that is
 *  `DSAR_PARTIAL_KEY_GRACE_DAYS` past its due date. The row stays `partial`
 *  and owed; a later answer still finds it by hash. It works on the rows the
 *  watch tick already read (ADR 1180 DOC-5: one cross-tenant scan per tick, not
 *  one per pass) and returns them as they are now stored. */
async function dropExpiredPartialDsarKeys(rows: readonly DsarRequest[], now: number): Promise<DsarRequest[]> {
  let dropped = 0;
  const out: DsarRequest[] = [];
  for (const r of rows) {
    if (r.status !== 'partial' || r.subjectKey === undefined || now < Date.parse(r.dueAt) + DSAR_PARTIAL_KEY_GRACE_DAYS * DAY_MS) {
      out.push(r);
      continue;
    }
    const { subjectKey: _drop, ...rest } = r;
    await requests.put(rest);
    out.push(rest);
    dropped += 1;
  }
  if (dropped > 0) log.info('dsar_partial_keys_dropped', { count: dropped });
  return out;
}

/** ADR 1170 P4 — who is told about due requests in the app (`dsarDueNotify.ts`).
 *  Installed at boot with the storage it claims on; unset (tests, a host that
 *  never installs it) means the log line only. */
type DueNotifier = (due: readonly DsarStatusView[], now: number) => Promise<number>;
let dueNotifier: DueNotifier | null = null;
export function setDsarDueNotifier(fn: DueNotifier | null): void { dueNotifier = fn; }

/**
 * ADR 1227 D7 — open requests past day 20 (`dueSoon`) or past their due date
 * (`overdue`), across workspaces: counts only. The Data Health `subject-rights`
 * check reads this; it is the same rule as the watch below.
 */
export async function dsarDueCounts(now: number = Date.now()): Promise<{ overdue: number; dueSoon: number }> {
  const counts = { overdue: 0, dueSoon: 0 };
  // Page by page: a count needs no more than one page of requests in memory (ADR 1180).
  for (let afterId: string | undefined; ;) {
    const page = await requests.listByPrefixPage('', { ...(afterId !== undefined ? { afterId } : {}), limit: 500 });
    for (const r of dueDsarRequests(page.items, now)) {
      if (r.urgency === 'overdue') counts.overdue += 1;
      else if (r.urgency === 'due-soon') counts.dueSoon += 1;
    }
    if (page.lastId === undefined) return counts;
    afterId = page.lastId;
  }
}

/** One watch tick: drops expired partial keys, then one warning per tenant
 *  with due requests, then the in-app notices (ADR 1170 P4). Returns how many
 *  are due. */
export async function checkDsarDeadlines(now: number = Date.now()): Promise<number> {
  const rows = await dropExpiredPartialDsarKeys(await requests.list(), now);
  const due = dueDsarRequests(rows, now);
  const byTenant = new Map<string, DsarStatusView[]>();
  for (const r of due) byTenant.set(r.tenantId, [...(byTenant.get(r.tenantId) ?? []), r]);
  for (const [tenantId, rows] of byTenant) {
    log.warn('dsar_request_due', {
      tenantId,
      overdue: rows.filter((r) => r.urgency === 'overdue').length,
      dueSoon: rows.filter((r) => r.urgency === 'due-soon').length,
      oldestDueAt: rows.map((r) => r.dueAt).sort()[0],
    });
  }
  if (dueNotifier && due.length > 0) {
    try { await dueNotifier(due, now); } catch (err) {
      log.warn('dsar_due_notify_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return due.length;
}

/** Start the hourly deadline watch. Background worker: runs under the worker contract (ADR 0650). */
export function startDsarDeadlineWatch(intervalMs: number = 3_600_000, sweeps: ReadonlyArray<() => Promise<unknown>> = []): { stop: () => void } {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      try { await checkDsarDeadlines(); } catch (err) {
        log.warn('dsar_deadline_watch_failed', { error: err instanceof Error ? err.message : String(err) });
      }
      // ADR 1170 P3 — DSAR housekeeping on the same hourly tick (no second daemon):
      // `index.ts` passes `sweepExpiredSubjectExports`. Each runs on its own, so one
      // failing never skips another or the deadline check.
      for (const sweep of sweeps) {
        try { await sweep(); } catch (err) {
          log.warn('dsar_sweep_failed', { error: err instanceof Error ? err.message : String(err) });
        }
      }
    } finally { running = false; }
  };
  const timer = setInterval(() => { void runUnderWorkerContract(tick, { job: 'dsar-request-sweep' }); }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** DSAR eraser: drop the subject key from every request row for this person,
 *  keeping the rows (they are the proof the request was answered). */
export async function eraseSubjectDsarRequests(tenantId: string, subjectKey: string): Promise<{ rowsTouched: number }> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const forms = subjectKeyForms(subjectKey).forms;
  let rowsTouched = 0;
  for (const r of await requests.listByPrefix(`${tenantId}:`)) {
    if (r.subjectKey !== undefined && forms.has(r.subjectKey)) {
      const { subjectKey: _drop, ...rest } = r;
      await requests.put(rest);
      rowsTouched += 1;
    }
  }
  return { rowsTouched };
}

/** Register the DSAR-log eraser (idempotent; called from the host-erasers boot step). */
export function registerDsarRequestLogErasure(): void {
  registerSubjectEraser(eraseSubjectDsarRequests);
  registerSubjectExporter(exportSubjectDsarRequests, { mirrors: ['eraseSubjectDsarRequests'] });
}

/** ADR 1170/1178 — a person's own request history: every row whose key, or
 *  whose hash under any key form, is theirs (a completed row keeps only the
 *  hash). The subject key itself is not repeated in the export. */
export async function exportSubjectDsarRequests(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const hashes = new Set([...forms].map((f) => dsarSubjectHash(tenantId, f)));
  const rows = (await requests.listByPrefix(`${tenantId}:`))
    .filter((r) => (r.subjectKey !== undefined && forms.has(r.subjectKey)) || hashes.has(r.subjectHash))
    .map(({ subjectKey: _k, ...rest }) => rest);
  return rows.length ? { dataSubjectRequests: rows } : {};
}

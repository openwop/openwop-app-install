/**
 * Executive-Assistant memory graph (ADR 0023 — host-extension, best-effort).
 *
 * The ONE new owned concept of the assistant feature: a structured entity graph
 * (Commitment / Decision / Meeting / StakeholderProfile)
 * layered OVER the existing owners — people resolve to CRM contacts (PersonRef),
 * action items project onto the host.kanban board, and unstructured sources live
 * in the `kb` feature (SourceRef.kbDocumentId). This module owns the graph only.
 *
 * The PendingAction queue that used to live here moved to `host/actionQueue/`
 * (core-shrink S10, ADR 1241 P5): it is shared substrate (service-desk replies
 * ride it too), not the assistant's product.
 *
 * Storage follows the CSM precedent: one `DurableCollection` per entity keyed by
 * the entity id, every accessor tenant-GUARDED (CTI-1 — a cross-tenant id reads
 * as not-found, never an existence leak). Tenant = the caller's active workspace
 * (ADR 0015); entities carry `tenantId` so `reassignTenant` auto-rekeys them on
 * anon→personal adoption.
 */

import { createHash } from 'node:crypto';
import { DurableCollection, hostExtStorage } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { createCard, deleteCard, getBoard, getCard, getPersonalBoard, type KanbanCard } from '../../host/kanbanService.js';
import { deadlineProximityOf, priorityScore, scoreToCardPriority, PRIORITY_PROFILES } from './prioritization.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import { __resetActionQueueStore, type SourceRef } from '../../host/actionQueue/store.js';

const log = createLogger('features.assistant');

// ─── value objects (embedded, never stored standalone) ──────────────────────

/** Who a commitment/decision is about. People are owned by CRM, not here. */
export type PersonRef =
  | { kind: 'crm-contact'; orgId: string; contactId: string }
  /** The workspace itself: a shared record, not one person's. */
  | { kind: 'self' }
  /** One member of the workspace, by user subject. Private to them (`commitmentAccess.ts`).
   *  Set from who is acting, never from what a model or a node says. */
  | { kind: 'member'; subject: string }
  | { kind: 'email'; address: string };

// The cross-layer link type moved to the host queue with the pending actions
// (core-shrink S10); the graph entities below still carry it.
export type { SourceRef } from '../../host/actionQueue/store.js';

// ─── entities ───────────────────────────────────────────────────────────────

// ADR 0820 §8 item 4 (core-audit §2b.4a) — the assistant's own `Project` entity
// (`assistant:project`) is RETIRED: it was a second, parallel Project model beside
// the core `projects` feature, its frontend was already gone, and prod held 0 rows
// (MEASURED read-only 2026-10-05). `projectId` on a commitment / decision is now an
// optional link to a CORE project (`projects:project`, the id the CoS agent reads
// from `openwop:projects.list`). It is an opaque tenant-local filter key: nothing
// here reads the project through it, so it grants no project access.

export type CommitmentStatus = 'open' | 'in-progress' | 'blocked' | 'done' | 'dropped';

export interface Commitment {
  commitmentId: string;
  tenantId: string;
  projectId?: string;
  owner: PersonRef;
  description: string;
  dueAt?: string;
  status: CommitmentStatus;
  confidence: number; // 0..1 extraction confidence
  source: SourceRef;
  kanbanCardId?: string; // back-ref to the projected card (Loop 3)
  /** ADR 0023 §11 Q4 — true when the projected card has diverged from this
   *  source (the human hand-edited the card, or the source was re-extracted) and
   *  the two no longer agree. The card is principal-owned (manual edits win); the
   *  projection only FLAGS the drift, never overwrites. */
  driftsFromSource?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Decision {
  decisionId: string;
  tenantId: string;
  projectId?: string;
  statement: string;
  decidedAt: string;
  decidedBy: PersonRef;
  rationale?: string;
  source: SourceRef;
  supersedesDecisionId?: string;
  createdAt: string;
}

export interface Meeting {
  meetingId: string;
  tenantId: string;
  calendarEventId: string;
  title: string;
  startAt: string;
  endAt?: string;
  attendees: PersonRef[];
  prepBriefRef?: string;
  transcriptKbDocId?: string;
  decisionIds: string[];
  commitmentIds: string[];
  createdAt: string;
}

export interface StakeholderProfile {
  stakeholderId: string;
  tenantId: string;
  person: PersonRef;
  importance: number; // 0..100
  intendedCadenceDays?: number;
  lastMeaningfulContactAt?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * The outbound action kinds the ASSISTANT surface + chat tools may enqueue — the
 * ONE SSoT for that allowlist (COS-9). `servicedesk.reply` is deliberately absent:
 * it is the service-desk feature's kind, enqueued on its own path, never through
 * `ctx.features.assistant.enqueueAction`. Both the agent-tool lane
 * (`agentTools.ts`) and the surface lane (`surface.ts`) validate node/model-supplied
 * `kind` against this list before storing a row, so an unknown kind is a typed
 * rejection at the surface owner rather than a bare cast that fails closed later.
 */
export const ENQUEUEABLE_ACTION_KINDS = ['email.send', 'calendar.invite', 'calendar.reschedule', 'nudge'] as const;
export type EnqueueableActionKind = (typeof ENQUEUEABLE_ACTION_KINDS)[number];

// ─── stores ─────────────────────────────────────────────────────────────────

/**
 * COS-1 (found while adding `tenantOf`) — a NAMESPACE-PREFIX COLLISION that has
 * been live since the ADR 0029 indexes were added.
 *
 * `DurableCollection` keys rows `hostext:<namespace>:<id>` and `list()` is a
 * prefix scan. `assistant:commitment` is a STRICT PREFIX of
 * `assistant:commitment:by-tenant` and `assistant:commitment:by-status`, so
 * `commitments.list()` has always returned the two INDEX collections' rows as
 * well — `{ixId, commitmentId}` objects with no `tenantId`, no `status`, no
 * `source`. Every read path hid it behind `.filter(c => c.tenantId === tenantId)`,
 * which drops them silently. `backfillCommitmentIndexes()` does NOT filter, and
 * it runs unconditionally at every boot: it has been writing index rows keyed
 * `undefined:cmt:…` for each of them. Harmless (no prefix scan ever matches
 * `undefined:`) but real garbage, and it would have become a hard failure the
 * moment `tenantOf` landed — `idxKey` throws on an empty tenant, by design, so
 * "a defective write fails loud at the source".
 *
 * The cure is a row VALIDATOR rather than a rename: renaming the index
 * namespaces would be a data migration, and the validator is what the
 * collection's third parameter exists for. A row that does not carry a string
 * `tenantId` is not a Commitment, so `list()` skips it — which fixes the
 * backfill too.
 */
export function isCommitmentRow(parsed: unknown): Commitment | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const row = parsed as Partial<Commitment>;
  return typeof row.tenantId === 'string' && row.tenantId.length > 0 && typeof row.commitmentId === 'string'
    ? (parsed as Commitment)
    : null;
}

// COS-7 / COS-1 — every entity store declares its TENANT EXTRACTOR (the optional
// 4th argument). Two things follow, and the second is why this landed with the
// eraser rather than as a performance tidy-up:
//
//  1. ADR 0284 tenant teardown stops falling back to the raw-JSON probe, and the
//     index-slice sweep at `purgeTenantRows` actually runs for these namespaces.
//  2. `listForTenantIndexed(tenantId)` becomes available — a BOUNDED, and more
//     importantly COMPLETE, enumeration of a tenant's rows. `features/assistant/
//     erasure.ts` needs completeness above all, and `listCommitments` USED to
//     read the ADR 0029 secondary index EXCLUSIVELY — so a row missing from that
//     hand-maintained index was invisible to it (COS-4), and an eraser that
//     walked it would have reported success over rows it never saw.
//     `ensureTenantIndex()` back-fills the tenant marker for every pre-existing
//     row on first use (guarded by a DURABLE sentinel, so once fleet-wide, never
//     per boot), so the walk is complete on a store that predates this line.
//     COS-4 (below) closed the gap for the read path too: `listCommitments` now
//     reads THROUGH `listForTenantIndexed`, so the completeness guarantee the
//     eraser relies on is the same one every task-list / briefing / health /
//     board read now enjoys.
//
// `features/assistant/erasure.ts` re-declares handles over the SAME five
// namespaces with the SAME key + tenant functions (the `features/crm/erasure.ts`
// precedent — the erasure seam must not widen six public surfaces). Those two
// declarations MUST stay identical; `test/assistant-erasure.test.ts` asserts it.
const commitments = new DurableCollection<Commitment>('assistant:commitment', (c) => c.commitmentId, isCommitmentRow, (c) => c.tenantId);
declareCollection('assistant:commitment', { // ADR 1169 P2
  owner: 'assistant', description: 'A commitment the executive assistant extracted or recorded: owner, description, due date, status, extraction confidence, the source it came from and the kanban card it projects to', tenantKey: 'indexed', pii: ['owner', 'description', 'source'], erasure: 'eraser', eraser: 'eraseAssistantSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the commitment' },
});
const decisions = new DurableCollection<Decision>('assistant:decision', (d) => d.decisionId, undefined, (d) => d.tenantId);
declareCollection('assistant:decision', { // ADR 1169 P2
  owner: 'assistant', description: 'A recorded decision: statement, who decided, rationale, the source it came from and the decision it supersedes', tenantKey: 'indexed', pii: ['decidedBy', 'statement', 'rationale', 'source'], erasure: 'eraser', eraser: 'eraseAssistantSubject', retention: { kind: 'permanent', reason: 'the product has no delete path; removed by tenant teardown' },
});
const meetings = new DurableCollection<Meeting>('assistant:meeting', (m) => m.meetingId, undefined, (m) => m.tenantId);
declareCollection('assistant:meeting', { // ADR 1169 P2
  owner: 'assistant', description: 'A meeting the assistant tracks: calendar event id, title, times, attendees, prep brief and transcript links, and the decisions and commitments it produced', tenantKey: 'indexed', pii: ['attendees', 'title', 'transcriptKbDocId'], erasure: 'eraser', eraser: 'eraseAssistantSubject', retention: { kind: 'permanent', reason: 'the product has no delete path; removed by tenant teardown' },
});
const stakeholders = new DurableCollection<StakeholderProfile>('assistant:stakeholder', (s) => s.stakeholderId, undefined, (s) => s.tenantId);
declareCollection('assistant:stakeholder', { // ADR 1169 P2
  owner: 'assistant', description: 'A stakeholder profile: the person, importance, intended contact cadence, last meaningful contact and notes', tenantKey: 'indexed', pii: ['person', 'notes'], erasure: 'eraser', eraser: 'eraseAssistantSubject', retention: { kind: 'permanent', reason: 'the product has no delete path; removed by subject erasure or tenant teardown' },
});

// ─── commitment secondary indexes (ADR 0029, pulled forward with T2) ────────
//
// Commitment ids are content-hash digests (NOT tenant-prefixed), so the list
// hot paths — the board projection, the briefing, the ingestion dedup sweep —
// were full cross-tenant scans filtered in memory. These write-through index
// collections embed the query dimensions in their row ids. Maintained by every
// commitment write below.
//
// COS-4 — these hand-maintained indexes are NO LONGER the read authority.
// `listCommitments` reads through the base collection's built-in `tenantOf`
// secondary index (`listForTenantIndexed`), which is COMPLETE by construction
// (marker written before the row on every `put()`, back-filled once via a
// DURABLE sentinel, self-healing on stale markers). A row could go missing from
// these ADR 0029 rows (a legacy pre-index row, a lost index write, the old
// per-boot backfill-race window) and be silently invisible; the built-in index
// cannot lose a row that way. They remain maintained-on-write purely so their
// tenant-teardown purge (`purgeTenantAssistantIndexes`, PMXWF-1 / ADR 0590) and
// the drift telemetry in `listCommitments` (`assistant_index_miss`) stay honest.
// The by-source dedup path needs no index: the commitmentId is already DERIVED
// from (tenant, source hash, description).

interface CommitmentIndexRow {
  ixId: string;
  commitmentId: string;
}

const commitmentsByTenant = new DurableCollection<CommitmentIndexRow>('assistant:commitment:by-tenant', (r) => r.ixId);
declareCollection('assistant:commitment:by-tenant', { // ADR 1169 P2
  owner: 'assistant', description: 'The per-tenant index row of one commitment', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept while its commitment exists; deleted with it' }, references: [{ field: 'commitmentId', target: 'assistant:commitment', onDelete: 'cascade' }],
});
const commitmentsByStatus = new DurableCollection<CommitmentIndexRow>('assistant:commitment:by-status', (r) => r.ixId);
declareCollection('assistant:commitment:by-status', { // ADR 1169 P2
  owner: 'assistant', description: 'The per-tenant, per-status index row of one commitment', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'moved on each status change; deleted with its commitment' }, references: [{ field: 'commitmentId', target: 'assistant:commitment', onDelete: 'cascade' }],
});

const tenantIxIdOf = (tenantId: string, commitmentId: string): string => `${tenantId}:${commitmentId}`;
const statusIxIdOf = (tenantId: string, status: CommitmentStatus, commitmentId: string): string =>
  `${tenantId}:${status}:${commitmentId}`;

async function indexCommitment(next: Commitment, prevStatus?: CommitmentStatus): Promise<void> {
  await commitmentsByTenant.put({ ixId: tenantIxIdOf(next.tenantId, next.commitmentId), commitmentId: next.commitmentId });
  if (prevStatus !== undefined && prevStatus !== next.status) {
    await commitmentsByStatus.delete(statusIxIdOf(next.tenantId, prevStatus, next.commitmentId));
  }
  await commitmentsByStatus.put({ ixId: statusIxIdOf(next.tenantId, next.status, next.commitmentId), commitmentId: next.commitmentId });
}

async function unindexCommitment(c: Commitment): Promise<void> {
  await commitmentsByTenant.delete(tenantIxIdOf(c.tenantId, c.commitmentId));
  await commitmentsByStatus.delete(statusIxIdOf(c.tenantId, c.status, c.commitmentId));
}

/**
 * PMXWF-1 (ADR 0590) — tenant-teardown purge for the commitment SECONDARY
 * INDEXES. Their `ixId` embeds the tenant with a `:` separator
 * (`${tenantId}:…`), so they carry no top-level `tenantId` field and no single
 * `tenantOf` can parse the tenant out unambiguously (tenant ids themselves
 * contain `:`, e.g. `org:foo`). A `listByPrefix(`${tenantId}:`)` sweep IS exact —
 * the trailing colon prevents a prefix collision between `org:foo` and
 * `org:foobar`. The primary `assistant:commitment` rows are teardown-reachable
 * via their own `tenantOf`; this reaches the index rows the generic walk would
 * otherwise orphan on account deletion. Registered as a `purgeTenantHostExt`
 * pre-hook in `feature.ts`.
 */
export async function purgeTenantAssistantIndexes(tenantId: string): Promise<number> {
  let removed = 0;
  for (const row of await commitmentsByTenant.listByPrefix(`${tenantId}:`)) {
    if (await commitmentsByTenant.delete(row.ixId)) removed++;
  }
  for (const row of await commitmentsByStatus.listByPrefix(`${tenantId}:`)) {
    if (await commitmentsByStatus.delete(row.ixId)) removed++;
  }
  return removed;
}

/** DURABLE completion marker for the ADR 0029 legacy backfill (COS-4). Lives in
 *  the `hostextidxmeta:` keyspace — the same family the built-in tenant index
 *  uses for its own sentinel — so it is invisible to `kvList('hostext:')`
 *  content scans + tenant purges, and survives cold starts. */
const LEGACY_BACKFILL_MARKER = 'hostextidxmeta:assistant:commitment:legacy-backfilled';

/**
 * One-time sweep that indexes commitment rows written before the ADR 0029
 * indexes existed. Idempotent (puts are upserts) and — COS-4 — GATED on a
 * DURABLE marker so it runs at most once fleet-wide, NOT on every Cloud Run cold
 * start. Before this gate the sweep re-scanned the entire CROSS-TENANT commitment
 * collection unconditionally at every boot, fired fire-and-forget concurrently
 * with serving; a boot that lost that race served an under-populated graph. The
 * read path no longer depends on this backfill at all (see `listCommitments`),
 * so even a skipped/failed run cannot make a row invisible — this sweep now only
 * keeps the ADR 0029 rows coherent for their teardown purge + drift telemetry.
 * Concurrent boots are safe: the marker write is idempotent and the puts are
 * upserts. Returns the number of rows indexed (0 when already complete).
 */
export async function backfillCommitmentIndexes(): Promise<number> {
  const storage = hostExtStorage();
  if ((await storage.kvGet(LEGACY_BACKFILL_MARKER)) !== null) return 0; // durably complete — skip the cross-tenant scan
  const all = await commitments.list();
  for (const c of all) await indexCommitment(c);
  await storage.kvSet(LEGACY_BACKFILL_MARKER, '1');
  return all.length;
}

// ─── helpers ────────────────────────────────────────────────────────────────

const now = (): string => new Date().toISOString();
const clamp = (n: unknown, lo: number, hi: number, dflt: number): number => {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : dflt;
  return Math.max(lo, Math.min(hi, v));
};

/** Deterministic content hash for idempotent re-ingest (SourceRef.contentHash). */
export function contentHashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** Stable key for commitment dedup across runs: (tenant + source hash + desc).
 *  MUST include `tenantId` — otherwise two tenants sharing a source contentHash +
 *  description derive the same id and one overwrites the other (CTI-1 violation),
 *  matching how `meetingId`/`stakeholderId` are tenant-scoped. */
function commitmentDedupKey(tenantId: string, source: SourceRef, description: string): string {
  const norm = description.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256').update(`${tenantId}:${source.contentHash}:${norm}`).digest('hex').slice(0, 24);
}

// ─── Commitments (the PM core) ──────────────────────────────────────────────

export async function listCommitments(
  tenantId: string,
  filter?: { status?: CommitmentStatus; projectId?: string },
): Promise<Commitment[]> {
  // COS-4 — read through the COMPLETE tenant index the base collection maintains
  // via its `tenantOf` (`listForTenantIndexed`), NOT the ADR 0029 hand-maintained
  // secondary indexes. The built-in index writes its marker BEFORE the row on
  // every `put()` and back-fills legacy rows once via a durable sentinel, so a
  // row can never be silently invisible — the exact completeness guarantee
  // `erasure.ts` already depends on. This closes the invisibility defect for
  // EVERY read shape (task list / briefing / health / board projection).
  //
  // It also has NO empty-tenant footgun: `listForTenantIndexed` scans only this
  // tenant's index slice, so a genuinely-empty tenant reads an empty slice — it
  // never falls back to a cross-tenant `.list()` scan (the trap the tracker's
  // "empty slice ⇒ scan the collection" prescription would have set).
  const rows = await commitments.listForTenantIndexed(tenantId);

  // COS-4 drift telemetry — the ADR 0029 secondary index is still maintained on
  // write (its teardown purge + tests depend on it) but is no longer the read
  // authority. If it is missing a row the authoritative index surfaced, that IS
  // the drift this Blocker was about; surface it (never silent). Bounded, per-
  // tenant scan — no cross-tenant cost.
  const indexedIds = new Set((await commitmentsByTenant.listByPrefix(`${tenantId}:`)).map((r) => r.commitmentId));
  const missed = rows.filter((c) => !indexedIds.has(c.commitmentId)).length;
  if (missed > 0) log.warn('assistant_index_miss', { tenantId, missing: missed, total: rows.length });

  return rows
    .filter((c) => (filter?.status ? c.status === filter.status : true))
    .filter((c) => (filter?.projectId ? c.projectId === filter.projectId : true))
    .sort((a, b) => (a.dueAt ?? '~').localeCompare(b.dueAt ?? '~'));
}

export async function getCommitment(tenantId: string, commitmentId: string): Promise<Commitment | null> {
  const c = await commitments.get(commitmentId);
  return c && c.tenantId === tenantId ? c : null;
}

/**
 * ADR 0862 (grade-code) — the ONE commitment-row write. `updateCommitment`, the source
 * upsert and erasure each spread an earlier read and blind-`put` it, so an ingest tick
 * that read before a board projection's CAS could erase the `kanbanCardId` back-ref — and
 * the next projection minted a second card (COS2WF-3, reached through a different writer).
 * `mutate` sees the CURRENT row; the swap is against exactly that row; it never falls back
 * to `put`. Returns the written row, or null when the row is gone / `mutate` refused.
 */
export async function casUpdateCommitment(
  tenantId: string,
  commitmentId: string,
  mutate: (current: Commitment) => Commitment | null,
): Promise<{ next: Commitment; prev: Commitment } | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await commitments.get(commitmentId);
    if (!current || current.tenantId !== tenantId) return null;
    const next = mutate(current);
    if (next === null) return null;
    if (await commitments.compareAndSwap(current, next)) return { next, prev: current };
  }
  log.warn('assistant_commitment_cas_exhausted', { tenantId, commitmentId });
  throw new OpenwopError('conflict', 'This commitment kept changing while it was being saved. Try again.', 409, { commitmentId });
}

/**
 * Upsert a commitment keyed by its source — the idempotency invariant Loop 2/3
 * depend on. The commitmentId is DERIVED deterministically from (tenant, source
 * hash, normalized description), so re-extracting a changed source UPDATES in
 * place and a fork/replay never duplicates. Returns {commitment, created}.
 */
export async function upsertCommitmentBySource(
  tenantId: string,
  input: {
    owner: PersonRef;
    description: string;
    source: SourceRef;
    dueAt?: string;
    confidence?: number;
    projectId?: string;
    status?: CommitmentStatus;
  },
): Promise<{ commitment: Commitment; created: boolean }> {
  const sharedId = `cmt:${commitmentDedupKey(tenantId, input.source, input.description)}`;
  let commitmentId = sharedId;
  let owner = input.owner;
  if (owner.kind === 'member') {
    // Two people can owe the same thing from the same source, so the person is in the id:
    // without it the second would take over the first one's row. A shared row that already
    // records it (from before member owners, or a loop) stays the one row, and stays shared.
    const ownId = `cmt:${createHash('sha256').update(JSON.stringify([sharedId, owner.subject])).digest('hex').slice(0, 24)}`;
    const shared = await getCommitment(tenantId, ownId) ? null : await getCommitment(tenantId, sharedId);
    if (shared) owner = shared.owner;
    else commitmentId = ownId;
  }
  const ts = now();
  // Update-in-place through the CAS (never a spread of an earlier read: a concurrent board
  // projection's `kanbanCardId` must survive an ingest re-tick).
  const updated = await casUpdateCommitment(tenantId, commitmentId, (existing) => ({
    ...existing,
    owner,
    description: input.description,
    source: input.source,
    confidence: clamp(input.confidence, 0, 1, existing.confidence),
    updatedAt: ts,
    ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  }));
  if (updated) {
    await indexCommitment(updated.next, updated.prev.status);
    return { commitment: updated.next, created: false };
  }
  const commitment: Commitment = {
    commitmentId,
    tenantId,
    owner,
    description: input.description,
    status: input.status ?? 'open',
    confidence: clamp(input.confidence, 0, 1, 0.5),
    source: input.source,
    createdAt: ts,
    updatedAt: ts,
    ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  };
  // Insert-only-if-absent: two first ingests of one source converge on ONE row; the loser
  // re-enters as an update.
  if (!(await commitments.compareAndSwap(null, commitment))) {
    return upsertCommitmentBySource(tenantId, input);
  }
  await indexCommitment(commitment);
  return { commitment, created: true };
}

export async function updateCommitment(
  tenantId: string,
  commitmentId: string,
  patch: Partial<Pick<Commitment, 'status' | 'dueAt' | 'projectId' | 'kanbanCardId' | 'owner' | 'description' | 'driftsFromSource'>>,
): Promise<Commitment | null> {
  const out = await casUpdateCommitment(tenantId, commitmentId, (existing) => {
    const next: Commitment = { ...existing, updatedAt: now() };
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.dueAt !== undefined) next.dueAt = patch.dueAt;
    if (patch.projectId !== undefined) next.projectId = patch.projectId;
    if (patch.kanbanCardId !== undefined) next.kanbanCardId = patch.kanbanCardId;
    if (patch.owner !== undefined) next.owner = patch.owner;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.driftsFromSource !== undefined) next.driftsFromSource = patch.driftsFromSource;
    return next;
  });
  if (!out) return null;
  await indexCommitment(out.next, out.prev.status);
  return out.next;
}

export async function deleteCommitment(tenantId: string, commitmentId: string): Promise<boolean> {
  const existing = await getCommitment(tenantId, commitmentId);
  if (!existing) return false;
  const deleted = await commitments.delete(commitmentId);
  if (deleted) await unindexCommitment(existing);
  return deleted;
}

/**
 * The card a commitment's `kanbanCardId` names, when it is on one of `tenantId`'s
 * boards; otherwise null, the same as a card that no longer exists. A card row does
 * not say who may use it, its board does, so every reader of the link asks here.
 */
export async function getTenantBoardCard(tenantId: string, cardId: string): Promise<KanbanCard | null> {
  const card = await getCard(cardId);
  const board = card ? await getBoard(card.boardId) : null;
  return board?.tenantId === tenantId ? card : null;
}

/** The outcome of a board projection (ADR 0023 §11 Q4). `created` — a new card;
 *  `reused` — the existing card still matches its source; `drifted` — the card
 *  was kept (principal-owned) but no longer matches its source (flagged, not
 *  overwritten); `dismissed` — the human deleted the card, so it was NOT
 *  resurrected. */
export type BoardProjectionStatus = 'created' | 'reused' | 'drifted' | 'dismissed';

/**
 * Loop 3 — project a commitment onto a kanban card (ADR 0023). IDEMPOTENT across
 * runs via the commitment's `kanbanCardId` back-ref: if a card already exists it
 * is reused (no duplicate on re-run/replay). The target board is an explicit
 * boardId, else the owner's personal board (ADR 0025). Card priority comes from
 * the prioritization scorer (deadline proximity × confidence, balanced profile).
 *
 * §11 Q4 — **the human owns the card once it exists; manual edits win.** A card
 * the principal moved/renamed is never overwritten; if it has diverged from its
 * source the projection sets `driftsFromSource` and reports `'drifted'` so the
 * disagreement is surfaced, not silently clobbered. A card the principal
 * DELETED is not resurrected — the back-ref resolves to nothing, so the
 * projection reports `'dismissed'` and creates no replacement.
 */
export async function projectCommitmentToBoard(
  tenantId: string,
  commitmentId: string,
  opts: { boardId?: string; ownerUserId?: string; nowMs?: number } = {},
): Promise<{ card: KanbanCard | null; created: boolean; commitment: Commitment; status: BoardProjectionStatus } | null> {
  const commitment = await getCommitment(tenantId, commitmentId);
  if (!commitment) return null;

  if (commitment.kanbanCardId) {
    const existing = await getTenantBoardCard(tenantId, commitment.kanbanCardId);
    if (existing) {
      // The card is now principal-owned (manual edits win). Detect drift — the
      // kept card no longer matches what its source would produce — and FLAG it
      // (persist `driftsFromSource` when it changes) WITHOUT mutating the card.
      const drifted =
        existing.title !== commitment.description ||
        (commitment.dueAt ?? undefined) !== (existing.dueAt ?? undefined);
      let current = commitment;
      if (drifted !== Boolean(commitment.driftsFromSource)) {
        current = (await updateCommitment(tenantId, commitmentId, { driftsFromSource: drifted })) ?? commitment;
      }
      return { card: existing, created: false, commitment: current, status: drifted ? 'drifted' : 'reused' };
    }
    // The back-ref is set but the card is GONE — the principal deleted it.
    // Manual delete wins: do NOT recreate it (the pre-fix code resurrected it).
    return { card: null, created: false, commitment, status: 'dismissed' };
  }

  let boardId = opts.boardId;
  if (boardId) {
    // ADR 0862 (grade-code Blocker) — `boardId` is caller-controlled: the model-facing
    // `assistant.populate-board` tool, the surface and (since D5) node config all pass it,
    // and `createCard` never checks the board's tenant. Personal board ids are DERIVABLE
    // (`sha256(tenantId:userId)`), so a model steered by untrusted connected content could
    // write a card onto another tenant's board. Same guard `getPersonalBoard` carries.
    const board = await getBoard(boardId);
    if (!board || board.tenantId !== tenantId) {
      log.warn('assistant_board_projection_foreign_board_refused', { tenantId, commitmentId, boardId });
      return null;
    }
  }
  if (!boardId && opts.ownerUserId) {
    const board = await getPersonalBoard(tenantId, opts.ownerUserId);
    boardId = board?.id;
  }
  if (!boardId) return null; // no board to populate — caller decides what to do

  const nowMs = opts.nowMs ?? Date.now();
  const score = priorityScore(
    {
      senderImportance: 0.5,
      deadlineProximity: deadlineProximityOf(commitment.dueAt, nowMs),
      projectPriority: 0.5,
      priorEngagement: commitment.confidence,
    },
    PRIORITY_PROFILES.balanced.weights,
  );

  const card = await createCard({
    boardId,
    columnId: 'todo',
    title: commitment.description,
    source: 'agent',
    sourceLabel: `assistant:commitment:${commitmentId}`,
    priority: scoreToCardPriority(score),
    assignmentReason: `Extracted commitment (${commitment.source.kind} source, confidence ${commitment.confidence.toFixed(2)})`,
    ...(commitment.dueAt ? { dueAt: commitment.dueAt } : {}),
  });
  // ADR 0862 D4 (`COS2WF-3`) — the back-ref is CAS'd onto the row, never blind-written. Two
  // concurrent projections (the chat tool and the palette node) both saw no `kanbanCardId`
  // and both created a card; the later back-ref won and the earlier card was orphaned on the
  // board. A lost swap is NOT proof of a competing card — an ingest tick may have touched
  // the row — so re-read and decide: another card won ⇒ drop ours and reuse it; otherwise retry.
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await commitments.get(commitmentId);
    if (!current || current.tenantId !== tenantId) {
      await deleteCard(card.id);
      return null;
    }
    if (current.kanbanCardId && current.kanbanCardId !== card.id) {
      log.info('assistant_board_projection_lost_race', { tenantId, commitmentId, dropped: card.id, kept: current.kanbanCardId });
      await deleteCard(card.id);
      const winner = await getTenantBoardCard(tenantId, current.kanbanCardId);
      return { card: winner, created: false, commitment: current, status: winner ? 'reused' : 'dismissed' };
    }
    const next: Commitment = { ...current, kanbanCardId: card.id, updatedAt: now() };
    if (await commitments.compareAndSwap(current, next)) {
      await indexCommitment(next, current.status);
      return { card, created: true, commitment: next, status: 'created' };
    }
  }
  await deleteCard(card.id);
  throw Object.assign(new Error(`commitment ${commitmentId} kept changing during board projection`), { code: 'conflict', status: 409 });
}

// ─── Decisions ──────────────────────────────────────────────────────────────

export async function listDecisions(tenantId: string, projectId?: string): Promise<Decision[]> {
  // COS-7 — bounded per-tenant read via `listForTenantIndexed` (never a cross-tenant `.list()`). Residual `projectId`
  // filter + sort preserved.
  return (await decisions.listForTenantIndexed(tenantId))
    .filter((d) => (projectId ? d.projectId === projectId : true))
    .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
}

/**
 * Log a decision into the graph — IDEMPOTENT by (tenant, source hash, normalized
 * statement), so re-extracting the same transcript/source does not duplicate the
 * decision (a fork/replay re-running Loop 4 is safe). Tenant-scoped key (CTI-1),
 * matching the commitment/meeting/stakeholder convention. An existing decision's
 * immutable facts (decidedAt/createdAt) are preserved; rationale/project/supersedes
 * are updated in place.
 */
export async function logDecision(
  tenantId: string,
  input: { statement: string; decidedBy: PersonRef; source: SourceRef; decidedAt?: string; rationale?: string; projectId?: string; supersedesDecisionId?: string },
): Promise<Decision> {
  const norm = input.statement.trim().toLowerCase().replace(/\s+/g, ' ');
  const decisionId = `dec:${createHash('sha256').update(`${tenantId}:${input.source.contentHash}:${norm}`).digest('hex').slice(0, 24)}`;
  const existing = await decisions.get(decisionId);
  const ts = now();
  if (existing && existing.tenantId === tenantId) {
    const next: Decision = {
      ...existing,
      statement: input.statement,
      decidedBy: input.decidedBy,
      source: input.source,
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.supersedesDecisionId !== undefined ? { supersedesDecisionId: input.supersedesDecisionId } : {}),
    };
    await decisions.put(next);
    return next;
  }
  const decision: Decision = {
    decisionId,
    tenantId,
    statement: input.statement,
    decidedAt: input.decidedAt ?? ts,
    decidedBy: input.decidedBy,
    source: input.source,
    createdAt: ts,
    ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.supersedesDecisionId !== undefined ? { supersedesDecisionId: input.supersedesDecisionId } : {}),
  };
  await decisions.put(decision);
  return decision;
}

// ─── Meetings ───────────────────────────────────────────────────────────────

export async function listMeetings(tenantId: string): Promise<Meeting[]> {
  // COS-7 — bounded per-tenant read via `listForTenantIndexed` (never a cross-tenant `.list()`).
  return (await meetings.listForTenantIndexed(tenantId))
    .sort((a, b) => b.startAt.localeCompare(a.startAt));
}

export async function getMeeting(tenantId: string, meetingId: string): Promise<Meeting | null> {
  const m = await meetings.get(meetingId);
  return m && m.tenantId === tenantId ? m : null;
}

/** Idempotent by calendarEventId — a re-prep of the same event updates in place. */
export async function recordMeeting(
  tenantId: string,
  input: { calendarEventId: string; title: string; startAt: string; endAt?: string; attendees?: PersonRef[]; prepBriefRef?: string; transcriptKbDocId?: string },
): Promise<Meeting> {
  const meetingId = `mtg:${createHash('sha256').update(`${tenantId}:${input.calendarEventId}`).digest('hex').slice(0, 24)}`;
  const existing = await meetings.get(meetingId);
  if (existing && existing.tenantId === tenantId) {
    const next: Meeting = {
      ...existing,
      title: input.title,
      startAt: input.startAt,
      ...(input.endAt !== undefined ? { endAt: input.endAt } : {}),
      ...(input.attendees !== undefined ? { attendees: input.attendees } : {}),
      ...(input.prepBriefRef !== undefined ? { prepBriefRef: input.prepBriefRef } : {}),
      ...(input.transcriptKbDocId !== undefined ? { transcriptKbDocId: input.transcriptKbDocId } : {}),
    };
    await meetings.put(next);
    return next;
  }
  const meeting: Meeting = {
    meetingId,
    tenantId,
    calendarEventId: input.calendarEventId,
    title: input.title,
    startAt: input.startAt,
    attendees: input.attendees ?? [],
    decisionIds: [],
    commitmentIds: [],
    createdAt: now(),
    ...(input.endAt !== undefined ? { endAt: input.endAt } : {}),
    ...(input.prepBriefRef !== undefined ? { prepBriefRef: input.prepBriefRef } : {}),
    ...(input.transcriptKbDocId !== undefined ? { transcriptKbDocId: input.transcriptKbDocId } : {}),
  };
  await meetings.put(meeting);
  return meeting;
}

// ─── Stakeholders (overlay on a CRM contact) ────────────────────────────────

export async function listStakeholders(tenantId: string): Promise<StakeholderProfile[]> {
  // COS-7 — bounded per-tenant read via `listForTenantIndexed` (never a cross-tenant `.list()`).
  return (await stakeholders.listForTenantIndexed(tenantId))
    .sort((a, b) => b.importance - a.importance);
}

export async function upsertStakeholder(
  tenantId: string,
  input: { person: PersonRef; importance?: number; intendedCadenceDays?: number; lastMeaningfulContactAt?: string; notes?: string },
): Promise<StakeholderProfile> {
  const stakeholderId = `stk:${createHash('sha256').update(`${tenantId}:${JSON.stringify(input.person)}`).digest('hex').slice(0, 24)}`;
  const existing = await stakeholders.get(stakeholderId);
  const ts = now();
  if (existing && existing.tenantId === tenantId) {
    const next: StakeholderProfile = {
      ...existing,
      updatedAt: ts,
      ...(input.importance !== undefined ? { importance: clamp(input.importance, 0, 100, existing.importance) } : {}),
      ...(input.intendedCadenceDays !== undefined ? { intendedCadenceDays: input.intendedCadenceDays } : {}),
      ...(input.lastMeaningfulContactAt !== undefined ? { lastMeaningfulContactAt: input.lastMeaningfulContactAt } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    };
    await stakeholders.put(next);
    return next;
  }
  const stakeholder: StakeholderProfile = {
    stakeholderId,
    tenantId,
    person: input.person,
    importance: clamp(input.importance, 0, 100, 50),
    createdAt: ts,
    updatedAt: ts,
    ...(input.intendedCadenceDays !== undefined ? { intendedCadenceDays: input.intendedCadenceDays } : {}),
    ...(input.lastMeaningfulContactAt !== undefined ? { lastMeaningfulContactAt: input.lastMeaningfulContactAt } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };
  await stakeholders.put(stakeholder);
  return stakeholder;
}

// ─── test-only ──────────────────────────────────────────────────────────────

export async function __resetAssistantStore(): Promise<void> {
  await Promise.all([
    commitments.__clear(),
    commitmentsByTenant.__clear(),
    commitmentsByStatus.__clear(),
    decisions.__clear(),
    meetings.__clear(),
    stakeholders.__clear(),
    __resetActionQueueStore(),
  ]);
  // COS-4 — the durable legacy-backfill marker lives in the meta keyspace no
  // collection `__clear()` touches; drop it too so a reset fully re-arms the
  // backfill (parallel to `__clear` dropping the built-in index sentinel).
  await hostExtStorage().kvDelete(LEGACY_BACKFILL_MARKER);
}

/** ADR 1227 P5 (PRV-7) — the assistant's business export: the workspace's
 *  commitments, decisions, meetings and stakeholder profiles, read through each
 *  store's tenant index (complete by construction, COS-4) with the tenant
 *  re-checked on every row. The two commitment index stores are derived and stay
 *  out. Read only. */
export async function exportAssistantData(tenantId: string): Promise<{ commitments: Commitment[]; decisions: Decision[]; meetings: Meeting[]; stakeholders: StakeholderProfile[] }> {
  if (!tenantId) return { commitments: [], decisions: [], meetings: [], stakeholders: [] };
  const own = <T extends { tenantId: string }>(rows: T[]): T[] => rows.filter((r) => r.tenantId === tenantId);
  return {
    commitments: own(await commitments.listForTenantIndexed(tenantId)),
    decisions: own(await decisions.listForTenantIndexed(tenantId)),
    meetings: own(await meetings.listForTenantIndexed(tenantId)),
    stakeholders: own(await stakeholders.listForTenantIndexed(tenantId)),
  };
}

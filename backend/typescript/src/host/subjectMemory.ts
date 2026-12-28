/**
 * Subject memory (ADR 0041) — ONE memory primitive for agents *and* humans.
 *
 * A `MemorySubject` is the owner of a memory scope. Both an agent (`agent:<id>`)
 * and a human (`user:<id>`) are just subjects; the RFC-0004 store keys on an
 * opaque `memoryRef`, so the SAME store + port + curation serve both. This module
 * is the single owner of:
 *   - the scope convention (`subjectMemoryScope`),
 *   - the RFC-0004 memory PORT (`createSubjectMemoryPort` — read recency/RAG, write
 *     + embed), used by dispatch and curation alike, and
 *   - the curated-note CRUD (`addSubjectNote`/`listSubjectNotes`/`removeSubjectNote`/
 *     `countSubjectNotes`) — the "memories" a user trains into a subject.
 *
 * `host/agentMemoryAdapter.ts` is a thin back-compat re-export of the agent
 * specialization (`agentMemoryScope` = `subjectMemoryScope({kind:'agent'})`,
 * `createAgentMemoryPort` = `createSubjectMemoryPort`), so every pre-existing
 * importer (dispatch, agent-knowledge, advisory board, routes) keeps IDENTICAL
 * behavior — the no-fork guarantee.
 *
 * Tenant isolation (CTI-1): `tenantId` is bound at the call boundary from the
 * request principal, never passed through `scope`, so reads/writes can't cross a
 * tenant. SR-1 (no credential material) is the writer's responsibility; the
 * agent-memory adapter already scrubs secret-shaped content on write.
 *
 * @see docs/adr/0041-subject-memory.md
 * @see docs/adr/0038-per-agent-knowledge-memory.md
 */

import { declareCollection } from './dataCatalog.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentMemoryPort } from './agentDispatch.js';
import { MEMORY_UNTRUSTED_TAG } from './agentDispatch.js';
import { hasLegacyAutoExtractedPrefix, isUntrustedMemoryRow } from './memoryTrust.js';
import { writeMemoryEntry, listMemoryEntries, getMemoryEntry, removeMemoryEntry, clearMemoryScope, buildHostSurfaceBundle, readWholeMemoryScope } from './inMemorySurfaces.js';
import { embedText, effectiveEmbedDims } from '../aiProviders/localEmbedding.js';
import { scrubSecretShaped } from './redactSecrets.js';
import { DurableCollection } from './hostExtPersistence.js';
import { type Subject, subjectScope, personSubject } from './subject.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { subjectKeyForms, ERASED_USER_REF } from './subjectErasureRedaction.js';
import { purgeNamespaceVectors } from './vector/vectorTenantPurge.js';
import { localEmbedderId } from './vector/embedderIdentity.js';
import { createLogger } from '../observability/logger.js';
import { OpenwopError } from '../types.js';

const log = createLogger('host.subjectMemory');

/** Who owns a memory scope (ADR 0045) — now the canonical `Subject`. An agent's
 *  recall (`agent:<id>`) and a human's personal memory (`user:<id>`) are the same
 *  primitive over different subjects; a `project:<id>` corpus is forward-compatible
 *  (ADR 0046). Kept as a named alias so the ADR 0041 call sites read unchanged. */
export type MemorySubject = Subject;

/** Stable memory namespace (`memoryRef`) for a subject within a tenant —
 *  `subjectScope` (ADR 0045). Isolates each subject's long-term memory from the
 *  demo surface and from every other subject in the tenant. `agent:<id>` is
 *  byte-identical to the legacy `agentMemoryScope`, so existing paths are unchanged. */
export function subjectMemoryScope(subject: MemorySubject): string {
  return subjectScope(subject);
}

/** Top-K entries a RAG recall returns into a turn's context. */
const RAG_TOP_K = 8;

/** Count entries in a scope carrying `tag` (tag-aware; the port's read projection
 *  drops tags, so by-tag counts read the store directly here). Tenant-scoped. */
export async function countSubjectMemoryByTag(tenantId: string, scope: string, tag: string): Promise<number> {
  return (await listMemoryEntries(tenantId, scope, { tag })).length;
}

/**
 * LEGACY-ONLY discriminator for the AGMEM-2 backlog — re-exported so every
 * pre-existing importer is byte-identical. The definition moved to the leaf
 * `memoryTrust.ts` (review finding F2) so `inMemorySurfaces.ts` can ask the same
 * question without an `inMemorySurfaces → subjectMemory → inMemorySurfaces`
 * cycle; the full rationale and honesty note live there.
 */
export { LEGACY_AUTO_EXTRACTED_PREFIX } from './memoryTrust.js';

/** Content-trust (ADR 0038 §C) rides the `MEMORY_UNTRUSTED_TAG` tag: untrusted-
 *  derived entries surface `contentTrust:'untrusted'` so dispatch fences them.
 *  `content` is consulted only for the legacy prefix (AGMEM-2 backlog). */
const trustOf = (tags: readonly string[], content?: unknown): 'trusted' | 'untrusted' =>
  isUntrustedMemoryRow(tags, content) ? 'untrusted' : 'trusted';

type VectorSurface = ReturnType<typeof buildHostSurfaceBundle>['db']['vector'];

/**
 * The single owner of "how a memory entry is written + indexed for recall":
 * SR-1 scrub → durable-less in-memory persist (the recall working set) → vector
 * upsert (RAG). Used by the dispatch write port AND by curated-note writes (which
 * additionally mirror to a durable store — see `addSubjectNote`). An explicit
 * `id`/`createdAt` keeps the in-memory + vector rows aligned with a durable row
 * so a later delete hits the same id everywhere. Returns the persisted row.
 */
async function persistAndIndex(
  tenantId: string,
  vector: VectorSurface,
  scope: string,
  opts: { content: string; tags: string[]; id?: string; createdAt?: string; ttlSeconds?: number },
): Promise<{ id: string; content: string; createdAt: string }> {
  // SR-1 (RFC 0004): scrub secret-shaped tokens BEFORE the durable write + the
  // embed — a turn summary or curated note may echo a credential the turn handled.
  // This is the single chokepoint for every subject-memory write.
  const content = scrubSecretShaped(opts.content);
  const row = await writeMemoryEntry(tenantId, scope, {
    content,
    tags: opts.tags,
    ...(opts.id ? { id: opts.id } : {}),
    ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    ...(opts.ttlSeconds ? { ttlSeconds: opts.ttlSeconds } : {}),
    // ADR 0944 D4 — a curated note is never pushed out of recall by summaries.
    evictionProtectedTag: NOTE_TAG,
  });
  // Index for RAG recall — best-effort; a vector-store failure never loses the
  // write above. Mirror content-trust onto the vector metadata so the RAG read
  // path (which can't see durable tags) can still fence untrusted-derived entries.
  try {
    await vector.upsert({
      namespace: scope,
      items: [{ id: row.id, vector: embedText(content, effectiveEmbedDims()), metadata: { content, contentTrust: trustOf(opts.tags, content) } }],
      embedderId: localEmbedderId(effectiveEmbedDims()), // ADR 1184
    });
  } catch (err) {
    // ADR 0666 follow-up (`RCLWF-2`) — this was a BARE catch with no log, and the comment above
    // states only half of what happens. "A vector-store failure never loses the write" is true;
    // what it loses is the RECALL. `subjectMemory.read` prefers the vector path, so a note or
    // turn summary that misses the index is durably stored and effectively invisible to the
    // model — for the life of the row, with no error, no log and nothing on any surface.
    //
    // That is the empty-as-success family on the WRITE side, and it is the twin of the DELETE
    // side this ADR already fixed (`removeSubjectNote` now reports `recallCleared`). The write
    // stays best-effort — failing the turn because an index is down would be worse — but the
    // failure is now NAMED, so an operator can see why recall went quiet.
    log.error('subject_memory_index_write_failed', {
      tenantId, scope, id: row.id, error: err instanceof Error ? err.message : String(err),
    });
  }
  return { id: row.id, content, createdAt: row.createdAt };
}

/** ADR 1184 — `${tenantId}\u0000${scope}` re-indexed this process (see `reindexScopeOnce`). */
const reindexedScopes = new Set<string>();

/** ADR 1184 (review) — the stray-legacy sweep's page size and page cap per scope. */
const LEGACY_SWEEP_BATCH = 500;
const LEGACY_SWEEP_MAX_BATCHES = 20;

/**
 * ADR 1184 (review) — delete the scope's LEGACY vectors (no embedder id) that have no
 * memory row behind them, so the scope stops raising `reembedNeeded` and the re-index
 * is not repeated on every cold start. An unstamped query sees legacy rows only (the
 * shared rule in `vector/embedderIdentity.ts`), so it pages exactly those rows; a
 * stamped row is never returned. Tenant + namespace scoped by the surface itself.
 * Bounded: at most `LEGACY_SWEEP_MAX_BATCHES` pages.
 *
 * ADR 1184 (grade-data VEC-1) — a vector is deleted only when its memory row is
 * PROVABLY absent. `liveIds` reads the WHOLE scope (`readWholeMemoryScope`: no 500-row
 * read cap, no TTL filter) and is called again immediately before every delete, so a
 * row written after the re-index's own read is kept too. It throws rather than
 * answering short, and a throw ends the sweep with nothing further deleted. The first
 * version built the keep-set from `listMemoryEntries`, capped at 500 of a scope's
 * 2000 rows, and permanently deleted the vectors of live rows 501–2000.
 */
async function sweepStrayLegacyVectors(
  vector: VectorSurface,
  scope: string,
  liveIds: () => Promise<ReadonlySet<string>>,
  dims: number,
): Promise<number> {
  let swept = 0;
  for (let page = 0; page < LEGACY_SWEEP_MAX_BATCHES; page++) {
    const res = await vector.query({ namespace: scope, vector: embedText('legacy-sweep', dims), topK: LEGACY_SWEEP_BATCH });
    const matches = (res.matches ?? []) as Array<{ id?: unknown }>;
    const candidates = matches.map((m) => m.id).filter((id): id is string => typeof id === 'string');
    if (candidates.length === 0) break;
    const live = await liveIds(); // point check: read the scope again right before deleting
    const ids = candidates.filter((id) => !live.has(id));
    if (ids.length > 0) {
      await vector.delete({ namespace: scope, ids });
      swept += ids.length;
    }
    if (matches.length < LEGACY_SWEEP_BATCH || ids.length === 0) break;
  }
  return swept;
}

/**
 * ADR 1184 — re-embed a scope's durable memory rows under the current embedder id, at
 * most once per scope per process, then delete the scope's legacy vectors that have no
 * memory row (`sweepStrayLegacyVectors`), so the scope converges and the next process
 * does not repeat it. True when anything changed. Best-effort: a failure leaves recall
 * as it was, and a failed or partial scope read deletes nothing (grade-data VEC-1).
 *
 * The re-stamp reads EVERY row (`readWholeMemoryScope`), expired rows included: their
 * vectors stay legacy otherwise and the sweep is not the place that decides expiry.
 */
async function reindexScopeOnce(tenantId: string, vector: VectorSurface, scope: string): Promise<boolean> {
  const key = `${tenantId}\u0000${scope}`;
  if (reindexedScopes.has(key)) return false;
  reindexedScopes.add(key);
  try {
    const rows = await readWholeMemoryScope(tenantId, scope);
    const dims = effectiveEmbedDims();
    if (rows.length > 0) {
      await vector.upsert({
        namespace: scope,
        items: rows.map((r) => ({ id: r.id, vector: embedText(r.content, dims), metadata: { content: r.content, contentTrust: trustOf(r.tags, r.content) } })),
        embedderId: localEmbedderId(dims),
      });
    }
    const liveIds = async (): Promise<ReadonlySet<string>> => {
      const now = await readWholeMemoryScope(tenantId, scope);
      return new Set([...rows, ...now].map((r) => r.id));
    };
    const swept = await sweepStrayLegacyVectors(vector, scope, liveIds, dims);
    log.info('subject_memory_scope_reindexed', { tenantId, rows: rows.length, strayLegacyDeleted: swept });
    return rows.length > 0 || swept > 0;
  } catch (err) {
    log.warn('subject_memory_scope_reindex_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Test seam: forget which scopes this process re-indexed (a fresh process). */
export function _resetSubjectMemoryReindexForTesting(): void {
  reindexedScopes.clear();
}

/**
 * Build an `AgentMemoryPort` bound to one tenant — the dispatch-facing read/write
 * port (moved verbatim from the old `agentMemoryAdapter`). `read(scope, query)`
 * ranks by embedding cosine over the tenant-scoped vector surface and falls back
 * to recency; `write(scope, entry)` persists durable + embeds for RAG recall.
 * Both are best-effort from the dispatcher's perspective.
 */
export function createSubjectMemoryPort(tenantId: string): AgentMemoryPort {
  // Tenant-scoped vector surface (CTI-1: the cosine store buckets by tenantId).
  // Built once per port; underlying state is process-global so writes persist.
  const vector = buildHostSurfaceBundle({ tenantId }).db.vector;

  const recency = async (scope: string): Promise<Array<{ content: string; contentTrust: 'trusted' | 'untrusted'; id: string }>> =>
    (await listMemoryEntries(tenantId, scope)).map((e) => ({ content: e.content, contentTrust: trustOf(e.tags, e.content), id: e.id }));

  return {
    async read(scope: string, query?: string): Promise<ReadonlyArray<{ content: string; contentTrust?: 'trusted' | 'untrusted'; id?: string }>> {
      // RAG path: rank by embedding cosine similarity. Embed at the SAME dimension
      // used on write (effectiveEmbedDims()) so cosine is valid.
      if (query && query.trim().length > 0) {
        try {
          const ask = () => vector.query({
            namespace: scope,
            vector: embedText(query, effectiveEmbedDims()),
            topK: RAG_TOP_K,
            embedderId: localEmbedderId(effectiveEmbedDims()), // ADR 1184
          });
          let res = await ask();
          // ADR 1184 — the scope holds rows written before embedder stamping (or at another
          // width). They are no longer compared, so a note written before the upgrade would
          // drop out of recall. Re-index the scope from its durable rows once per process
          // (local hash: CPU only), then ask again.
          if (res.reembedNeeded === true && await reindexScopeOnce(tenantId, vector, scope)) res = await ask();
          const matches = (res.matches ?? []) as Array<{ id?: unknown; metadata?: { content?: unknown; contentTrust?: unknown } }>;
          let ranked = matches
            .filter((m): m is { id?: unknown; metadata: { content: string; contentTrust?: unknown } } => typeof m.metadata?.content === 'string')
            // Legacy vector rows (written before AGMEM-2) carry `contentTrust:'trusted'`
            // metadata for auto-extracted facts, so the prefix check applies here too.
            .map((m) => ({
              content: m.metadata.content,
              contentTrust:
                m.metadata.contentTrust === 'untrusted' || hasLegacyAutoExtractedPrefix(m.metadata.content) ? ('untrusted' as const) : ('trusted' as const),
              // ADR 0944 D6 — the row id a read receipt records (shared with the memory row).
              ...(typeof m.id === 'string' ? { id: m.id } : {}),
            }));
          if (scope.startsWith('org:')) {
            // ADR 0944 D8 — the vector index can outlive a client summary's TTL
            // or a failed delete. The tenant-scoped row is the current authority
            // for existence, expiry, text and trust; stale vector metadata cannot
            // restore a summary or a removed note. At most RAG_TOP_K reads.
            const current: typeof ranked = [];
            for (const hit of ranked) {
              if (!hit.id) continue;
              const row = await getMemoryEntry(tenantId, scope, hit.id);
              if (row) current.push({ id: row.id, content: row.content, contentTrust: trustOf(row.tags, row.content) });
            }
            ranked = current;
          }
          if (ranked.length > 0) return ranked;
          // Vector store empty for this scope (e.g. entries seeded pre-A5) → recency.
        } catch {
          /* fall through to recency on any vector-store error */
        }
      }
      return recency(scope);
    },
    async write(scope: string, entry: { content: string; tags?: string[]; id?: string }): Promise<void> {
      const tags = entry.tags ?? [];
      // ADR 0944 D8 — an untrusted turn summary in a SHARED client scope expires
      // (free text can name a person; the TTL bounds that residual). Notes never do.
      const ttlSeconds = scope.startsWith('org:') && tags.includes(MEMORY_UNTRUSTED_TAG) && !tags.includes(NOTE_TAG)
        ? CLIENT_SUMMARY_TTL_DAYS * 86_400 : undefined;
      await persistAndIndex(tenantId, vector, scope, { content: entry.content, tags, ...(entry.id ? { id: entry.id } : {}), ...(ttlSeconds ? { ttlSeconds } : {}) });
    },
  };
}

// ── Curated notes — the "memories" a user trains into a subject ──────────────
//
// A note is a short user-authored fact, distinct from a dispatch turn-summary in
// the SAME namespace (turn summaries carry only `[subjectId]`; notes additionally
// carry NOTE_TAG). Counts/lists filter on NOTE_TAG so turn summaries never inflate
// the user-visible memory. This serves agents (ADR 0038) and humans (ADR 0041)
// through one validator + one cap.

/** Marker tag stamped on every curated note's recall row. Stable (ADR 0038). */
export const NOTE_TAG = 'agent-knowledge:note';

/** Per-subject curation cap (bounds growth + dispatch fan-out). Reject, don't
 *  evict — user-curated notes must never silently vanish. */
export const NOTE_CAP = 200;

/** Max characters per note. */
export const MAX_NOTE_LEN = 4000;

/**
 * Where a curated note came from (ADR 0120 §100's reserved provenance marker,
 * carried as DATA rather than as an English prefix glued into the content).
 *   - `user`         — a person typed it (the default; trusted).
 *   - `auto-extract` — an LLM inferred it from a conversation (ADR 0120), which
 *                      may echo tool/MCP/fetched-web text ⇒ always UNTRUSTED.
 */
export type SubjectNoteSource = 'user' | 'auto-extract';

/** A curated note projected for a memory browser. */
export interface SubjectNote {
  id: string;
  content: string;
  contentTrust: 'trusted' | 'untrusted';
  /** Provenance. Absent on rows written before ADR 0587 ⇒ projected as `'user'`,
   *  except legacy `[auto-extracted] `-prefixed rows (see the prefix docblock). */
  source: SubjectNoteSource;
  /** ADR 0944 D4 — the person who wrote (or approved) a note in a SHARED scope
   *  (`org:<orgId>`), where "who said this" is not the scope's owner. Tombstoned
   *  to `ERASED_USER_REF` on that person's DSAR; the shared note stays. */
  authoredBy?: string;
  createdAt: string;
  /** AGT-15 — when the note was last edited in place. Absent when it never was. */
  updatedAt?: string;
}

/**
 * Durable curated notes (ADR 0041 / Phase 2). A curated note is DURABLE — it must
 * survive a restart so a person can train their twin over months (and an agent's
 * curated facts persist like its profile). The DurableCollection (same seam
 * profiles/orgs use) is the SOURCE OF TRUTH for list/count/delete; the in-memory
 * + vector store is a best-effort RECALL index written alongside, so dispatch RAG
 * recall keeps working in-process (unchanged from ADR 0038 — recall stays
 * sample-grade). Both stores share the same row id, so a delete is consistent
 * across durable + recency + vector.
 *
 * NOT durable: dispatch turn-summaries (written via the port with no NOTE_TAG) —
 * they are transient run-recall, regenerated each run, and stay ephemeral.
 */
interface DurableNote {
  /** Collection key `${tenantId}:${scope}:${id}` — bounds `listByPrefix` to one
   *  subject (CTI-1 by construction: the tenant + scope are baked into the key). */
  key: string;
  /** The memory-entry id, shared with the in-memory + vector recall rows. */
  id: string;
  tenantId: string;
  scope: string;
  content: string;
  contentTrust: 'trusted' | 'untrusted';
  /** ADR 0587 — provenance as data. Optional for rows written before it landed. */
  source?: SubjectNoteSource;
  /** ADR 0944 D4 — see `SubjectNote.authoredBy`. */
  authoredBy?: string;
  /** ADR 0944 D8 / M4 — set on a client (`org:`) note so `deleteOrg` sees the
   *  client's memory and refuses rather than orphaning it. */
  orgId?: string;
  createdAt: string;
  /** AGT-15 — set when a person edits the note in place. */
  updatedAt?: string;
}

/** ADR 0944 D8 (Q2, recommended default) — untrusted turn summaries in a client's
 *  shared `org:` memory expire after this many days. */
export const CLIENT_SUMMARY_TTL_DAYS = 180;

const notesStore = new DurableCollection<DurableNote>('subject-memory:note', (r) => r.key);
declareCollection('subject-memory:note', { // ADR 1169 P2
  owner: 'host', description: 'A note the app remembers about a person, with its source and trust level', tenantKey: 'id-prefix', pii: ['content', 'scope', 'authoredBy'], erasure: 'eraser', eraser: 'eraseSubjectMemory', retention: { kind: 'permanent', reason: 'kept until the person removes it or is erased' },
});


/** Project a stored row's provenance + trust, honouring the legacy prefix for
 *  rows that predate ADR 0587 (fail-closed: legacy prefix ⇒ untrusted). */
function projectNote(r: DurableNote): SubjectNote {
  const legacy = r.source === undefined && hasLegacyAutoExtractedPrefix(r.content);
  return {
    id: r.id,
    content: r.content,
    contentTrust: legacy ? 'untrusted' : r.contentTrust,
    source: r.source ?? (legacy ? 'auto-extract' : 'user'),
    ...(r.authoredBy ? { authoredBy: r.authoredBy } : {}),
    createdAt: r.createdAt,
    ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}),
  };
}
const noteKey = (tenantId: string, scope: string, id: string): string => `${tenantId}:${scope}:${id}`;

// ── ADR 0982 D6 — "forget" for facts the extraction lane learned ─────────────
//
// When a person deletes a learned (`source:'auto-extract'`) note, the Personal Memory route
// records a tombstone here and the extraction lane refuses to learn that fact again. Without it,
// a fact the person deleted came back the next time they happened to restate it. A tombstone
// gates ONLY the extraction lane; it never blocks a fact the person types.
//
// The row holds a sha256 of the normalized fact, not the text. A short fact's hash can be
// guessed, so it is still PERSONAL DATA: `eraseSubjectMemory` deletes it with the scope's notes,
// and the collection declares its tenant so tenant teardown reaches it.

/** The one normalization the lane dedupes, keys and tombstones on (ADR 0982 D6). */
export function normalizeFactText(text: string): string {
  // Scrubbed FIRST, so a raw extracted fact and the stored (scrubbed) note compare equal
  // (code-review #3: a fact the scrubber altered could come back after "forget").
  return scrubSecretShaped(text).toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '').trim();
}

interface ForgottenFact { key: string; tenantId: string; scope: string; hash: string; at: string }
const forgottenStore = new DurableCollection<ForgottenFact>('subject-memory:forgotten', (r) => r.key, undefined, (r) => r.tenantId);
declareCollection('subject-memory:forgotten', { // ADR 1169 P2
  owner: 'host', description: 'A hash of a fact a person asked the app to forget, so it is not learned again', tenantKey: 'indexed', pii: ['scope'], erasure: 'eraser', eraser: 'eraseSubjectMemory', retention: { kind: 'permanent', reason: 'kept so the fact stays forgotten; removed when the person is erased' },
});

const factHashOf = (text: string): string => createHash('sha256').update(normalizeFactText(text)).digest('hex');

/** Record that the person deleted this learned fact, so the extraction lane never re-learns it. */
export async function forgetLearnedFact(tenantId: string, subject: MemorySubject, content: string): Promise<void> {
  const scope = subjectMemoryScope(subject);
  const hash = factHashOf(content);
  await forgottenStore.put({ key: `${tenantId}:${scope}:${hash}`, tenantId, scope, hash, at: new Date().toISOString() });
}

/** True when the person deleted a learned note with this normalized text (ADR 0982 D6). */
export async function forgottenFactMatcher(tenantId: string, subject: MemorySubject): Promise<(text: string) => boolean> {
  const scope = subjectMemoryScope(subject);
  const hashes = new Set((await forgottenStore.listByPrefix(`${tenantId}:${scope}:`)).map((r) => r.hash));
  return (text) => hashes.has(factHashOf(text));
}

const notePrefix = (tenantId: string, scope: string): string => `${tenantId}:${scope}:`;

/** List a subject's curated notes (newest first) from the durable source. */
export async function listSubjectNotes(tenantId: string, subject: MemorySubject): Promise<SubjectNote[]> {
  const scope = subjectMemoryScope(subject);
  const rows = await notesStore.listByPrefix(notePrefix(tenantId, scope));
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(projectNote);
}

/**
 * MEM-UX-1 (ADR 0587 §7) — how many rows are in the subject's RECALL scope that
 * are NOT curated notes.
 *
 * `listSubjectNotes` reads the curated-note store; the recall port
 * (`createSubjectMemoryPort.read`) reads the WHOLE scope, into which dispatch
 * writes a summary for every completed turn. So the browser's list is a SUBSET of
 * what the agent recalls, and the tab's copy called itself the whole thing. This
 * is what the disclosure line counts.
 *
 * HONEST LIMIT: the recall working set is in-memory, so after a restart this reads
 * 0 while the durable notes persist. The UI shows the disclosure only when the
 * count is > 0, so the failure mode is SILENCE, never a false "nothing else".
 */
export async function countRecallOnlyEntries(tenantId: string, subject: MemorySubject): Promise<number> {
  const scope = subjectMemoryScope(subject);
  const all = await listMemoryEntries(tenantId, scope);
  return all.filter((e) => !e.tags.includes(NOTE_TAG)).length;
}

/** Count a subject's curated notes (durable source). */
export async function countSubjectNotes(tenantId: string, subject: MemorySubject): Promise<number> {
  const scope = subjectMemoryScope(subject);
  return (await notesStore.listByPrefix(notePrefix(tenantId, scope))).length;
}

/** Provenance/trust options for `addSubjectNote` (ADR 0587 / AGMEM-2 / ADR 0601). */
export interface AddSubjectNoteOptions {
  /**
   * Where the fact came from. `'auto-extract'` (an LLM inferred it from a
   * conversation transcript, which can echo tool/MCP/fetched-web content) forces
   * `contentTrust:'untrusted'` — a model-authored fact is NEVER trusted, and the
   * caller cannot override that. Default `'user'`.
   */
  source?: SubjectNoteSource;
  /**
   * ADR 0601 — the note's CONTENT trust, an axis ORTHOGONAL to `source`.
   *
   * `source` answers *who performed the write*; this answers *whether the TEXT may
   * carry instructions the model must not obey*. They coincide for `'auto-extract'`
   * and diverge for the case that shipped the notebooks laundering blocker: a human
   * clicks "save to notes" beside a retrieved passage, so the ACT is the user's
   * (`source:'user'`) while the TEXT is verbatim third-party research material.
   *
   * Same vocabulary as `kbService.ingestDocument(..., { contentTrust })`, which the
   * notebooks source lane already uses — one word for the one boundary.
   *
   * Default `'trusted'` (a person typing their own fact). This default is safe ONLY
   * because it is never reached from a lane that copies third-party text: the
   * notebooks choke `notebooksService.addNote` takes a REQUIRED origin argument, so
   * that lane cannot fall through to it. See ADR 0601 § Residuals.
   *
   * An `'auto-extract'` note is untrusted regardless of what is passed here.
   */
  contentTrust?: 'trusted' | 'untrusted';
  /** ADR 0944 D4 — the writing person, recorded on a note in a SHARED scope. */
  authoredBy?: string;
  /** Host-only operation identity for a recoverable human-approved write. */
  idempotencyKey?: string;
}

/** Add a curated note (the "memory" a user trains). Validates + caps, then writes
 *  the DURABLE source-of-truth row FIRST (fail-closed), then the best-effort
 *  in-memory + vector recall row under the SAME id. Host-internal, NOT a wire
 *  write (RFC 0004). Caller enforces ownership/opt-in first. Tenant-scoped.
 *
 *  AGMEM-2: trust is carried as DATA on the durable row and as
 *  `MEMORY_UNTRUSTED_TAG` on the recall row (which is what `agentDispatch` fences
 *  and what `agentKnowledgeComposition` keeps out of the unfenced block). Before
 *  ADR 0587 this hardcoded `'trusted'`, so an LLM-inferred fact reached a
 *  tool-enabled system prompt un-fenced. */
export async function addSubjectNote(
  tenantId: string,
  subject: MemorySubject,
  content: unknown,
  opts: AddSubjectNoteOptions = {},
): Promise<{ id: string }> {
  const text = typeof content === 'string' ? content.trim() : '';
  if (text.length === 0) {
    throw new OpenwopError('validation_error', 'Field `content` is required and MUST be a non-empty string.', 400, { field: 'content' });
  }
  if (text.length > MAX_NOTE_LEN) {
    throw new OpenwopError('validation_error', `A note MUST be ${MAX_NOTE_LEN} characters or fewer.`, 400, { field: 'content' });
  }
  // Best-effort cap (read-then-write, not CAS): two concurrent adds to the SAME
  // subject could both pass and briefly exceed NOTE_CAP.
  //
  // CORRECTED 2026-09-12 (`PRJWF-4`) — the justification here used to read "the only writer to
  // a subject's scope is its single owner (a user to `user:<id>`, an owner curating
  // `agent:<id>`), so the soft cap needs no atomicity." That enumerates TWO subject kinds and
  // the primitive has THREE: `project:<id>` is written by EVERY `workspace:write` holder in the
  // org (`features/projects/routes.ts` POST /:id/memory), so concurrent writers are the normal
  // case there, not the exceptional one.
  //
  // The cap stays best-effort — it is a soft workspace guard, not a security boundary, and a
  // brief overshoot costs nothing — but the reason is now the honest one: overshooting a
  // curation cap is harmless, NOT that concurrency cannot happen. Checked before rewriting: no
  // MACHINE lane writes a project scope (the two `projectSubject` references outside this
  // module are a descriptive provenance field and a READ), so the `trusted` default on that
  // door is a human note by an authorized member and is consistent with the sibling lanes.
  const scope = subjectMemoryScope(subject);
  const content2 = scrubSecretShaped(text);
  const id = opts.idempotencyKey
    ? `mem_${createHash('sha256').update(opts.idempotencyKey).digest('hex')}`
    : `mem_${randomUUID().slice(0, 12)}`;
  const createdAt = new Date().toISOString();
  const source: SubjectNoteSource = opts.source ?? 'user';
  // A model-authored fact is untrusted BY CONSTRUCTION — derived, never passed in,
  // so no caller can hand back `'trusted'` for an `'auto-extract'` write. ADR 0601:
  // a `'user'`-sourced write may still declare its TEXT untrusted (third-party
  // content the human copied rather than composed); the floor below only ever
  // TIGHTENS — there is no argument that loosens `'auto-extract'`.
  const contentTrust: 'trusted' | 'untrusted' =
    source === 'auto-extract' ? 'untrusted' : (opts.contentTrust ?? 'trusted');
  const key = noteKey(tenantId, scope, id);
  const matches = (row: DurableNote): boolean => row.tenantId === tenantId && row.scope === scope
    && row.content === content2 && row.contentTrust === contentTrust && row.source === source;
  const indexNote = async (note: DurableNote): Promise<void> => {
    const tags = note.contentTrust === 'untrusted' ? [NOTE_TAG, subject.id, MEMORY_UNTRUSTED_TAG] : [NOTE_TAG, subject.id];
    await persistAndIndex(tenantId, buildHostSurfaceBundle({ tenantId }).db.vector, scope,
      { content: note.content, tags, id: note.id, createdAt: note.createdAt });
  };
  const existing = opts.idempotencyKey ? await notesStore.get(key) : null;
  if (existing) {
    if (!matches(existing)) throw new OpenwopError('conflict', 'This note operation already wrote different content.', 409);
    // Never overwrite the original author (including a DSAR tombstone) on retry.
    await indexNote(existing);
    return { id };
  }
  if ((await countSubjectNotes(tenantId, subject)) >= NOTE_CAP) {
    throw new OpenwopError('validation_error', `This memory already holds the maximum ${NOTE_CAP} curated notes. Remove some before adding more.`, 400, { cap: NOTE_CAP });
  }
  const row: DurableNote = { key, id, tenantId, ...(subject.kind === 'org' ? { orgId: subject.id } : {}), scope, content: content2, contentTrust, source, ...(opts.authoredBy ? { authoredBy: opts.authoredBy } : {}), createdAt };
  // Durable source of truth FIRST. A lost acknowledgement is recovered by the
  // same operation identity, never by adding a second note.
  if (opts.idempotencyKey) {
    if (!(await notesStore.compareAndSwap(null, row))) {
      const winner = await notesStore.get(key);
      if (!winner || !matches(winner)) throw new OpenwopError('conflict', 'The note write could not be confirmed.', 409);
      await indexNote(winner);
      return { id };
    }
  } else await notesStore.put(row);
  // Recall index (best-effort) under the SAME id, so dispatch RAG recall sees it.
  // The untrusted tag is what fences the row in every recall path (dispatch split,
  // composition block, vector metadata) — see `trustOf`.
  await indexNote(row);
  return { id };
}

/** Drop ALL of a subject's durable curated notes (the cascade for deleting the
 *  subject — e.g. a roster agent removed). Returns the number cleared. The
 *  in-memory recall scope is cleared separately by the cascade (`clearMemoryScope`).
 *  Tenant-scoped (CTI-1: the prefix bakes in tenant + scope). */
export async function clearSubjectNotes(tenantId: string, subject: MemorySubject): Promise<number> {
  const scope = subjectMemoryScope(subject);
  const rows = await notesStore.listByPrefix(notePrefix(tenantId, scope));
  for (const r of rows) await notesStore.delete(r.key);
  return rows.length;
}

// ── ADR 0464 P2 — DSAR subject erasure ───────────────────────────────────────
// A subject's memory scope (`user:<id>`) is THEIR OWN long-term data — curated
// notes AND dispatch turn-summaries — so a DSAR DELETES it entirely across all
// three tiers that share the row id: the durable note source of truth, the
// in-memory recall working set (`clearMemoryScope`, which also drops non-durable
// turn summaries), and the best-effort vector index. Only the `user:` scope is
// touched (a DSAR erases a person, never a roster agent's `agent:` recall).
// Idempotent (a second run finds an empty scope); fail-closed on falsy input.

/** DSAR eraser — drop every memory row under the subject's `user:` scope. */
export async function eraseSubjectMemory(tenantId: string, subjectKey: string): Promise<{ rowsTouched: number }> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  // GEN-TWIN-4 (found while building the WF-TWIN-3 witness) — this used to derive
  // ONE scope, from `subjectKeyForms(subjectKey).raw`, which STRIPS a leading
  // `user:`. But a person's own memory is written with `{kind:'user', id:
  // user.userId}` (`features/profile-memory/routes.ts:33`) and `User.userId` is
  // ITSELF `user:<hash>` (`usersService.userIdFor`), so the stored scope is
  // `user:user:<hash>` while the eraser looked for `user:<hash>`. The prefixes do
  // not overlap, so PERSONAL MEMORY WAS NEVER ERASED BY A DSAR — in any tenancy
  // shape, not just a shared workspace. Erase every key form (the same sanctioned
  // over-set the other erasers use), so neither the bare nor the prefixed writer
  // convention can be missed.
  const { forms } = subjectKeyForms(subjectKey);
  const scopes = [...new Set([...forms].map((f) => subjectMemoryScope(personSubject(f))))];
  let rowsTouched = 0;
  for (const scope of scopes) {
    // Durable notes (source of truth). (Ids are no longer collected for the vector cleanup —
    // D2 purges the whole namespace below, precisely because the ids are not enumerable.)
    const rows = await notesStore.listByPrefix(notePrefix(tenantId, scope));
    for (const r of rows) await notesStore.delete(r.key);
    rowsTouched += rows.length;
    // ADR 0982 D6 — the person's "forget" tombstones are personal data too.
    const forgotten = await forgottenStore.listByPrefix(`${tenantId}:${scope}:`);
    for (const r of forgotten) await forgottenStore.delete(r.key);
    rowsTouched += forgotten.length;
    // In-memory recall working set (curated-note recency + transient turn summaries).
    await clearMemoryScope(tenantId, scope);
    // ADR 0666 D2 — purge the whole vector NAMESPACE, not the ids we happen to know.
    //
    // This used to collect ids from the durable note rows above and delete those. Two holes,
    // both of which ADR 0664 D1 named when it fixed the identical gap on the agent lane
    // (`host/rosterCascade.ts`, citing this very block): dispatch turn-summaries are indexed by
    // `persistAndIndex` with NO durable note row, so none of their ids are in `rows`; and a
    // pgvector deployment holds rows this process never saw. Worse, the `if (ids.length)` guard
    // meant a person with only turn summaries and no curated notes got NO vector deletion at
    // all. `subjectMemory.read` prefers the vector path over recency, so the erased content was
    // exactly what a later recall would serve.
    //
    // Reachability is what makes it live rather than theoretical, and it is the same argument
    // ADR 0664 D1 relied on for agents: `userIdFor` is `sha256(tenantId:principalId)`
    // (`features/users/usersService.ts`), re-derived on create, and
    // `tombstoneCanonicalPointer` no-ops unless the tenant is a personal one — so in a
    // SCIM/SSO workspace the same principal re-provisions onto the same namespace.
    //
    // SAFE because of an invariant worth stating: a namespace purge is unbounded where the
    // id-delete was bounded, and `scopes` above is an OVER-SET (`user:user:<hash>` AND
    // `user:<hash>`). No other subject can own either — every `User.userId` is `user:<32 hex>`,
    // agent scopes are `agent:*` and unreachable here (`personSubject` forces `kind:'user'`),
    // and KB vector namespaces are `<orgId>/<collectionId>` or a bare UUID. If that ever stops
    // holding, this becomes cross-subject destruction.
    //
    // No new hold exposure: this function is reachable ONLY through `registerSubjectEraser`
    // (below) and therefore only behind `eraseSubject`'s retention-hold assertion. The agent
    // lane's cascade asserts no hold (`AGKM-11`) — this imports its purge, not its gap.
    //
    // Best-effort like the sibling, but the failure is NAMED with its backend rather than
    // swallowed: a partial purge must never fold into a success.
    const vectorPurge = await purgeNamespaceVectors(tenantId, scope);
    if (vectorPurge.failed.length > 0) {
      log.error('subject_memory_vector_purge_partial', {
        tenantId, scope, failed: vectorPurge.failed, purged: vectorPurge.purged,
      });
    }
  }
  // ADR 0944 D8 — in SHARED client scopes (`org:<orgId>`) the person is only the
  // author of a note that belongs to the client. The note stays; who wrote it goes.
  const orgNotes = await notesStore.listByPrefix(`${tenantId}:org:`);
  for (const r of orgNotes) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const current = await notesStore.get(r.key);
      if (!current || current.tenantId !== tenantId || !current.authoredBy || !forms.has(current.authoredBy)) break;
      if (await notesStore.compareAndSwap(current, { ...current, authoredBy: ERASED_USER_REF })) { rowsTouched += 1; break; }
      if (attempt === 5) throw new Error('Shared note author erasure could not be confirmed.');
    }
  }
  // WF-TWIN-3 — report what was actually reached. A DSAR fielded by a shared
  // `ws:` workspace used to scan the workspace prefix while these notes live
  // under the person's HOME tenant, matching zero rows and reporting success.
  return { rowsTouched };
}

/** Register the subject-memory DSAR eraser (idempotent — the seam dedupes by
 *  reference). Called from the host-erasers boot step (host/hostSubjectErasers.ts). */
export function registerSubjectMemoryErasure(): void {
  registerSubjectEraser(eraseSubjectMemory);
  registerSubjectExporter(exportSubjectMemory, { mirrors: ['eraseSubjectMemory'] });
}

/** ADR 1170 — what the app remembers about the subject (durable notes) and the
 *  memories they asked it to forget: the durable rows the eraser deletes, read
 *  under every key form the eraser uses. */
export async function exportSubjectMemory(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const scopes = [...new Set([...forms].map((f) => subjectMemoryScope(personSubject(f))))];
  const notes: unknown[] = [];
  const forgotten: unknown[] = [];
  for (const scope of scopes) {
    notes.push(...await notesStore.listByPrefix(notePrefix(tenantId, scope)));
    forgotten.push(...await forgottenStore.listByPrefix(`${tenantId}:${scope}:`));
  }
  return { ...(notes.length ? { memoryNotes: notes } : {}), ...(forgotten.length ? { forgottenMemories: forgotten } : {}) };
}

/** ADR 0666 D2 follow-up — the outcome of a single-note removal.
 *
 *  `recallCleared:false` means the durable note IS gone but the recall index may still hold it,
 *  so a caller must not report an unqualified success. The vector row's metadata carries the
 *  note TEXT and the recall read prefers the vector path, so a swallowed failure here let the
 *  model keep reciting a note the person had deleted. */
export interface RemoveNoteOutcome { removed: boolean; recallCleared: boolean }

/** Remove a curated note by id — consistently across the durable source, the
 *  in-memory recency row, and the vector index (all share the id). Fail-closed:
 *  returns false when the subject has no such durable note (so a turn-summary id
 *  or a foreign-subject id is a no-op). Tenant-scoped. */
export async function removeSubjectNote(tenantId: string, subject: MemorySubject, noteId: string): Promise<RemoveNoteOutcome> {
  const scope = subjectMemoryScope(subject);
  const existed = await notesStore.delete(noteKey(tenantId, scope, noteId));
  if (!existed) return { removed: false, recallCleared: true };
  // ADR 0666 D2 (follow-up found by the it.17 grade-code pass) — THE SIBLING OF THE HOLE D2 JUST
  // CLOSED, 50 lines up, on the path a user actually clicks.
  //
  // D2's own comment called this function "the sibling" without noticing it still had the
  // defect. The vector row's `metadata.content` IS the note text (`persistAndIndex` above), and
  // `read` prefers the vector path over recency — so a swallowed failure here returned 204 to
  // the person while the model kept reciting the note they just deleted. A delete that reports
  // success and leaves the content recallable is the same dishonesty family as an erasure that
  // reports success and leaves the index intact.
  //
  // Single-row, so the id-delete is the RIGHT shape here (unlike the eraser, which cannot
  // enumerate turn-summary ids): the id is shared across all three stores by construction.
  //
  // NOT a throw, and that was the first attempt. Throwing would 500 a delete whose DURABLE half
  // already succeeded — the note is gone, so a retry returns `removed:false` and the person can
  // never "complete" the operation. That is a second dishonesty in the opposite direction, so
  // the outcome is REPORTED instead: `recallCleared:false` says the note is deleted but may
  // still be recalled until the index catches up. Same shape as the `deleteSubjectSends`
  // outcome that replaced a mid-loop throw on the email lane.
  //
  // The in-memory row is removed first and is NOT wrapped: it is a process-local structure, so a
  // fault there is not the partial-index case this flag describes.
  await removeMemoryEntry(tenantId, scope, noteId);
  let recallCleared = true;
  try {
    await buildHostSurfaceBundle({ tenantId }).db.vector.delete({ namespace: scope, ids: [noteId] });
  } catch (err) {
    recallCleared = false;
    log.error('subject_memory_note_recall_cleanup_failed', {
      tenantId, scope, noteId, error: err instanceof Error ? err.message : String(err),
    });
  }
  return { removed: true, recallCleared };
}

/** AGT-15 — the outcome of an in-place edit. `recallUpdated:false` = the durable
 *  note holds the new text, but the OLD text could not be cleared from the recall
 *  index and may still be recalled until it catches up (the `recallCleared` rule). */
export interface UpdateNoteOutcome { note: SubjectNote; recallUpdated: boolean }

/**
 * Edit a curated note in place (Campaign Studio AGT-15). Same id, same creation
 * time, same subject; the durable row is the source of truth and changes by CAS.
 *
 * - Returns `null` when the subject has no such note (a foreign-subject id or a
 *   turn-summary id is a no-op, as in `removeSubjectNote`).
 * - `expectedContent`, when given, is the text the editor was looking at: a note
 *   someone else changed meanwhile is a 409, never a silent overwrite.
 * - Trust and source never change: an edit cannot turn a model-inferred
 *   (untrusted) note into a trusted one. Only a note a person wrote is editable.
 * - `editedBy` becomes the note's author: the text is now theirs.
 */
export async function updateSubjectNote(
  tenantId: string,
  subject: MemorySubject,
  noteId: string,
  content: unknown,
  opts: { editedBy?: string; expectedContent?: string } = {},
): Promise<UpdateNoteOutcome | null> {
  const text = typeof content === 'string' ? content.trim() : '';
  if (text.length === 0) {
    throw new OpenwopError('validation_error', 'Field `content` is required and MUST be a non-empty string.', 400, { field: 'content' });
  }
  if (text.length > MAX_NOTE_LEN) {
    throw new OpenwopError('validation_error', `A note MUST be ${MAX_NOTE_LEN} characters or fewer.`, 400, { field: 'content' });
  }
  const scope = subjectMemoryScope(subject);
  const existing = await notesStore.get(noteKey(tenantId, scope, noteId));
  if (!existing || existing.tenantId !== tenantId || existing.scope !== scope) return null;
  const view = projectNote(existing);
  if (view.source !== 'user' || view.contentTrust !== 'trusted') {
    throw new OpenwopError('conflict', 'Only a note a person wrote can be edited. Remove this one and write a new note.', 409, { reason: 'note_not_editable' });
  }
  if (opts.expectedContent !== undefined && opts.expectedContent !== existing.content) {
    throw new OpenwopError('conflict', 'This note was changed by someone else. Reload and try again.', 409, { reason: 'note_changed' });
  }
  const next = scrubSecretShaped(text);
  if (next === existing.content) return { note: view, recallUpdated: true };
  const row: DurableNote = { ...existing, content: next, ...(opts.editedBy ? { authoredBy: opts.editedBy } : {}), updatedAt: new Date().toISOString() };
  if (!(await notesStore.compareAndSwap(existing, row))) {
    throw new OpenwopError('conflict', 'This note was changed by someone else. Reload and try again.', 409, { reason: 'note_changed' });
  }
  // Recall: the OLD text is cleared first, so a failed re-index leaves the note
  // out of vector recall (as a failed add does) and never reciting what it used to say.
  await removeMemoryEntry(tenantId, scope, noteId);
  const vector = buildHostSurfaceBundle({ tenantId }).db.vector;
  let recallUpdated = true;
  try {
    await vector.delete({ namespace: scope, ids: [noteId] });
  } catch (err) {
    recallUpdated = false;
    log.error('subject_memory_note_recall_update_failed', {
      tenantId, scope, noteId, error: err instanceof Error ? err.message : String(err),
    });
  }
  await persistAndIndex(tenantId, vector, scope, { content: row.content, tags: [NOTE_TAG, subject.id], id: row.id, createdAt: row.createdAt });
  return { note: projectNote(row), recallUpdated };
}


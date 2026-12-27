/**
 * `ctx.knowledge` host surface (`host.knowledge`, `spec/v1/host-capabilities.md`
 * §host.knowledge) — the `vendor.myndhyve.knowledge-tools` pack's RAG retrieval.
 *
 * BACKEND SEAM (ADR 0014 Phase 0): the surface resolves through an injectable
 * `KnowledgeBackend` (generalizing the `setNotificationBackend` precedent), so
 * the KB feature (ADR 0011) can back `ctx.knowledge` with the REAL tenant vector
 * store WITHOUT a host→feature import. When no backend is installed — or the
 * backend has nothing for the tenant (no collections) — the surface falls back to
 * a seeded LEXICAL demo corpus, so the demo works out of the box and the wire
 * shape is identical either way. This closes the ADR-0011 open question
 * ("back `host.knowledge` with the real store").
 */

import { createLogger } from '../observability/logger.js';
import type { SubjectCaller } from './subjectAccess.js';
import type { BundleScope } from './inMemorySurfaces.js';
import { demoMode } from './demoMode.js';

const log = createLogger('host.knowledge');

interface KnowledgeChunk {
  chunkId: string;
  content: string;
  headingPath: string[];
  pageNumber: number | null;
  documentTitle: string;
  assetId: string;
  collectionId: string;
}

/** Seeded demo corpus. A handful of chunks across two collections so the
 *  retrieve path returns real, differentiated results when no backend is wired. */
const CORPUS: KnowledgeChunk[] = [
  { chunkId: 'c1', assetId: 'doc-onboarding', collectionId: 'handbook', documentTitle: 'Employee Handbook', headingPath: ['Onboarding', 'First Week'], pageNumber: 3, content: 'New hires complete onboarding in the first week: account setup, security training, and a buddy assignment. Expense reimbursement is filed through the finance portal.' },
  { chunkId: 'c2', assetId: 'doc-pto', collectionId: 'handbook', documentTitle: 'Employee Handbook', headingPath: ['Time Off', 'Vacation Policy'], pageNumber: 7, content: 'Paid time off accrues monthly. Vacation requests should be submitted two weeks in advance through the time-off system and approved by a manager.' },
  { chunkId: 'c3', assetId: 'doc-security', collectionId: 'handbook', documentTitle: 'Employee Handbook', headingPath: ['Security', 'Credentials'], pageNumber: 12, content: 'Never share credentials. Rotate API keys quarterly. Report any suspected secret leakage to the security team immediately and revoke the affected key.' },
  { chunkId: 'c4', assetId: 'doc-arch', collectionId: 'engineering', documentTitle: 'Architecture Guide', headingPath: ['Runtime', 'Workflows'], pageNumber: 1, content: 'The workflow engine executes a DAG of nodes. Each node delegates to a host surface. Runs are durable and replayable from the event log.' },
  { chunkId: 'c5', assetId: 'doc-arch', collectionId: 'engineering', documentTitle: 'Architecture Guide', headingPath: ['Runtime', 'Triggers'], pageNumber: 2, content: 'Workflows start from triggers: webhooks, schedules, and queue messages. Trigger payloads are captured at run start and surfaced as trigger data.' },
  { chunkId: 'c6', assetId: 'doc-deploy', collectionId: 'engineering', documentTitle: 'Deployment Runbook', headingPath: ['Release', 'Rollout'], pageNumber: 4, content: 'Deploy the backend before the frontend. Verify the new revision serves traffic, then ship the static site. Roll back by routing traffic to the prior revision.' },
];

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'is', 'are', 'be', 'for', 'on', 'by', 'how', 'do', 'i', 'my', 'with']);
function tokenize(s: string): string[] {
  return s.toLowerCase().match(/[a-z0-9]+/g)?.filter((t) => t.length > 1 && !STOP.has(t)) ?? [];
}

export interface KnowledgeRetrieveArgs {
  query: string;
  workspaceId?: string;
  collectionIds?: string[];
  category?: string;
  candidateLimit?: number;
  resultLimit?: number;
  scoreThreshold?: number;
}

export interface KnowledgeResultChunk {
  chunkId: string;
  content: string;
  headingPath: string[];
  pageNumber: number | null;
  documentTitle: string;
  assetId: string;
  collectionId: string;
  /** A calibrated relevance in [0,1] (ADR 0904 D4) — the value `scoreThreshold` and a
   *  consumer's score floor apply to. Not an ordering key: chunks arrive ordered. */
  relevanceScore: number;
  /** ADR 0904 D4 — the retrieval mode's raw score (cosine / RRF / rerank), for display. */
  nativeScore?: number;
  /** ADR 0904 D4 — 1-based position in the fair cross-collection (RRF) ordering. */
  fusedRank?: number;
  /** ADR 1309 D2 — the passage's index in its document, so a hit opens at its passage
   *  (`?passage=`). Set by the KB store; absent from the demo corpus. */
  chunkIndex?: number;
  /** Content-trust provenance (RFC 0021 / ADR 0038 §C). `'untrusted'` ⇒ the
   *  consumer MUST fence it (never inject as agent-trusted). Absent ⇒ trusted. */
  contentTrust?: 'trusted' | 'untrusted';
}
/** `url` (ADR 1057 D4) — optional and additive: an openable page for this source when
 *  its indexer recorded one (the public `/docs/<slug>` of a docs page). Absent for
 *  every other source and for the demo corpus. */
export interface KnowledgeSource { sourceId: string; assetId: string; title: string; headingPath: string[]; pageNumber: number | null; url?: string }
export interface KnowledgeResult { chunks: KnowledgeResultChunk[]; sources: KnowledgeSource[]; latencyMs: number; hasResults: boolean }

export interface KnowledgeSurface {
  retrieve(args: KnowledgeRetrieveArgs): Promise<unknown>;
}

/**
 * A pluggable retrieval backend behind `ctx.knowledge`. Returns `null` to mean
 * "I have nothing for this tenant — use the seeded demo corpus" (so the demo
 * keeps working for tenants with no real knowledge). A non-null result REPLACES
 * the demo for that call.
 */
export interface KnowledgeBackend {
  /**
   * KBC-1 (ADR 0643 D2 precondition) — `caller` says WHO is retrieving, so the
   * backend can apply the ADR 0608 `boundSubject` gate that used to live on the
   * KB HTTP door only. Omitted / `{ subject: undefined }` means there is no
   * acting user (a system run), which is refused for a membership-scoped
   * collection and unchanged for every other one.
   */
  retrieve(tenantId: string, args: KnowledgeRetrieveArgs, caller?: SubjectCaller): Promise<KnowledgeResult | null>;
}

let backend: KnowledgeBackend | null = null;

/** Install (or clear, with `null`) the knowledge backend. Idempotent; the KB
 *  feature calls this at boot (ADR 0014 Phase 0), mirroring setNotificationBackend. */
export function setKnowledgeBackend(b: KnowledgeBackend | null): void {
  backend = b;
}

/** The installed knowledge backend (or `null` when no feature wired one). The
 *  host route layer reads this to COMPOSE per-agent knowledge retrieval (ADR 0038
 *  Phase 3) from host-owned primitives WITHOUT importing the `kb` feature — so
 *  dispatch composition needs no core→feature import. */
export function getKnowledgeBackend(): KnowledgeBackend | null {
  return backend;
}

const QUERY_MAX = 4000;

export function createKnowledgeSurface(scope: BundleScope): KnowledgeSurface {
  return {
    async retrieve(args: KnowledgeRetrieveArgs) {
      if (typeof args.query !== 'string' || args.query.length === 0) {
        throw Object.assign(new Error('knowledge query is required'), { code: 'knowledge_query_too_long' });
      }
      if (args.query.length > QUERY_MAX) {
        throw Object.assign(new Error('knowledge query too long'), { code: 'knowledge_query_too_long' });
      }
      // Real backend first (the KB feature, tenant-scoped via the run scope); it
      // returns null when the tenant has no real knowledge → seeded demo fallback.
      if (backend) {
        // KBC-1 — the run's acting human, or `undefined` for a system run
        // (schedule / inbound webhook), which is the fail-closed signal
        // `BundleScope.actingUserId` documents. `ctx.knowledge` is the lane
        // every workflow run and every agent chat turn retrieves through, and
        // it carried NO caller at all before this.
        // ADR 0832 D3 — and the member who caused an actorless run, for the org
        // filter only (`SubjectCaller.orgScopeSubject`), never as the subject.
        const real = await backend.retrieve(scope.tenantId, args, {
          ...(scope.actingUserId ? { subject: scope.actingUserId } : {}),
          ...(scope.orgScopeSubject ? { orgScopeSubject: scope.orgScopeSubject } : {}),
        });
        if (real !== null) return real;
      }
      // LEAK-10: the seeded demo corpus is a SHOWCASE affordance. Outside demo
      // mode a real tenant with no knowledge must get an honest empty result, not
      // fabricated demo chunks it never ingested.
      return demoMode() ? demoRetrieve(args) : emptyKnowledgeResult(args);
    },
  };
}

/** The seeded LEXICAL demo retrieval (token-frequency over CORPUS) — the default
 *  + the fallback when no real backend has data for the tenant. */
function demoRetrieve(args: KnowledgeRetrieveArgs): KnowledgeResult {
  const { query, collectionIds, candidateLimit = 20, resultLimit = 8, scoreThreshold = 0 } = args;
  const started = Date.now();
  const qTokens = tokenize(query);
  const pool = CORPUS.filter((c) => !collectionIds || collectionIds.length === 0 || collectionIds.includes(c.collectionId));

  const scored = pool.map((c) => {
    const docTokens = tokenize(c.content + ' ' + c.headingPath.join(' ') + ' ' + c.documentTitle);
    let raw = 0;
    for (const qt of qTokens) {
      const tf = docTokens.filter((t) => t === qt).length;
      if (tf > 0) raw += 1 + Math.log(1 + tf);
    }
    return { c, raw };
  }).filter((x) => x.raw > 0);

  scored.sort((a, b) => b.raw - a.raw);
  const top = scored.slice(0, Math.max(1, candidateLimit));
  const maxRaw = top.length ? top[0]!.raw : 1;

  const chunks: KnowledgeResultChunk[] = top
    .map(({ c, raw }) => ({
      chunkId: c.chunkId,
      content: c.content,
      headingPath: c.headingPath,
      pageNumber: c.pageNumber,
      documentTitle: c.documentTitle,
      assetId: c.assetId,
      collectionId: c.collectionId,
      relevanceScore: Math.min(1, raw / maxRaw),
    }))
    .filter((c) => c.relevanceScore >= scoreThreshold)
    .slice(0, Math.max(1, resultLimit));

  const sources: KnowledgeSource[] = [];
  const seen = new Set<string>();
  for (const c of chunks) {
    if (seen.has(c.assetId)) continue;
    seen.add(c.assetId);
    sources.push({ sourceId: c.assetId, assetId: c.assetId, title: c.documentTitle, headingPath: c.headingPath, pageNumber: c.pageNumber });
  }

  log.info('knowledge retrieve (lexical demo)', { chunks: chunks.length, sources: sources.length });
  return { chunks, sources, latencyMs: Date.now() - started, hasResults: chunks.length > 0 };
}

/** Honest empty result (LEAK-10) — returned outside demo mode when a tenant has
 *  no real knowledge, so `ctx.knowledge` never fabricates un-ingested chunks. */
function emptyKnowledgeResult(_args: KnowledgeRetrieveArgs): KnowledgeResult {
  return { chunks: [], sources: [], latencyMs: 0, hasResults: false };
}

/**
 * ADR 0120 Phase 2d — the memory-auto-extract close observer (core-shrink S1,
 * ADR 1241 Wave 0).
 *
 * This body lived in `host/exchange/persistExchange.ts`, which imported the
 * extraction lane directly and pinned this feature into core. It moved here
 * unchanged; the feature registers it through `registerExchangeObserver` (see
 * `feature.ts`), and the host awaits it at the same point
 * (`handleConversationResolve`, after the node resumed).
 */
import { createLogger } from '../../observability/logger.js';
import type { RunRecord } from '../../types.js';
import type { ConversationTurn } from '../../host/conversation.js';
import type { ExchangeObserver } from '../../host/exchange/persistExchange.js';
import { asText } from '../../host/exchange/contentParts.js';
import { extractConversationMemory } from './extractionBinding.js';
import { llmExtractFacts } from './memoryExtractor.js';
import type { ExtractionOutcome } from './extractionOp.js';

// Same component name as before the move (and as the orchestrator) — log identity is
// an ops surface, and the outcome lines are what operators read.
const logger = createLogger('host.conversationExchange');

/** How long conversation close will wait for extraction before abandoning it. Only an
 *  opted-in user ever reaches the LLM call, so only they can pay this.
 *
 *  Operator-tunable like the other latency knobs in this codebase (cf.
 *  `OPENWOP_SPA_SHELL_TTL_S`): a slow provider is a deployment property, not a
 *  constant, and an operator should be able to trade close latency against extraction
 *  completeness without a redeploy. Read per call so a test — or a running service —
 *  can change it without reloading the module. */
export function memoryExtractionBudgetMs(): number {
  const raw = Number(process.env['OPENWOP_MEMORY_EXTRACTION_BUDGET_MS']);
  return Number.isFinite(raw) && raw > 0 ? raw : 8000;
}

/** ADR 0120 Phase 2d — at conversation close, run consent-gated memory extraction over
 *  the full transcript (once). FAIL-CLOSED in the op: no grant ⇒ no LLM call, no write.
 *
 *  AWAITED IN-REQUEST, BOUNDED (ADR 0699 D1). This used to be fire-and-forget
 *  (`void … .catch(debug)`), called one line before `handleConversationResolve`
 *  returns — so the continuation, an LLM call taking SECONDS, ran after the response
 *  was flushed. `ARCHITECTURE.md:147` measures that shape: under Cloud Run's
 *  `cpu-throttling=true` a detached continuation "may not resume for a long time —
 *  MEASURED at 16+ minutes in #3056 … i.e. effectively never for any purpose that
 *  matters", and names awaiting in-request as "the only place CPU is guaranteed".
 *
 *  A TIMER-BASED OBSERVER WOULD NOT HAVE WORKED, which is why this awaits rather than
 *  just logging: under throttling the `setTimeout` callback is throttled too, so an
 *  observer built on one cannot fire under the exact condition it exists to observe.
 *  That is the #3056 signature — "ten requests served, ZERO fetch failures logged" —
 *  reproduced in the instrument instead of the subject. Here the bound is reachable
 *  precisely BECAUSE we are still in-request.
 *
 *  COST (ADR 0982 A8): a close outside a personal `user:` tenant pays nothing (the tenant check is
 *  pure and runs first). An un-opted-in close in a personal tenant pays three point-gets (the
 *  conversation record, the canonical person and the grant) before `skipped:'no-consent'`, so the
 *  LLM wait is paid only by people who asked for the feature. */
export async function maybeExtractMemoryOnClose(run: RunRecord, turns: readonly ConversationTurn[]): Promise<void> {
  // ADR 1042 (review N2) — a channel-ingress conversation's "user" turns are other
  // people's words (fenced channel messages), never the owner's own: no memory is
  // extracted from them, whatever the owner's consent.
  if (run.metadata?.['channelIngress'] !== undefined) return;
  // ADR 0982 D3 — only the person's OWN turns are extraction input. Agent turns echo tool results,
  // MCP content, fetched pages and mock output; before this they were sent too, unfenced.
  const userTurns = turns.filter((t) => t.role === 'user').map((t) => asText(t.content));
  const actingSubject = typeof run.metadata?.['actingUserId'] === 'string' ? run.metadata['actingUserId'] as string : undefined;

  // ADR 0982 D4 (architect A2) — ONE deadline governs the whole lane. The old shape raced a timer
  // and cancelled nothing, so (with CPU always allocated since ADR 0741) an "abandoned" extraction
  // still finished and wrote after the warning. The signal aborts the provider call, stops a
  // repair from starting and is checked before every write.
  const budgetMs = memoryExtractionBudgetMs();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), budgetMs);
  // Never hold the process open for this: the bound protects close latency, it is not work.
  timer.unref?.();
  try {
    const work = extractConversationMemory(
      run, userTurns,
      (sent) => llmExtractFacts(run.tenantId, sent, { ...(actingSubject ? { actingSubject } : {}), signal: deadline.signal }),
      deadline.signal,
    ).catch((e): ExtractionOutcome => {
      // WARN, not debug: a consent-gated write that failed is the person's memory silently not
      // being written.
      logger.warn('memory_extraction_failed', { error: e instanceof Error ? e.message : String(e) });
      // A throw here is a lane read (grant, conversation, person) or an unexpected error, not a
      // write: per-fact write failures are counted inside the op (code-review #1).
      return { status: 'failed', reason: 'lane-error' };
    });
    // The race still bounds close latency if some step ignores the signal (a hung store read);
    // the signal is what guarantees no write STARTS after the deadline. A write already under way
    // (the note and its recall index) finishes (MAE2CD-7).
    const expired = new Promise<ExtractionOutcome>((resolve) => {
      deadline.signal.addEventListener('abort', () => resolve({ status: 'abandoned' }), { once: true });
    });
    const outcome = await Promise.race([work, expired]);
    if (outcome.status === 'abandoned') {
      logger.warn('memory_extraction_abandoned', { budgetMs });
    } else if (outcome.status === 'failed') {
      logger.warn('memory_extraction_outcome', { ...outcome });
    } else if (outcome.status !== 'skipped' || outcome.reason !== 'not-personal') {
      // One line per close that reached the lane: status, counts and reason, never content.
      logger.info('memory_extraction_outcome', { ...outcome });
    }
  } finally {
    clearTimeout(timer);
  }
}

/** The observer `feature.ts` registers. Id = the feature id. */
export const memoryAutoExtractCloseObserver: ExchangeObserver = {
  id: 'memory-auto-extract',
  onConversationClose: maybeExtractMemoryOnClose,
};

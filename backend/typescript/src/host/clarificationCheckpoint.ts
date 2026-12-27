/**
 * ADR 1001 D3.1 — the continuation checkpoint of an agent turn paused on a
 * clarification.
 *
 * A re-invoke resume re-runs the agent node from the top. Without this, every
 * tool call and provider call before the ask would run again. The node saves
 * what it needs to CONTINUE instead: the transcript after the first message,
 * the round, the lifted questions (to rebuild the interrupt key and read the
 * answer), and the effect-ordinal cursor (D3.3).
 *
 * What is NOT here, by design (ADR 1001 D3.4, review B2): the first message.
 * It carries borrowed twin recall, memory and context blocks, and those must
 * re-resolve live on every resume so a revoked grant holds
 * (`agentRunnerNode.ts`, "That live re-read is WHY revocation holds").
 *
 * Server-only (never in interrupt `data`, which every responder reads). One
 * host_ext_kv row per (run, node, round) under the prefix the storage adapters
 * delete on every run-delete path (`storage/runKvKeys.ts`).
 */
import type { AiCallMessage } from '../executor/types.js';
import type { Storage } from '../storage/storage.js';
import { CLARIFICATION_CHECKPOINT_PREFIX } from '../storage/runKvKeys.js';
import type { LiftedQuestion } from './clarificationLift.js';

/** Over this, the ask is refused to the model instead of paused (D3.1). */
export const CLARIFICATION_CHECKPOINT_MAX_BYTES = 256 * 1024;

export interface ClarificationCheckpoint {
  v: 1;
  tenantId: string;
  runId: string;
  nodeId: string;
  /** 1-based round this checkpoint pauses on. */
  round: number;
  /** The loop's messages AFTER `messages[0]`, up to and including the ask. */
  transcriptTail: AiCallMessage[];
  questions: LiftedQuestion[];
  questionsDigest: string;
  /** `peekNodeActivityOrdinal` at the pause (D3.3). */
  ordinalCursor: number;
  /** The wire data's `contextType`, so a re-raise is byte-identical. */
  contextType?: string;
  /** D4 — the approvers the ask was restricted to, so a re-raise keeps them. */
  approverRefs?: string[];
  /** The asking agent's display name, so a re-raise keeps the card's header. */
  askedBy?: string;
  /** D4 — the ask was written from untrusted context (sticky across rounds). */
  untrusted?: boolean;
  /** ADR 1009 P2b — this node's pause count at this ask (asks and holds share
   *  it), so the newest pause of either kind is the one to resume. Absent on a
   *  checkpoint written before holds existed: there, `round` is the count. */
  pause?: number;
  createdAt: string;
}

/**
 * ADR 1009 P2b — the continuation checkpoint of a run-lane turn paused on a call
 * held for the run's creator (the untrusted-write hold). Same row rules as an
 * ask's: server-only, under the same run-deleted prefix, written BEFORE the
 * suspend so a crash between the two re-raises the same key.
 */
export interface TrustHoldCheckpoint {
  v: 1;
  kind: 'trust-hold';
  tenantId: string;
  runId: string;
  nodeId: string;
  /** 1-based pause count of this node (shared with asks). */
  pause: number;
  /** The clarification rounds spent before this hold. */
  asksUsed: number;
  /** D4 — the turn's asks were restricted to the acting person. */
  restricted: boolean;
  call: { id: string; name: string; input: Record<string, unknown> };
  digest: string;
  approver: string;
  transcriptTail: AiCallMessage[];
  ordinalCursor: number;
  askedBy?: string;
  createdAt: string;
}

function nodeSegment(nodeId: string): string {
  return encodeURIComponent(nodeId);
}

/** Zero-padded so a key-ordered list is round-ordered. */
export function clarificationCheckpointKey(runId: string, nodeId: string, round: number): string {
  return `${CLARIFICATION_CHECKPOINT_PREFIX}${runId}:${nodeSegment(nodeId)}:${String(round).padStart(3, '0')}`;
}

/** `h` keeps hold rows out of the ask reader's parse (no `questions`) while the
 *  same run-delete prefix still covers them. */
export function trustHoldCheckpointKey(runId: string, nodeId: string, pause: number): string {
  return `${CLARIFICATION_CHECKPOINT_PREFIX}${runId}:${nodeSegment(nodeId)}:h${String(pause).padStart(3, '0')}`;
}

export async function saveTrustHoldCheckpoint(storage: Storage, cp: TrustHoldCheckpoint): Promise<SaveCheckpointResult> {
  const body = JSON.stringify(cp);
  if (Buffer.byteLength(body, 'utf8') > CLARIFICATION_CHECKPOINT_MAX_BYTES) return { ok: false, reason: 'too_large' };
  await storage.kvSet(trustHoldCheckpointKey(cp.runId, cp.nodeId, cp.pause), body);
  return { ok: true };
}

/** The newest hold checkpoint this run wrote for this node, or null. */
export async function latestTrustHoldCheckpoint(
  storage: Storage,
  scope: { tenantId: string; runId: string; nodeId: string },
): Promise<TrustHoldCheckpoint | null> {
  const prefix = `${CLARIFICATION_CHECKPOINT_PREFIX}${scope.runId}:${nodeSegment(scope.nodeId)}:h`;
  const rows = [...await storage.kvList(prefix)].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    try {
      const cp = JSON.parse(rows[i]!.value) as TrustHoldCheckpoint;
      if (cp?.v !== 1 || cp.kind !== 'trust-hold' || cp.tenantId !== scope.tenantId || cp.runId !== scope.runId || cp.nodeId !== scope.nodeId) continue;
      if (!Number.isInteger(cp.pause) || cp.pause < 1 || !Array.isArray(cp.transcriptTail) || !cp.call || typeof cp.call.name !== 'string') continue;
      return cp;
    } catch { /* a malformed row is absent */ }
  }
  return null;
}

export type SaveCheckpointResult = { ok: true } | { ok: false; reason: 'too_large' };

export async function saveClarificationCheckpoint(storage: Storage, cp: ClarificationCheckpoint): Promise<SaveCheckpointResult> {
  const body = JSON.stringify(cp);
  if (Buffer.byteLength(body, 'utf8') > CLARIFICATION_CHECKPOINT_MAX_BYTES) return { ok: false, reason: 'too_large' };
  await storage.kvSet(clarificationCheckpointKey(cp.runId, cp.nodeId, cp.round), body);
  return { ok: true };
}

function parse(raw: string, tenantId: string, runId: string, nodeId: string): ClarificationCheckpoint | null {
  try {
    const cp = JSON.parse(raw) as ClarificationCheckpoint;
    // A row is only ever read back by the run and node that wrote it; anything
    // else (a tampered or mis-keyed row) is treated as absent.
    if (cp?.v !== 1 || cp.tenantId !== tenantId || cp.runId !== runId || cp.nodeId !== nodeId) return null;
    if (!Number.isInteger(cp.round) || cp.round < 1 || !Array.isArray(cp.transcriptTail) || !Array.isArray(cp.questions)) return null;
    return cp;
  } catch {
    return null;
  }
}

/** The newest checkpoint this run wrote for this node, or null. */
export async function latestClarificationCheckpoint(
  storage: Storage,
  scope: { tenantId: string; runId: string; nodeId: string },
): Promise<ClarificationCheckpoint | null> {
  const prefix = `${CLARIFICATION_CHECKPOINT_PREFIX}${scope.runId}:${nodeSegment(scope.nodeId)}:`;
  const rows = [...await storage.kvList(prefix)].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const cp = parse(rows[i]!.value, scope.tenantId, scope.runId, scope.nodeId);
    if (cp) return cp;
  }
  return null;
}

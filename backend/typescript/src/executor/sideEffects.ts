/**
 * ADR 0341 (GC-FORK-2) — side-effecting node classification for replay forks.
 *
 * A `replay`-mode fork re-executes the workflow; pure and LLM nodes replay
 * deterministically (LLM calls are invocation-log-served per ADR 0326 P3a/b),
 * but a node whose execution IS an external effect — an HTTP call, an email,
 * an A2A send — must never fire again during a "deterministic" replay. The
 * executor short-circuits nodes this module classifies by reproducing the
 * SOURCE run's recorded outcome for the same (nodeId, execution ordinal — ADR 0772 D2) from the
 * source event log; a flagged node the source never reached fails CLOSED
 * (`replay_source_missing`) — a replay never creates a NEW side effect.
 *
 * CLASSIFICATION HAS THREE SOURCES, AND THE DERIVED ONE IS NOW PRIMARY
 * (ADR 0572 P3). In order:
 *
 *   1. `MANIFEST_FAST_PATH_SERVED` — DERIVED from the pack manifests by
 *      `scripts/gen-side-effect-floor.mjs`. This is what `replay.md`
 *      requirement 4 actually asks for: the manifest's `role: "side-effect"`
 *      declaration is binding on the host, and "a host's own classifier is a
 *      floor ABOVE this declaration and never a substitute". A pack `.mjs` node
 *      cannot set the module flag, so before this the ONLY way a pack node got
 *      protection was somebody remembering to add a regex below — which failed
 *      twice on record (ADR 0563's `core.storage.blob-put`, ADR 0533's ten
 *      `core.openwop.http.*` senders). Both times the manifest said so all
 *      along and nothing read it.
 *   2. `NodeModule.sideEffecting` — programmatic registration self-declaring.
 *   3. The typeId pattern list below — for nodes with NO pack manifest (the
 *      in-tree `bootstrap/` conformance nodes) and as the historical record.
 *
 * Deliberately NOT workflow-author config: config could lie a node pure.
 *
 * WHAT THE DERIVED SET DELIBERATELY EXCLUDES, because a blind union is wrong.
 * A classified typeId is NEVER EXECUTED on a replay (`replayServed ?? …`
 * below). For a node whose discharge is the ADR 0326 invocation log — it runs
 * live and the log serves the provider call from the SOURCE run — short-
 * circuiting it would kill the RFC 0041 §B divergence machinery. So the
 * generator subtracts every floor node that reaches a host AI capability, plus
 * the roles whose fast-path semantics are unresolved, plus anything it cannot
 * read. Those stay UNDISCHARGED — safe via the backstop below, and counted by
 * the ADR 0572 served-set ratchet under `docs/steward/` — rather than silently
 * absorbed.
 *
 * CLASSIFICATION IS THE FAST PATH, NOT THE WHOLE GUARANTEE (ADR 0531), and
 * `replay.md` requirement 6 says so normatively: `recorded-outcome` needs BOTH
 * classification (correct) and a default-deny seam guard (safe). So there is a
 * second, structural mechanism behind this: `host/runEffectContext.ts`
 * establishes a run-scoped context around every node execution, and each host
 * effect seam calls `assertEffectAllowed()` before acting. The two are NOT
 * redundant:
 *
 *   - THIS list lets the executor serve the source run's recorded outcome, so
 *     the replay SUCCEEDS with the right observable output.
 *   - The backstop can only THROW, because it fires mid-execution when there
 *     is no outcome left to serve.
 *
 * So a backstop firing is a BUG REPORT about classification — "a node reached
 * a real effect during a replay and was not classified". It logs exactly that.
 * For a manifest node the fix is now the DECLARATION (`role: "side-effect"` in
 * its `pack.json`, which the generator reads); the backstop is what stops the
 * omission from being silent in the meantime.
 *
 * CORRECTED 2026-12-01 (ADR 1151, integration review against ADR 1002). The
 * "WHAT THE DERIVED SET DELIBERATELY EXCLUDES" paragraph above still describes
 * the GLOBAL generated set, which is unchanged. It no longer describes a pack
 * module: the tarball loader now honours an accepted dispatchable module's
 * explicit `role: "side-effect"` BEFORE the build's AI holdback
 * (`classifyUnbuiltPackNode`), so such an AI node is served its source terminal
 * rather than re-executed. The §B divergence scenario that holdback protected is
 * major-1 only and major 1 is retired on this host; under ADR 1002's fail-closed
 * miss the holdback turned a faithful replay into `replay_source_missing`. A
 * node with no side-effect role still runs live under the invocation log, and a
 * `pure` declaration still cannot subtract any floor. Current refusal,
 * revocation and isolation admission precede serving (ADR 0826).
 */

import { MANIFEST_DECLARED_TYPE_IDS, MANIFEST_FAST_PATH_SERVED } from './sideEffectFloor.generated.js';
import { featureSideEffectingNodeTypes } from '../host/featureContributions.js';
import { adopterDeclaredTypeIds, adopterServedTypeIds } from '../host/adopterPackManifest.js';
import { readLoopbackMarker } from './loopback.js';
import { getNodeRegistry } from './nodeRegistry.js';
import type { NodeModule } from './types.js';

/**
 * The pre-ADR-0572 hand-maintained list. RETAINED, not superseded, for two
 * reasons that are not sentiment:
 *
 *   - the in-tree conformance nodes (`conformance.effect.emit`,
 *     `core.conformance.side-effect`) have NO pack manifest, so the derived set
 *     cannot see them and RFC 0140's scenario probes them by typeId;
 *   - it is the record of what drifted, and the comments below are the
 *     evidence trail for ADR 0533/0563 and #2871.
 *
 * It is no longer the primary mechanism. A NEW manifest node must be protected
 * by its own `role: "side-effect"` declaration, not by an entry here.
 *
 * v1 families — unambiguous senders/writers only; read verbs stay live.
 */
const SIDE_EFFECTING_TYPE_PATTERNS: readonly RegExp[] = [
  // ADR 0942 recovery: this gate has reviewed recorded-outcome semantics.
  // A completed source serves its decision (including a veto outcome); an
  // unfinished source fails replay_source_missing. Branch forks still create
  // fresh waits. Keep its gate role for builder safety and declare the manifest
  // capability too. This resolves ONE gate; the generic gate holdback stays.
  /^feature\.campaign-orchestration\.nodes\.autonomy-gate$/,
  // ADR 0673 D1 — the workflow-author WRITE nodes, SCOPED to the three that may be served.
  // `draft` remains absent from this GLOBAL pattern. ADR 1151 separately honors
  // its actual accepted module's explicit role; this list does not classify all AI ids.
  /^feature\.workflow-author\.nodes\.(validate|get|persist)$/,
  /^feature\.whatsapp\.nodes\.send$/, // ADR 0394 — a paid BSP message; a fork must reuse the recorded send
  /^core\.openwop\.http\.fetch$/,
  /^core\.openwop\.integration\./, // email-send, sms-send, slack-message, notification-push, voice-call-*
  // ADR 0498 DATA-1 — the in-app notify node. It emits a durable, user-visible
  // notification row, so a replay that re-executes it notifies a second time.
  // This entry is REQUIRED, not belt-and-braces: #2871 retargeted 55 chain nodes
  // off `core.openwop.integration.notification-push` (covered by the pattern
  // above) onto this typeId, which matched nothing — silently dropping all 55 out
  // of ADR 0341 protection while the node's own docblock claimed replay would
  // "read the recorded verdict rather than re-notifying". A pack `.mjs` node
  // cannot self-declare (`NodeModule.sideEffecting` is reachable only by
  // programmatic registration), which is why `feature.whatsapp.nodes.send` above
  // needed the same explicit entry.
  /^feature\.notifications\.nodes\.notify$/,
  // (ADR 1031 P2 — a node reaching the emitter the OTHER way, through its own
  // feature's host surface rather than its pack `.mjs`, is declared by that feature:
  // `hostContributions.sideEffectingNodeTypes`, read in `isSideEffectingNode`.)
  // ADR 0617 D2 — the users lifecycle nodes. Each is a durable status write
  // that ALSO bumps the target's session epoch (ends live sessions) and emits
  // `host.users.user.deactivated` / `.reactivated`, which a tenant binding turns
  // into a workflow run. Re-executing on a `:fork` would emit nothing (the
  // transition guard) but would still be an unrecorded authz + status write
  // against live identity; the fork is served the recorded outcome instead.
  // Same two-leg shape as comments: `"role": "side-effect"` in
  // `packs/feature.users.nodes/pack.json` reaches the derived floor; this entry
  // proves the typeId path independently.
  /^feature\.users\.nodes\.(deactivate|reactivate)$/,
  // ADR 0622 D2 — the org-invitation mint. A re-executed mint is a NEW
  // `inviteId` (a fresh token, a fresh email through the inviter's brokered
  // connection) that supersedes — kills — the link already in the recipient's
  // inbox, and emits a second `host.orgs.invitation.created` a binding would
  // turn into a second run. The fork is served the recorded
  // `{ inviteId, orgId, delivery }` instead. Second leg of the two-leg shape
  // (`"role": "side-effect"` in `packs/feature.orgs.nodes/pack.json`).
  /^feature\.orgs\.nodes\.invite$/,
  // WF-CMNT-1 — the THIRD instance of the family the two entries above were
  // added for, and it reaches the emitter the same invisible way: the node's
  // pack `.mjs` calls `ctx.features.comments.post`, which is
  // `features/comments/surface.ts` → `createComment` (a fresh `cmt:${randomUUID()}`
  // row) → `emitCommentNotification` → `getNotificationEmitter().emit` (an
  // ADDRESSED, user-visible notification). Nothing in pack source names the
  // emitter. Unclassified, a `:fork` posted a SECOND comment under a DIFFERENT
  // `agent:${newRunId}` author — a duplicate no id-keyed eraser reaches as one
  // subject — and notified the recipient again.
  //
  // This entry is HALF of the #2871 two-leg fix and must not be separated from
  // the other half (`"role": "side-effect"` + the `side-effectful` capability in
  // `packs/feature.comments.nodes/pack.json`). A pack `.mjs` node cannot set
  // `module.sideEffecting`, so the manifest declaration alone reaches the
  // DERIVED floor and this entry proves the typeId path independently.
  //
  // `feature.comments.nodes.resolve` joined it in ADR 0881 (correction H1). It
  // used to be a deliberate omission ("re-executing converges on the same
  // terminal state … revisit if `resolve` ever gains a notification or a
  // `resolvedBy` audit row"). ADR 0881 D6 added BOTH, plus a host event, and a
  // comment reopened between the source run and a `:fork` would make a real
  // transition again. Same two-leg rule: the pack's `role:"side-effect"` is the
  // other half.
  /^feature\.comments\.nodes\.(post|resolve)$/,
  // WF-JS-1 — the campaign-pass trigger. One execution can SEND real job
  // applications (grant-bounded, but outward); a replay must be served the
  // recorded pass digest, never re-fire one. Pack `.mjs` nodes cannot
  // self-declare `sideEffecting`, so this explicit entry is REQUIRED alongside
  // the pack.json `side-effectful` capability (the #2871 two-leg lesson).
  /^feature\.job-search\.nodes\.run-campaign$/,
  // WF-COS-2/WF-COS-3 — the assistant's two NON-CONVERGENT nodes, and the fourth
  // instance of the family the notify/session-reminder/comments entries above
  // were added for: the emitter is reached through a HOST SURFACE
  // (`features/assistant/surface.ts` → `getNotificationEmitter`), so nothing in
  // pack source names it.
  //
  //  - `compose-briefing` with `config.notify: true` drops a durable
  //    Notifications row + Web Push. Unclassified, a `:fork` of
  //    `assistant.loop.morning-briefing` briefed the principal a SECOND time.
  //  - `enqueue-action` mints `act:${randomUUID()}` PLUS a host PendingApproval
  //    PLUS an "approval needed" notification. A fork re-drafts an outbound
  //    action and asks a human to approve it again.
  //
  // These are HALF of the #2871 two-leg fix and must not be separated from the
  // other half (`"role": "side-effect"` + the `side-effectful` capability in
  // `packs/feature.assistant.nodes/pack.json`). A pack `.mjs` node cannot set
  // `module.sideEffecting`, so the manifest declaration alone reaches the
  // DERIVED floor and these entries prove the typeId path independently.
  //
  // The feature's OTHER graph writers are deliberately NOT here — the
  // `feature.comments.nodes.resolve` judgement. `upsert-commitment`,
  // `ingest-commitments`, `log-decision`, `record-meeting`, `upsert-stakeholder`
  // and `set-commitment-card` derive every id from a tenant-folded content hash,
  // so re-execution converges on the same row and observes nothing new;
  // `populate-board` converges via the commitment's durable `kanbanCardId`
  // back-ref (a human-deleted card is never resurrected) and emits no
  // notification. Recorded as a judgement rather than left as an omission.
  /^feature\.assistant\.nodes\.(compose-briefing|enqueue-action)$/,
  // WF-AKM-1 (ADR 0587 §7) — the agent-knowledge ingest node. One execution
  // chunks, embeds and PERSISTS a KB document under a fresh `randomUUID()`
  // (`features/agent-knowledge/service.ts` → `kbService.ingestDocument`), so a
  // replay that re-executes it writes a SECOND document with a second chunk set
  // and a second embedding pass. It is reachable from an UNTRUSTED webhook (the
  // ADR 0038 §B trigger→workflow auto-ingest chain), which is what makes the
  // duplicate durable and model-recallable rather than merely untidy.
  //
  // Worse than the Comments case: BOTH #2871 legs were missing simultaneously.
  // The manifest declared `role:"action"` — which nothing reads — and five
  // separate docblocks asserted `role:"action"` ⇒ replay-served. It does not:
  // nothing under `src/executor/` compares `role` to the string "action" (a
  // repo-wide grep for that comparison is pinned green by
  // `assistant-node-replay-classification.test.ts`). This entry is
  // the typeId half and must not be separated from the manifest half
  // (`"role": "side-effect"` + the `side-effectful` capability in
  // `packs/feature.agent-knowledge.nodes/pack.json`); a pack `.mjs` node cannot
  // set `module.sideEffecting`, so neither leg substitutes for the other.
  //
  // `feature.agent-knowledge.nodes.retrieve` is deliberately NOT here — it is a
  // pure read and re-executing it observes nothing new.
  /^feature\.agent-knowledge\.nodes\.ingest$/,
  /^core\.openwop\.a2a\.(send|push|cancel|emit|agent-card-publish|server-trigger|multi-turn)/,
  // RFC 0140 — the conformance node that exists solely to perform one real
  // effect (`bootstrap/nodes.ts`, a durable notification through the guarded
  // emitter). Listed here EVEN THOUGH the module also sets
  // `sideEffecting: true`, because the two answer different questions: the flag
  // proves the node self-declares, this entry proves the typeId path works. The
  // scenario's leg 4 asserts the FAST PATH's `replay_source_missing` on a node
  // the source never reached — reachable only via classification.
  /^conformance\.effect\.emit$/,
  // RFC 0140 — the conformance-reserved side-effecting node
  // (`bootstrap/conformanceSideEffectNode.ts`). It emits a real notification,
  // so it belongs here for the same reason `feature.notifications.nodes.notify`
  // does. Listed explicitly even though the module also sets
  // `sideEffecting: true`: the RFC 0140 scenario asserts the FAST PATH serves a
  // recorded outcome / fails closed, and the module flag alone would leave that
  // depending on registration order.
  /^core\.conformance\.side-effect$/,
  // ADR 0563 — `core.storage.blob-put` writes to object storage (a real
  // presigned PUT on the `s3` backend). Its pack manifest already declares
  // `"role": "side-effect"`, but NOTHING READS THAT: `isSideEffectingNode`
  // consults `module.sideEffecting` or this list, and a pack `.mjs` node cannot
  // set the module flag. So the node was classified as pure and the fast path
  // never served its recorded outcome.
  //
  // This entry is HALF of a coupled fix and must not be separated from the
  // other half (the `assertEffectAllowed('blob-write', …)` guard at the blob
  // surface seam). With the guard but no classification, replaying the shipped
  // `starters` chain would hit the BACKSTOP and throw — a backstop firing is a
  // bug report, not a steady state. With classification but no guard, a future
  // blob writer outside this typeId walks straight through again.
  /^core\.storage\.blob-put$/,
  // The `core.openwop.http` senders — the COUPLED classification half of the
  // `ctx.http.safeFetch` seam fix (`host/connectionInjection.ts`), and the same
  // coupling ADR 0563 spelled out for blob-put: with the seam guard alone a
  // replay of these nodes would hit the BACKSTOP and throw, which is a bug
  // report rather than a steady state. Classified here, the fast path serves the
  // source run's recorded outcome and the replay SUCCEEDS.
  //
  // All ten declare `role: "side-effect"` in `packs/core.openwop.http/pack.json`
  // and route through `ctx.http.safeFetch`; only `http.fetch` above was ever
  // listed. Counted from the manifest, not read off the file — the list below is
  // exactly the set the manifest declares and the allowlist did not cover.
  //
  // `graphql-query` is here despite the read verb BECAUSE the manifest says
  // side-effect. That is requirement 4 working as intended: the declaration is
  // binding and the host's judgement about what "query" implies does not get to
  // override it. It is also the verb-not-noun trap in miniature.
  //
  // INTERIM. This is still the hand-maintained mechanism replay.md requirement 4
  // exists to stop us relying on, and the ten entries are the drift it predicts
  // (they sat unclassified for as long as the pack has shipped). The derived
  // manifest floor supersedes this block; it is spelled out here rather than
  // waiting for that change because the defect is live.
  /^core\.openwop\.http\.(openapi-call|graphql-query|graphql-mutation|soap-call|grpc-unary|long-poll|upload-multipart|upload-resumable|retry-rate-limit-aware|circuit-breaker)$/,
];

export function isSideEffectingNode(typeId: string, module?: { sideEffecting?: boolean } | null): boolean {
  // ADR 0572 P3 — the DERIVED manifest set first. Requirement 4's whole point
  // is that a pack's own declaration binds the host without anyone having to
  // remember a regex.
  if (MANIFEST_FAST_PATH_SERVED.has(typeId)) return true;
  // ADR 1048 D5 — the ADOPTER build's served set, from its validated manifest.
  // Add-only: it can classify more, never fewer (replay.md requirement 4).
  if (adopterServedTypeIds().has(typeId)) return true;
  // `sideEffecting` is module-bound: programmatic declarations and the loader
  // runtime floor, including explicit roles before build holdback (ADR 1151).
  if (module?.sideEffecting === true) return true;
  if (featureSideEffectingNodeTypes().includes(typeId)) return true;
  return SIDE_EFFECTING_TYPE_PATTERNS.some((re) => re.test(typeId));
}

/**
 * ADR 1048 D5 — THE RUNTIME MANIFEST FLOOR. Before it, a dispatchable pack node
 * that no build scanned (a registry install, a break-glass pack, an adopter
 * pack upstream never saw) was classified FAIL-OPEN: `isSideEffectingNode`
 * returned false, the executor re-executed it on every replay fork, and an
 * effect that bypasses the ADR 0531 seams (a record insert, an approval) happened
 * twice. Measured, not inferred: `adr1048-replay-unclassified-pack-node.test.ts`
 * was written first and went red on the base exactly that way.
 *
 * Called for dispatchable pack candidates. The loader applies the decision to
 * that module and records it only after registerFromPack accepts it. An explicit
 * side-effect role is binding BEFORE the known-type/build holdback. Other known
 * types retain their static policy; unknown missing roles fail closed. Pure,
 * read and action declarations cannot remove an existing hard type floor.
 * Capability-only gate/streaming-output holdbacks remain unchanged (ADR 0572).
 */
const RUNTIME_FLOOR_ROLES: ReadonlySet<string> = new Set(['pure', 'read', 'gate', 'action', 'side-effect', 'streaming-output']);
const RUNTIME_FLOOR_HELD_ROLES: ReadonlySet<string> = new Set(['gate', 'streaming-output']);

export interface RuntimeFloorDecision {
  served: boolean;
  why: 'no-manifest-entry' | 'role-unknown' | 'role-side-effect' | 'capability-side-effectful' | 'live';
}

export function classifyUnbuiltPackNode(
  typeId: string,
  decl: { role?: unknown; capabilities?: unknown } | undefined,
): RuntimeFloorDecision | null {
  // ADR 1151 — an actual pack module's explicit role is binding even when a
  // build held this bare typeId live. It cannot remove any hard type floor.
  if (decl?.role === 'side-effect') return { served: true, why: 'role-side-effect' };
  if (MANIFEST_DECLARED_TYPE_IDS.has(typeId) || adopterDeclaredTypeIds().has(typeId)) return null;
  if (!decl) return { served: true, why: 'no-manifest-entry' };
  const role = typeof decl.role === 'string' ? decl.role : null;
  if (role === null || !RUNTIME_FLOOR_ROLES.has(role)) return { served: true, why: 'role-unknown' };
  const caps = Array.isArray(decl.capabilities) ? decl.capabilities : [];
  if (caps.includes('side-effectful') && !RUNTIME_FLOOR_HELD_ROLES.has(role)) return { served: true, why: 'capability-side-effectful' };
  return { served: false, why: 'live' };
}

/** Every node the runtime floor classified, for readiness and the census. */
const runtimeClassified = new Map<string, {
  module: NodeModule;
  decision: RuntimeFloorDecision & { pack: string };
}>();

export function recordRuntimeFloorDecision(module: NodeModule, pack: string, d: RuntimeFloorDecision): void {
  // A constructed/rejected candidate is not the selected owner. This map is
  // reporting only; classification stays on the actual module/type floors.
  if (getNodeRegistry().get(module.typeId) !== module) return;
  runtimeClassified.set(module.typeId, { module, decision: { ...d, pack } });
}

export function runtimeClassifiedNodes(): ReadonlyMap<string, RuntimeFloorDecision & { pack: string }> {
  const registry = getNodeRegistry();
  return new Map([...runtimeClassified]
    .filter(([typeId, value]) => registry.get(typeId) === value.module)
    .map(([typeId, value]) => [typeId, value.decision] as const));
}

/** One node's recorded terminal outcome in the source run's event log. */
export interface SourceNodeOutcome {
  kind: 'completed' | 'failed';
  outputs?: Record<string, unknown>;
  error?: { code: string; message: string };
}

/**
 * ADR 0772 D2 — the node's EXECUTION ORDINAL, one rule for the log fold and for
 * the live executor, so the two cannot disagree.
 *
 * replay.md §Suppression rule 2 keys a replayed side-effecting node's outcome on
 * `(sourceRunId, nodeId, n)`, `n` counting the node's executions through this
 * one, including retries, later visits and a fork's inherited prefix. This host
 * used to key it on the per-body retry attempt into a POSITIONAL list of terminal
 * events, which the retry counter resetting on every resume, and a mid-sequence
 * fork restarting at 1, both mis-indexed (`RRWF-3`).
 *
 * THE RULE IS AN OPEN-EXECUTION FOLD: `n = 1 + the node's terminal outcomes so
 * far`. A `node.started` opens an execution only when none is open; a start
 * while one is open (a reinvoke resume after `node.suspended`, a start after an
 * `immediate`-pause cut, a lost lease, or a fork boundary) CONTINUES it — the
 * same execution, re-entered (interrupt.md §Re-entry: "a replay or recovery of
 * the same execution MUST re-derive the same key"). A terminal closes the open
 * execution; a terminal with no open execution (a pre-start refusal writes
 * `node.failed` with no `node.started`) is an orphan and is ignored. The first
 * draft counted every start except a post-suspend one, and the ADR's architect
 * pass showed it failing replays closed where the source COMPLETED.
 */
export class ExecutionOrdinals {
  private readonly closed = new Map<string, number>();
  private readonly opened = new Map<string, number>();
  /** ADR 1001 D3.3 / ADR 1002 — the open (or last) execution's VISIT, and how
   *  the last execution closed. See `visitOf`. */
  private readonly visits = new Map<string, number>();
  private readonly lastTerminal = new Map<string, 'completed' | 'failed'>();

  /** The ordinal of the execution this `node.started` belongs to. */
  start(nodeId: string): number {
    const open = this.opened.get(nodeId);
    if (open !== undefined) return open;
    this.visits.set(nodeId, this.visitOf(nodeId));
    const n = (this.closed.get(nodeId) ?? 0) + 1;
    this.opened.set(nodeId, n);
    return n;
  }

  /** Close the open execution; returns its ordinal, or `undefined` for an orphan.
   *  `kind` is how it closed (`node.completed` → 'completed', `node.failed` →
   *  'failed'); it decides whether the NEXT start is a retry or a new visit. */
  terminal(nodeId: string, kind: 'completed' | 'failed'): number | undefined {
    const open = this.opened.get(nodeId);
    if (open === undefined) return undefined;
    this.opened.delete(nodeId);
    this.closed.set(nodeId, open);
    this.lastTerminal.set(nodeId, kind);
    return open;
  }

  /** How many executions of `nodeId` this log has STARTED (open or closed). */
  highest(nodeId: string): number {
    return this.opened.get(nodeId) ?? this.closed.get(nodeId) ?? 0;
  }

  /**
   * ADR 1001 D3.3 / ADR 1002 — the 0-based VISIT the open execution belongs to,
   * or the one the next `start` would open. Read-only.
   *
   * A visit is NOT an execution: a retry opens a new execution (`n` counts
   * retries) but must stay in the SAME visit, because RFC 0150 §B requires a
   * retry's first logical effect to have the same identity as the failed
   * attempt's first one (the retry-stable read). So: a start after the node's
   * last execution FAILED is a retry (same visit); a start after it COMPLETED is
   * a revisit (visit + 1); the first start is visit 0; a re-entry of an open
   * execution (a suspend/resume, a pause cut, a fork boundary) keeps its visit.
   *
   * Known edge, stated: a node re-executed after a failure that was NOT retried
   * (an error edge looping back to it) reads as a retry, so its effects share
   * the failed visit's identities, which is the pre-ADR-1001 behaviour for
   * every revisit. Folded from the log, so live, crash-resume and replay agree.
   */
  visitOf(nodeId: string): number {
    if (this.opened.has(nodeId)) return this.visits.get(nodeId) ?? 0;
    if (!this.closed.has(nodeId)) return 0;
    const v = this.visits.get(nodeId) ?? 0;
    return this.lastTerminal.get(nodeId) === 'failed' ? v : v + 1;
  }

  /** Fold a log (oldest first). `onTerminal` sees each non-orphan terminal event. */
  static fold<T extends { type: string; nodeId?: string; payload: unknown }>(
    events: ReadonlyArray<T>,
    onTerminal?: (ev: T, nodeId: string, n: number) => void,
  ): ExecutionOrdinals {
    const ord = new ExecutionOrdinals();
    for (const ev of events) {
      if (!ev.nodeId) continue;
      if (ev.type === 'node.started') ord.start(ev.nodeId);
      else if (ev.type === 'node.completed' || ev.type === 'node.failed') {
        const n = ord.terminal(ev.nodeId, ev.type === 'node.completed' ? 'completed' : 'failed');
        if (n !== undefined && onTerminal) onTerminal(ev, ev.nodeId, n);
      }
    }
    return ord;
  }
}

/** `nodeId → the failed executions the source RETRIED`. */
export type SourceRetryIndex = Map<string, Set<number>>;

/**
 * ADR 0772 D2 — which failed executions a source run went on to retry: `n` failed, and
 * `n+1` started with no loopback marker re-arming the node in between. With a marker,
 * `n+1` is a loop REVISIT (ADR 1058): the failure stood, the gate opened, and a person
 * sent the work back. A replay must reach that gate again before it starts `n+1`.
 */
export function indexSourceRetries(events: ReadonlyArray<{ type: string; nodeId?: string; payload: unknown }>): SourceRetryIndex {
  const retried: SourceRetryIndex = new Map();
  const ord = new ExecutionOrdinals();
  /** Nodes whose last execution failed and that nothing has re-armed since. */
  const failed = new Map<string, number>();
  for (const { type, nodeId, payload } of events) {
    if (!nodeId) continue;
    if (type === 'node.started') {
      ord.start(nodeId);
      const n = failed.get(nodeId);
      if (n === undefined) continue;
      failed.delete(nodeId);
      retried.set(nodeId, (retried.get(nodeId) ?? new Set<number>()).add(n));
    } else if (type === 'node.failed') {
      const n = ord.terminal(nodeId, 'failed');
      if (n !== undefined) failed.set(nodeId, n);
    } else if (type === 'node.completed') {
      ord.terminal(nodeId, 'completed');
      for (const id of readLoopbackMarker(payload)?.rearmed ?? []) failed.delete(id);
    }
  }
  return retried;
}

/** The actual non-orphan terminal at (nodeId,n), preserving event provenance.
 * Uses the SAME open-execution fold as suppression; no marker/first-match rule
 * and no independent retry/visit counter. */
export function sourceTerminalAt<T extends { type: string; nodeId?: string; payload: unknown }>(
  events: ReadonlyArray<T>, nodeId: string, n: number,
): T | undefined {
  let terminal: T | undefined;
  ExecutionOrdinals.fold(events, (event, id, ordinal) => {
    if (id === nodeId && ordinal === n) terminal = event;
  });
  return terminal;
}

/** `nodeId → (execution ordinal → recorded terminal outcome)`. */
export type SourceOutcomeIndex = Map<string, Map<number, SourceNodeOutcome>>;

/**
 * Fold a source run's events into `nodeId → (n → terminal outcome)` by the
 * ADR 0772 D2 execution ordinal. An execution with no terminal event (cut,
 * cancelled, still running) has no entry, so replay fails it closed (rule 3).
 */
export function indexSourceOutcomes(events: ReadonlyArray<{ type: string; nodeId?: string; payload: unknown }>): SourceOutcomeIndex {
  const byNode: SourceOutcomeIndex = new Map();
  ExecutionOrdinals.fold(events, (ev, nodeId, n) => {
    const p = (ev.payload ?? {}) as { outputs?: unknown; error?: { code?: string; message?: string } };
    const outcome: SourceNodeOutcome = ev.type === 'node.completed'
      ? {
          kind: 'completed',
          outputs: (p.outputs && typeof p.outputs === 'object' && !Array.isArray(p.outputs) ? p.outputs : { output: p.outputs }) as Record<string, unknown>,
        }
      : {
          kind: 'failed',
          error: { code: p.error?.code ?? 'internal_error', message: p.error?.message ?? 'failed in the source run' },
        };
    let perNode = byNode.get(nodeId);
    if (!perNode) { perNode = new Map(); byNode.set(nodeId, perNode); }
    perNode.set(n, outcome);
  });
  return byNode;
}

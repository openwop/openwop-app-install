/**
 * Durable review-decision ledger (ADR 0070) — the cross-instance source of truth
 * for multi-approver / quorum gate votes.
 *
 * Replaces the in-memory `quorumVotes` Map in `routes/interrupts.ts`, which was
 * single-process (lost on restart, wrong across instances). Each decision is one
 * durable row keyed `(interruptId, reviewerRef)` — so a reviewer's duplicate
 * vote OVERWRITES their own prior record and can never become two counted votes
 * (the dedup guarantee). The tally is computed from the durable rows, so a
 * concurrent voter on another instance sees the same count.
 *
 * Finality is NOT in this ledger: the single gate transition stays the existing
 * `storage.resolveInterrupt` conditional CAS (one winner). The ledger + an
 * idempotent finalize-if-met re-driven on every vote AND read converge the gate
 * even across a crash between the append and the resolve (the standard
 * event-sourced-ledger + idempotent-projection shape).
 *
 * Backed by the host-ext `DurableCollection`. NON-NORMATIVE.
 *
 * @see docs/adr/0070-quorum-review-policies.md
 */

import { createHash } from 'node:crypto';
import { DurableCollection } from './hostExtPersistence.js';
import { personOf, type VoteOwner } from './approvalIdentity.js';
import { isDelegatedSubject, issuerOfStoredKey } from './delegatedSubject.js';
import { declareCollection } from './dataCatalog.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { subjectKeyForms } from './subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';

export type DecisionOutcome = 'approved' | 'rejected' | 'override_approved';

/** ADR 0924 P2a (review H2) — the party a vote was cast for on a per-party
 *  quorum row. Assigned by the host from the LANE the vote arrived on (the
 *  member decide routes write `agency`, the client portal writes `client`);
 *  no request body sets it, and it is never read back from the spelling of
 *  `reviewerRef` (erasure rewrites that to `[erased]`). */
export type VoteParty = 'agency' | 'client';

/** ADR 0464 — the sentinel an anonymized subject identifier / redacted free-text
 *  field is replaced with. Shared with the approvals redactor registry. */
export const ERASED_REF = '[erased]';

export interface ReviewDecision {
  /** The GATE this decision is for — a runtime interrupt id OR a pending-approval
   *  id (ADR 0070 generalized the ledger across both review owners). */
  gateId: string;
  /** The DEDUP key part — the CONSUMED vote identity: the authenticated
   *  reviewer subject (ADR 0070), the principal a delegate acted for
   *  (ADR 0198 — see `actedBy`), or, on the legacy token/conformance path,
   *  the client-supplied voter id. */
  reviewerRef: string;
  /** ADR 0198 — when a delegate cast this vote on a principal's behalf, the
   *  actual voter. `reviewerRef` carries the principal (the consumed
   *  identity), so the pair can never count twice; this field preserves who
   *  really clicked, for the audit trail and review surfaces. */
  actedBy?: string;
  /** ADR 0464 — the tenant this decision belongs to, populated on every write
   *  from the owning gate (approval.tenantId / the run's tenantId). REQUIRED
   *  for the subject-erasure eraser to tenant-scope its sweep. Optional on the
   *  type only to tolerate LEGACY rows written before this field existed — the
   *  eraser handles those via a ref-match-only full scan (see `eraseReviewDecisionsForSubject`). */
  tenantId?: string;
  /** ADR 1355 — the canonical id of the person this vote counts for, when it is not
   *  `reviewerRef` (which stays the id they were eligible under). One person's votes
   *  share it, so they overwrite each other. Absent when the two are the same.
   *
   *  ADR 0464 — also the key ref set at erasure time so the readable
   *  `reviewerRef` FIELD can be anonymized without two erased voters colliding on
   *  one key. Since ADR 1169/1170 CAT-10 it is `erased:<sha256(gate, ref)>` when
   *  the ref named the erased subject (the row is re-keyed), never the raw id. When absent the key derives from
   *  `reviewerRef`. See `keyOf` + `eraseReviewDecisionsForSubject`. */
  keyRef?: string;
  outcome: DecisionOutcome;
  /** ADR 0924 P2a (H2) — set on every vote of a per-party quorum row. Erasure
   *  spreads the row, so it keeps this field. */
  party?: VoteParty;
  reason?: string;
  decidedAt: string;
}

// Key `${gateId}:${keyRef ?? reviewerRef}`. gateId is a fixed-length unique id
// (`int-…` / `appr:<uuid>`), so no gateId is a prefix of another and the
// trailing-`:` prefix scan is unambiguous even when the parts contain colons;
// rows carry their own ids, keys are never parsed.
//
// ADR 0464 — the key derives from `keyRef` WHEN PRESENT (frozen at erasure), else
// `reviewerRef` (every normal row). This lets erasure anonymize the `reviewerRef`
// FIELD to a sentinel WITHOUT changing the key: re-keying to the sentinel would
// (a) collide two distinct erased voters on one gate into a single key, silently
// dropping a vote and CHANGING a resolved gate's tally, and (b) orphan the old
// row. Freezing the original ref into `keyRef` keeps every row's key — and thus
// the quorum count — byte-stable while the queryable identity is scrubbed.
const keyOf = (d: ReviewDecision): string => `${d.gateId}:${d.keyRef ?? d.reviewerRef}`;
const decisions = new DurableCollection<ReviewDecision>('review:decision', keyOf);
declareCollection('review:decision', { // ADR 1169 P2
  owner: 'host', description: 'One reviewer vote on one approval or interrupt gate: the reviewer, the delegate who cast it, outcome, party, reason and when', tenantKey: 'field', pii: ['reviewerRef', 'actedBy', 'reason', 'keyRef'], erasure: 'eraser', eraser: 'eraseReviewDecisions', retention: { kind: 'permanent', reason: 'approval audit trail; cleared when its gate is reset' }, references: [{ field: 'gateId', target: 'approval', onDelete: 'keep' }, { field: 'gateId', target: 'sql:interrupts', onDelete: 'keep' }],
});

/** Record (or overwrite) one reviewer's decision for a gate. Overwrite-by-key is
 *  the dedup: a reviewer who votes twice has exactly one row, so they count once. */
export async function appendDecision(d: ReviewDecision): Promise<void> {
  await decisions.put(d);
}

/**
 * ADR 1355 — record one PERSON's decision. `person` is who it counts for; `knownAs`
 * is every id they are known by, so a vote they cast earlier under another of them
 * is replaced, not added to. Delete first, then write: an interruption loses a vote
 * that can be cast again, and never counts one twice.
 */
export async function recordPersonDecision(d: Omit<ReviewDecision, 'keyRef'>, who: VoteOwner): Promise<void> {
  const mine = new Set([who.person, ...who.knownAs]);
  const next: ReviewDecision = who.person === d.reviewerRef ? { ...d } : { ...d, keyRef: who.person };
  for (const row of await listGateDecisions(d.gateId)) {
    if (keyOf(row) !== keyOf(next) && (mine.has(row.keyRef ?? row.reviewerRef) || (await votePersonOf(row)) === who.person)) await decisions.delete(keyOf(row));
  }
  await appendDecision(next);
}

/** ADR 1355 — the person a recorded vote counts for. A vote stored under a key's id
 *  counts for the key's issuer, read in the vote's own tenant; a key that cannot be
 *  traced stays a voter of its own. */
export async function votePersonOf(d: ReviewDecision): Promise<string> {
  const ref = d.keyRef ?? d.reviewerRef;
  const issuer = d.tenantId !== undefined && isDelegatedSubject(ref) ? await issuerOfStoredKey(d.tenantId, ref) : null;
  return personOf(issuer ?? ref);
}

/** One row per person: the newest. Folds a pair recorded under two ids before
 *  votes were keyed by person. */
async function onePerPerson(rows: readonly ReviewDecision[]): Promise<ReviewDecision[]> {
  const newest = new Map<string, ReviewDecision>();
  for (const r of rows) {
    const person = await votePersonOf(r);
    const cur = newest.get(person);
    if (!cur || r.decidedAt >= cur.decidedAt) newest.set(person, r);
  }
  return [...newest.values()];
}

export interface DecisionTally {
  /** reviewerRefs that approved (incl. override approvals). */
  accepts: string[];
  /** reviewerRefs that rejected. */
  rejects: string[];
  /** ADR 0924 P2a — the accepts again, by the party recorded ON the vote. A
   *  vote with no `party` (every row of a non-per-party gate, and legacy rows)
   *  counts toward neither party. */
  acceptsByParty?: Record<VoteParty, string[]>;
}

/** Rejection semantics for a quorum gate (ADR 0070). `any` (the default) — a
 *  single reject vetoes the gate; `majority` — more than half of
 *  `requiredApprovals` must reject. Per `interrupt-profiles.md
 *  §openwop-interrupt-quorum`, the host MUST pick a deterministic, documented
 *  rule; this is that rule, applied uniformly to BOTH runtime-interrupt and
 *  pre-execution-approval quorum gates. */
export type RejectionPolicy = 'any' | 'majority';

/**
 * The accepted `rejectionPolicy` tokens on the AUTHORING side — the union of the
 * two vocabularies that genuinely exist in this system:
 *
 *  - `single-veto` | `majority` — `schemas/suspend-request.schema.json`, the WIRE
 *    enum, whose default is `single-veto`;
 *  - `any` | `majority` — this host's internal {@link RejectionPolicy}.
 *
 * The two describe identical behaviour (`single-veto` and `any` both mean a
 * rejection threshold of 1); only the spelling differs, which is why the union is
 * accepted rather than one of them being declared wrong.
 */
export const AUTHORED_REJECTION_POLICIES = ['any', 'single-veto', 'majority'] as const;

/**
 * Normalize an AUTHORED `rejectionPolicy` to the host vocabulary, or return
 * `null` when the value is in NEITHER vocabulary.
 *
 * ── ADR 0600 §6 (`ISU-11` / `ISC-13` / `ISWF-13`) ───────────────────────────
 *
 * Both consumer sites read this field as
 * `x === 'majority' ? 'majority' : 'any'`, which means every value that is not
 * the literal `'majority'` — including a typo, including a token from no
 * vocabulary at all — SILENTLY becomes the default. `insights-suite` shipped
 * `rejectionPolicy:"block"` for months: it read as a deliberate safety choice in
 * a chain a human opens in the Builder, it enforced nothing, and editing it to
 * any other invented value would have produced no behavioural difference either.
 * A decorative control that looks like a safety control is the defect.
 *
 * **The asymmetry here is deliberate: the WRITER refuses, the READERS coerce.**
 * `core.approvalGate` calls this and fails `invalid_config` on `null`, because at
 * authoring time an unrecognized token is a mistake a human can still fix. The
 * two resolve-time sites keep coercing, because they read data ALREADY PERSISTED
 * on a suspended interrupt — refusing there would strand a live gate with no exit
 * (the ADR 0599 §6 "a refusal that persists is worse than the bug it replaced"
 * rule), and the coerced value is the safe direction anyway (threshold 1).
 */
export function normalizeRejectionPolicy(value: unknown): RejectionPolicy | null {
  if (value === 'majority') return 'majority';
  if (value === 'any' || value === 'single-veto') return 'any';
  return null;
}

/**
 * The WRITER-side refusal, in ONE place — shared by every node that can put a
 * `rejectionPolicy` onto an approval interrupt.
 *
 * ── ADR 0600 §Correction 9 (`LOW-1`) ────────────────────────────────────────
 *
 * §6 claimed `core.approvalGate` is *"the ONE choke both authoring lanes pass
 * through"*. That is true of the NODE and false of the FIELD.
 * `core.interrupt` forwards `config.data` **verbatim**
 * (`bootstrap/nodes.ts`), and both readers pull `data.rejectionPolicy` off any
 * approval interrupt regardless of which node raised it — so the exact defect
 * §6 closed stayed authorable through the pack lane, **which is how
 * `rejectionPolicy:"block"` shipped in the first place**.
 *
 * Two nodes, one rule. Hand-copying the guard into the second node is how the
 * two `x === 'majority' ? 'majority' : 'any'` readers drifted from the schema in
 * the first place, and §6 already collapsed those into one helper for exactly
 * this reason.
 *
 * Returns the refusal outcome, or `null` when the value is absent or legal.
 */
export function refuseUnknownRejectionPolicy(
  typeId: string,
  value: unknown,
): { status: 'failure'; error: { code: string; message: string } } | null {
  if (value === undefined || normalizeRejectionPolicy(value) !== null) return null;
  return {
    status: 'failure',
    error: {
      code: 'invalid_config',
      message: `${typeId}: rejectionPolicy must be one of ${AUTHORED_REJECTION_POLICIES.join(' | ')} (got ${JSON.stringify(value)}). An unrecognized value used to be accepted and silently coerced to the default, which made it decorative.`,
    },
  };
}

/** The resolve-time READER: coerce rather than refuse, per the asymmetry above.
 *  Shared so the two consumer sites cannot drift from each other or from
 *  {@link normalizeRejectionPolicy}. */
export function readRejectionPolicy(value: unknown): RejectionPolicy {
  return normalizeRejectionPolicy(value) ?? 'any';
}

export interface QuorumPolicy {
  requiredApprovals: number;
  rejectionPolicy?: RejectionPolicy;
  /** ADR 0924 P2a / ADR 0942 D9 (as corrected 2026-10-19) — per-party minimums.
   *  Present ⇒ quorum also needs `min` accepts recorded for EACH listed party,
   *  so two agency votes can never stand in for "one client and one agency". */
  perParty?: ReadonlyArray<{ party: VoteParty; min: number }>;
}

/** The verdict for a gate from its durable tally: `accept` (quorum met),
 *  `reject` (rejection threshold met), or `pending` (neither yet). */
export type QuorumVerdict = 'accept' | 'reject' | 'pending';

/**
 * The SINGLE owner of the quorum finalize math (ADR 0070) — both
 * `routes/interrupts.ts` (runtime gates) and `host/approvalDecision.ts`
 * (pre-execution gates) evaluate a gate through this one function, so the
 * threshold + rejection semantics can never drift between the two surfaces.
 *
 * `accept` wins as soon as `accepts >= requiredApprovals`. Rejection threshold
 * is 1 for the `any` default (one reject vetoes) and `floor(n/2)+1` for
 * `majority`. Accept is checked first: if a gate has somehow accrued both an
 * accept-quorum and a reject-threshold (only reachable via concurrent votes on a
 * gate that should already be resolved), the affirmative outcome wins — the
 * caller still gates the actual transition behind its CAS.
 */
export function evaluateQuorumTally(tally: DecisionTally, policy: QuorumPolicy): QuorumVerdict {
  const required = policy.requiredApprovals;
  // ADR 0924 P2a (review H1) — a per-party gate is met only when every listed
  // party has its own minimum. The bare count alone is the hazard ADR 0942 D9's
  // 2026-10-19 correction forbids.
  const partiesMet = !policy.perParty
    || policy.perParty.every((p) => (tally.acceptsByParty?.[p.party]?.length ?? 0) >= p.min);
  if (tally.accepts.length >= required && partiesMet) return 'accept';
  const rejectThreshold = policy.rejectionPolicy === 'majority' ? Math.floor(required / 2) + 1 : 1;
  if (tally.rejects.length >= rejectThreshold) return 'reject';
  return 'pending';
}

/** Tally a gate's durable decisions into distinct accept/reject reviewer sets. */
export async function tallyDecisions(gateId: string): Promise<DecisionTally> {
  const rows = await onePerPerson(await decisions.listByPrefix(`${gateId}:`));
  const accepts: string[] = [];
  const rejects: string[] = [];
  const acceptsByParty: Record<VoteParty, string[]> = { agency: [], client: [] };
  for (const r of rows) {
    if (r.outcome === 'rejected') rejects.push(r.reviewerRef);
    else {
      accepts.push(r.reviewerRef); // approved | override_approved
      if (r.party === 'agency' || r.party === 'client') acceptsByParty[r.party].push(r.reviewerRef);
    }
  }
  return { accepts, rejects, acceptsByParty };
}

/** ADR 0924 P2a (review H3) — a gate's recorded votes, for the re-check at
 *  completion. */
export async function listGateDecisions(gateId: string): Promise<ReviewDecision[]> {
  return decisions.listByPrefix(`${gateId}:`);
}

/** ADR 0924 P2a (review H3) — drop ONE recorded vote that no longer holds (its
 *  voter lost eligibility between their vote and completion). Deleted at its
 *  real key, so an erasure-anonymized row is found too. */
export async function dropDecision(d: ReviewDecision): Promise<void> {
  await decisions.delete(keyOf(d));
}

/** Remove a gate's decisions once it has resolved (the ledger is per-gate-lifetime).
 *  Deletes by `keyOf` (NOT a hand-built `${gateId}:${reviewerRef}`) so an
 *  erasure-anonymized row — whose `reviewerRef` field is a sentinel but whose key
 *  is frozen in `keyRef` — is still deleted at its real key. Legacy rows (no
 *  `keyRef`) key off `reviewerRef` exactly as before, so this handles both. */
export async function clearDecisions(gateId: string): Promise<void> {
  const rows = await decisions.listByPrefix(`${gateId}:`);
  await Promise.all(rows.map((r) => decisions.delete(keyOf(r))));
}

/**
 * ADR 0464 — subject-erasure reach into the review-decision ledger. A DSAR-erased
 * subject may be the `reviewerRef` (their own vote) or the `actedBy` delegate on
 * another principal's vote. This anonymizes those identity fields to the sentinel
 * and redacts the free-text `reason`, IN PLACE, PRESERVING the tally/quorum shape:
 *   - the key stays frozen (via `keyRef`), so the row still counts as exactly one
 *     vote at its gate and a RESOLVED gate's outcome can never change;
 *   - `reviewerRef`/`actedBy` FIELDS → sentinel. (CORRECTED ADR 1169/1170 CAT-10:
 *     this said the id "survives only inside the opaque storage key" — it also
 *     survived in the `keyRef` field. The key ref is now a digest and the row is
 *     re-keyed, so the id survives nowhere in the row.)
 *
 * The ledger has no tenant secondary index (rows key on gate + reviewer), so this
 * is a full scan. Rows carrying `tenantId` are tenant-scoped; LEGACY rows without
 * it fall through to a ref-match-only sweep — honest best-effort, since an
 * untenanted row can't be attributed to a tenant, and scrubbing the erased
 * subject's OWN ref wherever it appears is safe (it never touches another
 * subject's row). Tenant-scoped, idempotent (re-running finds the fields already
 * at the sentinel and skips the write), no notifications. Returns the count touched.
 */
export async function eraseReviewDecisionsForSubject(tenantId: string, subjectKey: string): Promise<number> {
  if (!tenantId || !subjectKey) return 0;
  // Match every subject-key form (raw + scoped) — the DSAR entry accepts either.
  const { forms } = subjectKeyForms(subjectKey);
  // ADR 1355 — every row of this PERSON goes together, to one digest: two rows that
  // counted once before erasure still do. Read now, while their user row and keys exist.
  const erasedPeople = new Set(await Promise.all([...forms].map((f) => personOf(f))));
  const people = new Map<string, Promise<string>>();
  let touched = 0;
  for (const d of await decisions.list()) {
    // Tenant scope: honour a present tenantId; legacy rows (absent) fall through.
    if (d.tenantId !== undefined && d.tenantId !== tenantId) continue;
    const refAt = `${d.tenantId ?? ''}\u0000${d.keyRef ?? d.reviewerRef}`;
    const reading = people.get(refAt) ?? votePersonOf(d);
    people.set(refAt, reading);
    const person = await reading;
    const hitReviewer = forms.has(d.reviewerRef) || erasedPeople.has(person);
    const hitActedBy = d.actedBy !== undefined && forms.has(d.actedBy);
    // ADR 1169/1170 CAT-10 — the ref the KEY is built from. Before this, erasure
    // froze the subject's raw id into `keyRef`, so the id survived in a field
    // AND in the storage key. Now a key ref naming the subject is replaced by a
    // digest of (gate, person) and the row is RE-KEYED: still one distinct vote per
    // voter at the gate (two erased voters get two digests, never one key), so
    // the tally and a resolved gate's outcome are unchanged. Rows an older run
    // already froze (keyRef = raw id) are re-keyed the same way.
    const keyRefNow = d.keyRef ?? d.reviewerRef;
    // ADR 1355 — a key ref that differs from `reviewerRef` is that same voter's
    // person key, so it goes with them.
    const hitKey = hitReviewer || forms.has(keyRefNow);
    if (!hitActedBy && !hitKey) continue;
    const next: ReviewDecision = {
      ...d,
      ...(hitKey ? { keyRef: keyRefNow.startsWith(ERASED_KEY_PREFIX) ? keyRefNow : erasedKeyRef(d.gateId, person) } : {}),
      ...(hitReviewer ? { reviewerRef: ERASED_REF } : {}),
      ...(hitActedBy ? { actedBy: ERASED_REF } : {}),
      ...(d.reason !== undefined ? { reason: ERASED_REF } : {}),
    };
    if (next.reviewerRef === d.reviewerRef && next.actedBy === d.actedBy
        && next.reason === d.reason && next.keyRef === d.keyRef) continue;
    if (keyOf(next) !== keyOf(d)) {
      // Delete first, then write: an interruption between the two loses the
      // erased voter's vote (a pending gate needs it re-cast), never counts it
      // twice. The digest is deterministic, so a concurrent erasure of the same
      // row writes the same key.
      await decisions.delete(keyOf(d));
      // Another row of the same person may hold that key already: the newest vote stands.
      const held = await decisions.get(keyOf(next));
      if (held && held.decidedAt > d.decidedAt) { touched += 1; continue; }
    }
    await decisions.put(next);
    touched += 1;
  }
  return touched;
}

/** The key ref an erased voter's row is re-keyed to: a SHA-256 of the gate and
 *  the voter's person key. Deterministic (so retries and concurrent erasures agree),
 *  distinct per voter at a gate, and it never stores the id itself. */
const ERASED_KEY_PREFIX = 'erased:';
function erasedKeyRef(gateId: string, ref: string): string {
  return `${ERASED_KEY_PREFIX}${createHash('sha256').update(`${gateId}\u0000${ref}`).digest('hex')}`;
}

/** ADR 0464 — cover this host store on the subject-erasure seam. Called from
 *  `registerHostSubjectErasers()` (the ONE explicit boot list); `eraseSubject`
 *  invokes the eraser once per linked identity key. */
export function registerReviewDecisionErasure(): void {
  registerSubjectEraser(async function eraseReviewDecisions(tenantId, subjectKey) { await eraseReviewDecisionsForSubject(tenantId, subjectKey); });
  registerSubjectExporter(exportReviewDecisionsSubject, { mirrors: ['eraseReviewDecisions'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseReviewDecisions`, matched the
 * SAME way (the full scan; `reviewerRef` or `actedBy` in `subjectKeyForms`), but
 * only rows stamped with THIS tenant: a legacy row with no `tenantId` cannot be
 * attributed to a workspace, so it is not exported from any one (the eraser
 * scrubs it from every tenant; see the ADR 1170 gap list).
 *  - `reviewDecisions`: each vote the person cast, or cast for someone, at a
 *    review gate: gate, outcome, party, reason, when. The principal a delegate
 *    voted for, or the delegate who voted for the person, is `other-participant`.
 * Read only.
 */
export async function exportReviewDecisionsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out = (await decisions.list())
    .filter((d) => d.tenantId === tenantId && (forms.has(d.reviewerRef) || (d.actedBy !== undefined && forms.has(d.actedBy))))
    .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt))
    .map((d) => ({
      gateId: d.gateId, outcome: d.outcome, ...(d.party !== undefined ? { party: d.party } : {}),
      reviewerRef: forms.has(d.reviewerRef) ? d.reviewerRef : 'other-participant',
      ...(d.actedBy !== undefined ? { actedBy: forms.has(d.actedBy) ? d.actedBy : 'other-participant' } : {}),
      ...(d.reason !== undefined ? { reason: d.reason } : {}), decidedAt: d.decidedAt,
    }));
  return out.length ? { reviewDecisions: out } : {};
}
/** Test-only: clear the whole ledger. */
export async function __clearDecisionLedger(): Promise<void> {
  await decisions.__clear();
}

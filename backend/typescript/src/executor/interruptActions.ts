/**
 * ADR 0725 — the ONE approval-action normalisation. This host's quorum path
 * accepts the spellings `approve` (a vote) and `override` (the bypass path);
 * both APPLY `accept`, so that is what the protocol vocabulary
 * (`accept | reject | refine | edit-accept | ask`) says. Shared by
 * `interrupt.resolved` (routes/interrupts.ts `resolvedActionFields`), the
 * `interrupt.requested` projection, and resume validation, so a gate
 * advertises, accepts and records one vocabulary.
 */
export function normalizeApprovalAction(raw: string): string {
  return raw === 'approve' || raw === 'override' ? 'accept' : raw;
}

/**
 * Resume VALIDATION's equivalence, deliberately NARROWER than the recording
 * normalisation above: only `approve` ≡ `accept`, the two spellings of one
 * decision a gate may advertise. `override` also records as `accept`, but it
 * is a privileged BYPASS, not a spelling — a gate that does not list it must
 * keep refusing it, so it is never admitted as an equivalent.
 */
export function resumeActionSpelling(raw: string): string {
  return raw === 'approve' ? 'accept' : raw;
}

const DECISION_SPELLINGS: Readonly<Record<string, string>> = { approve: 'accept', approved: 'accept', accepted: 'accept', rejected: 'reject' };
/** The decisions that let the work go on, in `decisionSpelling`'s words. */
const ACCEPTING: ReadonlySet<string> = new Set(['accept', 'edit-accept']);
const decisionSpelling = (raw: string): string => (Object.hasOwn(DECISION_SPELLINGS, raw) ? DECISION_SPELLINGS[raw]! : raw);

/** What a host gate that lists no actions takes. */
const GATE_ACTIONS: ReadonlySet<string> = new Set(['accept', 'approve', 'reject', 'refine', 'edit-accept']);
/** The rest of the approval card's default set, which `core.interrupt` hands on as output. */
const CARD_ACTIONS: ReadonlySet<string> = new Set(['request-changes', 'defer', 'escalate']);

/** Who reads the answer: the host (`core.approvalGate`), the host for a generic
 *  interrupt (`core.interrupt`), or the node itself. */
export type ApprovalReader = 'gate' | 'interrupt' | 'node';

export function approvalReaderOf(typeId: string | undefined): ApprovalReader {
  if (typeId === undefined || typeId === 'core.approvalGate') return 'gate';
  return typeId === 'core.interrupt' ? 'interrupt' : 'node';
}

/**
 * Does this value say what was decided on an approval (ADR 0778 D11)?
 *
 * `action` is the field every shipped client, the CLI and the conformance suite
 * send. When the gate lists its actions, it is one of them (`approve` and `accept`
 * are two spellings of one). When it lists none, a gate the HOST reads takes the
 * known actions only, and a node that reads its own answer judges the action itself.
 * An older field sent beside the `action` must say the same thing: the log records
 * the action, and a node may read the older field first.
 *
 * Without an `action`, only a node that shapes its own answer has a say, by the
 * older field it documents: `decision` (`core.hitl.approval-request`,
 * `core.chat.approvalGate`), `approved`, or the low-confidence card's `ratified` /
 * `rejected`. When the gate lists its actions, that field must name one of them.
 */
export function namesApprovalDecision(resumeValue: unknown, gate: { reader: ApprovalReader; actions?: unknown }): boolean {
  if (!resumeValue || typeof resumeValue !== 'object' || Array.isArray(resumeValue)) return false;
  const v = resumeValue as { action?: unknown; decision?: unknown; approved?: unknown; ratified?: unknown; rejected?: unknown; editedArtifact?: unknown };
  const listed = listedApprovalActions(gate.actions);
  if (v.action !== undefined) {
    if (typeof v.action !== 'string' || v.action.trim() === '') return false;
    // Two answers that disagree decide nothing. `approved` and `editedArtifact` are read
    // as the nodes read them, by truthiness.
    if (typeof v.decision === 'string' && decisionSpelling(v.action) !== decisionSpelling(v.decision)) return false;
    const accepting = ACCEPTING.has(decisionSpelling(v.action));
    if (v.approved && !accepting) return false;
    if (v.editedArtifact && !accepting) return false;
    if (v.approved === false && accepting) return false;
    if (v.rejected === true && accepting) return false;
    if (listed.length > 0) return listed.map(resumeActionSpelling).includes(resumeActionSpelling(v.action));
    return gate.reader === 'node' || GATE_ACTIONS.has(v.action) || (gate.reader === 'interrupt' && CARD_ACTIONS.has(v.action));
  }
  if (gate.reader !== 'node') return false;
  if (listed.length > 0) {
    const named = listed.map(decisionSpelling);
    if (typeof v.decision === 'string') return named.includes(decisionSpelling(v.decision));
    return v.approved === true && named.includes('accept');
  }
  return (v.decision !== undefined && v.decision !== null) || typeof v.approved === 'boolean' || v.ratified === true || v.rejected === true;
}

export function listedApprovalActions(actions: unknown): string[] {
  return Array.isArray(actions) ? actions.filter((a): a is string => typeof a === 'string') : [];
}

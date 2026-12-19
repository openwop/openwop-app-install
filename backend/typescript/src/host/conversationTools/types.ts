/**
 * ADR 0132 — per-conversation capability scope (the `conversation-tools` feature).
 *
 * The persisted CONFIG shape (`ConversationCapabilityScope`) is core-owned (it is a
 * typed field on `ConversationMeta`); this module owns the RESOLVED EFFECTIVE shape
 * + the resolver/stamp logic. The effective set is what the live tool loop enforces
 * (Phase 2) and what is stamped per-run in `run.metadata.capabilityScope` as provenance.
 * (ADR 0834 D7: the stamp is NOT read on `:fork` — the scope re-resolves live every turn;
 * see `capabilityScopeStamp.ts`.)
 *
 * @see docs/adr/0132-per-conversation-capability-scope.md
 */

/** The RESOLVED effective scope for one run — concrete tool ids drawn from the
 *  agent's ceiling at resolution time (so the stamp is a frozen, ceiling-bounded
 *  snapshot). `enabled` is the set the agent may call this conversation;
 *  `requireApproval ⊆ enabled` are the ones that suspend for per-call approval. */
export interface EffectiveScope {
  enabled: string[];
  requireApproval: string[];
}

/** The shape stamped into `run.metadata.capabilityScope` — the effective set plus
 *  provenance for audit/debug. Read verbatim on `:fork`. */
export interface CapabilityScopeStamp extends EffectiveScope {
  resolvedAt?: string;
}

/** ADR 0834 D2 — WHO imposed a `require-approval`. `baseline` is a user-level ask —
 *  the safe-mode set (which the user's `bypass` may skip) or, on the ledger, the
 *  conversation owner's own ADR 0132 scope (which bypass never reaches). `policy` is an
 *  authority above the user — a tenant rule, the `enforce` default verdict, the platform
 *  floor — which only an approval raised for that ask satisfies. `policy` outranks
 *  `baseline`. (Core-shrink S10: moved from `capability-firewall/types.ts`, which
 *  re-exports it.) */
export type ApprovalOrigin = 'baseline' | 'policy';

/**
 * ADR 0135 — Capability Firewall types.
 *
 * The firewall reasons over capability CLASSES (RFC 0078 ToolDescriptor dimensions:
 * `safetyTier`, `egress`, `auth.scopes`) rather than tool ids, so a rule covers every
 * tool in a class and survives new tools. `ToolCapabilityDescriptor` is the minimal
 * STRUCTURAL projection of a tool's descriptor the evaluator needs — kept structural so
 * the pure evaluator imports no catalog/core code (the P2 loop boundary maps a tool name
 * → this).
 *
 * @see docs/adr/0135-capability-firewall.md
 */

/** The capability dimensions of a single tool (projected from RFC 0078). `kind` is a
 *  host-derived class shape (not an RFC 0078 dimension) reserved for composition-VOLUME
 *  concerns — `fan-out` marks a workflow-as-tool/sub-run dispatch (ADR 0135 Phase 5). */
export interface ToolCapabilityDescriptor {
  safetyTier: 'pure' | 'read' | 'write' | 'exec';
  egress?: 'none' | 'safe-fetch' | 'host-mediated' | 'host-owned';
  scopes?: string[];
  kind?: 'fan-out';
  /** Issue 7459 — what the tool does with a message to someone outside the workspace:
   *  prepares it for a person, or sends it. Declared on the tool (`outboundMessage`). */
  effect?: 'draft' | 'send';
}

/** One capability class — the unit a rule matches on. `{ kind: 'fan-out' }` is the
 *  reserved composition-VOLUME class (ADR 0135 Phase 5). */
export type CapabilityClass =
  | { safetyTier: 'pure' | 'read' | 'write' | 'exec' }
  | { egress: 'none' | 'safe-fetch' | 'host-mediated' | 'host-owned' }
  | { scope: string }
  | { kind: 'fan-out' }
  | { effect: 'draft' | 'send' };

/** A count-based predicate (ADR 0135 Phase 5): fires when the number of tool calls in a
 *  class this turn (prior + the call about to run) reaches `threshold`. `window` is
 *  `'turn'` only for v1 (the seen list is per-turn). */
export interface CountAtLeast {
  class: CapabilityClass;
  threshold: number;
  window: 'turn';
}

/** A composition rule. Exactly ONE predicate kind per rule:
 *  - presence: fires when the run has exercised an `anyOf` class (across the run OR the
 *    current call) AND the tool about to run is in a `with` class (an empty/absent
 *    `anyOf`/`with` is a wildcard for that side);
 *  - `countAtLeast`: a composition-VOLUME predicate (ADR 0135 Phase 5);
 *  - `expression`: a bounded boolean-expression predicate (ADR 0135 Phase 6). */
export interface CapabilityRule {
  id: string;
  description: string;
  when: {
    anyOf?: CapabilityClass[];
    with?: CapabilityClass[];
    countAtLeast?: CountAtLeast;
    expression?: string;
  };
  /** ADR 0397 — `'allow'` is an explicit allow-list rule: meaningful only under the
   *  `shadow`/`enforce` deny modes (it short-circuits first-match to allow, carving an
   *  exception out of default-deny); a harmless no-op under `default-allow`. */
  verdict: 'deny' | 'require-approval' | 'allow';
  reason: string;
}

/** ADR 0397 — the firewall's per-tenant enforcement posture.
 *  - `default-allow`: today's behavior (unmatched ⇒ allow).
 *  - `shadow`: evaluate as default-deny, LOG the would-be block, but APPLY allow (the
 *    migration path — review the would-deny stream, build the allow-list, then flip).
 *  - `enforce`: apply default-deny (unmatched ⇒ `defaultDenyVerdict`). */
export type FirewallMode = 'default-allow' | 'shadow' | 'enforce';

/** ADR 0834 D2 — WHO imposed a `require-approval`. `baseline` is a user-level ask —
 *  the safe-mode set (which the user's `bypass` may skip) or, on the ledger, the
 *  conversation owner's own ADR 0132 scope (which bypass never reaches). `policy` is an
 *  authority above the user — a tenant rule, the `enforce` default verdict, the platform
 *  floor — which only an approval raised for that ask satisfies. `policy` outranks
 *  `baseline`. */
// Core-shrink S10 (ADR 1241): the type lives with the host approval ledger, which
// stores it; re-exported here unchanged for the firewall.
import type { ApprovalOrigin } from '../../host/conversationTools/types.js';
export type { ApprovalOrigin };

export interface CapabilityVerdict {
  decision: 'allow' | 'deny' | 'require-approval';
  ruleId?: string;
  reason?: string;
  /** Present on every `require-approval` the hook returns (ADR 0834 D2). */
  origin?: ApprovalOrigin;
}

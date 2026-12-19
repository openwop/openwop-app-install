/**
 * Core-shrink W2c (ADR 1241 P5 Wave 2) — the read seam for a project's decision
 * ledger. The team intent ledger left core for the `leadership` bundle; campaign-ops
 * (ADR 0944 D5, the per-client context block) reads a project's approved decisions
 * from it. A direct import compiled the ledger into every build that has
 * campaign-ops, so the ledger registers its reader here instead and the reader is
 * absent from a build without it (the decisions section is then left out).
 *
 * The reader applies no toggle or access check of its own: the caller gates on the
 * source feature (`featureAccessRefusal`, ADR 0820 G11) and on project access, as it
 * did before. One registration (the ledger's); a second replaces the first.
 */

/** A project's ledger, reduced to what a decisions reader needs. */
export interface ProjectDecisionLedger {
  ledgerId: string;
  version: number;
  /** The accepted decision-record Document ids, oldest first. */
  decisionDocumentIds: string[];
}

export type ProjectDecisionLedgerReader = (tenantId: string, projectId: string) => Promise<ProjectDecisionLedger | null>;

let reader: ProjectDecisionLedgerReader | null = null;

export function registerProjectDecisionLedgerReader(fn: ProjectDecisionLedgerReader): void {
  reader = fn;
}

/** The registered reader, or null when the build has no ledger. */
export function projectDecisionLedgerReader(): ProjectDecisionLedgerReader | null {
  return reader;
}

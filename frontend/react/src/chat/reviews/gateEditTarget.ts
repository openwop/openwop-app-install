/** Issue 7222 — the draft an approver may change before approving, or null. The gate must
 *  list `edit-accept`, hold a draft, and have one approver: the server takes only accept or
 *  reject as a vote. */
export function gateEditTarget(data: unknown): { artifactId: string; revisionId: string } | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { actions?: unknown; artifactId?: unknown; revisionId?: unknown; requiredApprovals?: unknown };
  if (!Array.isArray(d.actions) || !d.actions.includes('edit-accept')) return null;
  if (typeof d.requiredApprovals === 'number' && d.requiredApprovals > 1) return null;
  return typeof d.artifactId === 'string' && typeof d.revisionId === 'string'
    ? { artifactId: d.artifactId, revisionId: d.revisionId } : null;
}

/** The verbs a card shows as plain buttons. `edit-accept` needs an edited draft, so on its
 *  own the server always refuses it. */
export const plainGateActions = <T extends string>(actions: readonly T[]): T[] => actions.filter((a) => a !== 'edit-accept');

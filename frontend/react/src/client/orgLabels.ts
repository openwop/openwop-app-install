/**
 * Labels for an organization picker that can tell two same-named entries apart.
 *
 * A workspace's root org (orgId === tenantId, `isWorkspaceRootPair` in
 * accessControlService) is named after the workspace. So is the house client
 * that "Set up your own business" creates (ADR 1144: "a non-root org named after
 * the workspace"). A picker fed by `/host/openwop-app/orgs` then shows the same
 * name twice with no way to tell the whole workspace from the firm's own
 * business (CasaVoga QA CS-012, 2026-12-11).
 *
 * Only a root whose name another listed org also uses gets the qualifier; every
 * other label is the org's own name, so a picker with no collision is unchanged.
 */
export interface PickerOrg { orgId: string; name: string; tenantId?: string }

export function orgPickerLabels<T extends PickerOrg>(
  orgs: readonly T[],
  wholeWorkspace: (name: string) => string,
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const o of orgs) counts.set(o.name, (counts.get(o.name) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const o of orgs) {
    const isRoot = o.tenantId !== undefined && o.orgId === o.tenantId;
    labels.set(o.orgId, isRoot && (counts.get(o.name) ?? 0) > 1 ? wholeWorkspace(o.name) : o.name);
  }
  return labels;
}

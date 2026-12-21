/**
 * ADR 1256 (post-gate fix) — "is this org a Campaign Studio client?", for features
 * that must not import `campaign-ops` (ADR 1106 D4: a build may ship `crm` or `email`
 * without it).
 *
 * `campaign-ops` registers the directory at boot. With no directory registered (the
 * feature is not in the build) no org is a client, so every rule falls back to the
 * one it had before clients existed: an org's own contacts plus the not-assigned ones,
 * and a workspace-wide unsubscribe.
 */
export interface CampaignClientInfo { orgId: string; name: string }
export interface CampaignClientDirectory {
  /** The client record of `orgId` in this tenant, or null when it is not a client. */
  clientOf(tenantId: string, orgId: string): Promise<CampaignClientInfo | null>;
  /** Whether this tenant has any client. */
  hasClients(tenantId: string): Promise<boolean>;
}

let directory: CampaignClientDirectory | null = null;

export function registerCampaignClientDirectory(d: CampaignClientDirectory): void { directory = d; }

export async function campaignClientOf(tenantId: string, orgId: string): Promise<CampaignClientInfo | null> {
  return directory ? directory.clientOf(tenantId, orgId) : null;
}

export async function workspaceHasCampaignClients(tenantId: string): Promise<boolean> {
  return directory ? directory.hasClients(tenantId) : false;
}

/** Test seam: run as a build without `campaign-ops`. Returns the restore. */
export function __withoutCampaignClientDirectoryForTest(): () => void {
  const was = directory;
  directory = null;
  return () => { directory = was; };
}

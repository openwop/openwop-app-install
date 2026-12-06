/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectConnections`, matched
 * the SAME way: the subject key plus its home-tenant legacy principal
 * (`actingUserIds`), against a USER-scoped row's `userId`. Org and workspace
 * connections carry no `userId` and are never the person's, exactly as the
 * eraser decides.
 *
 * `connections`: which connections the person made and their non-secret
 * metadata (provider, credential kind, display name, scopes, status, times).
 * Left out: the credential itself (never on the row; it lives in the BYOK vault
 * and is not read here), the provider account id (`externalSubject`), the
 * credential generation, the data-source base URL, and in-flight OAuth grants.
 * Read only.
 */
import type { SubjectExportSections } from '../../host/subjectExport.js';
import { actingUserIds, listConnections } from './connectionsService.js';

export async function exportSubjectConnections(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const ids = new Set(await actingUserIds(tenantId, subjectKey));
  const out = (await listConnections(tenantId, ids))
    .filter((c) => c.tenantId === tenantId && c.userId !== undefined && ids.has(c.userId))
    .map((c) => ({
      connectionId: c.connectionId, provider: c.provider, kind: c.kind, displayName: c.displayName, scopes: c.scopes,
      status: c.status, userId: c.userId, connectedAt: c.connectedAt, updatedAt: c.updatedAt,
      ...(c.expiresAt !== undefined ? { expiresAt: c.expiresAt } : {}),
    }));
  return out.length ? { connections: out } : {};
}

/**
 * Campaign Studio CRM-12 — the CSV export calls (ADR 0210 §5 routes, which had
 * no caller in the frontend). Contacts are workspace-wide; companies, deals,
 * tasks and activities belong to a client org.
 *
 * A reply is only accepted as a file when it says it is CSV: a 200 that is not
 * `text/csv` (a hosting rewrite serving the app shell) is an error, never saved
 * as an export.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { CrmRequestError } from './crmRequestError.js';

export type CrmExportEntity = 'contacts' | 'companies' | 'deals' | 'tasks' | 'activities';

const root = `${config.baseUrl}/host/openwop-app/crm`;

/** The server's file name, from `content-disposition`; a plain fallback otherwise. */
function fileNameOf(res: Response, entity: CrmExportEntity): string {
  const m = /filename="([^"\\/]+)"/.exec(res.headers.get('content-disposition') ?? '');
  return m?.[1] ?? `crm-${entity}.csv`;
}

export async function exportCrmCsv(entity: CrmExportEntity, orgId?: string): Promise<{ blob: Blob; filename: string }> {
  if (entity !== 'contacts' && !orgId) throw new Error('exportCrmCsv: an org is required for this export');
  const base = entity === 'contacts' ? root : `${root}/orgs/${encodeURIComponent(orgId ?? '')}`;
  const res = await fetch(`${base}/export?entityType=${encodeURIComponent(entity)}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string }).message ?? ''; } catch { /* non-JSON */ }
    throw new CrmRequestError(detail || `exportCrmCsv returned ${res.status}`, res.status);
  }
  if (!(res.headers.get('content-type') ?? '').toLowerCase().startsWith('text/csv')) {
    throw new Error('exportCrmCsv: the reply was not a CSV file');
  }
  return { blob: await res.blob(), filename: fileNameOf(res, entity) };
}

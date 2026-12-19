/**
 * Campaign Studio CRM-12 — "Export CSV" for one CRM list. Downloads the file the
 * server builds (the server applies the caller's own visibility, and records the
 * export in the CRM activity log). A failure is said; nothing is saved.
 */
import { useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { toast } from '../../ui/toast.js';
import { crmActionError } from './crmUiHelpers.js';
import { exportCrmCsv, type CrmExportEntity } from './crmExportClient.js';

function save(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Deferred: an immediate revoke has raced the download start in Firefox.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function CrmExportButton({ entity, orgId }: { entity: CrmExportEntity; orgId?: string }): JSX.Element {
  const { t } = useTranslation('crm');
  const [busy, setBusy] = useState(false);
  const run = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const { blob, filename } = await exportCrmCsv(entity, orgId);
      save(blob, filename);
      toast.success(t('exportDone', { file: filename }));
    } catch (e) { toast.error(crmActionError(e, 'exportFailed')); }
    finally { setBusy(false); }
  };
  return (
    <Button variant="quiet" disabled={busy} aria-label={t(`exportAria_${entity}`)} onClick={() => void run()}>
      {busy ? t('exporting') : t('exportCsv')}
    </Button>
  );
}

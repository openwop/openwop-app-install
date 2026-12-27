/** ADR 1365 D5 — the organisation's choice to keep design to its designers. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { CheckboxField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { cmsErrorInfo } from './cmsClient.js';
import type { DesignPolicyState } from './designPolicy.js';

export function DesignPolicySettings({ state }: { state: DesignPolicyState }): JSX.Element | null {
  const { t } = useTranslation('cms');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { policy, failed, retry, save } = state;
  if (failed) {
    return (
      <Notice variant="warning" announce={t('designPolicyLoadFailed')}>
        {t('designPolicyLoadFailed')} <Button variant="quiet" size="sm" onClick={retry}>{t('designPolicyRetry')}</Button>
      </Notice>
    );
  }
  if (!policy) return null;
  const set = async (next: { designersOnly: boolean; lockStructure: boolean }): Promise<void> => {
    setBusy(true); setError(null);
    try { await save(next); } catch (e) {
      const known = cmsErrorInfo(e);
      setError(known ? t(known.key, known.options ?? {}) : t('designPolicySaveFailed'));
    } finally { setBusy(false); }
  };
  const off = busy || !policy.mayManage;
  return (
    <section className="u-grid u-gap-2" aria-label={t('designPolicyHeading')}>
      <strong className="u-label-sm">{t('designPolicyHeading')}</strong>
      <CheckboxField label={t('designPolicyDesignersOnly')} help={t('designPolicyHint')} checked={policy.designersOnly} disabled={off}
        onChange={(e) => void set({ designersOnly: e.target.checked, lockStructure: e.target.checked && policy.lockStructure })} />
      {policy.designersOnly ? (
        <CheckboxField label={t('designPolicyLockStructure')} checked={policy.lockStructure} disabled={off}
          onChange={(e) => void set({ designersOnly: true, lockStructure: e.target.checked })} />
      ) : null}
      {!policy.mayManage ? <span className="u-label-sm muted">{t('designPolicyAdminOnly')}</span> : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
    </section>
  );
}

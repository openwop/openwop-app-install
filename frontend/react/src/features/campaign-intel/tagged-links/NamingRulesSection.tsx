/**
 * The organization's naming rules for tagged links: which sources and mediums are
 * allowed, which labels every link needs, and whether values must be lowercase.
 *
 * The editor exists only once the rules have been read, and is keyed by their version,
 * so an unread or stale form can never be saved over the real rules. Whether this
 * person may edit is the server's answer (`canEdit`); a save it refuses anyway (403)
 * turns the form read-only and says why.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../../ui/Button.js';
import { CheckboxField, TextareaField } from '../../../ui/Field.js';
import { InlineState } from '../../../ui/InlineState.js';
import { Notice } from '../../../ui/Notice.js';
import { CampaignIntelError, UTM_PARAMS, saveUtmPolicy, type UtmParam, type UtmPolicy, type UtmPolicyView } from '../campaignIntelClient.js';
import { parseValues } from './taggedLink.js';

const sameValues = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

interface RulesProps {
  orgId: string;
  view: UtmPolicyView;
  onSaved: (next: UtmPolicyView) => void;
  onRefused: () => void;
  onReload: () => void;
  onDirtyChange: (dirty: boolean) => void;
}

function RulesReadOnly({ policy }: { policy: UtmPolicy }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const list = (values: string[]): string => (values.length > 0 ? values.join(', ') : t('utmRulesAny'));
  return (
    <dl className="u-m-0 u-grid u-gap-2 u-fs-13">
      <div><dt className="u-fw-600">{t('utmRulesSources')}</dt><dd className="u-m-0 u-break-anywhere">{list(policy.sources)}</dd></div>
      <div><dt className="u-fw-600">{t('utmRulesMediums')}</dt><dd className="u-m-0 u-break-anywhere">{list(policy.mediums)}</dd></div>
      <div><dt className="u-fw-600">{t('utmRulesRequired')}</dt><dd className="u-m-0">{policy.required.length > 0 ? policy.required.map((p) => t(`utmTag_${p}`)).join(', ') : t('utmRulesNoneRequired')}</dd></div>
      <div><dt className="u-fw-600">{t('utmRulesCase')}</dt><dd className="u-m-0">{policy.case === 'lower' ? t('utmRulesCaseLower') : t('utmRulesCaseAny')}</dd></div>
    </dl>
  );
}

type SaveError = { kind: 'stale' | 'other' } | { kind: 'field'; field: 'sources' | 'mediums' };

function RulesEditor({ orgId, view, onSaved, onRefused, onReload, onDirtyChange }: RulesProps): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const { t: tc } = useTranslation('common');
  const { policy, version } = view;
  const [sources, setSources] = useState(() => policy.sources.join(', '));
  const [mediums, setMediums] = useState(() => policy.mediums.join(', '));
  const [required, setRequired] = useState<readonly UtmParam[]>(() => UTM_PARAMS.filter((p) => policy.required.includes(p)));
  const [lower, setLower] = useState(policy.case === 'lower');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SaveError | null>(null);

  const draft: UtmPolicy = { sources: parseValues(sources), mediums: parseValues(mediums), required: [...required], case: lower ? 'lower' : 'any' };
  const dirty = !sameValues(draft.sources, policy.sources) || !sameValues(draft.mediums, policy.mediums)
    || !sameValues(draft.required, UTM_PARAMS.filter((p) => policy.required.includes(p))) || draft.case !== policy.case;
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await saveUtmPolicy(orgId, draft, version));
    } catch (e) {
      const refusal = e instanceof CampaignIntelError ? e : null;
      if (refusal?.status === 403) { onRefused(); return; }
      if (refusal?.status === 409) setError({ kind: 'stale' });
      else if (refusal?.status === 400 && (refusal.field === 'sources' || refusal.field === 'mediums')) setError({ kind: 'field', field: refusal.field });
      else setError({ kind: 'other' });
    } finally { setBusy(false); }
  };
  const fieldError = (field: 'sources' | 'mediums'): string | undefined => (error?.kind === 'field' && error.field === field ? t('utmRulesValueInvalid') : undefined);

  return (
    <form onSubmit={(e) => { e.preventDefault(); if (dirty && !busy) void save(); }}>
      <TextareaField label={t('utmRulesSources')} help={t('utmRulesSourcesHelp')} rows={2} value={sources} onChange={(e) => setSources(e.target.value)} error={fieldError('sources')} />
      <TextareaField label={t('utmRulesMediums')} help={t('utmRulesMediumsHelp')} rows={4} value={mediums} onChange={(e) => setMediums(e.target.value)} error={fieldError('mediums')} />
      <fieldset className="u-grid u-gap-1 u-border-0 u-p-0 u-m-0 u-mb-3">
        <legend className="field-label">{t('utmRulesRequired')}</legend>
        {UTM_PARAMS.map((p) => (
          <CheckboxField key={p} label={t(`utmTag_${p}`)} checked={required.includes(p)}
            onChange={(e) => { const on = e.target.checked; setRequired((cur) => UTM_PARAMS.filter((x) => (x === p ? on : cur.includes(x)))); }} />
        ))}
      </fieldset>
      <CheckboxField label={t('utmRulesCaseLower')} help={t('utmRulesCaseHelp')} checked={lower} onChange={(e) => setLower(e.target.checked)} />
      {error?.kind === 'stale' ? (
        <div className="u-mt-3 u-grid u-gap-2">
          <Notice variant="error" announce={t('utmRulesStale')}>{t('utmRulesStale')}</Notice>
          <div><Button size="sm" onClick={onReload}>{t('utmRulesReload')}</Button></div>
        </div>
      ) : null}
      {error?.kind === 'other' ? <div className="u-mt-3"><Notice variant="error" announce={t('utmRulesSaveFailed')}>{t('utmRulesSaveFailed')}</Notice></div> : null}
      <div className="action-bar u-mt-3">
        <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!dirty}>{tc('save')}</Button>
      </div>
    </form>
  );
}

export function NamingRulesSection({ orgId, view, failed, onRetry, onSaved, onDirtyChange }: {
  orgId: string;
  /** null until the read lands. */
  view: UtmPolicyView | null;
  failed: boolean;
  onRetry: () => void;
  onSaved: (next: UtmPolicyView) => void;
  onDirtyChange: (dirty: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const { t: tc } = useTranslation('common');
  const [refused, setRefused] = useState(false);
  const [saved, setSaved] = useState(false);
  const editable = view !== null && view.canEdit !== false && !refused;
  // "Rules saved" stops being true of what is on screen at the next edit.
  const noteDirty = useCallback((dirty: boolean) => { if (dirty) setSaved(false); onDirtyChange(dirty); }, [onDirtyChange]);

  return (
    <section className="surface-card u-mb-4" aria-labelledby="utm-rules-title">
      <h2 id="utm-rules-title" className="u-mt-0 u-fs-15">{t('utmRulesTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('utmRulesLede')}</p>
      {failed ? (
        <InlineState kind="failed" message={t('utmRulesLoadFailed')} announce={t('utmRulesLoadFailed')} announcePolite
          action={<Button size="sm" onClick={onRetry}>{tc('retry')}</Button>} />
      ) : view === null ? (
        <InlineState kind="loading" message={t('utmRulesLoading')} />
      ) : (
        <>
          {saved ? <div className="u-mb-3"><Notice variant="success" announce={t('utmRulesSaved')}>{t('utmRulesSaved')}</Notice></div> : null}
          {view.isDefault ? <p className="muted u-fs-13">{t('utmRulesDefault')}</p> : null}
          {editable ? (
            <RulesEditor key={view.version} orgId={orgId} view={view} onReload={onRetry} onDirtyChange={noteDirty}
              onRefused={() => { setSaved(false); setRefused(true); }}
              onSaved={(next) => { setSaved(true); onSaved(next); }} />
          ) : (
            <>
              <div className="u-mb-3">
                {refused
                  ? <Notice variant="error" announce={t('utmRulesRefused')}>{t('utmRulesRefused')}</Notice>
                  : <Notice variant="info" announce={t('utmRulesReadOnly')}>{t('utmRulesReadOnly')}</Notice>}
              </div>
              <RulesReadOnly policy={view.policy} />
            </>
          )}
        </>
      )}
    </section>
  );
}

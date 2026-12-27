/**
 * CMP-06 (ADR 1274) — the brief's core message (the messaging kernel): what every
 * channel inherits. It shows the core, its objections and who wrote it, and lets a
 * person write it by hand. Before this it could only be regenerated.
 *
 * A save goes through `putKernel` with the brief version and the core the person
 * started from, so an edit never overwrites a newer core or another person's edit.
 * A conflict is said on screen, and the form is kept so nothing typed is lost.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { TextField, TextareaField } from '../../ui/Field.js';
import { PencilIcon, PlusIcon, SparklesIcon, TrashIcon } from '../../ui/icons/index.js';
import { formatDateTime } from '../../i18n/format.js';
import { KernelConflictError, putKernel, type CampaignBrief, type KernelEdit, type MessagingKernel } from './campaignBriefClient.js';

/** The server's limits (backend `briefService.ts` cleanKernel). */
export const KERNEL_OBJECTIONS_MAX = 6;
const OBJECTION_MAX = 300;
const KERNEL_TEXT_MAX = 2000;

interface CoreForm {
  headline: string; supportingStatement: string; proofPoints: string; primaryCta: string; secondaryCta: string; tone: string;
  objections: Array<{ objection: string; response: string }>;
}

const toForm = (k: MessagingKernel | undefined): CoreForm => ({
  headline: k?.headline ?? '', supportingStatement: k?.supportingStatement ?? '', proofPoints: (k?.proofPoints ?? []).join('\n'),
  primaryCta: k?.primaryCta ?? '', secondaryCta: k?.secondaryCta ?? '', tone: k?.tone ?? '',
  objections: (k?.objections ?? []).map((o) => ({ ...o })),
});

const toEdit = (f: CoreForm): KernelEdit => ({
  headline: f.headline.trim(), supportingStatement: f.supportingStatement.trim(),
  proofPoints: f.proofPoints.split('\n').map((p) => p.trim()).filter(Boolean),
  primaryCta: f.primaryCta.trim(), secondaryCta: f.secondaryCta.trim(), tone: f.tone.trim(),
  objections: f.objections.map((o) => ({ objection: o.objection.trim(), response: o.response.trim() })).filter((o) => o.objection && o.response),
});

/** The fields the server requires (cleanKernel), as i18n keys of the ones missing. */
export function coreMissing(f: CoreForm): string[] {
  const e = toEdit(f);
  return [
    ...(!e.headline ? ['kernelHeadline'] : []),
    ...(!e.supportingStatement ? ['kernelSupporting'] : []),
    ...(e.proofPoints.length === 0 ? ['kernelProofPoints'] : []),
    ...(!e.primaryCta ? ['kernelCta'] : []),
    ...(!e.tone ? ['kernelTone'] : []),
  ];
}

export function CoreMessageCard({ brief, stale, staleAction, onSaved }: {
  brief: CampaignBrief;
  /** The core no longer matches the brief (shown as a chip, with what to do). */
  stale?: React.ReactNode;
  /** Shown when there is no core: how to generate one (the Strategist). */
  staleAction?: React.ReactNode;
  /** The saved brief, after a hand edit. */
  onSaved: (b: CampaignBrief) => void | Promise<void>;
}): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  const k = brief.kernel;
  const [form, setForm] = useState<CoreForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'conflict' | 'failed' | null>(null);
  // What the edit began from: the save holds only while these are still current.
  const [base, setBase] = useState<{ version: number; kernelAt: string | null } | null>(null);

  const startEdit = (): void => {
    setForm(toForm(k));
    setBase({ version: brief.version ?? 1, kernelAt: k?.generatedAt ?? null });
    setError(null);
  };
  const set = (patch: Partial<CoreForm>): void => setForm((f) => (f ? { ...f, ...patch } : f));
  const setObjection = (i: number, patch: Partial<CoreForm['objections'][number]>): void =>
    setForm((f) => (f ? { ...f, objections: f.objections.map((o, j) => (j === i ? { ...o, ...patch } : o)) } : f));

  const save = async (): Promise<void> => {
    if (!form || !base) return;
    setBusy(true); setError(null);
    try {
      const saved = await putKernel(brief.id, { kernel: toEdit(form), expectedVersion: base.version, expectedKernelAt: base.kernelAt });
      setForm(null); setBase(null);
      await onSaved(saved);
    } catch (e) {
      setError(e instanceof KernelConflictError ? 'conflict' : 'failed');
    } finally { setBusy(false); }
  };

  if (form) {
    const missing = coreMissing(form);
    return (
      <section className="surface-card u-mb-4" aria-labelledby="brief-core-edit-title">
        <h3 id="brief-core-edit-title" className="u-mt-0">{k ? t('kernelEditTitle') : t('kernelWriteTitle')}</h3>
        <p className="muted u-fs-13 u-mt-0">{t('kernelEditHint')}</p>
        <TextField label={t('kernelHeadline')} value={form.headline} maxLength={KERNEL_TEXT_MAX} onChange={(e) => set({ headline: e.target.value })} />
        <TextareaField label={t('kernelSupporting')} value={form.supportingStatement} rows={2} maxLength={KERNEL_TEXT_MAX} onChange={(e) => set({ supportingStatement: e.target.value })} />
        <TextareaField label={t('kernelProofPoints')} help={t('linePerItem')} value={form.proofPoints} rows={3} onChange={(e) => set({ proofPoints: e.target.value })} />
        <div className="u-flex u-gap-2 u-flex-wrap">
          <TextField label={t('kernelCta')} value={form.primaryCta} maxLength={KERNEL_TEXT_MAX} onChange={(e) => set({ primaryCta: e.target.value })} />
          <TextField label={t('kernelSecondaryCta')} value={form.secondaryCta} maxLength={KERNEL_TEXT_MAX} onChange={(e) => set({ secondaryCta: e.target.value })} />
          <TextField label={t('kernelTone')} value={form.tone} maxLength={KERNEL_TEXT_MAX} onChange={(e) => set({ tone: e.target.value })} />
        </div>
        <fieldset className="u-border-0 u-p-0 u-m-0 u-mb-2">
          <legend className="u-fs-14 u-mb-1">{t('kernelObjections')}</legend>
          <p className="muted u-fs-13 u-mt-0">{t('kernelObjectionsHelp')}</p>
          {form.objections.map((o, i) => (
            <div key={i} className="u-flex u-gap-2 u-items-end u-flex-wrap">
              <TextField label={t('kernelObjection', { n: i + 1 })} value={o.objection} maxLength={OBJECTION_MAX} onChange={(e) => setObjection(i, { objection: e.target.value })} />
              <TextareaField label={t('kernelObjectionResponse', { n: i + 1 })} value={o.response} rows={2} maxLength={KERNEL_TEXT_MAX} onChange={(e) => setObjection(i, { response: e.target.value })} />
              <Button variant="quiet" size="sm" aria-label={t('kernelRemoveObjection', { n: i + 1 })}
                onClick={() => set({ objections: form.objections.filter((_, j) => j !== i) })}><TrashIcon size={14} /></Button>
            </div>
          ))}
          <Button variant="secondary" size="sm" disabled={form.objections.length >= KERNEL_OBJECTIONS_MAX}
            onClick={() => set({ objections: [...form.objections, { objection: '', response: '' }] })}><PlusIcon size={14} /> {t('kernelAddObjection')}</Button>
        </fieldset>
        {missing.length > 0 ? <p className="u-fs-13 muted" role="status">{t('kernelMissing', { fields: missing.map((m) => t(m)).join(', ') })}</p> : null}
        {error === 'conflict' ? <Notice variant="warning">{t('kernelEditConflict')}</Notice> : null}
        {error === 'failed' ? <Notice variant="error">{t('kernelEditFailed')}</Notice> : null}
        <div className="action-bar u-flex u-gap-2">
          <Button variant="primary" size="sm" disabled={busy || missing.length > 0} onClick={() => void save()}>{busy ? t('common:saving') : t('kernelSave')}</Button>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setForm(null); setBase(null); setError(null); }}>{t('common:cancel')}</Button>
        </div>
      </section>
    );
  }

  if (!k) {
    return (
      <Notice variant="info">{t('noKernelYet')} {staleAction} <Button variant="link" onClick={startEdit}>{t('kernelWriteIt')}</Button></Notice>
    );
  }

  return (
    <section className="surface-card u-mb-4">
      <div className="u-flex u-items-center u-gap-2 u-mb-2">
        <SparklesIcon size={16} /> <h3 className="u-m-0">{t('kernelTitle')}</h3>
        {brief.kernelStale ? <span className="chip chip--warning">{t('kernelStale')}</span> : null}
        <span className="u-ml-auto"><Button variant="secondary" size="sm" onClick={startEdit}><PencilIcon size={14} /> {t('kernelEdit')}</Button></span>
      </div>
      {stale}
      <p className="u-fw-600 u-mb-1">{k.headline}</p>
      <p className="muted u-mt-0">{k.supportingStatement}</p>
      {k.proofPoints.length ? <ul>{k.proofPoints.map((p, i) => <li key={i}>{p}</li>)}</ul> : null}
      <p className="u-fs-13"><strong>{t('kernelCta')}:</strong> {k.primaryCta}{k.secondaryCta ? ` · ${t('kernelSecondaryCta')}: ${k.secondaryCta}` : ''} · <strong>{t('kernelTone')}:</strong> {k.tone}{k.sourceDocIds.length ? ` · ${t('kernelSources', { count: k.sourceDocIds.length })}` : ''}</p>
      {k.objections?.length ? (
        <>
          <p className="u-fs-14 u-fw-600 u-mb-1">{t('kernelObjections')}</p>
          <dl className="u-mt-0">
            {k.objections.map((o, i) => (
              <div key={i} className="u-mb-1"><dt className="u-fw-600 u-fs-13">{o.objection}</dt><dd className="u-m-0 u-fs-13">{o.response}</dd></div>
            ))}
          </dl>
        </>
      ) : null}
      {k.generatedAt ? <p className="u-fs-13 muted u-m-0">{k.editedBy ? t('kernelEditedAt', { when: formatDateTime(k.generatedAt) }) : t('kernelGeneratedAt', { when: formatDateTime(k.generatedAt) })}</p> : null}
    </section>
  );
}

/**
 * Campaign Studio LIF-14 (part) — what an AI-drafted sequence planned for one email.
 *
 * A published sequence arrived as unrelated draft campaigns. The server now keeps, on
 * each, its place in the sequence, the delay the draft planned, every subject line it
 * drafted, the preview text and the call to action. This shows them on the campaign's
 * row and lets the user put a different drafted subject line on the template.
 *
 * It is a record. Nothing here schedules a send, and the note says so. Choosing a
 * subject line is an ordinary template save (a new version, the version guard), and
 * is offered only while the campaign is a draft.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { TemplateVersionConflictError, updateTemplate, type Campaign, type EmailTemplate } from './emailClient.js';

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export function SequencePlan({ orgId, campaign, template, onChanged }: { orgId: string; campaign: Campaign; template: EmailTemplate | undefined; onChanged: () => void }): JSX.Element | null {
  const { t } = useTranslation('email');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<string | null>(null);
  const plan = campaign.sequence;
  if (!plan) return null;

  const timing = plan.delayDays === undefined
    ? t('sequenceNoDelay')
    : plan.position <= 1
      ? (plan.delayDays === 0 ? t('sequenceFirstNow') : t('sequenceFirstAfter', { count: plan.delayDays }))
      : (plan.delayDays === 0 ? t('sequenceSameDay', { prev: plan.position - 1 }) : t('sequenceAfter', { count: plan.delayDays, prev: plan.position - 1 }));

  // The lines other than the one the template has now. With no template read, there
  // is no telling which is in use, so none is offered.
  const others = template ? (plan.subjectLines ?? []).filter((s) => !same(s, template.subject)) : [];
  const editable = campaign.status === 'draft';

  const use = async (subject: string): Promise<void> => {
    if (!template || busy) return;
    setBusy(subject);
    setError(null);
    try {
      await updateTemplate(orgId, template.templateId, { subject, ...(template.version !== undefined ? { expectedVersion: template.version } : {}) });
      onChanged();
    } catch (e) {
      setError(e instanceof TemplateVersionConflictError ? t('sequenceSubjectConflict') : ((e instanceof Error && e.message) || t('sequenceSubjectFailed')));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="u-flex u-flex-col u-gap-1 u-fs-13" data-testid={`sequence-plan-${campaign.campaignId}`}>
      <span><span className="chip chip--muted">{t('sequencePlace', { position: plan.position, of: plan.of })}</span> {timing}</span>
      {plan.previewText ? <span className="muted">{t('sequencePreview', { text: plan.previewText })}</span> : null}
      {plan.ctaText ? <span className="muted">{t('sequenceCta', { text: plan.ctaText })}</span> : null}
      {others.length > 0 ? (
        <div className="u-flex u-flex-col u-gap-1" role="group" aria-label={t('sequenceSubjects')}>
          <span className="u-label-sm">{t('sequenceSubjects')}</span>
          <ul className="u-list-none u-p-0 u-m-0 u-flex u-flex-col u-gap-1">
            {others.map((s) => (
              <li key={s} className="u-flex u-gap-2 u-items-center u-wrap">
                <span className="u-break-anywhere">{s}</span>
                {editable ? (
                  <Button variant="quiet" size="sm" disabled={busy !== ''} aria-busy={busy === s} aria-label={t('sequenceUseSubjectFor', { subject: s })} onClick={() => void use(s)}>{t('sequenceUseSubject')}</Button>
                ) : null}
              </li>
            ))}
          </ul>
          {!editable ? <span className="muted u-fs-12">{t('sequenceSubjectsLocked')}</span> : null}
        </div>
      ) : null}
      {error ? <span className="field-error" role="alert">{error}</span> : null}
      <span className="muted u-fs-12">{t('sequenceRecordNote')}</span>
    </div>
  );
}

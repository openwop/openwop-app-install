/**
 * GEN-04 / ADR 1347 D4 — what a channel draft is written for: one of the brief's
 * personas, a buyer stage, a pain point and a tone. Shared by Generate and "Run
 * again", so both offer the same choices.
 *
 * Every list is the server's own (`GET …/campaigns/:id/personas`). A pain is one of
 * the chosen persona's, or of any persona's when none is chosen, and choosing a
 * persona clears a pain that is not theirs. '' leaves each to the brief. The server
 * checks every value again; this only keeps the form from offering what it refuses.
 */
import { useTranslation } from 'react-i18next';
import { SelectField } from '../../ui/Field.js';
import type { CampaignLabelOptions, ChannelLabels } from './progressClient.js';

export interface LabelChoice { personaId: string; buyerStage: string; pain: string; tone: string }
export const NO_LABELS: LabelChoice = { personaId: '', buyerStage: '', pain: '', tone: '' };

/** The pains on offer for a choice: the chosen persona's, else every persona's, once each. */
export function painsFor(options: CampaignLabelOptions | null, personaId: string): string[] {
  const offered = options?.personas ?? [];
  const persona = offered.find((p) => p.id === personaId);
  return [...new Set((persona ? [persona] : offered).flatMap((p) => p.pains))];
}

/** The labels to send: only values the lists hold. */
export function chosenLabels(options: CampaignLabelOptions | null, c: LabelChoice): ChannelLabels {
  if (!options) return {};
  const persona = options.personas.find((p) => p.id === c.personaId);
  return {
    ...(persona ? { personaId: persona.id } : {}),
    ...(options.stages.includes(c.buyerStage) ? { buyerStage: c.buyerStage } : {}),
    ...(painsFor(options, c.personaId).includes(c.pain) ? { pain: c.pain } : {}),
    ...(options.tones.includes(c.tone) ? { tone: c.tone } : {}),
  };
}

export function ChannelLabelFields({ options, value, onChange, disabled }: {
  /** `'failed'` when the lists could not be read (said here); absent: no choice. */
  options: CampaignLabelOptions | 'failed' | undefined;
  value: LabelChoice; onChange: (next: LabelChoice) => void; disabled: boolean;
}): JSX.Element | null {
  const { t } = useTranslation('campaign-orchestration');
  if (options === 'failed') return <p className="u-mb-0 u-fs-13 u-text-muted">{t('retryPersonasFailed')}</p>;
  if (!options) return null;
  const offered = options.personas;
  const pains = painsFor(options, value.personaId);
  return (
    <>
      {offered.length > 0 ? (
        <SelectField label={t('retryPersonaLabel')} help={t('retryPersonaHelp')} value={value.personaId} disabled={disabled}
          onChange={(e) => {
            const next = offered.find((p) => p.id === e.target.value);
            // A pain chosen for another persona is not this one's: clear it.
            onChange({ ...value, personaId: next ? next.id : '', pain: next && !next.pains.includes(value.pain) ? '' : value.pain });
          }}>
          <option value="">{t('retryPersona_all')}</option>
          {offered.map((p) => <option key={p.id} value={p.id}>{p.role ? t('retryPersonaOption', { name: p.name, role: p.role }) : p.name}</option>)}
        </SelectField>
      ) : null}
      {options.stages.length > 0 ? (
        <SelectField label={t('retryStageLabel')} value={value.buyerStage} disabled={disabled}
          onChange={(e) => onChange({ ...value, buyerStage: options.stages.includes(e.target.value) ? e.target.value : '' })}>
          <option value="">{t('retryLabel_brief')}</option>
          {options.stages.map((st) => <option key={st} value={st}>{t(`retryStage_${st}`, { defaultValue: st })}</option>)}
        </SelectField>
      ) : null}
      {pains.length > 0 ? (
        <SelectField label={t('retryPainLabel')} help={t('retryPainHelp')} value={value.pain} disabled={disabled}
          onChange={(e) => onChange({ ...value, pain: pains.includes(e.target.value) ? e.target.value : '' })}>
          <option value="">{t('retryLabel_brief')}</option>
          {pains.map((pn) => <option key={pn} value={pn}>{pn}</option>)}
        </SelectField>
      ) : null}
      {options.tones.length > 0 ? (
        <SelectField label={t('retryToneLabel')} value={value.tone} disabled={disabled}
          onChange={(e) => onChange({ ...value, tone: options.tones.includes(e.target.value) ? e.target.value : '' })}>
          <option value="">{t('retryLabel_brief')}</option>
          {options.tones.map((tn) => <option key={tn} value={tn}>{t(`retryTone_${tn}`, { defaultValue: tn })}</option>)}
        </SelectField>
      ) : null}
    </>
  );
}

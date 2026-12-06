/**
 * ADR 1154 P5 — step depth for the guided campaign page. Three panels, each a
 * drawing of the server's progress read (`GET …/campaigns/:id/progress`) and
 * nothing else: no panel here derives a state, stores one or starts a run.
 *
 * - `BriefStepLinks` (Brief): what the brief still lacks, each item a link to
 *   the brief's own section.
 * - `CreateBoard` (Create): one row per enabled channel with the state its
 *   chain recorded (ADR 1154 D4), and which runs ended before approval.
 * - `PreflightChecklist` (Launch): the launch checklist the orchestration
 *   feature owns (ADR 1154 D6), shown when the autopilot section, which draws
 *   the same checklist beside its launch action, is not on the page.
 *
 * What the server calls `unknown` is drawn as unknown. It is never drawn as
 * empty, as not started or as done.
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { InlineState } from '../../ui/InlineState.js';
import { formatDateTime } from '../../i18n/format.js';
import type { CampaignProgress, StepProgress } from './progressClient.js';


/** A machine code as an i18n key suffix: every non-alphanumeric becomes `_`. */
const keyOf = (code: string): string => code.replace(/[^A-Za-z0-9]/g, '_');
const camel = (code: string): string => code.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** The brief page section that owns a missing item; none when it has no one home. */
const BRIEF_SECTION: Record<string, string | undefined> = {
  productName: 'product',
  personaIds: 'audience',
  persona: 'audience',
  channels: 'channels',
  'messaging.primaryValueProp': 'messaging',
};

/** The brief's own page for this campaign's brief, at a section when one is named. */
export const briefPath = (briefId: string, section?: string): string =>
  `/campaign-brief?brief=${encodeURIComponent(briefId)}${section ? `#${section}` : ''}`;

export function BriefStepLinks({ briefId, step, next }: { briefId: string; step: StepProgress | undefined; next?: CampaignProgress['next'] }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const missing = step?.missing ?? [];
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-brief-step-title">
      <div className="u-flex u-items-center u-gap-2 u-mb-2">
        <h2 id="campaign-brief-step-title" className="u-m-0 u-flex-1 u-fs-16">{t('briefStepTitle')}</h2>
        {briefId ? <Link className="u-fs-13" to={briefPath(briefId)}>{t('briefStepOpen')}</Link> : null}
      </div>
      {!step || step.state === 'unknown' ? (
        <InlineState kind="failed" message={t('briefStepUnknown')} />
      ) : missing.length === 0 ? (
        <>
          <p className="muted u-m-0">{t(`briefStep_${camel(step.state)}`)}</p>
          {/* ADR 1154 correction — "Confirm it to move on" named a control that
              did not exist. It now lives on the brief page; this links to it. */}
          {next === 'confirm-brief' && briefId ? (
            <p className="u-mb-0 u-mt-2"><Link to={briefPath(briefId, 'confirm')}>{t('next_confirmBrief')}</Link></p>
          ) : null}
        </>
      ) : (
        <>
          <p className="muted u-mt-0 u-mb-2">{t('briefStepMissing')}</p>
          <ul className="u-m-0">
            {missing.map((code) => {
              const label = t(`missing_${keyOf(code)}`, { defaultValue: code });
              return <li key={code}>{briefId ? <Link to={briefPath(briefId, BRIEF_SECTION[code])}>{label}</Link> : label}</li>;
            })}
          </ul>
        </>
      )}
    </section>
  );
}

const CHANNEL_CHIP: Record<string, string> = {
  'not-started': 'chip chip--muted',
  drafting: 'chip chip--muted',
  'awaiting-review': 'chip chip--warning',
  approved: 'chip chip--success',
  published: 'chip chip--success',
  rejected: 'chip chip--danger',
};

export function CreateBoard({ progress, reviewPath }: { progress: CampaignProgress; reviewPath: string }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const step = progress.steps.find((s) => s.step === 'create');
  const channels = step?.channels ?? [];
  const runs = progress.detail.channelRuns;
  const ended = new Map((runs?.status === 'ok' ? runs.value.ended : []).map((e) => [e.channel, e.how] as const));
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-create-board-title">
      <h2 id="campaign-create-board-title" className="u-mt-0 u-fs-16">{t('createBoardTitle')}</h2>
      {step?.state === 'unknown' ? <InlineState kind="failed" message={t('createBoardUnknown')} /> : null}
      {runs?.status === 'unknown' ? <InlineState kind="failed" message={t('createBoardRunsUnknown')} /> : null}
      {channels.length === 0 ? <p className="muted u-m-0">{t('noChannels')}</p> : (
        <ul className="u-list-none u-m-0 u-p-0">
          {channels.map((c) => {
            const how = ended.get(c.channel);
            return (
              <li key={c.channel} className="list-row">
                <span className="list-row-name u-fw-600">{t(`channel_${c.channel}`, { defaultValue: c.channel })}</span>
                <span className="list-row-name-line">
                  {how
                    ? <span className={how === 'rejected' ? 'chip chip--danger' : 'chip chip--warning'}>{t(`channelEnded_${how}`)}</span>
                    : <span className={CHANNEL_CHIP[c.state] ?? 'chip chip--muted'}>{t(`channelState_${camel(c.state)}`, { defaultValue: c.state })}</span>}
                  {c.at ? <span className="muted u-fs-13">{formatDateTime(c.at)}</span> : null}
                  {c.state === 'awaiting-review' && !how ? <Link className="u-fs-13" to={reviewPath}>{t('createBoardReview')}</Link> : null}
                  {c.runId ? <Link className="u-fs-13" to={`/runs/${encodeURIComponent(c.runId)}`}>{t('createBoardRun')}</Link> : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const PREFLIGHT_CHIP: Record<'ok' | 'missing' | 'warn', string> = {
  ok: 'chip chip--success',
  missing: 'chip chip--danger',
  warn: 'chip chip--warning',
};

export function PreflightChecklist({ progress }: { progress: CampaignProgress }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const preflight = progress.detail.preflight;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-preflight-title">
      <h2 id="campaign-preflight-title" className="u-mt-0 u-fs-16">{t('preflightTitle')}</h2>
      {preflight.status !== 'ok' ? (
        <InlineState kind="failed" message={t('preflightUnknown')} />
      ) : (
        <>
          <ul className="u-list-none u-p-0 u-m-0 u-mb-2" aria-label={t('preflightTitle')}>
            {preflight.value.items.map((item) => (
              <li key={item.id} className="u-flex u-items-center u-gap-2 u-mb-2">
                <span className={PREFLIGHT_CHIP[item.status]}>{t(`preflightStatus_${item.status}`)}</span>
                <span>{t(`preflightItem_${keyOf(item.id)}`, { defaultValue: item.id })}{item.blocking && item.status !== 'ok' ? <span className="muted"> · {t('preflightBlocking')}</span> : null}</span>
                {item.missing?.length ? (
                  <span className="muted u-fs-13">— {item.missing.map((m) => t(`missing_${keyOf(m)}`, { defaultValue: m })).join(', ')}</span>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="muted u-fs-13 u-m-0">{t(preflight.value.ready ? 'preflightReady' : 'preflightNotReady')}</p>
        </>
      )}
    </section>
  );
}

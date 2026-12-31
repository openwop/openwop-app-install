/**
 * ADR 1154 P5 — step depth for the guided campaign page. Three panels, each a
 * drawing of the server's progress read (`GET …/campaigns/:id/progress`) and
 * nothing else: no panel here derives a state or stores one.
 *
 * - `BriefStepLinks` (Brief): what the brief still lacks, each item a link to
 *   the brief's own section.
 * - `CreateBoard` (Create): one card per enabled channel with the state its
 *   chain recorded (ADR 1154 D4), and which runs ended before approval. Since
 *   ADR 1246 D3 a channel that has not started offers Generate, which starts
 *   its existing chain (`ChannelGenerate`); that is the one run this file starts.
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
import { SearchArticlePanel } from './SearchArticlePanel.js';
import { formatDateTime } from '../../i18n/format.js';
import { campaignStepPath, type CampaignProgress, type StepProgress } from './progressClient.js';
import { ChannelRetry } from './ChannelRetry.js';
import type { CampaignLabelOptions } from './progressClient.js';
import { ChannelChecksPanel } from './ChannelChecksPanel.js';
import { AdUploadPanel } from './AdUploadPanel.js';
import { ChannelGenerate } from './ChannelGenerate.js';
import { CREATIVE_DIRECTOR_AGENT, type WorkspaceBrief } from './campaignStudioClient.js';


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
  // The brief check (`personaIds`) and the setup check (`persona`) can both name
  // the same thing: one line per thing, not per check.
  const named = (codes: readonly string[]): Array<{ code: string; label: string }> => codes
    .map((code) => ({ code, label: t(`missing_${keyOf(code)}`, { defaultValue: code }) }))
    .filter((item, i, all) => all.findIndex((o) => o.label === item.label) === i);
  const missing = named(step?.missing ?? []);
  const recommended = named(step?.recommended ?? []).filter((r) => !missing.some((m) => m.label === r.label));
  const list = (items: ReturnType<typeof named>): JSX.Element => (
    <ul className="u-m-0">
      {items.map(({ code, label }) => <li key={code}>{briefId ? <Link to={briefPath(briefId, BRIEF_SECTION[code])}>{label}</Link> : label}</li>)}
    </ul>
  );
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
          {list(missing)}
        </>
      )}
      {step && step.state !== 'unknown' && recommended.length > 0 ? (
        <>
          <p className="muted u-mt-2 u-mb-2">{t('briefStepRecommended')}</p>
          {list(recommended)}
        </>
      ) : null}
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

/** States in which a draft of the channel exists (the "N of M drafted" count). */
const DRAFTED = new Set(['awaiting-review', 'approved', 'published']);

/**
 * ADR 1246 D3/D4 (P5) — the Create workspace: everything the campaign makes, on
 * one page. A card per enabled channel draws the state its chain recorded
 * (ADR 1154 D4), never one derived here. A channel that has not started offers
 * Generate (its existing chain, `ChannelGenerate`); a running one links to its
 * run; one that ended before approval offers "Run again". Drafts already go to
 * Review on their own (D4), so the board says how many wait there and links to
 * it; there is nothing to send.
 */
export function CreateBoard({ progress, reviewPath, campaignId, orgId, onRetried, labelOptions, brief, briefPath: briefStepPath }: {
  progress: CampaignProgress; reviewPath: string; campaignId?: string; /** KNO-06 — the campaign's org, for links to cited passages. */ orgId?: string; onRetried?: () => void; labelOptions?: CampaignLabelOptions | 'failed';
  /** The campaign's brief, for the core-message banner: absent = no banner, null = none, 'failed' = could not be read. */
  brief?: WorkspaceBrief | null | 'failed';
  /** Where "Change in Brief" leads (the Brief step). */
  briefPath?: string;
}): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const step = progress.steps.find((s) => s.step === 'create');
  const channels = step?.channels ?? [];
  const runs = progress.detail.channelRuns;
  const ended = new Map((runs?.status === 'ok' ? runs.value.ended : []).map((e) => [e.channel, e.how] as const));
  const redraftable = new Set(runs?.status === 'ok' ? runs.value.redraftable ?? [] : []);
  const waiting = progress.steps.find((s) => s.step === 'review')?.waiting ?? 0;
  const drafted = channels.filter((c) => DRAFTED.has(c.state) && !ended.has(c.channel)).length;
  const reread = onRetried ?? (() => undefined);
  const coreMessage = brief && brief !== 'failed' ? (brief.kernel?.headline || brief.messaging?.primaryValueProp || '') : '';
  return (
    <section className="surface-card u-mb-4 u-grid u-gap-3" aria-labelledby="campaign-create-board-title">
      <div className="action-bar u-wrap">
        <div className="u-flex-1">
          <h2 id="campaign-create-board-title" className="u-m-0 u-fs-16">{t('createBoardTitle')}</h2>
          {channels.length > 0 && step?.state !== 'unknown' ? <p className="muted u-mt-1 u-mb-0">{t('createDrafted', { n: drafted, total: channels.length })}</p> : null}
        </div>
        <Link className="btn secondary" to={`/?agent=${encodeURIComponent(CREATIVE_DIRECTOR_AGENT)}`}>{t('createAskCreativeDirector')}</Link>
      </div>
      {brief !== undefined ? (
        <div className="create-message" data-testid="core-message">
          <div className="u-flex-1">
            <div className="eyebrow">{t('createCoreMessage')}</div>
            {brief === 'failed' ? <InlineState kind="failed" message={t('createCoreMessageFailed')} />
              : coreMessage ? <p className="u-m-0 u-fs-16">{coreMessage}</p>
              : <p className="muted u-m-0">{t('createCoreMessageNone')}</p>}
          </div>
          {briefStepPath ? <Link className="u-fw-600" to={briefStepPath}>{t('createChangeInBrief')}</Link> : null}
        </div>
      ) : null}
      {step?.state === 'unknown' ? <InlineState kind="failed" message={t('createBoardUnknown')} /> : null}
      {runs?.status === 'unknown' ? <InlineState kind="failed" message={t('createBoardRunsUnknown')} /> : null}
      {channels.length === 0 ? <p className="muted u-m-0">{t('noChannels')}</p> : (
        <ul className="card-grid u-list-none u-m-0 u-p-0">
          {channels.map((c) => {
            const how = ended.get(c.channel);
            const label = t(`channel_${c.channel}`, { defaultValue: c.channel });
            const again = how ?? (redraftable.has(c.channel) ? 'out-of-date' as const : undefined);
            const notStarted = c.state === 'not-started' && !how && step?.state !== 'unknown';
            return (
              <li key={c.channel} className={`channel-card${notStarted ? ' channel-card--empty' : ''}`} data-testid="channel-card">
                <div className="action-bar">
                  <h3 className="u-m-0 u-fs-16 u-flex-1">{label}</h3>
                  {how
                    ? <span className={how === 'rejected' ? 'chip chip--danger' : 'chip chip--warning'}>{t(`channelEnded_${how}`)}</span>
                    : <span className={CHANNEL_CHIP[c.state] ?? 'chip chip--muted'}>{t(`channelState_${camel(c.state)}`, { defaultValue: c.state })}</span>}
                  {/* CMP-06 (ADR 1274 D3) — drafted from a kernel the brief no longer holds. */}
                  {c.outOfDate ? <span className="chip chip--warning" data-testid="channel-out-of-date">{t('channelOutOfDate')}</span> : null}
                </div>
                <p className="muted u-m-0">
                  {how ? t(`createCardEnded_${how}`) : t(`createCard_${camel(c.state)}`, { defaultValue: '' })}
                  {c.at ? <> <span className="u-fs-13">{formatDateTime(c.at)}</span></> : null}
                </p>
                {c.outOfDate ? <p className="u-fs-13 u-m-0">{t('channelOutOfDateExplain')}</p> : null}
                <div className="u-flex u-wrap u-gap-2 u-items-center u-mt-auto">
                  {notStarted && campaignId ? <ChannelGenerate campaignId={campaignId} channel={c.channel} channelLabel={label} onStarted={reread} {...(labelOptions ? { options: labelOptions } : {})} /> : null}
                  {c.state === 'awaiting-review' && !how ? <Link className="u-fs-13" to={reviewPath}>{t('createBoardReview')}</Link> : null}
                  {c.runId ? <Link className="u-fs-13" to={`/runs/${encodeURIComponent(c.runId)}`}>{t(c.state === 'drafting' && !how ? 'createWatchRun' : 'createBoardRun')}</Link> : null}
                  {/* AGT-03 — a retry is offered exactly where the server says the run ended,
                      or that an approved draft is out of date and can be drafted again. */}
                  {again && campaignId ? (
                    <ChannelRetry key={c.runId ?? c.channel} campaignId={campaignId} channel={c.channel} channelLabel={label} how={again} onRetried={reread} {...(labelOptions ? { options: labelOptions } : {})} />
                  ) : null}
                  {/* ADS-14 — approved ad copy as a file to upload by hand. */}
                  {c.channel === 'ad_variants' && (c.state === 'approved' || c.state === 'published') && !how && campaignId ? (
                    <AdUploadPanel key={`upload-${c.runId ?? ''}`} campaignId={campaignId} />
                  ) : null}
                  {/* GEN-05 — the draft's checks, by name. Keyed by run: a new run closes the old panel. */}
                  {c.runId && campaignId ? (
                    <ChannelChecksPanel key={`checks-${c.runId}`} campaignId={campaignId} channel={c.channel} channelLabel={label} {...(orgId ? { orgId } : {})}
                      {...(how ? { onMoreLikeThis: reread } : {})} />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {/* ADR 1347 D9 — search copy is not a channel: the SEO chains, from the brief. */}
      {campaignId && channels.length > 0 ? <SearchArticlePanel campaignId={campaignId} /> : null}
      {/* ADR 1246 D4 — drafts go to Review on their own; say how many wait there. */}
      {waiting > 0 ? (
        <div className="action-bar u-wrap create-footer">
          <span className="muted u-flex-1">{t('createFooterNote')}</span>
          <Link className="btn" to={reviewPath}>{t('createWaitingInReview', { count: waiting })}</Link>
        </div>
      ) : null}
    </section>
  );
}

const PREFLIGHT_CHIP: Record<'ok' | 'missing' | 'warn', string> = {
  ok: 'chip chip--success',
  missing: 'chip chip--danger',
  warn: 'chip chip--warning',
};

/** ADR 1246 D5 — what still needs doing comes first: a blocking miss, then any
 *  other miss, then advice, then what is in place. Stable within a rank. */
const RANK = (r: { status: 'ok' | 'missing' | 'warn'; blocking: boolean }): number =>
  r.status === 'missing' ? (r.blocking ? 0 : 1) : r.status === 'warn' ? 2 : 3;

/** An advisory check's codes: `error:meta` → `preflightMissing_error` with the platform. */
function checkMissingText(t: ReturnType<typeof useTranslation>['t'], code: string): string {
  const [head, arg] = code.split(':');
  return t(`preflightMissing_${keyOf(head ?? code)}`, { defaultValue: code, platform: arg ? t(`platform_${arg}`, { defaultValue: arg }) : '' });
}

/** The `channel-features` item's codes: `<channel>:<feature>` → "Social posts needs the cms feature turned on". */
function channelFeatureText(t: ReturnType<typeof useTranslation>['t'], code: string): string {
  const [channel, feature] = code.split(':');
  if (!channel || !feature) return code;
  return t('missingChannelFeature', { channel: t(`channel_${keyOf(channel)}`, { defaultValue: channel }), feature });
}

/**
 * ADR 1154 P5 → ADR 1246 D5 — the guided Launch step's ONE checklist: the server's
 * built-in items (they gate the launch) and the advisory checks (pixel, spend cap,
 * tracking tags; never gating), failing first. Each row names the step it is set
 * in; a row that is not in place links to where it is fixed (its step, or the
 * owning feature's page). The launch button itself is Go Live, below.
 */
export function PreflightChecklist({ progress, campaignId }: { progress: CampaignProgress; campaignId: string }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const preflight = progress.detail.preflight;
  const rows = preflight.status === 'ok' ? [
    ...preflight.value.items.map((i) => ({ ...i, kind: 'item' as const, fixPath: undefined as string | undefined })),
    ...(preflight.value.checks ?? []).map((c) => ({ ...c, kind: 'check' as const })),
  ].map((r, order) => ({ r, order })).sort((a, b) => RANK(a.r) - RANK(b.r) || a.order - b.order).map(({ r }) => r) : [];
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-preflight-title">
      <h2 id="campaign-preflight-title" className="u-mt-0 u-fs-16">{t('preflightTitle')}</h2>
      {preflight.status !== 'ok' ? (
        <InlineState kind="failed" message={t('preflightUnknown')} />
      ) : (
        <>
          <ul className="u-list-none u-p-0 u-m-0 u-mb-2" aria-label={t('preflightTitle')}>
            {rows.map((row) => {
              const label = row.kind === 'item'
                ? t(`preflightItem_${keyOf(row.id)}`, { defaultValue: row.id })
                : t(`preflightCheck_${keyOf(row.id)}`, { defaultValue: row.id });
              const fixTo = row.status === 'ok' ? null : row.fixPath ?? (row.source ? campaignStepPath(campaignId, row.source) : null);
              return (
                <li key={`${row.kind}:${row.id}`} className="u-flex u-items-center u-gap-2 u-mb-2 u-flex-wrap" data-testid={`preflight-row-${row.id}`}>
                  <span className={PREFLIGHT_CHIP[row.status]}>{t(row.kind === 'check' && row.status === 'warn' ? 'preflightStatus_advice' : `preflightStatus_${row.status}`)}</span>
                  <span>{label}{row.blocking && row.status !== 'ok' ? <span className="muted"> · {t('preflightBlocking')}</span> : null}</span>
                  {row.missing?.length ? (
                    <span className="muted u-fs-13">— {row.missing.map((m) => (row.kind === 'check' ? checkMissingText(t, m) : row.id === 'channel-features' ? channelFeatureText(t, m) : t(`missing_${keyOf(m)}`, { defaultValue: m }))).join(', ')}</span>
                  ) : null}
                  {row.source ? <span className="chip chip--muted u-fs-12">{t('preflightFrom', { step: t(`step_${row.source}`) })}</span> : null}
                  {fixTo ? <Link className="u-fs-13" to={fixTo}>{t('preflightFix')}</Link> : null}
                </li>
              );
            })}
          </ul>
          <p className="muted u-fs-13 u-m-0">{t(preflight.value.ready ? 'preflightReady' : 'preflightNotReady')}</p>
        </>
      )}
    </section>
  );
}

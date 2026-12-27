/**
 * Campaign Studio GEN-05 — the checks a channel draft went through, by name:
 * claims, duplicates, reading level, length and brand.
 *
 * Opened per channel on the Create board; it reads when opened, not with the
 * page. Each check shows its name and a state in words. A check that did not
 * run says "Not checked" and one that does not apply says so; neither is drawn
 * as a pass. Findings are the run's own wording, kept as recorded (English).
 * The checks only report: they re-run nothing and block nothing. Below them a
 * reviewer can reject single items (ADR-1347), which approving then leaves out. When
 * the channel's run has ended, an item can start a new run "like this one" (D10).
 */
import { useState } from 'react';
import { toast } from '../../ui/toast.js';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Link } from 'react-router-dom';
import { InlineState } from '../../ui/InlineState.js';
import { DraftItemReview } from './DraftItemReview.js';
import { ChannelRetryError, getChannelChecks, retryCampaignChannel, type ChannelCheck, type ChannelCheckState, type ChannelChecks, type ClaimEvidence, type ClaimSource } from './progressClient.js';

const STATE_CHIP: Record<ChannelCheckState, string> = {
  pass: 'chip chip--success',
  warn: 'chip chip--warning',
  fail: 'chip chip--danger',
  'not-checked': 'chip chip--warning',
  'not-applicable': 'chip chip--muted',
  info: 'chip chip--muted',
};
const key = (s: string): string => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());

type Load = { kind: 'closed' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; checks: ChannelChecks };

/** The one-line detail under a check's name, from the server's own numbers. */
function detailText(t: ReturnType<typeof useTranslation>['t'], c: ChannelCheck): string | null {
  const d = c.detail;
  if (!d) return null;
  if (c.name === 'claims') {
    return d.basis === 'sources'
      ? t('checksClaimsSources', { supported: d.supported ?? 0, unsupported: d.unsupported ?? 0, uncited: d.uncited ?? 0 })
      : t('checksClaimsCitationsOnly');
  }
  if (c.name === 'reading-level') return t('checksReading', { band: t(`checksBand_${String(d.band)}`, { defaultValue: String(d.band) }), score: d.score });
  if (c.name === 'brand' && typeof d.score === 'number') return t('checksBrandScore', { score: d.score });
  return null;
}

const VERDICT_CHIP: Record<ClaimEvidence['verdict'], string> = {
  supported: 'chip chip--success',
  miscited: 'chip chip--warning',
  unsupported: 'chip chip--danger',
  uncited: 'chip chip--warning',
};

/** The knowledge-base page, opened at the passage (KNO-06). */
const passageHref = (orgId: string, s: Extract<ClaimSource, { documentId: string }>): string =>
  `/kb?${new URLSearchParams({ org: orgId, collection: s.collectionId, doc: s.documentId, passage: String(s.chunkIndex), fp: s.fingerprint }).toString()}`;

/** One source of a claim: a link to its passage when the viewer may open it, else its number. */
function SourceRef({ source, orgId }: { source: ClaimSource | undefined; orgId: string | undefined }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  if (!source || 'unavailable' in source) return <span className="u-text-muted">{t('claimSourceUnavailable', { n: source?.n ?? '?' })}</span>;
  const where = [...(source.headingPath ?? []), ...(source.pageNumber !== undefined ? [t('claimSourcePage', { n: source.pageNumber })] : [])].join(' › ');
  const label = t('claimSourceOpen', { n: source.n, title: source.title ?? '' });
  return (
    <span>
      {orgId ? <Link to={passageHref(orgId, source)}>{label}</Link> : label}
      {where ? <span className="u-text-muted"> · {where}</span> : null}
    </span>
  );
}

/** KNO-06 — every factual claim, its verdict, the sources it cites and those that state it. */
function ClaimEvidenceList({ evidence, sources, orgId }: { evidence: ClaimEvidence[]; sources: ClaimSource[]; orgId: string | undefined }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const byN = new Map(sources.map((s) => [s.n, s]));
  return (
    <details className="u-fs-13" data-testid="claim-evidence">
      <summary>{t('claimEvidenceSummary', { count: evidence.length })}</summary>
      <ul className="u-m-0 u-grid u-gap-2">
        {evidence.map((e, i) => {
          const others = e.matched.filter((n) => !e.cited.includes(n));
          return (
            <li key={`claim-${i}`} data-testid="claim-row">
              <div><span className={VERDICT_CHIP[e.verdict]}>{t(`claimVerdict_${e.verdict}`)}</span> <span lang="en">{e.claim}</span></div>
              {e.cited.length > 0 ? (
                <div>{t('claimCites')} {e.cited.map((n, j) => <span key={`c-${n}`}>{j > 0 ? ', ' : ''}<SourceRef source={byN.get(n)} orgId={orgId} /></span>)}</div>
              ) : null}
              {(e.verdict === 'miscited' || e.verdict === 'uncited') && others.length > 0 ? (
                <div>{t('claimStatedIn')} {others.map((n, j) => <span key={`m-${n}`}>{j > 0 ? ', ' : ''}<SourceRef source={byN.get(n)} orgId={orgId} /></span>)}</div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** ADR 1347 D10 refusals this page has words for. */
const MORE_REASON_KEY: Record<string, string> = {
  item_not_found: 'itemMoreGone',
  item_rejected: 'itemMoreRejected',
  no_draft: 'itemMoreGone',
  retry_in_progress: 'retryInProgress',
  not_retryable: 'retryNotRetryable',
  forbidden_scope: 'retryNotAllowed',
};

export function ChannelChecksPanel({ campaignId, channel, channelLabel, orgId, onMoreLikeThis }: {
  campaignId: string; channel: string; channelLabel: string; orgId?: string;
  /** ADR 1347 D10 — set only when the run has ended; called after a new run starts. */
  onMoreLikeThis?: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [load, setLoad] = useState<Load>({ kind: 'closed' });
  const moreLikeThis = async (item: { path: string }): Promise<void> => {
    try {
      await retryCampaignChannel(campaignId, channel, { moreLikeThis: item.path });
    } catch (e) {
      const k = e instanceof ChannelRetryError && e.reason ? MORE_REASON_KEY[e.reason] : undefined;
      throw new Error(t(k ?? 'itemMoreFailed'));
    }
    toast.success(t('retryStarted', { channel: channelLabel }));
    onMoreLikeThis?.();
  };
  const read = async (): Promise<void> => {
    setLoad({ kind: 'loading' });
    try { setLoad({ kind: 'ready', checks: await getChannelChecks(campaignId, channel) }); } catch { setLoad({ kind: 'failed' }); }
  };
  if (load.kind === 'closed') {
    return <Button size="sm" variant="quiet" onClick={() => void read()}>{t('checksOpen', { channel: channelLabel })}</Button>;
  }
  return (
    <div className="u-grid u-gap-2 u-w-full" role="group" aria-label={t('checksTitle', { channel: channelLabel })}>
      <div className="u-flex u-flex-wrap u-items-center u-gap-2">
        <span className="u-fw-600 u-fs-13">{t('checksTitle', { channel: channelLabel })}</span>
        <Button size="sm" variant="quiet" onClick={() => setLoad({ kind: 'closed' })}>{t('checksClose')}</Button>
      </div>
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('checksLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('checksFailed')} message={t('checksFailed')}
          action={<Button size="sm" variant="secondary" onClick={() => void read()}>{t('checksRetry')}</Button>} />
      ) : null}
      {load.kind === 'ready' && load.checks.status === 'none' ? <p className="u-m-0 u-fs-13">{t(`checksNone_${key(load.checks.reason)}`)}</p> : null}
      {load.kind === 'ready' && load.checks.status === 'ok' ? (
        <>
          {load.checks.contentMissing ? <p className="u-m-0 u-fs-13"><span className="chip chip--danger">{t('checksState_fail')}</span> {t('checksContentMissing')}</p> : null}
          <ul className="u-list-plain u-grid u-gap-2 u-m-0">
            {load.checks.checks.map((c) => {
              const detail = detailText(t, c);
              return (
                <li key={c.name} data-testid={`check-${c.name}`}>
                  <div className="u-flex u-flex-wrap u-items-center u-gap-2">
                    <span className="u-fw-600 u-fs-13">{t(`checksName_${key(c.name)}`, { defaultValue: c.name })}</span>
                    <span className={STATE_CHIP[c.state]}>{t(`checksState_${key(c.state)}`)}</span>
                  </div>
                  {detail ? <p className="u-m-0 u-fs-13 u-text-muted">{detail}</p> : null}
                  {c.state === 'not-checked' && c.findings.length === 0 ? <p className="u-m-0 u-fs-13">{t('checksNotCheckedWhy')}</p> : null}
                  {c.name === 'claims' && c.evidence && c.evidence.length > 0 ? <ClaimEvidenceList evidence={c.evidence} sources={c.sources ?? []} orgId={orgId} /> : null}
                  {c.findings.length > 0 ? (
                    <ul className="u-m-0 u-fs-13">
                      {c.findings.map((f, i) => (
                        <li key={`${c.name}-${i}`}>
                          <span lang="en">{f.text}</span>
                          {f.items && f.items.length > 0 ? <ul className="u-m-0">{f.items.map((it, j) => <li key={`${c.name}-${i}-${j}`} lang="en">{it}</li>)}</ul> : null}
                          {f.suggestion ? <p className="u-m-0 u-text-muted"><span lang="en">{f.suggestion}</span></p> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="u-m-0 u-fs-12 u-text-muted">{t('checksFootnote')}</p>
          {orgId && load.checks.items && load.checks.items.length > 0 ? (
            <DraftItemReview orgId={orgId} channel={channel} items={load.checks.items}
              {...(load.checks.labels ? { labels: load.checks.labels } : {})}
              {...(onMoreLikeThis ? { onMoreLikeThis: moreLikeThis } : {})}
              onRecorded={async () => setLoad({ kind: 'ready', checks: await getChannelChecks(campaignId, channel) })} />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

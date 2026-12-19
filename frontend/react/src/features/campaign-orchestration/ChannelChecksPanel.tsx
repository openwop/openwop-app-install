/**
 * Campaign Studio GEN-05 — the checks a channel draft went through, by name:
 * claims, duplicates, reading level, length and brand.
 *
 * Opened per channel on the Create board; it reads when opened, not with the
 * page. Each check shows its name and a state in words. A check that did not
 * run says "Not checked" and one that does not apply says so; neither is drawn
 * as a pass. Findings are the run's own wording, kept as recorded (English).
 * The panel only reports: it re-runs nothing and blocks nothing.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { getChannelChecks, type ChannelCheck, type ChannelCheckState, type ChannelChecks } from './progressClient.js';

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

export function ChannelChecksPanel({ campaignId, channel, channelLabel }: { campaignId: string; channel: string; channelLabel: string }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [load, setLoad] = useState<Load>({ kind: 'closed' });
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
        </>
      ) : null}
    </div>
  );
}

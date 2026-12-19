/**
 * Check links that already exist: paste them one per line and see what the server's
 * checker says about each. A check that fails says so; it never reads as "no problems".
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../../ui/Button.js';
import { TextareaField } from '../../../ui/Field.js';
import { InlineState } from '../../../ui/InlineState.js';
import { Notice } from '../../../ui/Notice.js';
import { announce } from '../../../ui/announce.js';
import { AlertIcon, CheckIcon } from '../../../ui/icons/index.js';
import { UTM_LINT_MAX_LENGTH, UTM_LINT_MAX_LINKS, lintUtmLinks, type UtmLintReport } from '../campaignIntelClient.js';
import { LinkProblems } from './LinkProblems.js';
import { lacksAddress } from './taggedLink.js';

export function LinkCheckerSection({ orgId, rulesVersion }: { orgId: string; rulesVersion: number | null }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const { t: tc } = useTranslation('common');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [report, setReport] = useState<UtmLintReport | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const links = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const longAt = links.findIndex((l) => l.length > UTM_LINT_MAX_LENGTH);
  const inputError = links.length > UTM_LINT_MAX_LINKS ? t('utmCheckTooMany', { max: UTM_LINT_MAX_LINKS, count: links.length })
    : longAt >= 0 ? t('utmCheckTooLong', { line: longAt + 1 }) : undefined;

  const run = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    setReport(null);
    try {
      const next = await lintUtmLinks(orgId, links);
      if (!live.current) return;
      setReport(next);
      announce(t('utmCheckSummary', { bad: next.results.filter((r) => r.violations.length > 0).length, total: next.results.length }));
    } catch {
      if (live.current) setFailed(true);
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const canRun = links.length > 0 && inputError === undefined && !busy;

  return (
    <section className="surface-card u-mb-4" aria-labelledby="utm-check-title">
      <h2 id="utm-check-title" className="u-mt-0 u-fs-15">{t('utmCheckTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('utmCheckLede')}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (canRun) void run(); }}>
        <TextareaField label={t('utmCheckField')} help={t('utmCheckHelp', { max: UTM_LINT_MAX_LINKS })} rows={5} spellCheck={false}
          value={text} onChange={(e) => setText(e.target.value)} error={inputError} />
        <div className="action-bar"><Button type="submit" size="sm" loading={busy} disabled={!canRun}>{t('utmCheckRun')}</Button></div>
      </form>
      {busy ? <InlineState kind="loading" message={t('utmChecking')} /> : null}
      {failed ? (
        <InlineState kind="failed" message={t('utmCheckFailed')} announce={t('utmCheckFailed')}
          action={<Button size="sm" disabled={!canRun} onClick={() => { void run(); }}>{tc('retry')}</Button>} />
      ) : null}
      {report ? (
        <div className="u-mt-3">
          {rulesVersion !== null && rulesVersion !== report.policyVersion
            ? <Notice variant="warning" announce={t('utmCheckOutdated')}>{t('utmCheckOutdated')}</Notice> : null}
          <p className="u-fw-600 u-fs-13">{t('utmCheckSummary', { bad: report.results.filter((r) => r.violations.length > 0).length, total: report.results.length })}</p>
          <ul className="u-list-none u-m-0 u-p-0" aria-label={t('utmCheckResults')}>
            {report.results.map((r, i) => (
              <li key={`${i}-${r.url}`} className="u-py-2 u-border-b">
                <div className="u-break-anywhere u-fs-13 u-mono">{r.url}</div>
                <p className="u-mt-1 u-mb-1">
                  {r.violations.length === 0
                    ? <span className="chip chip--success"><CheckIcon size={12} /> {t('utmPasses')}</span>
                    : <span className="chip chip--warning"><AlertIcon size={12} aria-hidden="true" /> {t('utmProblems', { count: r.violations.length })}</span>}
                </p>
                {r.violations.length > 0 ? <LinkProblems link={r.url} violations={r.violations} /> : null}
                {lacksAddress(r.url) ? <p className="muted u-fs-13 u-m-0">{t('utmCheckNoAddress')}</p> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Campaign Studio KNO-08 — a coverage check for one knowledge collection.
 *
 * Type the questions or claims a campaign will lean on, one per line. Each is
 * looked up in the collection with the same relevance floor a strict campaign
 * draft uses, and the server says how well it is covered: two or more passages
 * (covered), one (thin) or none. The lines that are thin or not covered are the
 * knowledge gaps: what to add documents for before drafting.
 *
 * The server decides the coverage (`POST …/rag` with `minScore`); this page only
 * asks and shows it. A line that could not be checked says so and is never
 * counted as "not covered". Nothing is saved, and no AI model is asked to write
 * anything. Lines are sent one at a time, so a long list cannot flood the server.
 */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { TextareaField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { ragQuery, STRICT_COVERAGE_FLOOR, type RagCoverage } from './kbClient.js';

export const MAX_COVERAGE_LINES = 10;
export const MAX_COVERAGE_LINE_CHARS = 300;

export type CoverageRow =
  | { line: string; state: RagCoverage; sources: string[] }
  | { line: string; state: 'failed' };

/** The lines to check: trimmed, blanks dropped, repeats (ignoring case) dropped. */
export function coverageLines(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || seen.has(line.toLowerCase())) continue;
    seen.add(line.toLowerCase());
    out.push(line);
  }
  return out;
}

const CHIP: Record<CoverageRow['state'], string> = { ok: 'chip chip--success', thin: 'chip chip--warning', none: 'chip chip--danger', failed: 'chip chip--muted' };

export function CoverageCheck({ orgId, collectionId, collectionName }: { orgId: string; collectionId: string; collectionName: string }): JSX.Element {
  const { t } = useTranslation('kb');
  const [text, setText] = useState('');
  const [rows, setRows] = useState<CoverageRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // One run at a time; a run for a collection the page has left is dropped.
  const runRef = useRef(0);

  const run = async (): Promise<void> => {
    const lines = coverageLines(text);
    if (lines.length === 0) { setProblem(t('coverageNeedLines')); return; }
    if (lines.length > MAX_COVERAGE_LINES) { setProblem(t('coverageTooMany', { max: MAX_COVERAGE_LINES, count: lines.length })); return; }
    const long = lines.find((l) => l.length > MAX_COVERAGE_LINE_CHARS);
    if (long) { setProblem(t('coverageTooLong', { max: MAX_COVERAGE_LINE_CHARS })); return; }
    const mine = ++runRef.current;
    setProblem(null); setBusy(true); setRows([]);
    const done: CoverageRow[] = [];
    for (const line of lines) {
      let row: CoverageRow;
      try {
        const r = await ragQuery(orgId, collectionId, line, 6, undefined, { minScore: STRICT_COVERAGE_FLOOR });
        // The server's own word. An answer without one is a failed check, not a guess from the hit count.
        row = r.coverage === 'ok' || r.coverage === 'thin' || r.coverage === 'none'
          ? { line, state: r.coverage, sources: [...new Set((r.citations ?? []).map((c) => c.title).filter(Boolean))].slice(0, 3) }
          : { line, state: 'failed' };
      } catch { row = { line, state: 'failed' }; }
      if (runRef.current !== mine) return;
      done.push(row);
      setRows([...done]);
    }
    setBusy(false);
  };

  const gaps = (rows ?? []).filter((r) => r.state === 'none' || r.state === 'thin');
  const failed = (rows ?? []).filter((r) => r.state === 'failed');
  const finished = rows !== null && !busy;

  return (
    <section className="surface-card u-grid u-gap-2" aria-labelledby="kb-coverage-title">
      <h3 id="kb-coverage-title" className="u-m-0 u-fs-16">{t('coverageTitle', { name: collectionName })}</h3>
      <p className="u-m-0 u-fs-13 u-text-muted">{t('coverageIntro')}</p>
      <form className="u-grid u-gap-2" noValidate onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <TextareaField label={t('coverageLabel')} help={t('coverageHelp', { max: MAX_COVERAGE_LINES })} rows={5} value={text} onChange={(e) => setText(e.target.value)} disabled={busy} />
        <div><Button type="submit" size="sm" variant="primary" loading={busy} disabled={busy}>{t('coverageRun')}</Button></div>
      </form>
      {problem ? <Notice variant="error" announce={problem}>{problem}</Notice> : null}
      {rows && rows.length > 0 ? (
        <ul className="u-list-plain u-grid u-gap-2 u-m-0" aria-label={t('coverageResults')}>
          {rows.map((r) => (
            <li key={r.line} data-testid="coverage-row">
              <div className="u-flex u-flex-wrap u-items-center u-gap-2">
                <span className={CHIP[r.state]}>{t(`coverageState_${r.state}`)}</span>
                <span>{r.line}</span>
              </div>
              {r.state !== 'failed' && r.sources.length > 0 ? <p className="u-m-0 u-fs-13 u-text-muted">{t('coverageSources', { titles: r.sources.join(', ') })}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {finished ? (
        <div role="status" className="u-grid u-gap-1">
          {gaps.length === 0 && failed.length === 0 ? <p className="u-m-0 u-fs-13">{t('coverageNoGaps')}</p> : null}
          {gaps.length > 0 ? (
            <>
              <p className="u-m-0 u-fw-600 u-fs-13">{t('coverageGapsTitle', { count: gaps.length })}</p>
              <ul className="u-m-0 u-fs-13" aria-label={t('coverageGapsList')}>
                {gaps.map((g) => <li key={g.line}>{g.line} <span className="u-text-muted">({t(g.state === 'none' ? 'coverageGapNone' : 'coverageGapThin')})</span></li>)}
              </ul>
            </>
          ) : null}
          {failed.length > 0 ? <p className="u-m-0 u-fs-13">{t('coverageFailedCount', { count: failed.length })}</p> : null}
          <p className="u-m-0 u-fs-12 u-text-muted">{t('coverageFootnote')}</p>
        </div>
      ) : null}
    </section>
  );
}

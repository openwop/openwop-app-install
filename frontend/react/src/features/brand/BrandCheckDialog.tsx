/**
 * Campaign Studio BRD-05 (part) — check a piece of text against a brand.
 *
 * A workflow's brand check produced a score and a list of issues that no screen
 * showed. This dialog runs the same scorer on text the user pastes and shows the
 * score, each rule the text breaks, and the text itself with every match marked.
 *
 * The server does the scoring (`POST brands/:id/check`), over the brand's saved rules
 * and its parent brand's bans. This dialog only draws the answer. The scorer looks
 * for banned and avoided phrases, casual words and a channel's length limit; it does
 * not judge tone or accuracy, and the dialog says so. Nothing is saved.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { SelectField, TextareaField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { BRAND_CHANNELS, checkBrandText, type Brand, type BrandChannel, type BrandCheck, type BrandCheckIssue } from './brandClient.js';

/** The server's own bound (`brand/routes.ts` `BRAND_CHECK_MAX_CHARS`). */
export const CHECK_MAX_CHARS = 20_000;

export interface MarkSegment { text: string; severity: 'error' | 'warning' | null }

/** The checked text cut into plain and marked pieces. Overlapping matches become one
 *  mark, and an error outranks a warning where they overlap. Spans that fall outside
 *  the text are ignored, so a wrong answer cannot scramble what the user wrote. */
export function markSegments(text: string, issues: readonly BrandCheckIssue[]): MarkSegment[] {
  const level = new Array<0 | 1 | 2>(text.length).fill(0);
  for (const issue of issues) {
    const rank = issue.severity === 'error' ? 2 : 1;
    for (const s of issue.spans ?? []) {
      if (!Number.isInteger(s.start) || !Number.isInteger(s.end) || s.start < 0 || s.end > text.length || s.start >= s.end) continue;
      for (let i = s.start; i < s.end; i++) if (level[i]! < rank) level[i] = rank;
    }
  }
  const out: MarkSegment[] = [];
  let from = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || level[i] !== level[from]) {
      const l = level[from]!;
      out.push({ text: text.slice(from, i), severity: l === 2 ? 'error' : l === 1 ? 'warning' : null });
      from = i;
    }
  }
  return out;
}

const RULE_CHIP: Record<NonNullable<BrandCheckIssue['rule']>, string> = {
  banned: 'chip--danger', 'banned-inherited': 'chip--danger', length: 'chip--danger',
  avoid: 'chip--warning', 'channel-avoid': 'chip--warning', casual: 'chip--warning',
};

export function BrandCheckDialog({ brand, onClose }: { brand: Brand; onClose: () => void }): JSX.Element {
  const { t } = useTranslation('brand');
  const [text, setText] = useState('');
  const [channel, setChannel] = useState<BrandChannel | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The answer, with the exact text it is about: the marks are offsets into THAT text.
  const [result, setResult] = useState<{ check: BrandCheck; text: string } | null>(null);

  const tooLong = text.length > CHECK_MAX_CHARS;
  const run = async (): Promise<void> => {
    if (busy || text.trim() === '' || tooLong) return;
    setBusy(true);
    setError(null);
    const sent = text;
    try {
      const check = await checkBrandText(brand.id, { content: sent, ...(channel ? { channel } : {}) });
      setResult({ check, text: sent });
    } catch (e) {
      setResult(null);
      setError((e as { status?: number }).status === 404 ? t('checkGone') : ((e instanceof Error && e.message) || t('checkFailed')));
    } finally {
      setBusy(false);
    }
  };
  // An edit makes the answer about a different text, so it is taken down, not left to mislead.
  const edit = (v: string): void => { setText(v); setResult(null); };

  const issueLine = (i: BrandCheckIssue): string => {
    if (i.rule === 'banned' || i.rule === 'banned-inherited' || i.rule === 'avoid' || i.rule === 'channel-avoid') return t(`checkIssue_${i.rule}`, { phrase: i.phrase ?? '' });
    if (i.rule === 'casual') return t('checkIssue_casual', { words: (i.words ?? []).join(', ') });
    if (i.rule === 'length') return t('checkIssue_length', { count: i.spans?.[0] ? i.spans[0].end - i.spans[0].start : 0 });
    return i.description; // an answer from an older server: its own words
  };

  const report = result?.check.report;
  const checked = result?.check.checked;
  return (
    <Modal label={t('checkTitle', { name: brand.name })} onClose={onClose} showClose error={error} errorAnnounce={error ?? undefined}>
      <h2 className="u-mt-0">{t('checkTitle', { name: brand.name })}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('checkLede')}</p>
      <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <TextareaField label={t('checkText')} rows={6} value={text} disabled={busy} error={tooLong ? t('checkTooLong', { max: CHECK_MAX_CHARS }) : undefined} onChange={(e) => edit(e.target.value)} />
        <SelectField label={t('checkChannel')} help={t('checkChannelHelp')} value={channel} disabled={busy} onChange={(e) => { setChannel(e.target.value as BrandChannel | ''); setResult(null); }}>
          <option value="">{t('checkChannelAny')}</option>
          {BRAND_CHANNELS.map((c) => <option key={c} value={c}>{t(`channel_${c}`)}</option>)}
        </SelectField>
        <div className="action-bar u-justify-end">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:close')}</Button>
          <Button type="submit" variant="primary" disabled={busy || text.trim() === '' || tooLong} aria-busy={busy}>{busy ? t('checkRunning') : t('checkRun')}</Button>
        </div>
      </form>

      {report && checked && result ? (
        <section className="u-grid u-gap-2 u-mt-3" aria-label={t('checkResult')} data-testid="brand-check-result">
          <div className="list-row-name-line">
            <span className={`chip ${report.passesThreshold ? 'chip--success' : 'chip--danger'}`} data-testid="brand-check-verdict">{report.passesThreshold ? t('checkPass') : t('checkFail')}</span>
            <span className="chip chip--muted" data-testid="brand-check-score">{t('checkScore', { score: report.deterministicScore })}</span>
          </div>
          {report.hasBannedPhrase ? <p className="u-fs-13 u-m-0">{t('checkBannedCaps')}</p> : null}
          {checked.channel && !checked.channelRule ? <Notice variant="info">{t('checkNoChannelRule', { channel: t(`channel_${checked.channel}`) })}</Notice> : null}
          {checked.inheritedBanned > 0 ? <p className="muted u-fs-13 u-m-0" data-testid="brand-check-inherited">{t('checkInherited', { count: checked.inheritedBanned })}</p> : null}

          {report.issues.length === 0 ? (
            <p className="u-m-0" data-testid="brand-check-clean">{t('checkClean')}</p>
          ) : (
            <>
              <p className="u-label-sm u-m-0">{t('checkMarked')}</p>
              <p className="surface-card u-p-3 u-m-0 u-prewrap u-break-anywhere" data-testid="brand-check-text">
                {markSegments(result.text, report.issues).map((s, i) => (
                  s.severity ? <mark key={i} data-severity={s.severity}>{s.text}</mark> : <span key={i}>{s.text}</span>
                ))}
              </p>
              <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-2" data-testid="brand-check-issues">
                {report.issues.map((i, n) => (
                  <li key={n} className="u-flex u-flex-col u-gap-1">
                    <span className="list-row-name-line">
                      {i.rule ? <span className={`chip ${RULE_CHIP[i.rule]}`}>{t(`checkRule_${i.rule}`)}</span> : null}
                      <span>{issueLine(i)}</span>
                    </span>
                    {i.alternatives && i.alternatives.length > 0 ? <span className="muted u-fs-13">{t('checkAlternatives', { phrases: i.alternatives.map((a) => `“${a}”`).join(', ') })}</span> : null}
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="muted u-fs-12 u-m-0">{t('checkScope')}</p>
        </section>
      ) : null}
    </Modal>
  );
}

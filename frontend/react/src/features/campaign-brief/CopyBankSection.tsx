/**
 * The brief's copy bank (ADR 1270 P2) — inside the Intel view of a brief.
 *
 * Lists the lines this brief's copy bank wrote first, as the board does: a filter
 * per format with its count, each line's hook-bank status, and why a rejected line
 * was rejected. "Write more" opens the form (open from the start when there is
 * nothing to list). The form starts a run with chosen counts through the same start the Brief
 * Strategist's chat tool uses (counts, kernel and duplicate checks live there);
 * and shows what the last run did not fill and why. It curates nothing itself:
 * promoting a line stays in the hook bank list (the human gate).
 *
 * @see docs/adr/1270-campaign-copy-bank.md
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { TextField } from '../../ui/Field.js';
import { toast } from '../../ui/toast.js';
import { SparklesIcon } from '../../ui/icons/index.js';
import {
  getCopyBank, startCopyBank, COPY_BANK_FORMATS,
  type CopyBankState, type CopyBankCounts, type CopyBankFormat, type HookStatus,
} from './campaignBriefClient.js';

/** A run still doing its work: the panel re-reads until it settles. */
const ACTIVE = new Set(['pending', 'running']);
const POLL_MS = 4000;
/** About ten minutes of polling, then the panel stops and waits for a reload. */
const MAX_POLLS = 150;
const DROP_REASONS = ['duplicate', 'tooLong', 'empty', 'refused'] as const;
const COUNT_FIELDS: ReadonlyArray<{ key: keyof CopyBankCounts; format: CopyBankFormat }> = [
  { key: 'headlines', format: 'headline' },
  { key: 'subheads', format: 'subhead' },
  { key: 'ctas', format: 'cta' },
];

const statusChip = (s: HookStatus): string =>
  s === 'tested' ? 'chip--success' : s === 'rejected' ? 'chip--danger' : s === 'retired' ? 'chip--muted' : 'chip--accent';
const runChip = (s: string): string =>
  s === 'completed' ? 'chip--success' : s === 'failed' || s === 'cancelled' ? 'chip--danger' : 'chip--accent';

export function CopyBankSection({ briefId, onError, onLinesChanged }: {
  briefId: string;
  onError: (message: string) => void;
  /** The hook bank and the angle matrix re-read when new lines land. */
  onLinesChanged: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  const [state, setState] = useState<CopyBankState | null>(null);
  const [counts, setCounts] = useState<Record<keyof CopyBankCounts, string>>({ headlines: '10', subheads: '5', ctas: '5' });
  const [starting, setStarting] = useState(false);
  /** The board leads with the lines: "Write more" opens the form. It starts open
   *  when there is nothing to list yet, and stays open once opened. */
  const [formOpen, setFormOpen] = useState<boolean | null>(null);
  const [filter, setFilter] = useState<CopyBankFormat | 'all'>('all');

  // Latest-wins, as in the other Intel sections: a slow earlier read must not land last.
  const seqRef = useRef(0);
  const lineCountRef = useRef<number | null>(null);
  const refresh = useCallback(async (): Promise<CopyBankState | null> => {
    const seq = ++seqRef.current;
    try {
      const next = await getCopyBank(briefId);
      if (seq !== seqRef.current) return null;
      setState(next);
      if (lineCountRef.current !== null && next.lines.length !== lineCountRef.current) onLinesChanged();
      lineCountRef.current = next.lines.length;
      return next;
    } catch (e) {
      if (seq === seqRef.current) onError(e instanceof Error ? e.message : t('actionFailed'));
      return null;
    }
  }, [briefId, onError, onLinesChanged, t]);
  useEffect(() => { void refresh(); }, [refresh]);

  // Poll while the last run is still working, bounded.
  const running = !!state?.lastRun && ACTIVE.has(state.lastRun.status);
  const pollsRef = useRef(0);
  useEffect(() => {
    if (!running) { pollsRef.current = 0; return undefined; }
    if (pollsRef.current >= MAX_POLLS) return undefined;
    const timer = setTimeout(() => { pollsRef.current += 1; void refresh(); }, POLL_MS);
    return () => clearTimeout(timer);
  }, [running, state, refresh]);

  const max = state?.maxPerFormat ?? 50;
  const parsed = COUNT_FIELDS.map(({ key }) => {
    const raw = counts[key].trim();
    const n = raw === '' ? 0 : Number(raw);
    return { key, n, ok: Number.isInteger(n) && n >= 0 && n <= max };
  });
  const countsValid = parsed.every((p) => p.ok);
  const anyAsked = parsed.some((p) => p.ok && p.n > 0);
  const kernelReady = !!state?.kernel.approved && !state.kernel.stale;
  const canStart = kernelReady && countsValid && anyAsked && !starting && !running;

  const start = async (): Promise<void> => {
    if (!canStart) return;
    setStarting(true);
    try {
      const n = (key: keyof CopyBankCounts): number => parsed.find((p) => p.key === key)?.n ?? 0;
      const body: CopyBankCounts = { headlines: n('headlines'), subheads: n('subheads'), ctas: n('ctas') };
      const out = await startCopyBank(briefId, body);
      toast.success(out.reused ? t('copyBankReused') : t('copyBankStarted'));
      await refresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : t('actionFailed'));
    } finally {
      setStarting(false);
    }
  };

  const last = state?.lastRun ?? null;
  const showForm = formOpen ?? (state !== null && (state.lines.length === 0 || running));
  const present = state ? COPY_BANK_FORMATS.filter((f) => state.lines.some((l) => l.format === f)) : [];
  const shown = filter === 'all' || !present.includes(filter) ? present : [filter];
  return (
    <section className="surface-card u-mb-4" aria-labelledby="copy-bank-title">
      <div className="u-flex u-flex-wrap u-items-start u-justify-between u-gap-2">
        <div>
          <h3 id="copy-bank-title" className="u-m-0 u-mb-2">{t('copyBankTitle')}</h3>
          <p className="u-label-sm u-mt-0">{t('copyBankHint')}</p>
        </div>
        {state !== null && !showForm ? (
          <Button variant="secondary" aria-expanded={false} aria-controls="copy-bank-write" onClick={() => setFormOpen(true)}>
            <SparklesIcon size={14} /> {t('copyBankWriteMore')}
          </Button>
        ) : null}
      </div>

      {state === null ? (
        <StateCard icon={<SparklesIcon size={20} />} title={t('intelLoading')} loading />
      ) : state.lines.length === 0 ? (
        <StateCard icon={<SparklesIcon size={22} />} title={t('copyBankNoLinesTitle')} body={t('copyBankNoLinesBody')} />
      ) : (
        <>
          <div className="u-flex u-flex-wrap u-gap-2 u-mb-2" role="group" aria-label={t('copyBankFilterLabel')}>
            <Button variant="primary" className="chip" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              {t('copyBankFilterAll', { n: state.lines.length })}
            </Button>
            {present.map((f) => (
              <Button key={f} variant="primary" className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {t('copyBankFilterFormat', { label: t(`copyBankFormat_${f}`), n: state.lines.filter((l) => l.format === f).length })}
              </Button>
            ))}
          </div>
          {shown.map((format) => {
            const rows = state.lines.filter((l) => l.format === format);
            return (
              <div key={format} className="u-mb-2">
                <h4 className="u-m-0 u-mb-1">{t(`copyBankFormat_${format}`)} <span className="muted u-fs-13">({rows.length})</span></h4>
                <ul className="u-list-none u-m-0 u-p-0">
                  {rows.map((l) => (
                    <li key={l.id} className="list-row">
                      <span className="u-flex-1">
                        {l.text}
                        {l.status === 'rejected' && l.verdict ? (
                          <span className="u-block u-label-sm">
                            {t('copyBankRejectedBecause', { reason: t(`copyBankReason_${l.verdict.reasonCode}`, { defaultValue: t('copyBankReason_other') }) })}
                            {l.verdict.note ? ` ${l.verdict.note}` : ''}
                          </span>
                        ) : null}
                      </span>
                      <span className={`chip ${statusChip(l.status)}`}>{t(`hookStatus_${l.status}`)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </>
      )}

      {showForm ? <div id="copy-bank-write" className="u-mt-3">
      {state && !state.kernel.approved ? <Notice variant="info">{t('copyBankKernelMissing')}</Notice> : null}
      {state?.kernel.approved && state.kernel.stale ? <Notice variant="warning" announce={t('copyBankKernelStale')}>{t('copyBankKernelStale')}</Notice> : null}

      <form className="u-flex u-flex-wrap u-items-end u-gap-3 u-mb-3" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        {COUNT_FIELDS.map(({ key, format }) => {
          const p = parsed.find((x) => x.key === key);
          return (
            <TextField
              key={key}
              label={t(`copyBankFormat_${format}`)}
              help={t('copyBankCountHelp', { max })}
              error={p && !p.ok ? t('copyBankCountInvalid', { max }) : undefined}
              type="number"
              inputMode="numeric"
              min={0}
              max={max}
              step={1}
              value={counts[key]}
              onChange={(e) => setCounts((c) => ({ ...c, [key]: e.target.value }))}
            />
          );
        })}
        <Button type="submit" disabled={!canStart}>
          <SparklesIcon size={14} /> {running ? t('copyBankWriting') : t('copyBankStart')}
        </Button>
      </form>
      {countsValid && !anyAsked ? <p className="u-label-sm u-mt-0">{t('copyBankNeedOne')}</p> : null}
      </div> : null}

      {last ? (
        <div className="u-mb-3" aria-live="polite">
          <div className="u-flex u-items-center u-gap-2">
            <strong>{t('copyBankLastRun')}</strong>
            <span className={`chip ${runChip(last.status)}`}>{t(`copyBankRun_${ACTIVE.has(last.status) ? 'running' : last.status === 'completed' ? 'completed' : last.status === 'failed' ? 'failed' : 'other'}`)}</span>
            <Link className="inline-link u-fs-13" to={`/runs/${encodeURIComponent(last.runId)}`}>{t('copyBankOpenRun')}</Link>
          </div>
          {last.error ? <p className="u-mt-1 u-mb-0">{last.error.message}</p> : null}
          {last.complete === true ? <p className="u-mt-1 u-mb-0">{t('copyBankComplete')}</p> : null}
          {last.shortfall && last.shortfall.length > 0 ? (
            <ul className="u-mt-1 u-mb-0">
              {last.shortfall.map((s) => {
                const reasons = DROP_REASONS.filter((r) => (s.dropped[r] ?? 0) > 0).map((r) => t(`copyBankDrop_${r}`, { count: s.dropped[r] }));
                return (
                  <li key={s.format}>
                    {t('copyBankShortfall', { format: t(`copyBankFormat_${s.format}`, { defaultValue: s.format }), got: s.got, requested: s.requested })}
                    {reasons.length > 0 ? ` ${t('copyBankDropped', { list: reasons.join(', ') })}` : ''}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

    </section>
  );
}

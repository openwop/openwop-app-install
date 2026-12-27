/**
 * Campaign Studio INT-05 (part) — compare several budget splits side by side.
 *
 * The planner has answered "move a share of one platform's budget to another"
 * since ADR 0357, but only through the API. This panel sits under a goal plan,
 * lets the user add up to four shifts, and lists each beside the plan: what
 * moves, the conversions expected, and the change.
 *
 * - The numbers are the server's. The page only works out the amount moved, the
 *   same way the server does, to describe the shift.
 * - A shift the server could not work out, or that was worked out against a
 *   different plan (the history changed since), is said so; it is never a row
 *   that reads as "no change".
 * - ADR 1305 P3: each shift is worked out on the plan's own model, so it shows the
 *   same range the plan does, any platform limit it crosses (said, never clamped)
 *   and the platforms it spends past their recorded history.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { TableScroll } from '../../ui/DataTable.js';
import { planBudgetScenario, type BudgetGoalInput, type BudgetPlanDto, type BudgetScenarioResult } from './campaignIntelClient.js';

export const MAX_SCENARIOS = 4;

export interface WhatIfRow {
  id: number; from: string; to: string; percent: number; movedMinor: number; expectedConversions: number; delta: number;
  range?: { low: number; high: number };
  limits: NonNullable<BudgetScenarioResult['limits']>;
  beyondHistory: string[];
}

/** The amount a shift moves, as the server computes it. */
export function movedMinor(plan: BudgetPlanDto, from: string, percent: number): number {
  const src = plan.platforms.find((p) => p.platform === from);
  return src ? Math.round(src.allocationMinor * (percent / 100)) : 0;
}

export function WhatIfPanel({ orgId, plan, goal, money }: {
  orgId: string; plan: BudgetPlanDto; goal: BudgetGoalInput; money: (minor: number) => string;
}): JSX.Element | null {
  const { t } = useTranslation('campaign-intel');
  const names = plan.platforms.map((p) => p.platform);
  const [from, setFrom] = useState(names[0] ?? '');
  const [to, setTo] = useState(names[1] ?? '');
  const [percent, setPercent] = useState('20');
  const [rows, setRows] = useState<WhatIfRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const nextId = useRef(1);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // A shift needs two platforms to move between.
  if (names.length < 2) return null;

  const pct = Number(percent);
  const validPct = Number.isFinite(pct) && pct >= 1 && pct <= 100;
  const full = rows.length >= MAX_SCENARIOS;
  const duplicate = rows.some((r) => r.from === from && r.to === to && r.percent === pct);

  const add = async (): Promise<void> => {
    if (!validPct) { setProblem(t('whatIfPercentInvalid')); return; }
    if (from === to) { setProblem(t('whatIfSamePlatform')); return; }
    if (duplicate) { setProblem(t('whatIfDuplicate')); return; }
    setBusy(true); setProblem(null);
    try {
      const r = await planBudgetScenario(orgId, goal, { from, to, pct: pct / 100 });
      if (!alive.current) return;
      if (!r.scenario) { setProblem(t('whatIfNotWorkedOut')); return; }
      // The shift is measured against the plan the SERVER just made. If that is
      // not the plan on screen, the comparison would mix two plans.
      if (r.plan.expectedConversions !== plan.expectedConversions) { setProblem(t('whatIfPlanChanged')); return; }
      const sc = r.scenario;
      const row: WhatIfRow = {
        id: nextId.current++, from, to, percent: pct, movedMinor: movedMinor(plan, from, pct), expectedConversions: sc.expectedConversions, delta: sc.delta,
        ...(sc.range ? { range: sc.range } : {}), limits: sc.limits ?? [], beyondHistory: sc.beyondHistory ?? [],
      };
      setRows((prev) => [...prev, row]);
    } catch { if (alive.current) setProblem(t('whatIfFailed')); }
    finally { if (alive.current) setBusy(false); }
  };

  const best = rows.reduce<WhatIfRow | null>((b, r) => (r.delta > 0 && (!b || r.delta > b.delta) ? r : b), null);

  return (
    <div className="u-mt-3" data-testid="what-if">
      <h3 className="u-fs-13 u-mt-2 u-mb-1">{t('whatIfTitle')}</h3>
      <p className="muted u-fs-13 u-m-0">{t('whatIfIntro')}</p>
      <form noValidate className="u-flex u-gap-2 u-wrap u-items-end u-mt-2" onSubmit={(e) => { e.preventDefault(); if (!busy && !full) void add(); }}>
        <TextField label={t('whatIfPercent')} type="number" min="1" max="100" value={percent} onChange={(e) => setPercent(e.target.value)} />
        <SelectField label={t('whatIfFrom')} value={from} onChange={(e) => setFrom(e.target.value)}>
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
        </SelectField>
        <SelectField label={t('whatIfTo')} value={to} onChange={(e) => setTo(e.target.value)}>
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
        </SelectField>
        <Button variant="secondary" type="submit" disabled={busy || full}>{busy ? t('common:loading') : t('whatIfAdd')}</Button>
      </form>
      {full ? <p className="muted u-fs-13 u-m-0">{t('whatIfFull', { count: MAX_SCENARIOS })}</p> : null}
      {problem ? <Notice variant="error" announce={problem}>{problem}</Notice> : null}
      {rows.length > 0 ? (
        <TableScroll className="table--stack" label={t('whatIfTitle')}>
          <table className="u-w-full">
            <thead><tr className="muted u-fs-13">
              <th scope="col" className="u-text-left u-py-2">{t('whatIfColSplit')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('whatIfColExpected')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('whatIfColChange')}</th>
              <th scope="col" className="u-py-2"><span className="sr-only">{t('whatIfColActions')}</span></th>
            </tr></thead>
            <tbody>
              <tr className="u-fs-13" data-testid="what-if-plan">
                <th scope="row" className="u-text-left u-py-2 u-fw-600">{t('whatIfPlanRow')}</th>
                <td className="u-text-right u-py-2">
                  {t('whatIfAbout', { value: formatNumber(plan.expectedConversions) })}
                  {plan.expectedRange ? <div className="muted">{t('whatIfRange', { low: formatNumber(plan.expectedRange.low), high: formatNumber(plan.expectedRange.high) })}</div> : null}
                </td>
                <td className="u-text-right u-py-2">{t('whatIfNoChange')}</td>
                <td />
              </tr>
              {rows.map((r) => (
                <tr key={r.id} className="u-fs-13" data-testid="what-if-row">
                  <th scope="row" className="u-text-left u-py-2 u-fw-400">
                    {t('whatIfShift', { percent: formatNumber(r.percent), from: r.from, to: r.to, amount: money(r.movedMinor) })}
                    {best && best.id === r.id ? <> <span className="chip chip--success">{t('whatIfBest')}</span></> : null}
                    {r.limits.map((l) => (
                      <div key={`${l.platform}:${l.bound}`} className="u-fs-13" data-testid="what-if-limit">
                        <span className="chip chip--warning">{t(`whatIfLimit_${l.bound}`, { platform: l.platform, limit: money(l.limitMinor), amount: money(l.allocationMinor) })}</span>
                      </div>
                    ))}
                    {r.beyondHistory.length > 0 ? <div className="muted u-fs-13" data-testid="what-if-beyond">{t('whatIfBeyond', { platforms: r.beyondHistory.join(', ') })}</div> : null}
                  </th>
                  <td className="u-text-right u-py-2">
                    {t('whatIfAbout', { value: formatNumber(r.expectedConversions) })}
                    {r.range ? <div className="muted" data-testid="what-if-range">{t('whatIfRange', { low: formatNumber(r.range.low), high: formatNumber(r.range.high) })}</div> : null}
                  </td>
                  <td className="u-text-right u-py-2">{r.delta > 0 ? t('whatIfMore', { count: r.delta, value: formatNumber(r.delta) }) : r.delta < 0 ? t('whatIfFewer', { count: -r.delta, value: formatNumber(-r.delta) }) : t('whatIfNoChange')}</td>
                  <td className="u-text-right u-py-2"><Button variant="quiet" size="sm" onClick={() => setRows((prev) => prev.filter((x) => x.id !== r.id))} aria-label={t('whatIfRemoveLabel', { percent: formatNumber(r.percent), from: r.from, to: r.to })}>{t('whatIfRemove')}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      ) : null}
      {rows.length > 0 ? <p className="muted u-fs-13 u-m-0">{t('whatIfLimit')}</p> : null}
    </div>
  );
}

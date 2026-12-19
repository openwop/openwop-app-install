/**
 * What counts as a conversion for a page test (ADR 0236 / ADR 0949, correction
 * 2026-12-15): the ONE reading both result surfaces share, the page editor's results
 * and the experimentation engine's observations.
 *
 * A visitor enters the test on the page and converts somewhere else: on a form's
 * submit, at checkout, or on a payment that lands later. Those conversions are
 * recorded by the server with the visitor's key and know nothing of any test, so they
 * are joined here by that key. Before this, only a conversion stamped by the page
 * itself counted and nothing sent one, so no page test could find a winner.
 *
 * The rules:
 *  - The visitor is in the arm of their FIRST server-derived exposure (ANL-18).
 *  - A conversion counts when it is for the test's goal, and not before that exposure.
 *    One joined by key must also fall within `CONVERSION_WINDOW_DAYS` of it: the key
 *    outlives a test, and without an end its results would never settle.
 *  - A visitor converts at most once.
 *  - A conversion whose stamp for THIS test was refused at ingest never counts.
 */
import { eventNameKey } from '../../host/eventNameKey.js';
import type { AnalyticsEvent } from '../analytics/analyticsService.js';
import type { Experiment } from '../../host/experiments/types.js';

export const CONVERSION_WINDOW_DAYS = 30;
/** The goal every test starts with: any conversion (a form submission, a paid order,
 *  or one a site's own beacon sends). */
const ANY_CONVERSION = 'conversion';
/** A click on a page's main button. Not a conversion anywhere else (it would inflate
 *  campaign results), so it counts only for a test that names it as its goal. */
const CTA_CLICK = 'cta.clicked';

/** The goal a test was set up with, or undefined for one that predates goals. */
export function goalOf(e: Pick<Experiment, 'plan' | 'optimize'> | null | undefined): string | undefined {
  return e?.optimize?.rewardMetric.name ?? e?.plan?.primaryMetric.name;
}

/** Is this event the goal? `stamped` = the page stamped it for this very test. */
function isGoal(e: AnalyticsEvent, goal: string | undefined, stamped: boolean): boolean {
  const want = eventNameKey(goal) || ANY_CONVERSION;
  const name = eventNameKey(e.name);
  if (want === CTA_CLICK) return stamped && name === CTA_CLICK;
  if (e.type !== 'conversion') return false;
  // An unnamed conversion says only that the visitor converted, so it serves any goal.
  return want === ANY_CONVERSION || !name || name === want;
}

export interface ExperimentTally {
  /** One entry per visitor (`sessionKey`) in the test. */
  visitors: Map<string, { arm: string; firstExposureAt: string; converted: boolean }>;
  /** Stamps not counted: client-claimed rows from before ADR 0651 D3, and refused ones. */
  unattributed: { legacy: number; dropped: number };
}

/** Pure: `events` is what `listEventsForExperiment` returns for `experimentId`. */
export function tallyExperiment(events: readonly AnalyticsEvent[], experimentId: string, goal: string | undefined): ExperimentTally {
  const visitors: ExperimentTally['visitors'] = new Map();
  const unattributed = { legacy: 0, dropped: 0 };
  const isStamped = (e: AnalyticsEvent): boolean => e.experiment?.id === experimentId && e.experiment.derived === true;
  for (const e of events) {
    if (e.experimentDropped?.id === experimentId && !e.experiment) { unattributed.dropped += 1; continue; }
    if (!e.sessionKey || e.experiment?.id !== experimentId) continue;
    if (e.experiment.derived !== true) { unattributed.legacy += 1; continue; }
    const seen = visitors.get(e.sessionKey);
    if (!seen || e.ts < seen.firstExposureAt) visitors.set(e.sessionKey, { arm: e.experiment.variant, firstExposureAt: e.ts, converted: false });
  }
  for (const e of events) {
    const v = e.sessionKey ? visitors.get(e.sessionKey) : undefined;
    if (!v || v.converted || e.ts < v.firstExposureAt) continue;
    if (e.experimentDropped?.id === experimentId || (e.experiment?.id === experimentId && e.experiment.derived !== true)) continue;
    const stamped = isStamped(e);
    if (!stamped && Date.parse(e.ts) - Date.parse(v.firstExposureAt) > CONVERSION_WINDOW_DAYS * 86_400_000) continue;
    if (isGoal(e, goal, stamped)) v.converted = true;
  }
  return { visitors, unattributed };
}

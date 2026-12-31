/**
 * ADR 0018 CWV fold-in — the shared Core Web Vitals MEASUREMENT core (no
 * `web-vitals` dep; native PerformanceObserver). Extracted so BOTH consumers use
 * ONE observer: the SPA telemetry sink (`platform/telemetry.ts`) and the public
 * analytics beacon reporter (`features/site/webVitalsBeacon.ts`). Calls `onSettle`
 * ONCE with the collected samples when the page first goes hidden/unloaded (when
 * the vitals have settled). Safe no-op where the APIs are unavailable.
 *
 * Measures LCP, CLS, TTFB, FCP and INP (ADR 1370 D4). INP is the page's slowest
 * interaction, ignoring one in every fifty, as the metric defines. A page nobody
 * interacted with has none, and sends none.
 *
 * Only what was measured is sent (ADR 1377 item 7). Safari has no `layout-shift` entries, so
 * a visit there has no CLS: a 0 would call every page still. A tab opened in the background
 * is not measured at all: its times say when somebody looked, not how fast the page was.
 */

export type VitalMetric = 'LCP' | 'CLS' | 'TTFB' | 'FCP' | 'INP';
export interface VitalSample { metric: VitalMetric; value: number }

interface InteractionTiming { interactionId?: number; duration: number }

/** The slowest interactions seen, and INP from them. One interaction is several events
 *  (down, up, click) with one id: its time is its slowest event's. */
export function interactionMeter(): { add: (entries: readonly InteractionTiming[]) => void; inp: (total?: number) => number | null } {
  const slowest = new Map<number, number>();
  /** Every interaction seen, so one in fifty can be left out on a long visit. */
  const seen = new Set<number>();
  return {
    add: (entries) => {
      for (const e of entries) {
        if (!e.interactionId) continue;
        seen.add(e.interactionId);
        slowest.set(e.interactionId, Math.max(e.duration, slowest.get(e.interactionId) ?? 0));
      }
      // Ten are enough for 500 interactions; a page must not keep every click.
      if (slowest.size > 10) for (const [id] of [...slowest].sort((a, b) => b[1] - a[1]).slice(10)) slowest.delete(id);
    },
    inp: (total) => {
      const times = [...slowest.values()].sort((a, b) => b - a);
      return times[Math.min(times.length - 1, Math.floor(Math.max(total ?? 0, seen.size) / 50))] ?? null;
    },
  };
}

interface ShiftTiming { startTime: number; value: number; hadRecentInput: boolean }

/** CLS as the metric defines it: the largest burst of movement, not the sum over a whole
 *  visit. A burst ends after a second of stillness, or after five seconds. Movement right
 *  after a tap was asked for, so it is left out. */
export function shiftMeter(): { add: (entries: readonly ShiftTiming[]) => void; cls: () => number } {
  let largest = 0;
  let burst = 0;
  let first = 0;
  let last = -Infinity;
  return {
    add: (entries) => {
      for (const e of entries) {
        if (e.hadRecentInput) continue;
        if (e.startTime - last < 1000 && e.startTime - first < 5000) burst += e.value;
        else { burst = e.value; first = e.startTime; }
        last = e.startTime;
        largest = Math.max(largest, burst);
      }
    },
    cls: () => largest,
  };
}

/** The browser reports this kind of entry. `observe` on an unknown one says nothing at all. */
const canMeasure = (type: string): boolean => PerformanceObserver.supportedEntryTypes?.includes(type) ?? false;

/** The page was in the background at any time before this ran. */
function hiddenAtLoad(): boolean {
  if (document.visibilityState === 'hidden') return true;
  try { return performance.getEntriesByType('visibility-state').some((e) => e.name === 'hidden'); } catch { return false; }
}

export function measureWebVitals(onSettle: (samples: VitalSample[]) => void): void {
  if (typeof window === 'undefined' || typeof PerformanceObserver === 'undefined' || hiddenAtLoad()) return;

  let ttfb = 0;
  let lcp = 0;
  const shifts = shiftMeter();
  let fcp = 0;

  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav) ttfb = nav.responseStart;
  } catch { /* ignore */ }

  const observe = (type: string, cb: (entries: PerformanceEntryList) => void, extra?: object): void => {
    try {
      const po = new PerformanceObserver((list) => cb(list.getEntries()));
      po.observe({ type, buffered: true, ...extra } as PerformanceObserverInit); // buffered: pre-attach entries
    } catch { /* entry type unsupported in this browser */ }
  };

  observe('largest-contentful-paint', (entries) => {
    const last = entries[entries.length - 1];
    if (last) lcp = last.startTime;
  });
  observe('layout-shift', (entries) => {
    shifts.add(entries as unknown as ShiftTiming[]);
  });
  observe('paint', (entries) => {
    for (const p of entries) if (p.name === 'first-contentful-paint') fcp = p.startTime;
  });

  const interactions = interactionMeter();
  const onInteraction = (entries: PerformanceEntryList): void => interactions.add(entries as unknown as InteractionTiming[]);
  observe('event', onInteraction, { durationThreshold: 40 });
  // The first one is reported however fast it was, so a quick page still has an INP.
  observe('first-input', onInteraction);

  const flush = (): void => {
    const out: VitalSample[] = [];
    if (ttfb > 0) out.push({ metric: 'TTFB', value: ttfb });
    if (fcp > 0) out.push({ metric: 'FCP', value: fcp });
    if (lcp > 0) out.push({ metric: 'LCP', value: lcp });
    if (canMeasure('layout-shift')) out.push({ metric: 'CLS', value: shifts.cls() }); // then a 0 is a real, good measurement
    const inp = interactions.inp((performance as { interactionCount?: number }).interactionCount);
    if (inp !== null) out.push({ metric: 'INP', value: inp });
    if (out.length > 0) onSettle(out);
  };
  let flushed = false;
  const flushOnce = (): void => { if (!flushed) { flushed = true; flush(); } };
  window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnce(); });
  window.addEventListener('pagehide', flushOnce, { once: true });
}

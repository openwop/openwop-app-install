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

export function measureWebVitals(onSettle: (samples: VitalSample[]) => void): void {
  if (typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') return;

  let ttfb = 0;
  let lcp = 0;
  let cls = 0;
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
    for (const e of entries as unknown as Array<{ value: number; hadRecentInput: boolean }>) {
      if (!e.hadRecentInput) cls += e.value;
    }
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
    out.push({ metric: 'CLS', value: cls }); // CLS of 0 is a real, good measurement
    const inp = interactions.inp((performance as { interactionCount?: number }).interactionCount);
    if (inp !== null) out.push({ metric: 'INP', value: inp });
    onSettle(out);
  };
  let flushed = false;
  const flushOnce = (): void => { if (!flushed) { flushed = true; flush(); } };
  window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnce(); });
  window.addEventListener('pagehide', flushOnce, { once: true });
}

/**
 * ADR 1254 §3.4 — "how long can this journey take?": the longest total wait
 * along any path, read statically from the wait nodes, shown first in the
 * builder's status edge (journey mode only; loaded lazily through `JourneySlots`). An `until` wait cannot be summed, so a
 * path with one says "and a fixed date". Renders nothing without waits.
 */
import { useTranslation } from 'react-i18next';
import { useCanvasStore } from '../store/canvasStore.js';
import { formatNumber } from '../../i18n/format.js';
import { longestWait } from './journeyWaits.js';

/** "3 days", "36 hours", "45 minutes" in the active locale. */
export function formatWaitLength(seconds: number): string {
  const unit = (value: number, u: 'day' | 'hour' | 'minute'): string =>
    formatNumber(value, { style: 'unit', unit: u, unitDisplay: 'long', maximumFractionDigits: 1 });
  if (seconds >= 86_400) return unit(seconds / 86_400, 'day');
  if (seconds >= 3600) return unit(seconds / 3600, 'hour');
  return unit(Math.max(1, Math.round(seconds / 60)), 'minute');
}

export default function JourneyDurationFooter(): JSX.Element | null {
  const { t } = useTranslation('builder');
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const w = longestWait(nodes, edges);
  if (!w) return null;
  const text = w.seconds > 0
    ? (w.until ? t('journeyDurationUntil', { length: formatWaitLength(w.seconds) }) : t('journeyDuration', { length: formatWaitLength(w.seconds) }))
    : t('journeyDurationOnlyUntil');
  return <span>{text}</span>;
}

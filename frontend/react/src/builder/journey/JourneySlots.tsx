/**
 * ADR 1254 §3.4 — the ONLY doors from the builder into journey mode.
 *
 * Each slot asks `useJourneyMode()` first and renders nothing when it is off,
 * so with the `campaign-journeys` toggle off (or on a workflow that is not a
 * journey) the lazy modules below are never imported: no chunk loads, nothing
 * renders, nothing fetches. The journey components live in their own async
 * chunk, never in the entry chunk or the builder chunk.
 */
import { lazy, Suspense } from 'react';
import { useJourneyMode } from './useJourneyMode.js';
import type { WorkflowPopulation } from '../../workflows/fleetInsightsClient.js';

const JourneyEntryPanel = lazy(() => import('./JourneyEntryPanel.js'));
const JourneyDurationFooter = lazy(() => import('./JourneyDurationFooter.js'));
const JourneyVersionStrip = lazy(() => import('./JourneyVersionStrip.js'));

/** The workflow inspector's Entry section. */
export function JourneyEntrySlot(): JSX.Element | null {
  const on = useJourneyMode();
  if (!on) return null;
  return <Suspense fallback={null}><JourneyEntryPanel /></Suspense>;
}

/** The canvas footer line: the longest path's total wait. */
export function JourneyDurationSlot(): JSX.Element | null {
  const on = useJourneyMode();
  if (!on) return null;
  return <Suspense fallback={null}><JourneyDurationFooter /></Suspense>;
}

/** ADR 1254 P1 — the version strip under the toolbar (needs a population read). */
export function JourneyVersionSlot({ population, onOpenHistory }: { population: WorkflowPopulation | null; onOpenHistory(): void }): JSX.Element | null {
  const on = useJourneyMode();
  if (!on || !population) return null;
  return <Suspense fallback={null}><JourneyVersionStrip population={population} onOpenHistory={onOpenHistory} /></Suspense>;
}

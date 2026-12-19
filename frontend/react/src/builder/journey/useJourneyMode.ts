/**
 * ADR 1254 §3.4 — journey mode is ON iff the canvas holds a journey
 * (`isJourneyDefinition`) AND the `campaign-journeys` feature resolves enabled
 * (not loading, not locked behind a plan) for this user. With the toggle off
 * the mode never turns on, so none of the lazy journey modules is ever imported
 * and nothing journey-specific renders or fetches.
 */
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useCanvasStore } from '../store/canvasStore.js';
import { isJourneyDefinition } from './isJourneyDefinition.js';

export const JOURNEY_FEATURE_ID = 'campaign-journeys';

export function useJourneyMode(): boolean {
  const journey = useCanvasStore((s) => isJourneyDefinition(s.nodes));
  const access = useFeatureAccess(JOURNEY_FEATURE_ID);
  return journey && access.enabled && !access.locked && !access.loading;
}

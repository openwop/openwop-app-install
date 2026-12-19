/**
 * ADR 1254 P1 — the "here now" overlay: the third mode of the ONE heat slice
 * (`builderStore.failureHeat` / `failureHeatMode`, ADR 0476/0482), so toggling
 * it replaces the failure or cost view and the canvas never shows two number
 * vocabularies at once. Builder-wide: any owned workflow can show it.
 *
 * - The toggle reads `GET …/workflows/:id/population` and paints the HEAD
 *   revision's in-flight counts per node. ux-13: when nothing intersects the
 *   canvas, it says so and does NOT enter the mode.
 * - While on, it re-reads every 30 s when the tab is visible, and stops when
 *   the mode goes off or the builder unmounts.
 * - Journey mode opens with it on (quietly: a journey nobody is in yet is not
 *   news) unless another heat mode is lit.
 * - `confirmJourneyPublish`: in journey mode, before a publish, one line says who
 *   stays on which version (informational; the Let finish / Stop choice is P3).
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '../ui/toast.js';
import { confirm } from '../ui/confirm.js';
import { formatNumber } from '../i18n/format.js';
import { useBuilderStore } from './store/builderStore.js';
import {
  fetchWorkflowPopulation, populationHeat, populationHeadRevision, type WorkflowPopulation,
} from '../workflows/fleetInsightsClient.js';
import { stayOnPublish } from './journey/journeyVersions.js';

export const POPULATION_POLL_MS = 30_000;

export interface PopulationOverlay {
  population: WorkflowPopulation | null;
  populationOn: boolean;
  onTogglePopulation(): Promise<void>;
  confirmJourneyPublish(): Promise<boolean>;
}

export function usePopulationOverlay(workflowId: string, journeyMode: boolean): PopulationOverlay {
  const { t } = useTranslation('builder');
  const [population, setPopulation] = useState<WorkflowPopulation | null>(null);
  const failureHeat = useBuilderStore((s) => s.failureHeat);
  const failureHeatMode = useBuilderStore((s) => s.failureHeatMode);
  const populationOn = failureHeat !== null && failureHeatMode === 'population';

  useEffect(() => { setPopulation(null); }, [workflowId]);

  /** Read and paint. `quiet`: no "nothing here" toast. `repaint` (a poll while
   *  on): an empty read clears the badges but keeps the mode. */
  const paint = useCallback(async (opts: { quiet?: boolean; repaint?: boolean } = {}): Promise<void> => {
    const p = await fetchWorkflowPopulation(workflowId);
    setPopulation(p);
    const st = useBuilderStore.getState();
    // A poll that lands after the user switched modes must not switch them back.
    if (opts.repaint && st.failureHeatMode !== 'population') return;
    const heat = populationHeat(p, populationHeadRevision(p, st.baseRevision));
    const canvasIds = new Set(st.nodes.map((n) => n.id));
    const painted = Object.keys(heat).filter((id) => canvasIds.has(id));
    if (painted.length === 0) {
      if (opts.repaint) st.setFailureHeat({}, 'population');
      else if (!opts.quiet) toast.info(t('populationNoOverlap'));
      return;
    }
    st.setFailureHeat(heat, 'population');
  }, [workflowId, t]);

  const onTogglePopulation = useCallback(async (): Promise<void> => {
    const st = useBuilderStore.getState();
    if (st.failureHeat && st.failureHeatMode === 'population') { st.setFailureHeat(null); return; }
    try {
      await paint();
    } catch {
      toast.error(t('populationLoadFailed'));
    }
  }, [paint, t]);

  useEffect(() => {
    if (!populationOn || !workflowId) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void paint({ repaint: true }).catch(() => { /* keep the last counts; the next tick retries */ });
    }, POPULATION_POLL_MS);
    return () => clearInterval(timer);
  }, [populationOn, workflowId, paint]);

  useEffect(() => {
    if (!journeyMode || !workflowId) return;
    if (useBuilderStore.getState().failureHeat !== null) return;
    void paint({ quiet: true }).catch(() => { /* fail-soft: the toggle still offers it */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per journey open, not per `paint` identity
  }, [journeyMode, workflowId]);

  const confirmJourneyPublish = useCallback(async (): Promise<boolean> => {
    if (!journeyMode) return true;
    let stay: ReturnType<typeof stayOnPublish>;
    try {
      const p = await fetchWorkflowPopulation(workflowId);
      setPopulation(p);
      stay = stayOnPublish(p, useBuilderStore.getState().baseRevision);
    } catch {
      return true; // an unread population never blocks a publish
    }
    if (!stay) return true;
    return confirm({
      title: t('journeyPublishConfirmTitle'),
      body: stay.version !== undefined
        ? t('journeyPublishStayOn', { count: stay.count, n: formatNumber(stay.count), version: stay.version })
        : t('journeyPublishStayOlder', { count: stay.count, n: formatNumber(stay.count) }),
      confirmLabel: t('journeyPublishConfirmYes'),
    });
  }, [journeyMode, workflowId, t]);

  return { population, populationOn, onTogglePopulation, confirmJourneyPublish };
}

/**
 * ADR 1254 §3.4 — the journey's Entry section in the workflow inspector
 * (journey mode only; loaded lazily through `JourneySlots`).
 *
 * - WHO ENTERS: the host-event bindings that start THIS workflow, read through
 *   the one bindings client. Each can be paused (entry stops; contacts already
 *   in the journey carry on) or resumed here. Creating a binding stays on the
 *   Event bindings page — there is no second binding editor.
 * - THE RAILS, read-only: the frequency cap and send-window waits the journey's
 *   own nodes apply, as configured on those nodes.
 *
 * A failed read is said, with a retry; it never renders as "no entry triggers"
 * (the EMPTY-ON-FAIL / `eventBindingsReadHonesty` rule).
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { toast } from '../../ui/toast.js';
import { listHostEventBindings, setHostEventBindingEnabled, type HostEventBinding } from '../../client/hostEventBindingsClient.js';
import { useCanvasStore } from '../store/canvasStore.js';
import { baseTypeId } from './isJourneyDefinition.js';

const FREQUENCY_GATE = 'feature.campaign-journeys.nodes.frequency-gate';
const SEND_WINDOW = 'feature.campaign-journeys.nodes.next-send-window';

/** A configured number, or the node's documented default when unset. A binding
 *  (`{{params.x}}`) is not a number the author can read here. */
function numberOr(v: unknown, fallback: number): number | null {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

export default function JourneyEntryPanel(): JSX.Element {
  const { t } = useTranslation('builder');
  const workflowId = useCanvasStore((s) => s.workflowId);
  const nodes = useCanvasStore((s) => s.nodes);
  const [bindings, setBindings] = useState<HostEventBinding[] | null>(null);
  const [readFailed, setReadFailed] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const all = await listHostEventBindings();
      setBindings(all.filter((b) => b.workflowId === workflowId));
      setReadFailed(null);
    } catch (err) {
      setReadFailed(err instanceof Error ? err.message : t('journeyEntryReadFailed'));
    }
  }, [workflowId, t]);

  useEffect(() => { void refresh(); }, [refresh]);

  const onToggle = async (b: HostEventBinding): Promise<void> => {
    setBusyId(b.bindingId);
    try {
      await setHostEventBindingEnabled(b.bindingId, !b.enabled);
      toast.success(b.enabled ? t('journeyEntryPausedToast', { eventType: b.eventType }) : t('journeyEntryResumedToast', { eventType: b.eventType }));
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('journeyEntryToggleFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const caps = nodes
    .filter((n) => baseTypeId(n.kind) === FREQUENCY_GATE)
    .map((n) => ({ id: n.id, maxSends: numberOr(n.inputs?.maxSends, 1), windowDays: numberOr(n.inputs?.windowDays, 30) }));
  const windows = nodes.filter((n) => baseTypeId(n.kind) === SEND_WINDOW);

  return (
    <section aria-labelledby="journey-entry-title">
      <div className="builder-inspector-divider" />
      <div id="journey-entry-title" className="builder-inspector-section-label">{t('journeyEntrySection')}</div>
      {readFailed !== null ? (
        <Notice variant="error">
          <span className="u-flex u-items-center u-gap-2 u-wrap">
            {t('journeyEntryReadFailedPrefix')} {readFailed}
            <Button variant="quiet" size="sm" onClick={() => { void refresh(); }}>{t('preflightClientRetry')}</Button>
          </span>
        </Notice>
      ) : bindings === null ? (
        <p className="muted builder-inspector-desc">{t('journeyEntryLoading')}</p>
      ) : bindings.length === 0 ? (
        <p className="muted builder-inspector-desc">{t('journeyEntryNone')}</p>
      ) : (
        <ul className="u-col u-gap-1 u-m-0" aria-label={t('journeyEntryListAria')}>
          {bindings.map((b) => (
            <li key={b.bindingId} className="u-flex u-items-center u-justify-between u-gap-2">
              <span>
                <code>{b.eventType}</code>{' '}
                <span className="muted">{b.enabled ? t('journeyEntryOn') : t('journeyEntryPaused')}</span>
              </span>
              <Button variant="secondary" size="sm" disabled={busyId === b.bindingId} onClick={() => { void onToggle(b); }}>
                {b.enabled ? t('journeyEntryPause') : t('journeyEntryResume')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="muted builder-inspector-desc">
        <Link to="/event-bindings">{t('journeyEntryManageLink')}</Link>
      </p>
      <div className="builder-inspector-section-label">{t('journeyRailsSection')}</div>
      {caps.length === 0 ? (
        <p className="muted builder-inspector-desc">{t('journeyRailsNoCap')}</p>
      ) : caps.map((c) => (
        <p key={c.id} className="muted builder-inspector-desc">
          {c.maxSends !== null && c.windowDays !== null
            ? t('journeyRailsCap', { count: c.maxSends, days: c.windowDays })
            : t('journeyRailsCapBound')}
        </p>
      ))}
      <p className="muted builder-inspector-desc">
        {windows.length > 0 ? t('journeyRailsWindow', { count: windows.length }) : t('journeyRailsNoWindow')}
      </p>
    </section>
  );
}

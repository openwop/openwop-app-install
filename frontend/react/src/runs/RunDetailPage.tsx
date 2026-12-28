import { Button } from '../ui/Button.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { scrollBehavior } from '../ui/motion.js';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import type { RunSnapshot, RunEventDoc, StreamMode } from '@openwop/openwop';
import { cancelRun, deleteRun, forkRun, getDebugBundle, getRun, getRunRetention, pollEvents, setRunPinned, type RunRetention } from '../client/runsClient.js';
import { subscribeToRun } from '../client/streamsClient.js';
import { listOpenInterrupts, type OpenInterrupt } from '../client/interruptsClient.js';
import { listAnnotations, type Annotation } from '../client/feedbackClient.js';
import { StatusBadge } from '../ui/StatusBadge.js';
import { getRunRevision, type RunRevisionInfo } from '../workflows/workflowsClient.js';
import { handleTablistKeyDown } from '../ui/rovingTabs.js';
import { EventStreamView } from '../streams/EventStreamView.js';
import { RunTimeline } from './RunTimeline.js';
import type { EventReadState } from '../streams/EventReadState.js';
import { RunStepInspector } from './RunStepInspector.js';
import { RunAgentTrace } from './RunAgentTrace.js';
import { RunHandoffMap } from './RunHandoffMap.js';
import { RunCostPanel } from './RunCostPanel.js';
import { RunProvenancePanel } from './RunProvenancePanel.js';
import { RunAnalyticsPanel } from './RunAnalyticsPanel.js';
import { RunFeedback } from './RunFeedback.js';
import { RunOpsPanel } from './RunOpsPanel.js';
import { RunActorTrailPanel } from './RunActorTrailPanel.js';
import { RunCompensationPanel } from './RunCompensationPanel.js';
import { RunMemoryPanel } from './RunMemoryPanel.js';
import { RunConversationPanel } from './RunConversationPanel.js';
import { RenderInterrupt } from '../interrupts/RenderInterrupt.js';
import { Notice } from '../ui/Notice.js';
import { Skeleton } from '../ui/Skeleton.js';
import { ArrowLeftIcon } from '../ui/icons/index.js';
import { formatDuration } from './format.js';
import { formatDateTime } from '../i18n/format.js';
import { useTranslation } from 'react-i18next';
import { confirm } from '../ui/confirm.js';
import { isInterruptResolvedEvent } from '../chat/lib/interruptResolvedEvent';
import { skippedTerminalsFromEvents } from '../chat/lib/skippedTerminals.js';
import { readHandoffNote } from './handoffNote.js';
import { HandoffNoteCard } from './HandoffNoteCard.js';

/**
 * ADR 0655 D10 — the email egress refusal codes the run page explains (see
 * runs/i18n `nodeErrorHint_*`), each with the page that can ACT on it.
 *
 * ADR 0657 D7 (CONS-UX-25) — `email_recipient_erased` used to send the operator
 * to the suppressions panel on `/email`, where an erased subject does not
 * appear: erasure is a consent-console fact (a tombstone the Consent page can
 * show, and that only its re-admit control can lift). One map, so a code's
 * destination is declared beside the code instead of assumed by the render. `null` =
 * the page it names cannot act on it (a server setting, a moment's wait, the workflow's own
 * recipient list), so no link.
 */
const EMAIL_NODE_ERROR_HINT_LINKS: ReadonlyMap<string, { to: string; labelKey: 'nodeErrorHintEmailLink' | 'nodeErrorHintEmailSettingsLink' | 'nodeErrorHintConsentLink' } | null> = new Map([
  ['email_recipient_suppressed', { to: '/email', labelKey: 'nodeErrorHintEmailLink' }],
  ['email_recipient_erased', { to: '/consent', labelKey: 'nodeErrorHintConsentLink' }],
  ['email_recipient_no_consent', { to: '/email', labelKey: 'nodeErrorHintEmailLink' }],
  ['email_send_in_flight', { to: '/email', labelKey: 'nodeErrorHintEmailLink' }],
  ['email_not_connected', { to: '/email', labelKey: 'nodeErrorHintEmailLink' }],
  ['email_egress_guard_missing', { to: '/email', labelKey: 'nodeErrorHintEmailLink' }],
  ['email_postal_address_missing', { to: '/email', labelKey: 'nodeErrorHintEmailSettingsLink' }],
  ['email_unsubscribe_base_missing', null],
  ['email_unsubscribe_unavailable', null],
  ['email_recipient_invalid', null],
]);

function fmtTime(iso?: string): string {
  return iso ? formatDateTime(iso) : '—';
}

/** ADR 0889 A9 — an agent eval run. Branches on `metadata.eval.kind` (the host's
 *  stamp); the `eval:` workflowId prefix covers a snapshot whose metadata was not
 *  projected. */
function isAgentEvalRun(metadata: unknown, workflowId: string): boolean {
  if (workflowId.startsWith('eval:')) return true;
  const ev = metadata && typeof metadata === 'object' ? (metadata as { eval?: unknown }).eval : undefined;
  return !!ev && typeof ev === 'object' && (ev as { kind?: unknown }).kind === 'agent-suite';
}

/**
 * ADR 0772 (`RRUX-1`) — keyed by `runId`. Every piece of state below belonged to
 * ONE run, and an in-app link to another run (the fork's source, a parent, a
 * redrive origin) re-used the mounted page: the previous run's snapshot, events,
 * open interrupt and playhead stayed on screen under the new URL until the new
 * reads resolved — and forever if they failed — while Cancel and Delete already
 * acted on the NEW id. A key remounts the view, so no field can be forgotten by
 * a hand-written reset.
 */
export function RunDetailPage() {
  const { runId = '' } = useParams();
  return <RunDetailView key={runId} />;
}

function RunDetailView() {
  const { t } = useTranslation('runs');
  const { t: tCommon } = useTranslation('common');
  const { runId = '' } = useParams();
  const nav = useNavigate();
  // §C3/§D — when this run was opened from a fork, carry a back-reference to
  // the source so a reviewer can navigate to the feedback that motivated it.
  const [searchParams] = useSearchParams();
  const forkedFrom = searchParams.get('from');
  const [snapshot, setSnapshot] = useState<RunSnapshot | null>(null);
  // ADR 0474 — the revision pin chip (fail-soft; absent for legacy runs).
  const [revisionInfo, setRevisionInfo] = useState<RunRevisionInfo | null>(null);
  useEffect(() => { if (runId) void getRunRevision(runId).then(setRevisionInfo).catch(() => {}); }, [runId]);
  // ADR 0812 — the retention pin + sweep deadline come from the host read: the
  // major-2 snapshot carries neither, so reading them off it made "Unpin"
  // unreachable. Re-read when the run turns terminal (the deadline is stamped
  // then). A failed read is its own state ('failed'), never folded into "not
  // pinned": the toggle is disabled and no notice is shown while it is unknown.
  const [retentionRead, setRetentionRead] = useState<RunRetention | 'loading' | 'failed'>('loading');
  const retention = typeof retentionRead === 'object' ? retentionRead : null;
  const runTerminal = snapshot ? ['completed', 'failed', 'cancelled'].includes(snapshot.status) : false;
  useEffect(() => {
    if (runId && runTerminal) void getRunRetention(runId).then(setRetentionRead).catch(() => setRetentionRead('failed'));
  }, [runId, runTerminal]);
  const [events, setEvents] = useState<RunEventDoc[]>([]);
  // Mirror every event replacement synchronously, so SSE dedupe does not depend
  // on React rendering or on replaying a state updater containing side effects.
  const currentEvents = useRef<RunEventDoc[]>([]);
  const replaceEvents = useCallback((next: RunEventDoc[]): void => {
    currentEvents.current = next;
    setEvents(next);
  }, []);
  // ADR 0600 §1 (`ISU-24`) — the event views branch on `events.length === 0` to
  // render "No events yet", a positive claim about the RUN. `[]` is also what a
  // still-in-flight read and a THROWN read look like from here, so the outcome
  // of the read travels with the array instead of being inferred from it.
  const [eventsRead, setEventsRead] = useState<EventReadState>('loading');
  // RFC 0257 (ADR 1027 P3) — a completed run that reached no terminal node.
  // Read off the recorded `run.completed` payload, never derived from the graph.
  const skippedTerminals = useMemo(() => skippedTerminalsFromEvents(events), [events]);
  const [activeInterrupt, setActiveInterrupt] = useState<OpenInterrupt | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [annotationsFailed, setAnnotationsFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // UX_UPGRADE-runs P2 — a failed post-event refresh must not read as a fresh
  // view. The SSE feed keeps flowing, but the snapshot/log the panels render is
  // now stale; say so and offer a retry instead of silently under-reporting.
  const [snapshotRefreshFailed, setSnapshotRefreshFailed] = useState(false);
  const [logRefreshFailed, setLogRefreshFailed] = useState(false);
  const refreshFailed = snapshotRefreshFailed || logRefreshFailed;
  // Refresh ownership is per resource and per latest request. Cleanup invalidates
  // old callbacks, including a StrictMode cleanup/setup on the same mounted view.
  const refreshRequests = useRef({ active: false, snapshot: 0, log: 0 });
  useEffect(() => {
    const requests = refreshRequests.current;
    requests.active = true;
    return () => { requests.active = false; ++requests.snapshot; ++requests.log; };
  }, []);

  const refreshSnapshot = useCallback(async (): Promise<void> => {
    const requests = refreshRequests.current;
    if (!requests.active || !runId) return;
    const request = ++requests.snapshot;
    try {
      const next = await getRun(runId);
      if (!requests.active || request !== requests.snapshot) return;
      setSnapshot(next);
      setSnapshotRefreshFailed(false);
    } catch {
      if (requests.active && request === requests.snapshot) setSnapshotRefreshFailed(true);
    }
  }, [runId]);

  const refreshLog = useCallback(async (): Promise<void> => {
    const requests = refreshRequests.current;
    if (!requests.active || !runId) return;
    const request = ++requests.log;
    try {
      const next = await pollEvents(runId, 0);
      if (!requests.active || request !== requests.log) return;
      replaceEvents([...next.events]);
      setLogRefreshFailed(false);
    } catch {
      if (requests.active && request === requests.log) setLogRefreshFailed(true);
    }
  }, [runId, replaceEvents]);
  const [eventView, setEventView] = useState<'timeline' | 'log'>('timeline');
  const [streamMode, setStreamMode] = useState<StreamMode>('updates');
  // §A4 playhead — the timeline-selected sequence drives the step inspector.
  const [playheadSeq, setPlayheadSeq] = useState<number | null>(null);

  const refreshInterrupts = useCallback(async () => {
    if (!runId) return;
    try {
      const open = await listOpenInterrupts(runId);
      setActiveInterrupt(open.length > 0 ? (open[open.length - 1] ?? null) : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [runId]);

  // §C2 — annotation quality signals. listAnnotations resolves to [] when the
  // host doesn't advertise capabilities.feedback (capability-absent is a real
  // answer). RUN-R2-1 — an UNEXPECTED failure now throws instead of fabricating
  // []; record it so the analytics panel can say "unavailable" rather than
  // silently omitting its quality section.
  const refreshAnnotations = useCallback(async () => {
    if (!runId) return;
    try {
      setAnnotations(await listAnnotations(runId));
      setAnnotationsFailed(false);
    } catch {
      setAnnotationsFailed(true);
    }
  }, [runId]);

  // Initial snapshot + replay buffered events + open-interrupt fetch.
  //
  // ADR 0600 §1 — `eventsRead` is set on BOTH exits of the event read, and the
  // `getRun` failure counts as a failed event read too: it throws before
  // `pollEvents` is ever called, so the log is just as unread as if the poll
  // itself had thrown. Leaving it at `'loading'` there would have made the
  // spinner permanent, which is the same lie in a slower costume.
  //
  // A `prev === 'ready' ? prev : 'failed'` guard was written here first, to stop
  // a LATER read's failure from retroactively unreading a good event log — and
  // it was UNREACHABLE: `refreshInterrupts` and `refreshAnnotations` each own
  // their catch, so nothing after `pollEvents` resolves can throw to this one.
  // A sabotage of the guard came back green, which is how it was found. The
  // property is real and asserted (`eventReadHonesty.test.tsx`); the guard that
  // appeared to hold it was decoration, and decoration that looks like a safety
  // is the exact class ADR 0599 retired three times.
  const [loadNonce, setLoadNonce] = useState(0);
  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    (async () => {
      if (!cancelled) setEventsRead('loading');
      try {
        const snap = await getRun(runId);
        if (!cancelled) setSnapshot(snap);
        const polled = await pollEvents(runId, 0);
        if (!cancelled) { replaceEvents([...polled.events]); setEventsRead('ready'); }
        await refreshInterrupts();
        if (!cancelled) await refreshAnnotations();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setEventsRead('failed');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [runId, loadNonce, refreshInterrupts, refreshAnnotations, replaceEvents]);

  // Hash-driven node deep-link: `/runs/<id>#node-<nodeId>` sets the
  // playhead to the matching `node.completed` event's sequence and
  // scrolls the step inspector into view. Used by the chat surface's
  // `WorkflowCompletionCard` to open a terminal node's artifact panel
  // in a new tab — the modal preview is the in-chat affordance; this
  // is the "give me the full run-detail context" affordance.
  useEffect(() => {
    if (events.length === 0) return;
    const hash = window.location.hash;
    if (!hash.startsWith('#node-')) return;
    // The hash is user-controlled URL input — a malformed percent sequence
    // (e.g. `#node-%`) must be a no-op deep-link, not a URIError that
    // error-boundaries the page.
    let targetNodeId: string;
    try {
      targetNodeId = decodeURIComponent(hash.slice('#node-'.length));
    } catch {
      return;
    }
    // Pick the LAST `node.completed` for this nodeId so a node that
    // ran multiple times (retries, loops) selects the terminal attempt.
    const ev = [...events].reverse().find(
      (e) => e.type === 'node.completed' && e.nodeId === targetNodeId,
    );
    if (!ev) return;
    setPlayheadSeq(ev.sequence);
    // Defer the scroll until the inspector has rendered with the new
    // playhead — the inspector mounts conditionally on `playheadSeq`.
    requestAnimationFrame(() => {
      const inspector = document.querySelector<HTMLElement>('[data-run-step-inspector]');
      inspector?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    });
  }, [events]);

  // Subscribe to live SSE events.
  useEffect(() => {
    if (!runId) return;
    let live = true;
    const sub = subscribeToRun(runId, {
      modes: [streamMode],
      // Run-watching can be long and idle between nodes (HITL waits,
      // slow providers). Relax the default 30s idle / 120s absolute
      // timeouts so the live overlay / panels keep painting; the idle
      // timer still resets on every event so a genuinely hung stream
      // is still caught.
      idleTimeoutMs: 5 * 60_000,
      absoluteTimeoutMs: 30 * 60_000,
      onEvent: (ev) => {
        if (!live) return;
        // Dedupe against the latest local log before issuing any request. No
        // network work lives in a React updater that StrictMode may replay.
        if (currentEvents.current.some((event) => event.sequence === ev.sequence)) return;
        replaceEvents([...currentEvents.current, ev].sort((a, b) => a.sequence - b.sequence));
        if (
          ['run.completed', 'run.failed', 'run.cancelled', 'node.suspended'].includes(ev.type) || isInterruptResolvedEvent(ev.type)
        ) {
          void refreshSnapshot();
        }
        // The authoritative REST log backfills event families not carried by SSE.
        if (['run.completed', 'run.failed', 'run.cancelled'].includes(ev.type)) {
          void refreshLog();
        }
        // Public events omit resume tokens; retain the authenticated read.
        if (ev.type === 'node.suspended' || isInterruptResolvedEvent(ev.type)) {
          refreshInterrupts();
        }
      },
      onError: () => { if (live) setError(t('eventStreamConnError')); },
    });
    return () => { live = false; sub.close(); };
  }, [runId, refreshInterrupts, refreshSnapshot, refreshLog, replaceEvents, streamMode, t]);

  // ADR 0772 (`RRUX-4`) — cancel is irreversible (a cancelled run cannot be
  // resumed), so it asks first, and is disabled while the request is in flight.
  const [cancelBusy, setCancelBusy] = useState(false);
  async function onCancel() {
    if (!runId || cancelBusy) return;
    if (!(await confirm({ title: t('cancelRunConfirmTitle'), body: t('cancelRunConfirmBody'), danger: true, confirmLabel: t('cancelRun') }))) return;
    setCancelBusy(true);
    try {
      await cancelRun(runId, 'cancelled from run detail');
      const snap = await getRun(runId);
      setSnapshot(snap);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelBusy(false);
    }
  }

  async function onTogglePin() {
    if (!runId || !retention) return;
    try {
      const pinned = await setRunPinned(runId, !retention.pinned);
      setRetentionRead({ ...retention, pinned });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function onDelete() {
    if (!runId) return;
    if (!(await confirm({ title: t('deleteRunConfirm'), danger: true, confirmLabel: t('common:delete') }))) return;
    try {
      await deleteRun(runId);
      nav('/runs');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function onDownloadDebugBundle() {
    if (!runId) return;
    try {
      const bundle = await getDebugBundle(runId);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `openwop-run-${runId}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  /** ADR 0600 §1 — the failure card's exit. Re-runs the whole initial load. */
  const retryEventRead = useCallback(() => {
    setError(null);
    setLoadNonce((n) => n + 1);
  }, []);

  // ADR 0772 (`RRUX-3`) — one fork per click. There was no in-flight guard, so a
  // second click (or a confirm accepted twice) created a SECOND branch, and each
  // branch re-fires every side effect after `seq`. A ref, not state: the guard
  // must hold before React re-renders.
  const forkInFlight = useRef(false);
  async function onForkFrom(seq: number) {
    if (!runId || forkInFlight.current) return;
    forkInFlight.current = true;
    // Released only when this click did NOT start a navigation (declined, or the
    // fork failed). After a successful fork the page is leaving — assigning
    // `location.href` only STARTS the load — so a click in that window must not
    // open a second branch (grade-code M1).
    if (!(await forkOnce(seq))) forkInFlight.current = false;
  }
  /** Returns true when a fork was created and navigation to it has started. */
  async function forkOnce(seq: number): Promise<boolean> {
    // `replay.md` §`branch`: a branch fork RE-EXECUTES side-effecting nodes live
    // for sequences >= fromSeq, so "branching past an already-executed payment
    // or notification will perform it again. This is by design" — and the same
    // paragraph adds that it "is easy to miss, and a host advertising
    // `sideEffectSuppression: 'recorded-outcome'` makes no claim about it. A
    // host SHOULD surface this in any operator-facing fork UI."
    //
    // This is that surface. It is NOT a `danger` dialog: a branch fork is a
    // legitimate, frequently-correct action, and styling it as destructive
    // would train operators to click through the warning that matters. The copy
    // names the consequence (effects run AGAIN) rather than asking a generic
    // "are you sure", because the thing the operator cannot see is exactly what
    // re-runs.
    if (
      !(await confirm({
        title: t('forkBranchConfirmTitle'),
        body: t('forkBranchConfirmBody'),
        confirmLabel: t('forkBranchConfirmAction'),
      }))
    ) {
      return false;
    }
    try {
      const res = await forkRun(runId, { fromSeq: seq, mode: 'branch' });
      // Carry the source run as a back-reference (RFC 0056 §D) so the forked
      // run's page can link back to where the fork was motivated.
      window.location.href = `/runs/${res.runId}?from=${encodeURIComponent(res.sourceRunId)}`;
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  if (!runId) return <Notice variant="error">{t('noRunIdInUrl')}</Notice>;

  const duration =
    snapshot?.startedAt && snapshot.completedAt
      ? formatDuration(Date.parse(snapshot.completedAt) - Date.parse(snapshot.startedAt))
      : null;
  const isTerminal = snapshot ? ['completed', 'failed', 'cancelled'].includes(snapshot.status) : false;

  // ADR 0829 P3 — the note that explains an OPEN escalation rides the
  // `node.suspended` row that opened it (matched by interruptId); a child run's
  // own note was stamped on its metadata when it was dispatched.
  const escalationNote = activeInterrupt
    ? readHandoffNote(events.find((e) => e.type === 'node.suspended' && (e.payload as { interruptId?: unknown } | undefined)?.interruptId === activeInterrupt.interruptId)?.payload)
    : null;
  const receivedNote = readHandoffNote(snapshot?.metadata);

  return (
    <section data-walkthrough="runs.page" aria-labelledby="rundetail-heading">
      <div className="u-mb-3">
        <Link to="/runs" className="u-fs-12 u-ink-3">
          <ArrowLeftIcon size={12} /> {t('backToRuns')}
        </Link>
      </div>

      <div className="surface-card rundetail-head-card">
        {forkedFrom && (
          <p className="muted rundetail-forked-from">
            {t('forkedFromPrefix')}{' '}
            <Link to={`/runs/${forkedFrom}`} className="inline-link"><code>{forkedFrom.slice(0, 8)}…</code></Link>
          </p>
        )}
        <div className="rundetail-head">
          <div className="rundetail-head-titles">
            <p className="rundetail-eyebrow">{t('runLabel')}</p>
            <h1 id="rundetail-heading" className="rundetail-title"><code>{runId}</code></h1>
          </div>
          {snapshot && (snapshot.status === 'completed' && skippedTerminals
            // Not a plain success (RFC 0257 R1): the warning tone and its own label.
            ? <StatusBadge status="waiting-approval" label={t('statusCompletedNoFinalStep')} />
            : <StatusBadge status={snapshot.status} />)}
        </div>
        {snapshot?.status === 'completed' && skippedTerminals && (
          <Notice variant="warning">
            {t('noFinalStepRanNotice', { steps: skippedTerminals.join(', ') })}
          </Notice>
        )}

        {error && <Notice variant="error">{error}</Notice>}
        {refreshFailed && (
          <Notice variant="warning" announce={t('runRefreshFailed')}>
            {t('runRefreshFailed')}{' '}
            <Button
              variant="secondary" size="sm"
              onClick={() => {
                if (!runId) return;
                void refreshSnapshot();
                void refreshLog();
              }}
            >
              {tCommon('retry')}
            </Button>
          </Notice>
        )}

        {!snapshot && !error && (
          <div role="status" className="rundetail-summary-loading" aria-busy="true" aria-label={t('loadingRun')}>
            <Skeleton width="42%" />
            <Skeleton width="68%" />
            <Skeleton width="54%" />
          </div>
        )}

        {snapshot && (
          <dl className="rundetail-summary">
            <dt>{t('workflowFieldLabel')}</dt>
            <dd><code>{snapshot.workflowId}</code></dd>
            {revisionInfo?.definitionRevision ? (
              <>
                <dt>{t('summaryRevision')}</dt>
                <dd className="u-flex u-items-center u-gap-2 u-wrap">
                  <code title={revisionInfo.definitionRevision}>{revisionInfo.definitionRevision.slice(0, 8)}</code>
                  {revisionInfo.definitionResolvedFrom === 'head' ? (
                    <span className="chip chip--warning u-fs-10" title={t('summaryRevisionHeadResolvedTitle')}>{t('summaryRevisionHeadResolved')}</span>
                  ) : revisionInfo.headMoved ? (
                    <span className="chip chip--muted u-fs-10" title={t('summaryRevisionHeadMovedTitle')}>{t('summaryRevisionHeadMoved')}</span>
                  ) : (
                    <span className="chip chip--muted u-fs-10">{t('summaryRevisionAsRun')}</span>
                  )}
                </dd>
              </>
            ) : null}
            {revisionInfo?.launch === 'draft' || revisionInfo?.debug || revisionInfo?.redriveOf ? (
              <>
                <dt>{t('summaryProvenance')}</dt>
                <dd className="u-flex u-items-center u-gap-2 u-wrap">
                  {revisionInfo.launch === 'draft' ? (
                    <span className="chip chip--muted u-fs-10" title={t('summaryDraftRunTitle')}>{t('summaryDraftRun')}</span>
                  ) : null}
                  {revisionInfo.debug ? (
                    <span className="chip chip--muted u-fs-10" title={t('summaryDebugRunTitle', { node: revisionInfo.debug.fromNodeId ?? '' })}>{t('summaryDebugRun')}</span>
                  ) : null}
                  {revisionInfo.redriveOf ? (
                    <Link className="chip chip--muted u-fs-10" to={`/runs/${encodeURIComponent(revisionInfo.redriveOf)}`} title={t('summaryRedriveOfTitle')}>
                      {t('summaryRedriveOf')}
                    </Link>
                  ) : null}
                </dd>
              </>
            ) : null}
            <dt>{t('summaryStarted')}</dt>
            <dd>{fmtTime(snapshot.startedAt)}</dd>
            {snapshot.completedAt ? (
              <>
                <dt>{t('summaryCompleted')}</dt>
                <dd>{fmtTime(snapshot.completedAt)}{duration ? ` · ${duration}` : ''}</dd>
              </>
            ) : snapshot.currentNodeId ? (
              <>
                <dt>{t('summaryCurrentNode')}</dt>
                <dd><code>{snapshot.currentNodeId}</code></dd>
              </>
            ) : null}
            {snapshot.parentRunId && (
              <>
                <dt>{t('summaryParentRun')}</dt>
                <dd>
                  <Link to={`/runs/${snapshot.parentRunId}`} className="inline-link">
                    <code>{snapshot.parentRunId.slice(0, 8)}…</code>
                  </Link>
                </dd>
              </>
            )}
          </dl>
        )}

        {/* ADR 0600 §3 (`ISU-27`) — this Notice is CONDITIONALLY MOUNTED, so its
            inline `role="alert"` branch is the one `ui/Notice.tsx:6-28` says
            must not be treated as established: a region that arrives already
            containing its text announces approximately nothing. `announce`
            delegates to the single mounted region instead (assertive, because
            `variant="error"`). The message is the CODE, not the server's raw
            error blob — that is noise read aloud and it changes on every retry. */}
        {snapshot?.error?.message && (
          <Notice
            variant="error"
            announce={t('runFailedAnnounce', { code: snapshot.error.code ?? t('runErrorFallback') })}
          >
            <strong>{snapshot.error.code ?? t('runErrorFallback')}:</strong> {snapshot.error.message}
            {/* ADR 0655 D10 (EM-UX-25) — an email egress refusal is a decision the operator
                can act on; the raw code alone read as noise. Explained only for codes the
                catalog knows; everything else stays the code + message. */}
            {(() => {
              const hint = snapshot.error.code ? EMAIL_NODE_ERROR_HINT_LINKS.get(snapshot.error.code) : undefined;
              return hint !== undefined ? (
                <p className="u-m-0 u-fs-12">
                  {t(`nodeErrorHint_${snapshot.error.code}`)}{' '}
                  {hint ? <Link to={hint.to}>{t(hint.labelKey)}</Link> : null}
                </p>
              ) : null;
            })()}
          </Notice>
        )}

        {snapshot && (
          <details className="rundetail-raw">
            <summary>{t('rawSnapshotSummary')}</summary>
            <pre>{JSON.stringify(snapshot, null, 2)}</pre>
          </details>
        )}

        {(() => {
          if (!retention || !isTerminal) return null;
          if (retention.pinned) return <Notice variant="info">{t('retentionPinned')}</Notice>;
          if (retention.removalAt) return <Notice variant="info">{t('retentionNote', { date: fmtTime(retention.removalAt) })}</Notice>;
          return null;
        })()}

        <div className="action-bar">
          <Button variant="secondary" onClick={onCancel} disabled={!snapshot || isTerminal || cancelBusy} aria-busy={cancelBusy}>
            {t('cancelRun')}
          </Button>
          {/* Grade-ux #4 — cancelled runs debug too (a cancel mid-flight is
              as much a "why did this stop here" as a failure). */}
          {/* ADR 0889 A9 — an agent eval run's workflowId is synthetic (`eval:<ref>`);
              there is no workflow to open, so it never deep-links the builder. */}
          {snapshot && (snapshot.status === 'failed' || snapshot.status === 'cancelled') && snapshot.workflowId && !isAgentEvalRun(snapshot.metadata, snapshot.workflowId) ? (
            <Button
              variant="secondary"
              onClick={() => nav(`/builder/${encodeURIComponent(snapshot.workflowId)}?debugRun=${encodeURIComponent(runId)}`)}
              title={t('debugInBuilderTitle')}
            >
              {t('debugInBuilder')}
            </Button>
          ) : null}
          {isTerminal ? (
            <Button
              variant="secondary"
              onClick={onTogglePin}
              disabled={!retention}
              aria-pressed={Boolean(retention?.pinned)}
              title={t('retentionPinTitle')}
            >
              {retention?.pinned ? t('retentionUnpin') : t('retentionPin')}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            onClick={() => { window.location.href = `/compare?a=${encodeURIComponent(runId)}`; }}
            title={t('compareRunTitle')}
          >
            {t('compareEllipsis')}
          </Button>
          <Button
            variant="secondary"
            onClick={onDownloadDebugBundle}
            disabled={!snapshot}
            title={t('downloadBundleTitle')}
          >
            {t('downloadBundle')}
          </Button>
          <Button
            variant="danger"
            onClick={onDelete}
            title={t('deleteRunHistoryTitle')}
          >
            {t('deleteRun')}
          </Button>
        </div>
      </div>

      {receivedNote && <HandoffNoteCard note={receivedNote} title={t('handoffNoteReceivedTitle')} headingLevel={2} />}
      {escalationNote && <HandoffNoteCard note={escalationNote} title={t('handoffNoteEscalationTitle')} headingLevel={2} />}
      <RenderInterrupt
        runId={runId}
        active={activeInterrupt}
        onResolved={async () => {
          const snap = await getRun(runId);
          setSnapshot(snap);
          await refreshInterrupts();
        }}
      />

      <RunAnalyticsPanel
        events={events}
        snapshot={snapshot}
        annotations={annotations}
        annotationsUnavailable={annotationsFailed}
        eventsUnavailable={eventsRead === 'failed'}
      />
      <RunProvenancePanel events={events} snapshot={snapshot} openInterruptKind={activeInterrupt?.kind} />
      <RunFeedback runId={runId} onRecorded={refreshAnnotations} />
      {/* ADR 0482 §6 — the terminal costByNode stamp rides the snapshot; the
          panel falls back to the loaded provider.usage events pre-stamp. */}
      <RunCostPanel
        events={events}
        costByNode={(snapshot as (RunSnapshot & { costByNode?: Record<string, number> }) | null)?.costByNode}
      />
      <RunHandoffMap events={events} />
      <RunAgentTrace events={events} />
      <RunConversationPanel
        events={events}
        activeInterrupt={activeInterrupt}
        onResolved={async () => {
          const snap = await getRun(runId);
          setSnapshot(snap);
          await refreshInterrupts();
        }}
      />
      <RunOpsPanel runId={runId} events={events} />
      {/* ADR 0554 P3 — the obligation timeline + gated recovery actions. Sits
          beside RunOpsPanel because both are the run's operations surface; the
          ROUTES it calls are Operations routes, per ADR 0554's boundaries
          table. It owns its own read and its own permission gate, so it fails
          independently of the rest of this page. */}
      <RunCompensationPanel runId={runId} />
      <RunActorTrailPanel runId={runId} status={snapshot?.status} />
      <RunMemoryPanel runId={runId} events={events} status={snapshot?.status} />

      <div className="card">
        <div className="u-flex u-items-center u-gap-2 u-wrap">
          <h2 className="u-flex-1">{t('eventStreamHeading')}</h2>
          <label className="muted u-fs-12 u-iflex u-items-center u-gap-1">
            {t('streamModeLabel')}
            <select
              value={streamMode}
              onChange={(e) => setStreamMode(e.target.value as StreamMode)}
              title={t('streamModeTitle')}
            >
              <option value="updates">updates</option>
              <option value="values">values</option>
              <option value="messages">messages</option>
              <option value="debug">debug</option>
            </select>
          </label>
          <div className="segmented" role="tablist" aria-label={t('eventViewAria')} onKeyDown={handleTablistKeyDown}>
            <Button
              role="tab"
              aria-selected={eventView === 'timeline'}
              tabIndex={eventView === 'timeline' ? 0 : -1}
              // Selection is `aria-selected` + the `.segmented` rule, not a
              // variant: a segmented control has no CTA, and `.segmented > button`
              // resets every variant anyway (grade-ux DS-SEG-2).
              variant="secondary"
              onClick={() => setEventView('timeline')}
            >
              {t('eventViewTimeline')}
            </Button>
            <Button
              role="tab"
              aria-selected={eventView === 'log'}
              tabIndex={eventView === 'log' ? 0 : -1}
              variant="secondary"
              onClick={() => setEventView('log')}
            >
              {t('eventViewLog')}
            </Button>
          </div>
        </div>
        {eventView === 'timeline' ? (
          <RunTimeline
            events={events}
            onForkFrom={onForkFrom}
            onSelectSeq={setPlayheadSeq}
            readState={eventsRead}
            onRetry={retryEventRead}
          />
        ) : (
          <EventStreamView
            events={events}
            onForkFrom={onForkFrom}
            readState={eventsRead}
            onRetry={retryEventRead}
          />
        )}
      </div>

      {eventView === 'timeline' && playheadSeq != null && (
        <RunStepInspector events={events} seq={playheadSeq} onForkFrom={onForkFrom} />
      )}
    </section>
  );
}

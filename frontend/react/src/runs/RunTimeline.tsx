/**
 * RunTimeline — graphical, node-keyed execution timeline for a run.
 *
 * Where `EventStreamView` renders the ordered event log as a flat text
 * list, this paints the same `RunEventDoc[]` as horizontal swimlanes,
 * one per `nodeId`, with duration bars positioned on a shared time
 * axis. A node that runs more than once (retries / loop bodies) gets
 * one bar per attempt; bars are colored by terminal status. Clicking a
 * bar selects it and reveals its underlying events (inspect), with a
 * fork button keyed to the segment's last sequence.
 *
 * Protocol surface (RFC 0002, Done): the ordered event log carries
 * `sequence` + `timestamp`; `node.started` / `node.completed` /
 * `node.failed` / `node.suspended` delimit per-node spans.
 */

import { Button } from '../ui/Button.js';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RunEventDoc } from '@openwop/openwop';
import { SaveIcon } from '../ui/icons/index.js';
import { EventReadStateCard, type EventReadState } from '../streams/EventReadState.js';
import i18n from '../i18n/index.js';
import { formatNumber } from '../i18n/format.js';
import { CompactionNotice, findCompactionMarkers } from './CompactionNotice.js';

/**
 * ADR 0942 P5 — the autonomy-policy badge for a lane. Narrow on purpose: it reads
 * only the campaign autonomy gate's own result shape, so an unrelated node whose
 * outputs happen to carry a `decision` field never gets a badge.
 *  - `node.completed` outputs `{ decision: 'auto' | 'notify-after' | 'approved', ruleId }`
 *    where `ruleId` is a policy rule (`ads.budget#esc0`, `plan.approve:client#default#preset`)
 *    or a resolver layer (`floor:fork-posture`, `ceiling:governance`, `agent:hitl`, `live:halt`);
 *  - `node.failed` error codes `autonomy_rejected` and `BLOCKED_CODES`.
 */
export type AutonomyBadge = { kind: 'auto' | 'notify-after' | 'approved'; ruleId: string } | { kind: 'blocked' | 'rejected' };
/** The policy, or the campaign being paused, archived or deleted, blocked the step. The
 *  backend keeps the same list (`isBlockedCode`, host/autonomyPolicy/enforce.ts). */
const BLOCKED_CODES: ReadonlySet<unknown> = new Set(['autonomy_blocked', 'campaign_paused', 'campaign_archived', 'campaign_deleted']);
const AUTONOMY_RULE_ID = /^(?:[a-z][a-z.-]*(?::[a-z]+)?#[a-z0-9#]+|(?:floor|ceiling|agent|live):[a-z-]+)$/;
export function autonomyBadgeOf(ev: RunEventDoc | undefined): AutonomyBadge | null {
  if (!ev) return null;
  const payload = ev.payload as { outputs?: unknown; error?: unknown } | undefined;
  if (ev.type === 'node.completed') {
    const out = payload?.outputs as { decision?: unknown; ruleId?: unknown } | undefined;
    if (!out || typeof out !== 'object' || typeof out.ruleId !== 'string' || !AUTONOMY_RULE_ID.test(out.ruleId)) return null;
    return out.decision === 'auto' || out.decision === 'notify-after' || out.decision === 'approved' ? { kind: out.decision, ruleId: out.ruleId } : null;
  }
  if (ev.type === 'node.failed') {
    const code = (payload?.error as { code?: unknown } | undefined)?.code;
    return BLOCKED_CODES.has(code) ? { kind: 'blocked' } : code === 'autonomy_rejected' ? { kind: 'rejected' } : null;
  }
  return null;
}
const AUTONOMY_BADGE_CHIP: Record<AutonomyBadge['kind'], string> = {
  auto: 'chip--success', 'notify-after': 'chip--accent', approved: 'chip--warning', blocked: 'chip--danger', rejected: 'chip--danger',
};

/** Maps a timeline segment status to its display key. */
const SEG_STATUS_KEYS: Record<SegStatus, string> = {
  running: 'segStatusRunning',
  completed: 'segStatusCompleted',
  failed: 'segStatusFailed',
  suspended: 'segStatusSuspended',
  cut: 'segStatusCut',
  incomplete: 'segStatusIncomplete',
};

interface Props {
  events: readonly RunEventDoc[];
  onForkFrom?: (sequence: number) => void;
  /** §A4 playhead — fires the selected segment's last sequence (or null on
   *  deselect) so a parent can drive synchronized inspector panels. */
  onSelectSeq?: (seq: number | null) => void;
  /** ADR 0600 §1 — see {@link EventReadState}. */
  readState?: EventReadState;
  /** Offered on a FAILED read only. Omit and the failure card carries no CTA. */
  onRetry?: () => void;
}

/** `cut` — still open when the RUN reached terminal (a run-duration breach or a
 *  cancel stops a node without a terminal node event; ADR 0772 D1). */
type SegStatus = 'running' | 'completed' | 'failed' | 'suspended' | 'cut' | 'incomplete';

interface Segment {
  nodeId: string;
  startMs: number;
  endMs: number | null;
  status: SegStatus;
  startSeq: number;
  lastSeq: number;
  events: RunEventDoc[];
}

const SEG_COLOR: Record<SegStatus, string> = {
  running: 'var(--clay)',
  completed: 'var(--color-success)',
  failed: 'var(--color-danger)',
  suspended: 'var(--color-ai)',
  cut: 'var(--ink-3)',
  incomplete: 'var(--ink-3)',
};

const RUN_TERMINAL_TYPES: ReadonlySet<string> = new Set(['run.completed', 'run.failed', 'run.cancelled']);

// Fold the event log into per-node segments. A `node.started` opens a
// segment; the next terminal node event (`completed`/`failed`/
// `suspended`) for that node closes it. Events without a `nodeId`
// (run.* lifecycle) are collected into a synthetic top lane.
function buildSegments(events: readonly RunEventDoc[]): {
  lanes: { nodeId: string; segments: Segment[] }[];
  minMs: number;
  maxMs: number;
} {
  const sorted = [...events].sort((a, b) => a.sequence - b.sequence);
  const open = new Map<string, Segment>();
  const laneOrder: string[] = [];
  const byNode = new Map<string, Segment[]>();
  let minMs = Infinity;
  let maxMs = -Infinity;

  const ensureLane = (nodeId: string) => {
    if (!byNode.has(nodeId)) {
      byNode.set(nodeId, []);
      laneOrder.push(nodeId);
    }
    return byNode.get(nodeId)!;
  };

  for (const ev of sorted) {
    const ms = Date.parse(ev.timestamp);
    if (!Number.isNaN(ms)) {
      minMs = Math.min(minMs, ms);
      maxMs = Math.max(maxMs, ms);
    }
    const nodeId = ev.nodeId ?? '(run)';
    const lane = ensureLane(nodeId);

    // ADR 0772 D1 — a node still open when the run reaches terminal was cut by
    // it (a deadline breach or a cancel records no terminal node event), so it
    // must stop rendering as live work: it is closed at the run's terminal.
    if (!ev.nodeId && RUN_TERMINAL_TYPES.has(ev.type)) {
      for (const seg of open.values()) {
        if (seg.endMs === null && seg.status === 'running') { seg.endMs = Number.isNaN(ms) ? seg.startMs : ms; seg.status = 'cut'; }
      }
    }

    if (ev.nodeId && ev.type === 'node.started') {
      // Close any dangling open segment first (defensive — a started
      // without a prior close means an out-of-order or missing event).
      const prior = open.get(nodeId);
      if (prior && prior.endMs === null) {
        // The old attempt has no terminal event (for example a copied fork
        // checkpoint). Only its recorded span is known, not the idle gap until
        // this new attempt. Keep it inspectable without claiming live work.
        prior.endMs = prior.events.reduce((end, event) => {
          const recorded = Date.parse(event.timestamp);
          return Number.isFinite(recorded) ? Math.max(end, recorded) : end;
        }, prior.startMs);
        prior.status = 'incomplete';
      }
      const seg: Segment = {
        nodeId,
        startMs: Number.isNaN(ms) ? 0 : ms,
        endMs: null,
        status: 'running',
        startSeq: ev.sequence,
        lastSeq: ev.sequence,
        events: [ev],
      };
      open.set(nodeId, seg);
      lane.push(seg);
      continue;
    }

    const cur = open.get(nodeId);
    if (cur) {
      cur.events.push(ev);
      cur.lastSeq = ev.sequence;
      if (ev.type === 'node.completed') { cur.status = 'completed'; cur.endMs = ms; }
      else if (ev.type === 'node.failed') { cur.status = 'failed'; cur.endMs = ms; }
      else if (ev.type === 'node.suspended') { cur.status = 'suspended'; cur.endMs = ms; }
    } else {
      // Event for a node with no open segment (e.g. a lone run.* event,
      // or agent.* between spans). Park it in a zero-width marker so the
      // lane still exists and the event is inspectable.
      lane.push({
        nodeId,
        startMs: Number.isNaN(ms) ? 0 : ms,
        endMs: Number.isNaN(ms) ? 0 : ms,
        status: 'completed',
        startSeq: ev.sequence,
        lastSeq: ev.sequence,
        events: [ev],
      });
    }
  }

  if (!Number.isFinite(minMs)) { minMs = 0; maxMs = 1; }
  if (maxMs <= minMs) maxMs = minMs + 1;

  return {
    lanes: laneOrder.map((nodeId) => ({ nodeId, segments: byNode.get(nodeId)! })),
    minMs,
    maxMs,
  };
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return i18n.t('runs:timelineDurationMs', { n: formatNumber(ms) });
  if (ms < 60_000) return i18n.t('runs:timelineDurationSeconds', { n: formatNumber(ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return i18n.t('runs:timelineDurationMinutes', { m: formatNumber(m), s: formatNumber(s) });
}

export function RunTimeline({ events, onForkFrom, onSelectSeq, readState, onRetry }: Props) {
  const { t } = useTranslation('runs');
  const { lanes, minMs, maxMs } = useMemo(() => buildSegments(events), [events]);
  // §A3(b) / RFC 0057 — per-lane memory-write attribution from `memory.written`
  // events (keyed by `nodeId`, or `(run)` for host session-end writes). The
  // payload is content-free, so we surface counts + the memoryRef only.
  const memWrites = useMemo(() => {
    const m = new Map<string, { count: number; refs: string[] }>();
    for (const ev of events) {
      if (ev.type !== 'memory.written') continue;
      const key = ev.nodeId ?? '(run)';
      const ref = (ev.payload as { memoryRef?: unknown } | undefined)?.memoryRef;
      const cur = m.get(key) ?? { count: 0, refs: [] };
      cur.count += 1;
      if (typeof ref === 'string' && !cur.refs.includes(ref)) cur.refs.push(ref);
      m.set(key, cur);
    }
    return m;
  }, [events]);
  const [selected, setSelected] = useState<{ nodeId: string; startSeq: number } | null>(null);
  const selectedSeg = selected
    ? lanes
        .find((l) => l.nodeId === selected.nodeId)
        ?.segments.find((s) => s.startSeq === selected.startSeq) ?? null
    : null;
  // TOCU-1 / review M10 — one memoised pass over the selected segment instead
  // of a full recursive payload walk per event on every streamed re-render.
  //
  // ABOVE the empty-events early return, deliberately. The first draft put this
  // next to its use site, below `if (events.length === 0) return …`, so the hook
  // count changed between renders — "Rendered more hooks than during the
  // previous render", five red tests in two files. `tsc` and all 27 frontend
  // build gates were GREEN on it: rules-of-hooks is not a type error, so unit
  // tests were the only instrument that could see it.
  const markersByEventId = useMemo(
    () => new Map((selectedSeg?.events ?? []).map((ev) => [ev.eventId, findCompactionMarkers(ev.payload)])),
    [selectedSeg],
  );

  if (events.length === 0) {
    return <EventReadStateCard readState={readState} onRetry={onRetry} />;
  }

  const span = maxMs - minMs;
  const pct = (ms: number) => ((ms - minMs) / span) * 100;

  return (
    <div className="run-timeline">
      <p className="muted u-fs-12 u-m-0">{t('timelineHistoryHint')}</p>
      <div className="run-timeline-axis muted">
        <span>0</span>
        <span>{fmtDuration(span)}</span>
      </div>
      <div className="run-timeline-lanes">
        {lanes.map((lane) => (
          <div className="run-timeline-lane" key={lane.nodeId}>
            <div className="run-timeline-lane-label" title={lane.nodeId}>
              {lane.nodeId}
              {lane.segments.length > 1 && lane.nodeId !== '(run)' && (
                <span className="muted run-timeline-attempts"> ×{formatNumber(lane.segments.length)}</span>
              )}
              {(() => {
                const last = lane.segments[lane.segments.length - 1];
                const badge = autonomyBadgeOf([...(last?.events ?? [])].reverse().find((e) => e.type === 'node.completed' || e.type === 'node.failed'));
                if (!badge) return null;
                const label = t(`timelineAutonomy_${badge.kind.replace('-', '_')}`);
                return (
                  <span className={`chip ${AUTONOMY_BADGE_CHIP[badge.kind]} run-timeline-autonomy`} title={'ruleId' in badge ? t('timelineAutonomyRule', { ruleId: badge.ruleId }) : undefined}>
                    {'ruleId' in badge ? t('timelineAutonomyWithRule', { label, ruleId: badge.ruleId }) : label}
                  </span>
                );
              })()}
              {(() => {
                const mw = memWrites.get(lane.nodeId);
                if (!mw) return null;
                const title = mw.refs.length
                  ? t('timelineMemWroteWithRefs', { count: mw.count, refs: mw.refs.join(', ') })
                  : t('timelineMemWrote', { count: mw.count });
                return (
                  <span className="muted run-timeline-mem-write" title={title}>
                    {' '}<span aria-hidden="true"><SaveIcon size={12} /></span>{mw.count > 1 ? ` ${formatNumber(mw.count)}` : ''}
                  </span>
                );
              })()}
            </div>
            <div className="run-timeline-track">
              {lane.segments.map((seg) => {
                const left = pct(seg.startMs);
                const endMs = seg.endMs ?? maxMs;
                const width = Math.max(pct(endMs) - left, 1.5);
                const isSel = selected?.nodeId === seg.nodeId && selected.startSeq === seg.startSeq;
                const elapsed = seg.endMs != null ? fmtDuration(seg.endMs - seg.startMs) : t('timelineRunning');
                const dur = seg.status === 'incomplete' ? t('timelineObservedDuration', { duration: elapsed }) : elapsed;
                const statusLabel = t(SEG_STATUS_KEYS[seg.status]);
                return (
                  <button
                    type="button"
                    key={seg.startSeq}
                    className={`run-timeline-bar${seg.status === 'failed' ? ' run-timeline-bar--failed' : ''}${seg.status === 'suspended' ? ' run-timeline-bar--suspended' : ''}${isSel ? ' run-timeline-bar-selected' : ''}`}
                    style={{
                      left: `${left}%`,
                      width: `${width}%`,
                      background: SEG_COLOR[seg.status],
                      animation: seg.status === 'running' ? 'openwop-pulse 1.2s ease-in-out infinite' : 'none',
                    }}
                    onClick={() => {
                      const next = isSel ? null : { nodeId: seg.nodeId, startSeq: seg.startSeq };
                      setSelected(next);
                      onSelectSeq?.(next ? seg.lastSeq : null);
                    }}
                    aria-pressed={isSel}
                    aria-label={t('timelineBarAria', { nodeId: seg.nodeId, status: statusLabel, dur })}
                    title={t('timelineBarTitle', { nodeId: seg.nodeId, status: statusLabel, dur })}
                  >
                    <span className="run-timeline-bar-dur">{dur}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {selectedSeg && (
        <div className="run-timeline-detail card">
          <div className="run-timeline-detail-head">
            <strong>{selectedSeg.nodeId}</strong>
            {/* Status class = colored TEXT, never a status-color fill (DESIGN.md
                §3 rule 3; the old inline background over the badge's muted ink
                failed AA — UX-ASSESSMENT BLD-2). */}
            <span className={`status-badge ${selectedSeg.status}`}>
              {t(SEG_STATUS_KEYS[selectedSeg.status])}
            </span>
            {onForkFrom && (
              <Button
                variant="secondary" className="u-ml-auto u-pad-2x8 u-fs-11"
                onClick={() => onForkFrom(selectedSeg.lastSeq)}
                title={t('timelineForkSegmentTitle')}
              >
                {t('timelineForkFromSeq', { seq: formatNumber(selectedSeg.lastSeq) })}
              </Button>
            )}
          </div>
          {selectedSeg.events.map((ev) => (
            <div className="event" key={ev.eventId}>
              <span className="event-seq">#{ev.sequence}</span>
              <span className="event-type">{ev.type}</span>
              {ev.payload != null && Object.keys(ev.payload as object).length > 0 && (
                <details>
                  <summary className="muted">{t('payloadSummary')}</summary>
                  {/* TOCU-1 (ADR 0604) — the same disclosure as the step
                      inspector; both render `ev.payload` raw, so both need it.
                      NO `announce` (review M10): this sits inside a COLLAPSED
                      `<details>`, whose children mount while closed, so
                      announcing here spoke about unopened content — and, because
                      `ui/announce.tsx` holds a single polite message, N events
                      collapsed into one orphaned count. The step inspector owns
                      the announcement. */}
                  <CompactionNotice markers={markersByEventId.get(ev.eventId) ?? { elidedRows: 0, emptiedFields: [] }} />
                  <pre>{JSON.stringify(ev.payload, null, 2)}</pre>
                </details>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

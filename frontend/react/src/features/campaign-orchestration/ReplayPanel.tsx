/**
 * ADR 0960 D4 — "Replay this run" and "Fork from here" for one campaign run.
 *
 * Replay is the existing `:fork` (mode `replay`): deterministic, LLM calls served
 * from the invocation log and side-effect steps reproducing the source outcome,
 * so it spends, sends and publishes nothing. When the replay ends, the panel
 * reads `:diff` against the source and says whether every step matched — the
 * only expected difference is who started each run (`run.started`). A reader who
 * may not see the results is told the steps match, never that the results do (#4543).
 *
 * A branch fork RE-EXECUTES effects. ADR 0960 D4 required ADR 0942's fork
 * posture (every external effect held for approval on a branch fork) before the
 * cockpit offers one. That posture is built (ADR 0942 D10.4: `forkMode:'branch'`
 * makes the run attended, `floor:attended_fork`), so (AGT-04):
 *   - a FAILED run offers "Resume from the failed step": a branch fork cut just
 *     before the failed step's first attempt, so finished steps are kept and the
 *     failed step runs again (`resumePointOf`);
 *   - any run links to its run page, where a branch from any step already exists.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { RunDiffResponse } from '@openwop/openwop';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { InlineState } from '../../ui/InlineState.js';
import { bound, clientObserving, forkRun, getRun, pollEvents } from '../../client/runsClient.js';
import { confirm } from '../../ui/confirm.js';

/** RFC 0054 `GET /v1/runs/{runId}:diff?against=`. Kept here, not in the eagerly
 *  loaded runs client, so the entry chunk does not carry it. `resultsWithheld`: the host
 *  left the results out of the comparison (it says so in a header, the body is closed). */
export async function diffRuns(runId: string, against: string): Promise<{ diff: RunDiffResponse; resultsWithheld: boolean } | null> {
  let resultsWithheld = false;
  const observed = clientObserving((res) => { resultsWithheld = res.headers.get('X-Run-Results-Withheld') === 'true'; });
  const diff = await observed.runs.diff(await bound(runId), await bound(against));
  return diff ? { diff, resultsWithheld } : null;
}

type Replay =
  | { kind: 'idle' }
  | { kind: 'running'; forkId?: string }
  | { kind: 'done'; forkId: string; matched: boolean; resultsWithheld: boolean; divergedAtSeq: number | null }
  | { kind: 'failed'; forkId?: string };

const TERMINAL = ['completed', 'failed', 'cancelled'];

/** Where "Resume from the failed step" cuts a failed run. */
export interface ResumePoint { fromSeq: number; nodeId: string }

/**
 * AGT-04 — the fork point that re-runs the step a run failed on and keeps every
 * step that finished. `:fork` copies the events BEFORE `fromSeq` and folds them
 * the way `snapshotFromEventPrefix` does, so a step with no event before the cut
 * runs again, and a step whose last copied event is `node.failed` is restored as
 * failed and does not.
 *
 * The cut is the step's FIRST attempt, not its last: cutting before a retry leaves the earlier `node.failed` in the copied
 * history, so the fork would restore the step as failed and never run it. A step
 * that succeeded earlier in the run (a loop) has no safe cut here, because the
 * copy would restore it as completed; that run has no resume point. Of several
 * failed steps, the earliest cut wins, so every one of them runs again. A
 * reinvoke after a suspension is a second `node.started` in the same attempt;
 * only the chain's first start matters, so it needs no special case.
 */
export function resumePointOf(events: ReadonlyArray<{ type: string; sequence: number; nodeId?: string | undefined }>): ResumePoint | null {
  const chainStart = new Map<string, number>();
  const everCompleted = new Set<string>();
  const failed = new Set<string>();
  for (const ev of [...events].sort((a, b) => a.sequence - b.sequence)) {
    const id = ev.nodeId;
    if (!id) continue;
    if (ev.type === 'node.started') {
      if (!chainStart.has(id)) chainStart.set(id, ev.sequence);
      failed.delete(id);
    } else if (ev.type === 'node.completed') {
      failed.delete(id);
      everCompleted.add(id);
    } else if (ev.type === 'node.failed') {
      failed.add(id);
    }
  }
  let best: ResumePoint | null = null;
  for (const id of failed) {
    if (everCompleted.has(id)) return null;
    const seq = chainStart.get(id);
    if (seq === undefined) return null; // a failure with no start: nothing to cut before
    if (!best || seq < best.fromSeq) best = { fromSeq: seq, nodeId: id };
  }
  return best;
}

/** The run's whole event log, page by page (bounded). */
async function allEvents(runId: string): Promise<Array<{ type: string; sequence: number; nodeId?: string | undefined }>> {
  const out: Array<{ type: string; sequence: number; nodeId?: string | undefined }> = [];
  let after = -1;
  for (let page = 0; page < 50; page++) {
    const res = await pollEvents(runId, after);
    if (res.events.length === 0) return out;
    for (const e of res.events) {
      out.push({ type: e.type, sequence: e.sequence, nodeId: typeof e.nodeId === 'string' ? e.nodeId : undefined });
      if (e.sequence > after) after = e.sequence;
    }
    if (after >= res.lastSequence) return out;
  }
  throw new Error('event log too long to read here');
}

type Resume =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'started'; forkId: string; nodeId: string }
  | { kind: 'none' }
  | { kind: 'failed'; message: string };
const POLL_MS = 1_000;
const MAX_POLLS = 300;

/** True when the replay matched: no step differs and the end states agree. The
 *  fork's own `run.started` (its owner) is the one expected difference. */
export function replayMatched(diff: RunDiffResponse): boolean {
  const onlyStart = diff.eventDiffs.every((d) => {
    const a = (d as { aEvent?: { type?: string } }).aEvent?.type;
    const b = (d as { bEvent?: { type?: string } }).bEvent?.type;
    return a === 'run.started' && b === 'run.started';
  });
  return onlyStart && Object.keys(diff.stateDiff ?? {}).length === 0;
}

export function ReplayPanel({ runId, runStatus }: { runId: string; runStatus?: string | undefined }): JSX.Element {
  return <ReplayForRun key={runId} runId={runId} runStatus={runStatus} />;
}

function ReplayForRun({ runId, runStatus }: { runId: string; runStatus?: string | undefined }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [replay, setReplay] = useState<Replay>({ kind: 'idle' });
  const [resume, setResume] = useState<Resume>({ kind: 'idle' });
  // One replay per click (the ADR 0772 run-page precedent): a ref holds before React re-renders.
  const inFlight = useRef(false);
  // Polling stops when the panel goes away (another run picked, the page left).
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const finished = runStatus !== undefined && TERMINAL.includes(runStatus);

  const start = async (): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setReplay({ kind: 'running' });
    let forkId: string | undefined;
    try {
      forkId = (await forkRun(runId, { fromSeq: 0, mode: 'replay' })).runId;
      if (!alive.current) return;
      setReplay({ kind: 'running', forkId });
      let status = '';
      for (let i = 0; i < MAX_POLLS && !TERMINAL.includes(status); i++) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        if (!alive.current) return;
        status = (await getRun(forkId)).status;
      }
      if (!TERMINAL.includes(status)) throw new Error('replay still running');
      if (!alive.current) return;
      const compared = await diffRuns(runId, forkId);
      if (!compared) throw new Error('no diff');
      if (!alive.current) return;
      const { diff, resultsWithheld } = compared;
      setReplay({ kind: 'done', forkId, matched: replayMatched(diff), resultsWithheld, divergedAtSeq: diff.divergedAtSeq });
    } catch {
      if (!alive.current) return;
      setReplay({ kind: 'failed', ...(forkId ? { forkId } : {}) });
    } finally {
      inFlight.current = false;
    }
  };

  const forkLink = (id: string) => <Link className="inline-link" to={`/runs/${encodeURIComponent(id)}`}>{t('replayOpenFork')}</Link>;

  // The button is disabled while `working` (and while a replay runs), which is
  // what stops a second click; the replay's ref is not needed here.
  const resumeFailed = async (): Promise<void> => {
    setResume({ kind: 'working' });
    try {
      const point = resumePointOf(await allEvents(runId));
      if (!alive.current) return;
      if (!point) { setResume({ kind: 'none' }); return; }
      const ok = await confirm({
        title: t('resumeConfirmTitle'),
        body: t('resumeConfirmBody', { step: point.nodeId }),
        confirmLabel: t('resumeConfirmAction'),
      });
      if (!alive.current) return;
      if (!ok) { setResume({ kind: 'idle' }); return; }
      const res = await forkRun(runId, { fromSeq: point.fromSeq, mode: 'branch' });
      if (!alive.current) return;
      setResume({ kind: 'started', forkId: res.runId, nodeId: point.nodeId });
    } catch (err) {
      if (!alive.current) return;
      setResume({ kind: 'failed', message: err instanceof Error ? err.message : String(err) });
    }
  };
  const busy = replay.kind === 'running' || resume.kind === 'working';

  return (
    <div className="u-mt-2 u-mb-2">
      <div className="u-flex u-gap-2 u-items-center u-wrap">
        <Button variant="secondary" size="sm" disabled={!finished || busy} onClick={() => void start()}>
          {replay.kind === 'running' ? t('replayRunning') : t('replayRun')}
        </Button>
        {runStatus === 'failed' ? (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void resumeFailed()}>
            {resume.kind === 'working' ? t('resumeWorking') : t('resumeRun')}
          </Button>
        ) : null}
        <Link className="inline-link u-fs-13" to={`/runs/${encodeURIComponent(runId)}`} aria-describedby={`fork-hint-${runId}`}>{t('replayBranch')}</Link>
        <span id={`fork-hint-${runId}`} className="muted u-fs-13">{t('replayBranchHint')}</span>
      </div>
      {!finished ? <p className="muted u-fs-13">{t('replayNeedsFinished')}</p> : null}
      {replay.kind === 'running' ? <InlineState kind="loading" message={t('replayRunning')} /> : null}
      {replay.kind === 'done' && replay.matched && replay.resultsWithheld ? (
        <Notice variant="info" announce={t('replayStepsMatched')}>{t('replayStepsMatched')} {forkLink(replay.forkId)}</Notice>
      ) : null}
      {replay.kind === 'done' && replay.matched && !replay.resultsWithheld ? (
        <Notice variant="success" announce={t('replayMatched')}>{t('replayMatched')} {forkLink(replay.forkId)}</Notice>
      ) : null}
      {replay.kind === 'done' && !replay.matched ? (
        <Notice variant="warning" announce={t('replayDiverged', { seq: replay.divergedAtSeq ?? 0 })}>
          {t('replayDiverged', { seq: replay.divergedAtSeq ?? 0 })} {forkLink(replay.forkId)}
        </Notice>
      ) : null}
      {resume.kind === 'started' ? (
        <Notice variant="success" announce={t('resumeStarted', { step: resume.nodeId })}>
          {t('resumeStarted', { step: resume.nodeId })}{' '}
          <Link className="inline-link" to={`/runs/${encodeURIComponent(resume.forkId)}?from=${encodeURIComponent(runId)}`}>{t('resumeOpen')}</Link>
        </Notice>
      ) : null}
      {resume.kind === 'none' ? <Notice variant="info" announce={t('resumeNone')}>{t('resumeNone')}</Notice> : null}
      {resume.kind === 'failed' ? (
        <Notice variant="error" announce={t('resumeFailed', { message: resume.message })}>{t('resumeFailed', { message: resume.message })}</Notice>
      ) : null}
      {replay.kind === 'failed' ? (
        <Notice variant="error" announce={t('replayFailed')}>{t('replayFailed')} {replay.forkId ? forkLink(replay.forkId) : null}</Notice>
      ) : null}
    </div>
  );
}

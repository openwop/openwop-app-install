/**
 * ADR 1254 D2 (B6) — `feature.campaign-journeys.nodes.wait`, the journey wait of
 * up to 365 days, through the REAL executor and the REAL timer sweep.
 *
 *  - `duration` parks the run on a `timer` interrupt whose deadline is
 *    `createdAt + seconds` (`timerDeadlineMs`), with the FIXED resume key;
 *  - the sweep past the deadline resumes it, the node does not re-suspend (the
 *    fixed key short-circuits on the persisted resolution), and the run completes;
 *  - a `:fork` taken while waiting inherits the same frozen deadline;
 *  - a past `until` succeeds at once; no `ctx.suspend` fails typed.
 *
 * Sabotage witnessed: a resume key derived from the deadline (or none) reds
 * "resumes" (the node re-parks on a new key, so the run never completes); the
 * 365-day bound dropped reds "bounds"; the past-`until` short-circuit dropped
 * reds "past until".
 *
 * unique-kill: packs/feature.campaign-journeys.nodes/index.mjs — the wait node deriving its resume key from the deadline (or using none), so the sweep resumes it onto a new park and the run never completes
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import type { InterruptRecord } from '../src/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { sweepDueTimers, timerDeadlineMs } from '../src/executor/timerResume.js';
import { timerResumeContinuation } from '../src/routes/interrupts.js';
import { getEventLog } from '../src/executor/eventLog.js';
import { bareRunId } from './support/bareRunId.js';
import * as pack from '../../../packs/feature.campaign-journeys.nodes/index.mjs';

let BASE = '';
let server: http.Server;
let storage: Storage;
let hostSuite: HostAdapterSuite;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage; hostSuite = app.locals.hostSuite;
  const d = getToggleDefault('campaign-journeys'); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });
}, 120_000);
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

describe('journey wait — the node in isolation', () => {
  it('past until: succeeds at once, without parking (the park signal is declined)', async () => {
    const parkSignal = Object.assign(new Error('suspend:timer:journey-wait'), { name: 'SuspendSignal' });
    const suspend = vi.fn().mockRejectedValue(parkSignal);
    const until = '2020-01-01T00:00:00Z';
    expect(await pack.wait({ config: { mode: 'until', timestamp: until }, inputs: {}, suspend }))
      .toEqual({ status: 'success', outputs: { waited: false, reason: 'in_past', mode: 'until', until } });
  });

  it('past until on RE-ENTRY (the timer fired): reports the wait, not in_past', async () => {
    const suspend = vi.fn().mockResolvedValue({ elapsed: true, reason: 'timer' });
    const until = '2020-01-01T00:00:00Z';
    expect(await pack.wait({ config: { mode: 'until' }, inputs: { until }, suspend }))
      .toEqual({ status: 'success', outputs: { waited: true, mode: 'until', until } });
    expect(suspend).toHaveBeenCalledWith({ kind: 'until', timestamp: until, resumeKey: 'journey-wait' });
  });

  it('an edge-delivered `until` beats the configured timestamp', async () => {
    const suspend = vi.fn().mockResolvedValue({ elapsed: true });
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    await pack.wait({ config: { mode: 'until', timestamp: '2099-01-01T00:00:00Z' }, inputs: { until: soon }, suspend });
    expect(suspend).toHaveBeenCalledWith({ kind: 'until', timestamp: soon, resumeKey: 'journey-wait' });
  });

  it('no ctx.suspend: fails typed host_capability_missing', async () => {
    expect(await pack.wait({ config: { mode: 'duration', seconds: 3600 }, inputs: {} }))
      .toMatchObject({ status: 'failed', error: { code: 'host_capability_missing' } });
  });

  it('bounds: 60 s to 365 days; an invalid until is a validation_error before any suspend', async () => {
    const suspend = vi.fn().mockResolvedValue({ elapsed: true });
    for (const seconds of [59, 31_536_001, 1.5, '3600']) {
      expect(await pack.wait({ config: { mode: 'duration', seconds }, inputs: {}, suspend }), String(seconds))
        .toMatchObject({ status: 'failed', error: { code: 'validation_error' } });
    }
    expect(await pack.wait({ config: { mode: 'until', timestamp: 'tomorrow' }, inputs: {}, suspend }))
      .toMatchObject({ status: 'failed', error: { code: 'validation_error' } });
    expect(await pack.wait({ config: { mode: 'until', timestamp: new Date(Date.now() + 400 * 86_400_000).toISOString() }, inputs: {}, suspend }))
      .toMatchObject({ status: 'failed', error: { code: 'validation_error' } });
    expect(suspend).not.toHaveBeenCalled();
    expect(await pack.wait({ config: { mode: 'duration', seconds: 31_536_000 }, inputs: {}, suspend }))
      .toEqual({ status: 'success', outputs: { waited: true, mode: 'duration', seconds: 31_536_000 } });
  });
});

function client(): (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }> {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (res.status === 204 ? {} : await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
}

describe('journey wait — the real executor and the real timer sweep', () => {
  it('parks on a frozen 3-day timer, a fork inherits it, and the sweep resumes it to completion', async () => {
    const SECONDS = 259_200; // three days: past core.flow.wait's one-day cap
    const workflowId = `wf.adr1254-wait.${randomBytes(3).toString('hex')}`;
    registerWorkflow({
      workflowId,
      nodes: [
        { nodeId: 'wait', typeId: 'feature.campaign-journeys.nodes.wait', config: { mode: 'duration', seconds: SECONDS } },
        { nodeId: 'after', typeId: 'core.flow.noop' },
      ],
      edges: [{ edgeId: 'wait-after', sourceNodeId: 'wait', targetNodeId: 'after' }],
    });
    const call = client();
    expect((await call('POST', '/host/openwop-app/test/login', { email: `jw-${randomBytes(3).toString('hex')}@acme.test`, tenantId: `org:jw-${randomBytes(3).toString('hex')}` })).status).toBe(201);
    const create = await call('POST', '/runs', { workflowId, inputs: {} });
    expect(create.status, JSON.stringify(create.body)).toBe(201);
    const runId = String(create.body.runId);
    const until = async (id: string, done: (s: string) => boolean): Promise<string> => {
      for (let i = 0; i < 200; i++) {
        const s = String((await call('GET', `/runs/${id}`)).body.status);
        if (done(s)) return s;
        await new Promise((r) => setTimeout(r, 25));
      }
      return 'timeout';
    };
    const parkedOrDone = (s: string): boolean => s.startsWith('waiting') || ['completed', 'failed', 'cancelled'].includes(s);
    expect(await until(runId, parkedOrDone)).toMatch(/^waiting/);

    const interrupts = async (id: string) => ((await call('GET', `/host/openwop-app/runs/${bareRunId(id)}/interrupts`)).body.interrupts ?? []) as InterruptRecord[];
    const [timer] = await interrupts(runId);
    expect(timer).toMatchObject({ kind: 'timer', data: { kind: 'duration', seconds: SECONDS, resumeKey: 'journey-wait' } });
    const deadline = timerDeadlineMs(timer!);
    expect(deadline).toBe(Date.parse(timer!.createdAt) + SECONDS * 1000);

    // A fork taken while waiting inherits the frozen deadline.
    const marker = await getEventLog().append({ runId: bareRunId(runId), type: 'log.message', payload: { message: 'adr1254 fork point' } });
    const forked = await call('POST', `/runs/${runId}:fork`, { mode: 'replay', fromSeq: marker.sequence });
    expect(forked.status, JSON.stringify(forked.body)).toBe(201);
    const forkId = String(forked.body.runId);
    expect(await until(forkId, parkedOrDone)).toMatch(/^waiting/);
    const [forkTimer] = await interrupts(forkId);
    expect(forkTimer).toMatchObject({ kind: 'timer', data: { kind: 'duration', seconds: SECONDS } });
    expect(timerDeadlineMs(forkTimer!)).toBe(deadline);

    // Not due a day early.
    expect(await sweepDueTimers(storage, timerResumeContinuation(storage, hostSuite), deadline! - 86_400_000)).toBe(0);
    // Past the deadline: the original run resumes once and completes (the fork too).
    const later = deadline! + 1000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(later);
      expect(await sweepDueTimers(storage, timerResumeContinuation(storage, hostSuite), later)).toBeGreaterThanOrEqual(1);
    } finally { vi.useRealTimers(); }
    const terminal = (s: string): boolean => ['completed', 'failed', 'cancelled'].includes(s);
    expect(await until(runId, terminal)).toBe('completed');

    const bundle = (await call('GET', `/host/openwop-app/runs/${bareRunId(runId)}/debug-bundle`)).body;
    const completed = ((bundle.events ?? []) as Array<{ type?: string; nodeId?: string; payload?: { outputs?: unknown } }>)
      .filter((e) => e.type === 'node.completed');
    expect(completed.map((e) => e.nodeId), 'the wait completed once (no re-park) and the run went on').toEqual(['wait', 'after']);
    expect(completed[0]?.payload?.outputs).toEqual({ waited: true, mode: 'duration', seconds: SECONDS });
    // No second timer was raised on re-entry: the sweep resolved the one timer,
    // so a re-park would be the only way an open timer could remain.
    expect((await interrupts(runId)).filter((i) => i.kind === 'timer')).toHaveLength(0);
  });
});

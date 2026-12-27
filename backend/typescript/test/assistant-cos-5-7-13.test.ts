/**
 * Born-red witnesses for three Assistant / Chief-of-Staff Blockers
 * (docs/steward/CODEBASE-ASSESSMENT.md):
 *
 *   COS-5  — `enableLoop` validates a caller-supplied cron at the ONE
 *            composition owner. An unparseable expression is a typed 400 that
 *            persists NO job (today the route 200s with `{enabled:true}` over a
 *            job that can never fire); a valid-but-rare expression still enables
 *            (it is NOT rejected by a `computeNextFire`-style guard).
 *   COS-7  — the remaining cross-tenant `.list()` scans read through the
 *            bounded per-tenant index (`listForTenantIndexed`) instead. Five when
 *            filed; FOUR now — `listProjects` retired with the assistant:project
 *            model (ADR 0820 §8 item 4). All four are asserted.
 *   COS-13 — `loops.ts` emits named observability events for loop
 *            enable/disable. (The capability bootstrap-failure event is asserted
 *            in `assistant-cos-15.test.ts`, which forces that branch.)
 *
 * Sabotage-witnessed (/grade-tests w11): making the enableLoop cron guard reject
 * every caller-supplied cron reds the two accept cases; un-mapping
 * `schedule_horizon_exceeded` reds the 30-February case; a `.list()` scan in any
 * of the four listers reds the COS-7 case; renaming either log event reds its case.
 * Honest ceiling: removing ONLY the enableLoop `parseCron` guard leaves the
 * unparseable-cron case green — `registerJob` (and `updateJob` on re-enable)
 * refuse `invalid_cron` themselves with the same 400 and persist nothing, so the
 * user-visible behaviour is double-guarded.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { __clearToggleStore } from '../src/host/featureToggles/service.js';
import { getJob, registerJob, resetScheduling } from '../src/host/schedulingService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import {
  __resetAssistantStore,
  listDecisions,
  listMeetings,
  listStakeholders,
} from '../src/features/assistant/assistantService.js';
import { listPendingActions, enqueuePendingAction } from '../src/host/actionQueue/store.js';
import { enableLoop, disableLoop, listLoopStatuses } from '../src/features/assistant/loops.js';

let BASE: string;
let server: http.Server;
const TOKEN = 'dev-token';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await __clearToggleStore();
  await __resetAssistantStore();
  await resetScheduling();
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

async function jf<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...((init.headers as Record<string, string>) ?? {}) },
  });
  const raw = res.status === 204 ? undefined : await res.json();
  return { status: res.status, body: raw as T };
}

/** Capture stdout across an async call (the logger writes JSON lines there). */
async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return lines.join('');
}

describe('COS-5 — enableLoop validates the cron at the composition owner', () => {
  // Each case reads/writes the per-loop job row; start every case from no jobs so
  // the "persists NO job" witness holds in any order.
  beforeEach(async () => { await resetScheduling(); });

  it('rejects an unparseable cron with a 400 and persists NO job', async () => {
    const enable = await jf<{ error?: string }>('/host/openwop-app/assistant/loops/drive-ingest/enable', {
      method: 'POST',
      body: JSON.stringify({ cronExpr: 'not a cron' }),
    });
    expect(enable.status).toBe(400);

    // No inert `enabled:true` job may have been written.
    const after = await jf<{ loops: Array<{ loopId: string; enabled: boolean }> }>('/host/openwop-app/assistant/loops');
    expect(after.body.loops.find((l) => l.loopId === 'drive-ingest')?.enabled).toBe(false);
    // The job row itself does not exist (id shape: assistant:<loopId>:<tenant>).
    expect(await getJob('assistant:drive-ingest:default')).toBeNull();
  });

  it('accepts a valid cron and enables the job', async () => {
    const enable = await jf<{ enabled: boolean; jobId: string }>('/host/openwop-app/assistant/loops/drive-ingest/enable', {
      method: 'POST',
      body: JSON.stringify({ cronExpr: '0 * * * *' }),
    });
    expect(enable.status).toBe(200);
    expect(enable.body.enabled).toBe(true);
    expect((await getJob(enable.body.jobId))?.cronExpr).toBe('0 * * * *');
  });

  it('REFUSES a parseable-but-never-fires cron (0 0 30 2 *) — ADR 0787 D6 corrects COS-5', async () => {
    // CORRECTED (ADR 0787 D6). This test used to REQUIRE the enable, on the
    // grounds that the expression is syntactically valid. But 30 February never
    // fires, so the loop read "On" over a job that could never run — the exact
    // COS-5 defect, one shape over — and RFC 0052 §B.3 says a schedule beyond
    // the horizon is rejected with `schedule_horizon_exceeded`.
    const enable = await jf<{ details?: { reason?: string } }>('/host/openwop-app/assistant/loops/morning-briefing/enable', {
      method: 'POST',
      body: JSON.stringify({ cronExpr: '0 0 30 2 *' }),
    });
    expect(enable.status).toBe(400);
    expect(enable.body.details?.reason).toBe('schedule_horizon_exceeded');
  });

  it('still accepts a valid-but-RARE cron that does fire (yearly: 0 9 1 1 *)', async () => {
    const enable = await jf<{ enabled: boolean }>('/host/openwop-app/assistant/loops/morning-briefing/enable', {
      method: 'POST',
      body: JSON.stringify({ cronExpr: '0 9 1 1 *' }),
    });
    expect(enable.status).toBe(200);
    expect(enable.body.enabled).toBe(true);
  });
});

describe('a loop reads and changes only its own tenant\'s job', () => {
  beforeEach(async () => { await resetScheduling(); });

  it('another tenant\'s job under the loop id is not shown, enabled or disabled', async () => {
    const jobId = 'assistant:morning-briefing:default';
    expect((await registerJob({ jobId, tenantId: 'someone-else', cronExpr: '0 3 * * *', enabled: false })).ok).toBe(true);
    await expect(enableLoop('default', 'morning-briefing', {})).rejects.toMatchObject({ code: 'conflict' });
    expect((await getJob(jobId))?.enabled).toBe(false);

    await resetScheduling();
    expect((await registerJob({ jobId, tenantId: 'someone-else', cronExpr: '0 3 * * *' })).ok).toBe(true);
    expect((await listLoopStatuses('default')).find((l) => l.loopId === 'morning-briefing')?.enabled).toBe(false);
    expect(await disableLoop('default', 'morning-briefing')).toBeNull();
    expect((await getJob(jobId))?.enabled).toBe(true);
  });
});

describe('COS-7 — the entity listers read through the bounded per-tenant index', () => {
  it('listPendingActions reads the bounded per-tenant index (tenant-isolated, no cross-tenant .list())', async () => {
    await enqueuePendingAction('cos7-A', { kind: 'email.send', draft: 'hi A', payload: { to: ['a@x.test'] } });
    await enqueuePendingAction('cos7-B', { kind: 'email.send', draft: 'hi B', payload: { to: ['b@x.test'] } });

    await listPendingActions('cos7-A'); // warm

    const listSpy = vi.spyOn(DurableCollection.prototype, 'list');
    const indexedSpy = vi.spyOn(DurableCollection.prototype, 'listForTenantIndexed');
    try {
      const rows = await listPendingActions('cos7-A');
      expect(rows.map((a) => a.draft)).toEqual(['hi A']);
      expect(indexedSpy).toHaveBeenCalled();
      expect(listSpy).not.toHaveBeenCalled();
      // The other three COS-7 listers — each, on its own, reads the index and never scans.
      for (const [name, read] of [
        ['listDecisions', () => listDecisions('cos7-A')],
        ['listMeetings', () => listMeetings('cos7-A')],
        ['listStakeholders', () => listStakeholders('cos7-A')],
      ] as const) {
        // Warm first, as above: the one-time per-process `ensureTenantIndex` backfill
        // legitimately scans once; the claim is about every read after it.
        await read();
        indexedSpy.mockClear();
        listSpy.mockClear();
        await read();
        expect(indexedSpy, `${name} reads the per-tenant index`).toHaveBeenCalled();
        expect(listSpy, `${name} never scans the whole collection`).not.toHaveBeenCalled();
      }
    } finally {
      listSpy.mockRestore();
      indexedSpy.mockRestore();
    }
  });
});

describe('COS-13 — named observability on loop enable/disable', () => {
  it('enableLoop emits a named event (today loops.ts emits nothing)', async () => {
    const out = await captureStdout(async () => {
      await enableLoop('default', 'calendar-ingest', { actingUserId: 'user:cos13', cronExpr: '0 7 * * *' });
    });
    expect(out).toContain('assistant_loop_enabled');
    expect(out).toContain('features.assistant.loops');
  });

  it('disableLoop emits a named event', async () => {
    // Standalone: a job must exist for disable to act on (and so to log).
    await enableLoop('default', 'calendar-ingest', { actingUserId: 'user:cos13', cronExpr: '0 7 * * *' });
    const out = await captureStdout(async () => {
      await disableLoop('default', 'calendar-ingest');
    });
    expect(out).toContain('assistant_loop_disabled');
  });
});

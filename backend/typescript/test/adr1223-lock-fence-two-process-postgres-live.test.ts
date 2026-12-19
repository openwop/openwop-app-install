/**
 * ADR 1223 P4 (D7, CON-3) — the tenant operation lock fence across REAL OS
 * processes on a REAL Postgres. Opt-in lane only (`npm run ci:pg-live`, ADR
 * 1200 SEC-6), where a skip fails the file; `npm run ci` skips it.
 *
 * Each holder is its own OS process (`test/support/lockFenceProcess.ts`): the
 * real Postgres adapter, a real `DurableCollection`, IPC to this file.
 *
 *   1. A paused holder's write is refused. A takes `f:<uuid>` fenced (TTL
 *      500 ms), passes `assertHeld`, and is SIGSTOPped: its heartbeat stops
 *      with it. After 1.5 s B steals the lock (generation + 1), writes R = 'B'
 *      and keeps holding. A is SIGCONTed and told to write R = 'A'. A's write
 *      throws `TenantOpLockLostError`; R stays 'B'; B still holds the lock; A
 *      counted one refusal.
 *   2. Ordered before: B is paused BETWEEN its token steal and its generation
 *      bump. A's write lands (the generation is still A's), and B, once it
 *      bumps, reads R = 'A' before it writes.
 *   3. A tight loop, 200 rounds, in this process with two pools: A writes as
 *      fast as it can under a fenced lease while B steals and bumps the
 *      generation, then reads R. No write of A may land after B's bump has
 *      returned (B's read right after the bump equals R once A has stopped).
 *   4. The merge-level cases (ADR 1223 P3, D7 third and fourth) on this real
 *      Postgres: `test/support/lockFenceMergeCases.ts`.
 *   5. Tenant teardown and the lock rows (ADR 1223 D5/N1), on this real
 *      Postgres: `test/support/lockFenceTeardownCase.ts`.
 *
 * Sabotage-witnessed (2026-12-10, local Postgres 15.20, `npm run ci:pg-live`):
 *   - `OPENWOP_TENANT_OP_FENCE=off` in A's environment reds case 1 (A's
 *     write lands: "expected 'wrote' to be 'refused'");
 *   - dropping `FOR SHARE` from the Postgres adapter's fence read reds case 3
 *     (142 of 200 rounds had a write of A land after B's bump returned). Cases
 *     1 and 2 stay green under that sabotage: a paused holder cannot race, so
 *     they cannot see the row lock.
 *   Both runs: 1 failed | 5 passed. The unsabotaged run: 6 passed, 0 skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { TenantOpLockLostError, withTenantOpLock } from '../src/host/tenantOpLock.js';
import { registerMergeFenceCases } from './support/lockFenceMergeCases.js';
import { registerTeardownCase } from './support/lockFenceTeardownCase.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
const HERE = import.meta.dirname;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

if (!dsn) {
  process.stderr.write('[adr1223-lock-fence-two-process-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.\n');
}

interface Msg { ready?: boolean; event?: string; error?: string; step?: string | null; value?: string | null; refused?: number; held?: boolean; generation?: number }
interface Proc { proc: ChildProcess; send: (m: Record<string, unknown>) => void; next: (...events: string[]) => Promise<Msg>; kill: () => Promise<void> }

async function startProc(name: string, row: string, extraEnv: Record<string, string> = {}): Promise<Proc> {
  const proc = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'support', 'lockFenceProcess.ts')], {
    cwd: join(HERE, '..'),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, LOCK_FENCE_PG_DSN: dsn, LOCK_FENCE_NAME: name, LOCK_FENCE_ROW: row, OPENWOP_LOG_LEVEL: 'error', NODE_ENV: 'test', ...extraEnv },
  });
  let stderr = '';
  proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
  const inbox: Msg[] = [];
  const waiting: Array<{ events: string[]; resolve: (m: Msg) => void }> = [];
  const keyOf = (m: Msg): string => (m.ready ? 'ready' : (m.event ?? ''));
  proc.on('message', (m: Msg) => {
    const i = waiting.findIndex((w) => w.events.includes(keyOf(m)));
    if (i >= 0) { const [w] = waiting.splice(i, 1); w!.resolve(m); } else inbox.push(m);
  });
  /** The next message whose event is one of `events` (one waiter, one timer). */
  const next = (...events: string[]): Promise<Msg> => {
    const i = inbox.findIndex((m) => events.includes(keyOf(m)));
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name}: no '${events.join('|')}' in 60 s:\n${stderr.slice(-2000)}`)), 60_000);
      waiting.push({ events, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  };
  await next('ready');
  return {
    proc,
    send: (m) => { proc.send(m); },
    next,
    kill: () => new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) { resolve(); return; }
      proc.once('exit', () => resolve());
      proc.kill('SIGCONT');
      proc.kill('SIGKILL');
    }),
  };
}

let reader: Storage | null = null;
const procs: Proc[] = [];

beforeAll(async () => {
  if (dsn) reader = await openStorage(dsn); // runs the migrations once, before any child opens
});

afterAll(async () => {
  for (const p of procs) await p.kill();
  await reader?.close();
});

const rowValue = async (row: string): Promise<string | null> => {
  const raw = await reader!.kvGet(`hostext:adr1223:fence:${row}`);
  return raw === null ? null : (JSON.parse(raw) as { by: string }).by;
};

describe.skipIf(!dsn)('ADR 1223 D7 — two OS processes on real Postgres', () => {
  it('1. a holder SIGSTOPped past its TTL is refused when it resumes and writes', async () => {
    const key = `f:${randomUUID()}`;
    const row = `R-${randomUUID()}`;
    const a = await startProc('A', row);
    const b = await startProc('B', row);
    procs.push(a, b);
    a.send({ cmd: 'hold', key, ttlMs: 500 });
    const checked = await a.next('checked');
    a.proc.kill('SIGSTOP'); // a real paused holder: its heartbeat stops with it
    await sleep(1_500);
    b.send({ cmd: 'take', key, ttlMs: 500 });
    const bRead = await b.next('read');
    expect(bRead.generation).toBe(checked.generation! + 1); // a steal: generation + 1
    await b.next('wrote');
    expect(await rowValue(row)).toBe('B');
    const bToken = await reader!.kvGet(key);

    a.proc.kill('SIGCONT');
    a.send({ cmd: 'go' });
    const aOut = await a.next('refused', 'wrote');
    expect(aOut.event).toBe('refused');
    expect(aOut.error).toBe('TenantOpLockLostError');
    expect(aOut.step).toBe('write:adr1223:fence');
    const aDone = await a.next('done');
    expect(aDone.refused).toBe(1);
    expect(await rowValue(row)).toBe('B');
    // A's release did not free B's lock: B's own token (renewed or not) is still there.
    const lockNow = await reader!.kvGet(key);
    expect(lockNow).not.toBe('released');
    expect(lockNow!.slice(lockNow!.indexOf(':'))).toBe(bToken!.slice(bToken!.indexOf(':')));

    b.send({ cmd: 'finish' });
    expect((await b.next('done')).held).toBe(true);
    expect(await reader!.kvGet(key)).toBe('released');
  }, 90_000);

  it('2. a write made between the new holder\'s token steal and its generation bump lands, and the new holder reads it', async () => {
    const key = `f:${randomUUID()}`;
    const row = `R-${randomUUID()}`;
    const a = await startProc('A', row);
    const b = await startProc('B', row);
    procs.push(a, b);
    a.send({ cmd: 'hold', key, ttlMs: 500 });
    await a.next('checked');
    a.proc.kill('SIGSTOP');
    await sleep(1_500);
    b.send({ cmd: 'take', key, ttlMs: 500, pauseBeforeBump: true });
    await b.next('stolen'); // B holds the token; the generation is still A's
    a.proc.kill('SIGCONT');
    a.send({ cmd: 'go' });
    expect((await a.next('refused', 'wrote')).event).toBe('wrote');
    expect(await rowValue(row)).toBe('A');
    b.send({ cmd: 'resume' });
    const bRead = await b.next('read');
    expect(bRead.value).toBe('A'); // ordered before everything B reads
    await b.next('wrote');
    expect(await rowValue(row)).toBe('B');
    b.send({ cmd: 'finish' });
    await b.next('done');
    expect((await a.next('done')).refused).toBe(0);
  }, 90_000);

  it('3. tight loop, 200 rounds: no fenced write lands after the new holder\'s generation bump returns', async () => {
    const second = await openStorage(dsn!); // B's own pool: a second connection set
    const rows = new DurableCollection<{ id: string; by: string }>('adr1223:race', (r) => r.id);
    initHostExtPersistence(reader!);
    let violations = 0;
    let refusedRounds = 0;
    try {
      for (let round = 0; round < 200; round += 1) {
        const key = `f:race:${randomUUID()}`;
        const id = `r${round}-${randomUUID()}`;
        const rowKey = `hostext:adr1223:race:${id}`;
        const aLoop = withTenantOpLock(reader!, key, 60_000, async () => {
          let n = 0;
          try {
            for (; n < 5_000; n += 1) await rows.put({ id, by: `A-${n}` });
          } catch (err) {
            if (!(err instanceof TenantOpLockLostError)) throw err;
            return { n, refused: true };
          }
          return { n, refused: false };
        }, { fenced: true });
        // B waits for A's first write, then takes the lock: a new token, then the
        // generation bump, exactly the order `withTenantOpLock` uses.
        while ((await second.kvGet(rowKey)) === null) { /* A has not written yet */ }
        const token = await second.kvGet(key);
        await second.kvCompareAndSwap(key, token, `${Date.now()}:thief`);
        const gen = await second.kvGet(`${key}:generation`);
        const bumped = await second.kvCompareAndSwap(`${key}:generation`, gen, `${Number((gen ?? '0').split(':')[0]) + 1}:thief`);
        expect(bumped.swapped).toBe(true);
        const atBump = await second.kvGet(rowKey);
        const out = await aLoop;
        if (out.held && out.value.refused) refusedRounds += 1;
        const afterA = await second.kvGet(rowKey);
        if (afterA !== atBump) violations += 1;
      }
    } finally {
      await second.close();
    }
    expect(refusedRounds).toBe(200); // the fence engaged in every round
    expect(violations).toBe(0);
  }, 300_000);
});

describe.skipIf(!dsn)('ADR 1223 P3 cases on real Postgres', () => {
  registerMergeFenceCases('postgres (live)', async () => {
    if (!reader) throw new Error('live storage not opened');
    return reader;
  });
});

describe.skipIf(!dsn)('ADR 1223 D5/N1 teardown case on real Postgres', () => {
  registerTeardownCase('postgres (live)', async () => {
    if (!reader) throw new Error('live storage not opened');
    return reader;
  });
});

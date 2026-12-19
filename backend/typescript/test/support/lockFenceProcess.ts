/**
 * One OS process holding (or taking) a tenant operation lock on a shared
 * Postgres, for ADR 1223's two-process test (D7). It opens the REAL Postgres
 * adapter and a REAL `DurableCollection`, and talks to the test over IPC.
 *
 * The parent spawns this file (`node --import tsx`) with `LOCK_FENCE_PG_DSN`
 * set. It sends `{ ready: true }`, then takes ONE role command:
 *
 *   { cmd: 'hold', key, ttlMs }
 *       take `key` FENCED, pass `assertHeld`, send `{ event: 'checked' }`, wait
 *       for `{ cmd: 'go' }`, then write row `R = <name>` and send
 *       `{ event: 'wrote' }` or `{ event: 'refused', error, step }`. After the
 *       lock is released it sends `{ event: 'done', refused: <process count> }`.
 *   { cmd: 'take', key, ttlMs, pauseBeforeBump? }
 *       take `key` FENCED. With `pauseBeforeBump`, the read that starts the
 *       generation bump (after the token CAS has won) first sends
 *       `{ event: 'stolen' }` and waits for `{ cmd: 'resume' }`. Inside the lock
 *       it reads `R` (`{ event: 'read', value }`), writes `R = <name>`
 *       (`{ event: 'wrote' }`), and holds until `{ cmd: 'finish' }`.
 *   { cmd: 'exit' }  exits at once.
 *
 * The process's name is `LOCK_FENCE_NAME`; the row lives in collection
 * `adr1223:fence` under id `LOCK_FENCE_ROW`.
 */
import { openStorage } from '../../src/storage/index.js';
import type { Storage } from '../../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence } from '../../src/host/hostExtPersistence.js';
import { TenantOpLockLostError, tenantOpFenceStats, withTenantOpLock } from '../../src/host/tenantOpLock.js';

const dsn = process.env.LOCK_FENCE_PG_DSN;
const name = process.env.LOCK_FENCE_NAME ?? 'proc';
const rowId = process.env.LOCK_FENCE_ROW ?? 'R';
if (!dsn || !process.send) {
  console.error('lockFenceProcess: needs LOCK_FENCE_PG_DSN and an IPC channel');
  process.exit(2);
}
const send = (m: Record<string, unknown>): void => { process.send!(m); };

interface Command { cmd: 'hold' | 'take' | 'go' | 'resume' | 'finish' | 'exit'; key?: string; ttlMs?: number; pauseBeforeBump?: boolean }

const waiters = new Map<string, () => void>();
const arrived = new Set<string>();
function waitFor(cmd: string): Promise<void> {
  if (arrived.has(cmd)) return Promise.resolve();
  return new Promise((resolve) => { waiters.set(cmd, resolve); });
}

const base = await openStorage(dsn);
let pauseGenerationReadOf: string | null = null;
const storage: Storage = Object.assign({}, base, {
  async kvGet(key: string, onVersion?: (v: number) => void): Promise<string | null> {
    if (pauseGenerationReadOf !== null && key === `${pauseGenerationReadOf}:generation`) {
      pauseGenerationReadOf = null;
      send({ event: 'stolen' });
      await waitFor('resume');
    }
    return base.kvGet(key, onVersion);
  },
});
initHostExtPersistence(storage);
const rows = new DurableCollection<{ id: string; by: string }>('adr1223:fence', (r) => r.id);

async function hold(key: string, ttlMs: number): Promise<void> {
  try {
    await withTenantOpLock(storage, key, ttlMs, async (lease) => {
      await lease.assertHeld('adr1223.two-process.check');
      send({ event: 'checked', generation: lease.generation });
      await waitFor('go');
      try {
        await rows.put({ id: rowId, by: name });
        send({ event: 'wrote' });
      } catch (err) {
        send({ event: 'refused', error: err instanceof TenantOpLockLostError ? 'TenantOpLockLostError' : String(err), step: err instanceof TenantOpLockLostError ? err.step : null });
      }
    }, { fenced: true });
  } finally {
    send({ event: 'done', refused: tenantOpFenceStats().refused });
  }
}

async function take(key: string, ttlMs: number, pauseBeforeBump: boolean): Promise<void> {
  if (pauseBeforeBump) pauseGenerationReadOf = key;
  const out = await withTenantOpLock(storage, key, ttlMs, async (lease) => {
    send({ event: 'read', value: (await rows.get(rowId))?.by ?? null, generation: lease.generation });
    await rows.put({ id: rowId, by: name });
    send({ event: 'wrote' });
    await waitFor('finish');
  }, { fenced: true });
  send({ event: 'done', held: out.held, refused: tenantOpFenceStats().refused });
}

process.on('message', (m: Command) => {
  if (m.cmd === 'exit') process.exit(0);
  if (m.cmd === 'hold') { void hold(m.key!, m.ttlMs!).catch((err: unknown) => send({ event: 'error', error: String(err) })); return; }
  if (m.cmd === 'take') { void take(m.key!, m.ttlMs!, m.pauseBeforeBump === true).catch((err: unknown) => send({ event: 'error', error: String(err) })); return; }
  arrived.add(m.cmd);
  const w = waiters.get(m.cmd);
  if (w) { waiters.delete(m.cmd); w(); }
});

send({ ready: true });

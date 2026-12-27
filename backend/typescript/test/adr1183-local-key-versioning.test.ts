/**
 * ADR 1183 — versioned local BYOK key + the re-wrap backfill that lets an
 * operator rotate it without losing a secret.
 *
 * Driven on the REAL in-memory SQLite adapter (`memory://`) and the REAL ADR 1164
 * runner, through the public resolver surface (`setSecret`/`resolveSecret`,
 * `sealHostSecret`, the host OAuth client store).
 *
 * Red when: a new ciphertext stops naming its key (2); a legacy v1 row stops
 * decrypting (1); a v2 row is opened by any key other than the one it names, or
 * an unknown id reads as success/empty (5, 6); the re-wrap leaves a row under the
 * old id, changes a plaintext, or misses the OAuth store (3); a concurrent write
 * during the re-wrap is overwritten (7); an unreadable row lets the job finish
 * (8); an ambiguous keyring boots (9); key material or plaintext reaches a log
 * line (10); a malformed key id echoes any part of itself (11); a v2 record
 * opens on any row other than the one it was written for (12); a blocked row
 * hides later blocked rows or stops the walk (13); a cross-row legacy v1 copy
 * (two rows sharing `iv` and `ct`) is sealed to the row it sits in (13c —
 * witness: pass an empty `duplicates` set to `rewrapRow`; both copies become v2);
 * a database backed up before the rotation stops opening with key 2 + key 1 as
 * previous, or opens without key 1 (3c, the ADR 1218 D5 local-key drill steps 2, 6, 7).
 *
 * 13c NOT RUN when written (ADR 1190 review on #6419): the shared heavy slot was
 * held by a peer's merge train. It is the intended probe, not a recorded result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import pg from 'pg';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Storage } from '../src/storage/storage.js';
import type { EncryptedRecord } from '../src/byok/encryption.js';
import type { BackfillSliceOutcome } from '../src/host/backfill/backfillRunner.js';

const logCalls: unknown[][] = [];
/**
 * Every line the REAL logger wrote to stdout/stderr during the test. The vi.mock
 * above only reaches modules this file loads first; when another suite already
 * loaded them in the same worker (`--no-isolate`), the real logger is the one
 * bound, so the assertions read both sources instead of depending on load order.
 */
const rawOut: string[] = [];

/** The fields of the first log entry with message `msg` matching `pred`, from either source. */
function loggedEntry(msg: string, pred: (f: Record<string, unknown>) => boolean = () => true): Record<string, unknown> | undefined {
  for (const c of logCalls) {
    if (c[0] === msg && pred((c[1] ?? {}) as Record<string, unknown>)) return (c[1] ?? {}) as Record<string, unknown>;
  }
  for (const chunk of rawOut) {
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const o = JSON.parse(line) as Record<string, unknown>;
        if (o.msg === msg && pred(o)) return o;
      } catch { /* not a log line */ }
    }
  }
  return undefined;
}
const allLogText = (): string => JSON.stringify(logCalls) + rawOut.join('');
vi.mock('../src/observability/logger.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  const record = (...args: unknown[]): void => { logCalls.push(args); };
  return { ...orig, createLogger: () => ({ warn: record, error: record, info: record, debug: record }) };
});

const { openStorage } = await import('../src/storage/index.js');
const { initHostExtPersistence } = await import('../src/host/hostExtPersistence.js');
const enc = await import('../src/byok/encryption.js');
const resolver = await import('../src/byok/secretResolver.js');
const rewrap = await import('../src/byok/localKeyRewrap.js');
const runner = await import('../src/host/backfill/backfillRunner.js');
const oauth = await import('../src/features/connections/oauthClientStore.js');

const K1 = '11'.repeat(32);
const K2 = '22'.repeat(32);
const K3 = '33'.repeat(32);
const ENV = ['OPENWOP_BYOK_ENCRYPTION_KEY', 'OPENWOP_BYOK_ENCRYPTION_KEY_ID', 'OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS', 'OPENWOP_BYOK_EPHEMERAL', 'NODE_ENV', rewrap.SECRET_ENVELOPE_MIGRATION_ENV] as const;
const saved: Record<string, string | undefined> = {};
const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

let storage: Storage;
let dir: string;

/** (Re)configure the keyring from env, as a restart with new config would. */
function boot(env: { key: string; id?: string; previous?: string }): void {
  process.env.OPENWOP_BYOK_ENCRYPTION_KEY = env.key;
  if (env.id === undefined) delete process.env.OPENWOP_BYOK_ENCRYPTION_KEY_ID;
  else process.env.OPENWOP_BYOK_ENCRYPTION_KEY_ID = env.id;
  if (env.previous === undefined) delete process.env.OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS;
  else process.env.OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS = env.previous;
  enc.resetCachedMasterKey();
  resolver.clearCache();
  resolver.configureSecretResolver({ storage, dataDir: dir });
}

/** A legacy v1 record exactly as the pre-ADR 1183 code wrote it (no kid, no AAD). */
function legacyV1(plaintext: string, keyHex: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf-8'), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') });
}

const stored = async (ref: string): Promise<Record<string, unknown>> =>
  JSON.parse((await storage.getEncryptedSecret(ref)) ?? 'null') as Record<string, unknown>;

async function runJobToEnd(): Promise<BackfillSliceOutcome> {
  runner.__resetBackfillsForTests();
  rewrap.registerLocalKeyRewrapBackfill();
  const [job] = runner.listRegisteredBackfills();
  return runner.runBackfillSlice(storage, job, { ...noSleep, batchSize: 2 });
}

beforeEach(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  delete process.env.OPENWOP_BYOK_EPHEMERAL;
  delete process.env.NODE_ENV;
  logCalls.length = 0;
  rawOut.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { rawOut.push(String(c)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => { rawOut.push(String(c)); return true; });
  dir = mkdtempSync(join(tmpdir(), 'owp-adr1183-'));
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  runner.__resetBackfillsForTests();
  rewrap.__resetLocalCiphertextStoresForTests();
  oauth.registerOAuthClientLocalCiphertextStore();
  await oauth.__resetOAuthClientStore();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  enc.resetCachedMasterKey();
  resolver.clearCache();
  runner.__resetBackfillsForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe('ADR 1183 — record format', () => {
  it('1. a legacy v1 ciphertext (no key id) still decrypts', async () => {
    boot({ key: K1 });
    await storage.upsertEncryptedSecret('legacy-ref', legacyV1('legacy-plain', K1), new Date().toISOString());
    expect(await resolver.resolveSecret('legacy-ref')).toBe('legacy-plain');
  });

  it('1b. a v1 row written by the PREVIOUS key decrypts after rotation (the only trial-decrypt)', async () => {
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    await storage.upsertEncryptedSecret('legacy-ref', legacyV1('old-plain', K1), new Date().toISOString());
    expect(await resolver.resolveSecret('legacy-ref')).toBe('old-plain');
  });

  it('2. every new ciphertext names its key id (default "1") and a key check value', async () => {
    boot({ key: K1 });
    await resolver.setSecret('new-ref', 'new-plain');
    const rec = await stored('new-ref');
    expect(rec).toMatchObject({ v: 2, kid: '1' });
    expect(rec.kcv).toBe(enc.keyCheckValue(Buffer.from(K1, 'hex')));
    expect(JSON.stringify(rec)).not.toContain('new-plain');

    boot({ key: K2, id: 'k2026-11' });
    await resolver.setSecret('next-ref', 'x');
    expect(await stored('next-ref')).toMatchObject({ v: 2, kid: 'k2026-11' });
  });
});

describe('ADR 1183 — rotation end to end', () => {
  it('3. write under k1 → k2 current + k1 previous → read OK → re-wrap converts all → remove k1 → read OK', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    await resolver.setSecret('b', 'plain-b', { tenantId: 'demo' });
    await storage.upsertEncryptedSecret('c', legacyV1('plain-c', K1), new Date().toISOString());
    await oauth.setHostOAuthClient({ provider: 'google', clientId: 'cid', clientSecret: 'oauth-plain' });

    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect(await resolver.resolveSecret('a')).toBe('plain-a');
    expect(await resolver.resolveSecret('b', { tenantId: 'demo' })).toBe('plain-b');
    expect(await resolver.resolveSecret('c')).toBe('plain-c');
    expect((await oauth.getHostOAuthClient('google'))?.clientSecret).toBe('oauth-plain');
    expect(await rewrap.countRowsNotUnderCurrentKey(storage)).toBe(4);

    const out = await runJobToEnd();
    expect(out.outcome).toBe('done');
    expect(runner.listRegisteredBackfills()[0].id).toBe('byok-local-key-rewrap-to-2');
    expect(await rewrap.countRowsNotUnderCurrentKey(storage)).toBe(0);
    for (const ref of ['a', 'demo::b', 'c']) expect(await stored(ref)).toMatchObject({ v: 2, kid: '2' });
    const report = await runner.reportBackfills(storage);
    expect(report.jobs[0]).toMatchObject({ status: 'done', lastError: null });
    // A strictRemaining job's cheap report says null once done (the runner never
    // claims 0 without counting, ADR 1164 BF-3 on #6314); without that runner change
    // it is 0. Both mean "nothing left": the rows are checked directly below.
    expect([0, null]).toContain(report.jobs[0]!.remaining);

    // Retire k1: every secret still reads, from the re-wrapped rows.
    boot({ key: K2, id: '2' });
    expect(await resolver.resolveSecret('a')).toBe('plain-a');
    expect(await resolver.resolveSecret('b', { tenantId: 'demo' })).toBe('plain-b');
    expect(await resolver.resolveSecret('c')).toBe('plain-c');
    expect((await oauth.getHostOAuthClient('google'))?.clientSecret).toBe('oauth-plain');
  });

  // The drill, once per backend: SQLite always; real Postgres when the ADR 1200
  // lane gives a DSN (a CREATE DATABASE … TEMPLATE copy is the backup there).
  async function keyRotationDrill(backend: {
    open: (which: 'live' | 'backup') => Promise<Storage>;
    snapshot: () => Promise<void>;
  }): Promise<void> {
    const use = async (which: 'live' | 'backup'): Promise<void> => {
      await storage.close();
      storage = await backend.open(which);
      initHostExtPersistence(storage);
    };
    await use('live');

    // Step 1: every kind of row the rotation must carry, under key 1.
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    await resolver.setSecret('b', 'plain-b', { tenantId: 'demo' });
    await storage.upsertEncryptedSecret('c', legacyV1('plain-c', K1), new Date().toISOString());
    await oauth.setHostOAuthClient({ provider: 'google', clientId: 'cid', clientSecret: 'oauth-plain' });
    const readsAll = async (): Promise<void> => {
      expect(await resolver.resolveSecret('a')).toBe('plain-a');
      expect(await resolver.resolveSecret('b', { tenantId: 'demo' })).toBe('plain-b');
      expect(await resolver.resolveSecret('c')).toBe('plain-c');
      expect((await oauth.getHostOAuthClient('google'))?.clientSecret).toBe('oauth-plain');
    };

    // Step 2: the before-rotation backup (taken with the live store closed).
    await storage.close();
    await backend.snapshot();
    storage = await backend.open('live');
    initHostExtPersistence(storage);

    // Steps 3-5: rotate to key 2, re-wrap to done, retire key 1, read again.
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect((await runJobToEnd()).outcome).toBe('done');
    expect(await rewrap.countRowsNotUnderCurrentKey(storage)).toBe(0);
    boot({ key: K2, id: '2' });
    await readsAll();

    // Step 6: the backup's rows are still under key 1, so it needs key 1 as previous.
    await use('backup');
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    await readsAll();

    // Step 7: without key 1 every read of the backup fails typed and resolves to
    // null, never to an empty string.
    boot({ key: K2, id: '2' });
    const record = JSON.parse((await storage.getEncryptedSecret('a'))!) as EncryptedRecord;
    expect(() => enc.decrypt(record, resolver.getLocalKeyring(), enc.byokSecretsBinding('a'))).toThrow(
      expect.objectContaining({ code: 'unknown_key_id', kid: '1' }),
    );
    expect(await resolver.resolveSecret('a')).toBeNull();
    expect(await resolver.resolveSecret('b', { tenantId: 'demo' })).toBeNull();
    expect(await resolver.resolveSecret('c')).toBeNull();
    expect(await oauth.getHostOAuthClient('google')).toBeNull();
    await storage.close();
    storage = await openStorage('memory://');
    initHostExtPersistence(storage);
  }

  it('3c. ADR 1218 D5 drill (SQLite file): a backup from before the rotation opens with key 2 + key 1 as previous, and never without key 1', async () => {
    const path = { live: join(dir, 'live.db'), backup: join(dir, 'before-rotation.db') };
    await keyRotationDrill({
      open: (which) => openStorage(`sqlite://${path[which]}`),
      snapshot: async () => { copyFileSync(path.live, path.backup); },
    });
  });

  const PG_DSN = process.env.OPENWOP_PG_TEST_DSN;
  it.skipIf(!PG_DSN)('3c-pg. the same drill on real Postgres (ADR 1200 lane; skipped without OPENWOP_PG_TEST_DSN)', async () => {
    const stamp = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const name = { live: `krd_live_${stamp}`, backup: `krd_backup_${stamp}` };
    const dsnFor = (db: string): string => { const u = new URL(PG_DSN!); u.pathname = `/${db}`; return u.toString(); };
    const admin = async (sql: string): Promise<void> => {
      const c = new pg.Client({ connectionString: PG_DSN });
      await c.connect();
      try { await c.query(sql); } finally { await c.end(); }
    };
    await admin(`CREATE DATABASE ${name.live}`);
    try {
      await keyRotationDrill({
        open: (which) => openStorage(dsnFor(name[which])),
        snapshot: () => admin(`CREATE DATABASE ${name.backup} TEMPLATE ${name.live}`),
      });
    } finally {
      await admin(`DROP DATABASE IF EXISTS ${name.backup} WITH (FORCE)`);
      await admin(`DROP DATABASE IF EXISTS ${name.live} WITH (FORCE)`);
    }
  }, 60_000);

  it('3b. with a single key the job is not registered: legacy v1 rows stay v1 (rollback-safe)', async () => {
    boot({ key: K1 });
    await storage.upsertEncryptedSecret('c', legacyV1('plain-c', K1), new Date().toISOString());
    runner.__resetBackfillsForTests();
    expect(rewrap.registerLocalKeyRewrapBackfill()).toBe(false);
    expect(runner.listRegisteredBackfills()).toEqual([]);
    expect(await stored('c')).toMatchObject({ v: 1 });
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect(rewrap.registerLocalKeyRewrapBackfill()).toBe(true);
  });

  it('4. the re-wrap job is idempotent: a second run over converted rows changes nothing', async () => {
    boot({ key: K1 });
    await resolver.setSecret('a', 'plain-a');
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    await runJobToEnd();
    const after = await storage.getEncryptedSecret('a');
    const job = rewrap.createLocalKeyRewrapJob();
    const res = await job.runBatch(storage, null, { batchSize: 50 });
    expect(res.cursor).toBeNull();
    expect(await storage.getEncryptedSecret('a')).toBe(after);
  });
});

describe('ADR 1183 — fail closed', () => {
  it('5. a row under an unknown key id fails with a typed error, never an empty secret', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    const record = JSON.parse((await storage.getEncryptedSecret('a'))!) as EncryptedRecord;

    boot({ key: K2, id: '2' }); // k1 removed too early
    expect(() => enc.decrypt(record, resolver.getLocalKeyring(), enc.byokSecretsBinding('a'))).toThrow(
      expect.objectContaining({ name: 'LocalKeyDecryptError', code: 'unknown_key_id', kid: '1' }),
    );
    expect(await resolver.resolveSecret('a')).toBeNull();
    expect(loggedEntry('failed to decrypt BYOK secret')).toMatchObject({ credentialRef: 'a', code: 'unknown_key_id', keyId: '1' });
  });

  it('6. a v2 row is opened ONLY by the key its id names: reusing an id for new material is key_mismatch', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    const record = JSON.parse((await storage.getEncryptedSecret('a'))!) as EncryptedRecord;
    // Operator swapped the key but kept id "1"; the real k1 is still listed under another id.
    boot({ key: K2, id: '1', previous: `old:${K1}` });
    expect(() => enc.decrypt(record, resolver.getLocalKeyring(), enc.byokSecretsBinding('a'))).toThrow(expect.objectContaining({ code: 'key_mismatch' }));
  });

  it('8. an unreadable row BLOCKS the job (typed lastError, never done) until it is resolved', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    await resolver.setSecret('b', 'plain-b');
    boot({ key: K3, id: '3', previous: `2:${K2}` }); // k1 lost
    const out = await runJobToEnd();
    expect(out.outcome).toBe('errored');
    const state = await runner.readBackfillState(storage, 'byok-local-key-rewrap-to-3');
    expect(state.status).not.toBe('done');
    expect(state.lastError).toMatch(/local_key_rewrap_blocked: 2 row\(s\).*byok_secrets:a \(unknown_key_id key "1"\)/);
    // Ask the job directly (with the ring passed explicitly) rather than through
    // `reportBackfills`, which swallows a throwing `remaining()` into `null` and so
    // turned an unrelated failure into "expected null to be 2" in the full suite.
    const job = runner.listRegisteredBackfills().find((j) => j.id === 'byok-local-key-rewrap-to-3');
    expect(job?.remaining, 'the re-wrap job is registered').toBeTypeOf('function');
    await expect(job!.remaining!(storage)).resolves.toBe(2);
    expect(await rewrap.countRowsNotUnderCurrentKey(storage, resolver.getLocalKeyring())).toBe(2);
    // Restoring k1 unblocks it.
    boot({ key: K3, id: '3', previous: `1:${K1},2:${K2}` });
    const again = await runner.runBackfillSlice(storage, runner.listRegisteredBackfills()[0], { ...noSleep, batchSize: 2 });
    expect(again.outcome).toBe('done');
    expect(await resolver.resolveSecret('a')).toBe('plain-a');
  });

  it('9. an ambiguous keyring refuses to load', () => {
    const cases: Array<[{ key: string; id?: string; previous?: string }, RegExp]> = [
      [{ key: K1, id: 'Bad_Id' }, /OPENWOP_BYOK_ENCRYPTION_KEY_ID is malformed \(6 characters\)/],
      [{ key: K2, id: '2', previous: `2:${K1}` }, /both the current key/],
      [{ key: K2, id: '2', previous: `1:${K1},1:${K3}` }, /listed twice/],
      [{ key: K2, id: '2', previous: `1:${K2}` }, /same key material under two ids/],
      [{ key: K2, id: '2', previous: K1 }, /entry #1 is malformed/],
      [{ key: K2, id: '2', previous: '1:nothex' }, /must be 64 hex/],
    ];
    for (const [env, msg] of cases) {
      expect(() => boot(env)).toThrow(msg);
    }
    // The malformed-entry message never echoes the entry (it may be key material).
    let caught = '';
    try { boot({ key: K2, id: '2', previous: K1 }); } catch (e) { caught = (e as Error).message; }
    expect(caught).not.toContain(K1);
  });
});

describe('ADR 1183 — concurrency', () => {
  it('7. a secret written while the job is mid-row survives (compare-and-swap, the job re-reads)', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'old-value');
    boot({ key: K2, id: '2', previous: `1:${K1}` });

    // Interleave a real setSecret between the job's read and its swap.
    const realSwap = storage.compareAndSwapEncryptedSecret.bind(storage);
    let raced = false;
    const spy = vi.spyOn(storage, 'compareAndSwapEncryptedSecret').mockImplementation(async (ref, expected, next, now) => {
      if (!raced && ref === 'a') {
        raced = true;
        await resolver.setSecret('a', 'NEW-value-written-concurrently');
      }
      return realSwap(ref, expected, next, now);
    });
    const job = rewrap.createLocalKeyRewrapJob();
    const res = await job.runBatch(storage, null, { batchSize: 10 });
    spy.mockRestore();
    expect(raced).toBe(true);
    expect(res.cursor).toBeNull();
    resolver.clearCache();
    expect(await resolver.resolveSecret('a')).toBe('NEW-value-written-concurrently');
    expect(await stored('a')).toMatchObject({ v: 2, kid: '2' });
  });

  it('7b. the OAuth client store swap is a real CAS: a concurrent save wins', async () => {
    boot({ key: K1, id: '1' });
    await oauth.setHostOAuthClient({ provider: 'slack', clientId: 'c1', clientSecret: 'old-oauth' });
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    const store = rewrap.localCiphertextStores().find((s) => s.name === 'connections:oauth-client')!;
    const read = await store.read(storage, 'slack');
    await oauth.setHostOAuthClient({ provider: 'slack', clientId: 'c2', clientSecret: 'new-oauth' });
    const next = enc.encrypt('old-oauth', resolver.getLocalKeyring(), store.binding('slack'));
    expect(await store.swap(storage, 'slack', read!.token, next)).toBe(false);
    expect(await oauth.getHostOAuthClient('slack')).toEqual({ clientId: 'c2', clientSecret: 'new-oauth' });
  });
});

describe('ADR 1183 — no key material or plaintext in logs', () => {
  it('10. a full rotation + a blocked job + a misconfig logs ids only', async () => {
    {
      boot({ key: K1, id: '1' });
      await resolver.setSecret('a', 'PLAINTEXT-SENTINEL-a');
      await oauth.setHostOAuthClient({ provider: 'google', clientId: 'cid', clientSecret: 'PLAINTEXT-SENTINEL-o' });
      boot({ key: K2, id: '2', previous: `1:${K1}` });
      await runJobToEnd();
      boot({ key: K3, id: '3' });
      await resolver.resolveSecret('a'); // unknown key id → logged failure
      runner.__resetBackfillsForTests();
      await runner.runBackfillSlice(storage, rewrap.createLocalKeyRewrapJob(), { ...noSleep, batchSize: 2 }); // blocked
      try { boot({ key: K3, id: '3', previous: `x:${K2},x:${K1}` }); } catch { /* expected */ }
    }
    const text = allLogText();
    expect(loggedEntry('failed to decrypt BYOK secret'), 'the logger was actually reached').toBeDefined();
    for (const secret of [K1, K2, K3, K1.toUpperCase(), Buffer.from(K1, 'hex').toString('base64'), Buffer.from(K2, 'hex').toString('base64'), 'PLAINTEXT-SENTINEL']) {
      expect(text).not.toContain(secret);
    }
    const state = await runner.readBackfillState(storage, 'byok-local-key-rewrap-to-3');
    for (const secret of [K1, K2, K3, 'PLAINTEXT-SENTINEL']) expect(String(state.lastError)).not.toContain(secret);
  });
});

/** Every 16-character window of `key` (and the key itself) is absent from `text`. */
function expectNoKeyFragment(text: string, key: string): void {
  expect(text).not.toContain(key);
  for (let i = 0; i + 16 <= key.length; i++) expect(text, `fragment @${i}`).not.toContain(key.slice(i, i + 16));
}

describe('ADR 1183 review — a malformed key id is never echoed', () => {
  // Random, so no repeating-pattern fragment can pass by accident.
  const KEY = randomBytes(32).toString('hex');

  it('11a. a REVERSED _PREVIOUS entry (<64 hex>:2) names the entry and length, never the key', () => {
    let caught = '';
    try { boot({ key: K2, id: '2', previous: `${KEY}:2` }); } catch (e) { caught = (e as Error).message; }
    expect(caught).toMatch(/OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS entry #1 id is malformed \(64 characters; it looks like hex key material/);
    expectNoKeyFragment(caught, KEY);
    expectNoKeyFragment(caught, KEY.toUpperCase());
  });

  it('11b. the key pasted into OPENWOP_BYOK_ENCRYPTION_KEY_ID names the variable and length, never the key', () => {
    let caught = '';
    try { boot({ key: K2, id: KEY }); } catch (e) { caught = (e as Error).message; }
    expect(caught).toMatch(/OPENWOP_BYOK_ENCRYPTION_KEY_ID is malformed \(64 characters; it looks like hex key material/);
    expectNoKeyFragment(caught, KEY);
    // The uppercase form (fails the lowercase id grammar) is not echoed either.
    try { boot({ key: K2, id: KEY.toUpperCase() }); } catch (e) { caught = (e as Error).message; }
    expectNoKeyFragment(caught, KEY.toUpperCase());
    expect(allLogText()).not.toContain(KEY.slice(0, 16));
  });
});

describe('ADR 1183 review — a v2 record is bound to its row', () => {
  it('12a. a v2 record copied onto another ref, or another tenant\'s flat key, fails closed (typed decrypt_failed)', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('victim', 'VICTIM-plain');
    await resolver.setSecret('ref', 'TENANT-A-plain', { tenantId: 'demo' });
    const victimRaw = (await storage.getEncryptedSecret('victim'))!;
    const tenantRaw = (await storage.getEncryptedSecret('demo::ref'))!;
    // Move the ciphertexts: another host-global ref, and another tenant's key for the same ref.
    await storage.upsertEncryptedSecret('attacker', victimRaw, new Date().toISOString());
    await storage.upsertEncryptedSecret('other-tenant::ref', tenantRaw, new Date().toISOString());
    resolver.clearCache();
    expect(await resolver.resolveSecret('attacker')).toBeNull();
    expect(await resolver.resolveSecret('ref', { tenantId: 'other-tenant' })).toBeNull();
    expect(loggedEntry('failed to decrypt BYOK secret', (f) => f.credentialRef === 'attacker')).toMatchObject({ code: 'decrypt_failed', keyId: '1' });
    expect(() => enc.decrypt(JSON.parse(victimRaw) as EncryptedRecord, resolver.getLocalKeyring(), enc.byokSecretsBinding('attacker')))
      .toThrow(expect.objectContaining({ name: 'LocalKeyDecryptError', code: 'decrypt_failed' }));
    // The originals still open on their own rows.
    expect(await resolver.resolveSecret('victim')).toBe('VICTIM-plain');
    expect(await resolver.resolveSecret('ref', { tenantId: 'demo' })).toBe('TENANT-A-plain');
  });

  it('12b. an OAuth client secret moved to another provider row, or into byok_secrets, does not open', async () => {
    boot({ key: K1, id: '1' });
    await oauth.setHostOAuthClient({ provider: 'google', clientId: 'cid', clientSecret: 'OAUTH-plain' });
    const store = rewrap.localCiphertextStores().find((s) => s.name === 'connections:oauth-client')!;
    const read = (await store.read(storage, 'google'))!;
    const ring = resolver.getLocalKeyring();
    expect(() => enc.decrypt(read.record, ring, store.binding('slack'))).toThrow(expect.objectContaining({ code: 'decrypt_failed' }));
    expect(() => enc.decrypt(read.record, ring, enc.byokSecretsBinding('google'))).toThrow(expect.objectContaining({ code: 'decrypt_failed' }));
    expect(enc.decrypt(read.record, ring, store.binding('google'))).toBe('OAUTH-plain');
  });

  it('12c. the re-wrap re-seals each row with its own binding (re-wrapped rows still read; moved ones still do not)', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a', { tenantId: 'demo' });
    await oauth.setHostOAuthClient({ provider: 'google', clientId: 'cid', clientSecret: 'oauth-plain' });
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect((await runJobToEnd()).outcome).toBe('done');
    boot({ key: K2, id: '2' });
    expect(await resolver.resolveSecret('a', { tenantId: 'demo' })).toBe('plain-a');
    expect((await oauth.getHostOAuthClient('google'))?.clientSecret).toBe('oauth-plain');
    await storage.upsertEncryptedSecret('evil::a', (await storage.getEncryptedSecret('demo::a'))!, new Date().toISOString());
    expect(await resolver.resolveSecret('a', { tenantId: 'evil' })).toBeNull();
  });

  it('12d. encrypt refuses an empty binding (an unbound v2 record would be portable)', () => {
    boot({ key: K1, id: '1' });
    expect(() => enc.encrypt('x', resolver.getLocalKeyring(), { store: 'byok_secrets', key: '' })).toThrow(/storage binding/);
  });
});

describe('ADR 1183 review — the re-wrap reports every blocked row in one pass', () => {
  it('13. two unreadable rows in different batches are both reported; the walk continues; not done; restoring the key completes it', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a'); // will be unreadable (k1 lost)
    await resolver.setSecret('z', 'plain-z'); // will be unreadable (k1 lost)
    boot({ key: K2, id: '2' });
    await resolver.setSecret('b', 'plain-b');
    await resolver.setSecret('c', 'plain-c');
    await storage.upsertEncryptedSecret('d', legacyV1('plain-d', K2), new Date().toISOString()); // convertible, after a blocked row
    boot({ key: K3, id: '3', previous: `2:${K2}` }); // k1 lost

    // batchSize 2 over a,b,c,d,z: `a` is in batch 1, `z` in batch 3.
    const out = await runJobToEnd();
    expect(out.outcome).toBe('errored');
    const state = await runner.readBackfillState(storage, 'byok-local-key-rewrap-to-3');
    expect(state.status).not.toBe('done');
    expect(state.lastError).toMatch(/local_key_rewrap_blocked: 2 row\(s\)/);
    expect(state.lastError).toContain('byok_secrets:a (unknown_key_id key "1")');
    expect(state.lastError).toContain('byok_secrets:z (unknown_key_id key "1")');
    // The walk went past the blocked `a`: every readable row is now under key 3.
    for (const ref of ['b', 'c', 'd']) expect(await stored(ref)).toMatchObject({ v: 2, kid: '3' });
    for (const ref of ['a', 'z']) expect(await stored(ref)).toMatchObject({ v: 2, kid: '1' });
    // Ask the job directly (with the ring passed explicitly) rather than through
    // `reportBackfills`, which swallows a throwing `remaining()` into `null` and so
    // turned an unrelated failure into "expected null to be 2" in the full suite.
    const job = runner.listRegisteredBackfills().find((j) => j.id === 'byok-local-key-rewrap-to-3');
    expect(job?.remaining, 'the re-wrap job is registered').toBeTypeOf('function');
    await expect(job!.remaining!(storage)).resolves.toBe(2);
    expect(await rewrap.countRowsNotUnderCurrentKey(storage, resolver.getLocalKeyring())).toBe(2);

    // A later run re-checks the recorded rows: restore k1 and it completes.
    boot({ key: K3, id: '3', previous: `1:${K1},2:${K2}` });
    const again = await runner.runBackfillSlice(storage, runner.listRegisteredBackfills()[0], { ...noSleep, batchSize: 2 });
    expect(again.outcome).toBe('done');
    expect(await rewrap.countRowsNotUnderCurrentKey(storage)).toBe(0);
    boot({ key: K3, id: '3' });
    for (const ref of ['a', 'b', 'c', 'd', 'z']) expect(await resolver.resolveSecret(ref)).toBe(`plain-${ref}`);
  });

  it('13b. one runBatch walk records a blocked row in the cursor and keeps going (never throws mid-pass)', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    boot({ key: K2, id: '2' });
    await resolver.setSecret('b', 'plain-b');
    await storage.upsertEncryptedSecret('c', legacyV1('plain-c', K2), new Date().toISOString());
    boot({ key: K3, id: '3', previous: `2:${K2}` });
    const job = rewrap.createLocalKeyRewrapJob();
    const first = await job.runBatch(storage, null, { batchSize: 2 });
    expect(first.cursor).not.toBeNull();
    const cur = JSON.parse(first.cursor!) as { blocked: Array<{ key: string; code: string; keyId?: string }> };
    expect(cur.blocked).toEqual([{ store: 'byok_secrets', key: 'a', code: 'unknown_key_id', keyId: '1' }]);
    expect(first.cursor).not.toContain(K1);
    await expect(job.runBatch(storage, first.cursor, { batchSize: 2 })).rejects.toThrow(/byok_secrets:a/);
    expect(await stored('c')).toMatchObject({ v: 2, kid: '3' });
  });

  it('13c. a cross-row legacy v1 copy blocks the rotation by key (duplicate_legacy_copy), is never sealed, and the job finishes once the copy is removed', async () => {
    delete process.env[rewrap.SECRET_ENVELOPE_MIGRATION_ENV]; // the hold is NOT set
    boot({ key: K1, id: '1' });
    const copied = legacyV1('plain-copied-13c', K1);
    await storage.upsertEncryptedSecret('tenant-a::openai', copied, new Date().toISOString());
    await storage.upsertEncryptedSecret('tenant-b::openai', copied, new Date().toISOString());
    await storage.upsertEncryptedSecret('z-ok', legacyV1('plain-ok-13c', K1), new Date().toISOString());
    boot({ key: K2, id: '2', previous: `1:${K1}` });

    const out = await runJobToEnd();
    expect(out.outcome).toBe('errored');
    const state = await runner.readBackfillState(storage, 'byok-local-key-rewrap-to-2');
    expect(state.status).not.toBe('done');
    expect(state.lastError).toContain(`byok_secrets:tenant-a::openai (${rewrap.DUPLICATE_LEGACY_COPY})`);
    expect(state.lastError).toContain(`byok_secrets:tenant-b::openai (${rewrap.DUPLICATE_LEGACY_COPY})`);
    // Keys only: neither the ciphertext nor the plaintext reaches the error or a log line.
    const parsed = JSON.parse(copied) as { iv: string; ct: string };
    for (const v of [parsed.iv, parsed.ct, 'plain-copied-13c', K1, K2]) expect(`${state.lastError ?? ''}${allLogText()}`).not.toContain(v);
    // Neither copy was sealed to its row; the walk went on and converted the rest.
    expect(await stored('tenant-a::openai')).toMatchObject({ v: 1 });
    expect(await stored('tenant-b::openai')).toMatchObject({ v: 1 });
    expect(await stored('z-ok')).toMatchObject({ v: 2, kid: '2' });

    // The operator deletes the copy: the next run converts the owner and finishes.
    await storage.deleteSecret('tenant-b::openai');
    const again = await runner.runBackfillSlice(storage, runner.listRegisteredBackfills()[0], { ...noSleep, batchSize: 2 });
    expect(again.outcome).toBe('done');
    expect(await stored('tenant-a::openai')).toMatchObject({ v: 2, kid: '2' });
    boot({ key: K2, id: '2' });
    // `tenant-a::openai` is the flat-path STORAGE key of ref `openai` under tenant
    // `tenant-a`; a bare unscoped `::` ref is refused by `flatKey` (DATA-8), so read it
    // the way a caller does: by ref, with the tenant's scope.
    expect(await resolver.resolveSecret('openai', { tenantId: 'tenant-a' })).toBe('plain-copied-13c');
  });
});

describe('ENV-6 / KEY-4 — the rotation reads the duplicate set once a minute, not once a batch', () => {
  it('a cached set is reused within the TTL; a live read and an expired one walk the stores again', async () => {
    boot({ key: K1, id: '1' });
    await storage.upsertEncryptedSecret('a', legacyV1('plain-a', K1), new Date().toISOString());
    rewrap.__resetRewrapCopiesCacheForTests();
    let walks = 0;
    const counting = new Proxy(storage, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (prop === 'listSecretRefs') return (...a: unknown[]) => { walks += 1; return Reflect.apply(v as (...x: unknown[]) => unknown, target, a); };
        return typeof v === 'function' ? (...a: unknown[]) => Reflect.apply(v, target, a) : v;
      },
    });
    const stores = rewrap.localCiphertextStores();
    const t0 = 1_000_000;
    await rewrap.rewrapDuplicates(counting, stores, { now: t0 });
    expect(walks).toBe(1);
    await rewrap.rewrapDuplicates(counting, stores, { now: t0 + 1000 });
    expect(walks).toBe(1);
    await rewrap.rewrapDuplicates(counting, stores, { now: t0 + 2000, live: true });
    expect(walks).toBe(2);
    await rewrap.rewrapDuplicates(counting, stores, { now: t0 + 2000 + rewrap.REWRAP_COPIES_TTL_MS });
    expect(walks).toBe(3);
  });
});

describe('grade-code/grade-data — the re-wrap never ends with rows left under an older key', () => {
  it('KEY-1. a row re-sealed under the OLD key behind the cursor mid-pass blocks done; the job walks again and converts it', async () => {
    boot({ key: K1, id: '1' });
    for (const r of ['a', 'b', 'c', 'd']) await resolver.setSecret(r, `plain-${r}`);
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    const job = rewrap.createLocalKeyRewrapJob();
    const first = await job.runBatch(storage, null, { batchSize: 2 });
    expect(first.cursor).not.toBeNull();
    // A peer still on key 1 writes `a` again, behind the cursor.
    await storage.upsertEncryptedSecret('a', legacyV1('plain-a2', K1), new Date().toISOString());
    let cursor = first.cursor;
    let endOfWalk: string | null | undefined;
    for (let i = 0; i < 10 && endOfWalk === undefined; i++) {
      const res = await job.runBatch(storage, cursor, { batchSize: 2 });
      const parsed = res.cursor === null ? null : (JSON.parse(res.cursor) as { after: string | null });
      if (res.cursor === null || parsed?.after === null) endOfWalk = res.cursor;
      cursor = res.cursor;
    }
    // The walk reached its end with `a` still under key 1: NOT done, restart from the top.
    expect(endOfWalk).not.toBeNull();
    expect(JSON.parse(endOfWalk!)).toMatchObject({ after: null, blocked: [] });

    // Through the runner the job finishes only once everything is under key 2.
    const out = await runJobToEnd();
    expect(out.outcome).toBe('done');
    expect(await rewrap.countRowsNotUnderCurrentKey(storage)).toBe(0);
    boot({ key: K2, id: '2' });
    expect(await resolver.resolveSecret('a')).toBe('plain-a2');
  });

  it('ENV-N7. a damaged row a store reads as absent is counted `unreadable`, not dropped from the census', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    rewrap.registerLocalCiphertextStore<string>({
      name: 'zz-envn7-fake',
      binding: (key) => ({ store: 'zz-envn7-fake', key }),
      listKeys: async () => ['broken', 'gone'],
      read: async () => null,
      inspect: async (_s, key) => (key === 'broken' ? { state: 'malformed', token: 'not json' } : { state: 'absent' }),
      swap: async () => false,
      restore: async () => false,
    });
    try {
      expect(await rewrap.countRowsByKeyId(storage)).toEqual({ '1': 1, unreadable: 1 });
    } finally {
      rewrap.__resetLocalCiphertextStoresForTests();
    }
  });

  it('KEY-2. a row sealed under a key no longer configured is reported at boot by id and count, never by material', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    await resolver.setSecret('b', 'plain-b');
    boot({ key: K2, id: '2' });
    await resolver.setSecret('c', 'plain-c');
    expect(await rewrap.countRowsByKeyId(storage)).toEqual({ '1': 2, '2': 1 });
    const missing = await rewrap.warnRowsUnderMissingKeys(storage);
    expect(missing).toEqual({ '1': 2 });
    expect(loggedEntry('byok_rows_under_missing_key')).toMatchObject({ missing: { '1': 2 } });
    expect(allLogText()).not.toContain(K1);
    expect(allLogText()).not.toContain('plain-');
    // With every id configured there is nothing to report.
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect(await rewrap.warnRowsUnderMissingKeys(storage)).toEqual({});
  });

  it('KEY-2. a legacy v1 row no configured key opens is counted as unopened, not as present', async () => {
    boot({ key: K2, id: '2' });
    await storage.upsertEncryptedSecret('lost', legacyV1('plain-lost', K1), new Date().toISOString());
    await storage.upsertEncryptedSecret('kept', legacyV1('plain-kept', K2), new Date().toISOString());
    const ring = resolver.getLocalKeyring();
    expect(await rewrap.countRowsByKeyId(storage, ring)).toEqual({ 'legacy-v1': 1, [rewrap.LEGACY_V1_UNOPENED]: 1 });
    // Without a ring the census cannot tell, and says so by keeping the old bucket.
    expect(await rewrap.countRowsByKeyId(storage)).toEqual({ 'legacy-v1': 2 });
    expect(await rewrap.warnRowsUnderMissingKeys(storage, ring)).toEqual({ [rewrap.LEGACY_V1_UNOPENED]: 1 });
    expect(allLogText()).not.toContain('plain-');
    // Restoring the key that wrote it makes it present again.
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect(await rewrap.countRowsByKeyId(storage, resolver.getLocalKeyring())).toEqual({ 'legacy-v1': 2 });
  });

  it('KEY-3. a key with a trailing newline or spaces is the same key', async () => {
    boot({ key: K1, id: '1' });
    await resolver.setSecret('a', 'plain-a');
    boot({ key: `  ${K1}\n`, id: '1' });
    expect(await resolver.resolveSecret('a')).toBe('plain-a');
  });

  it('KEY-3. a malformed OAuth client row neither throws out of the walk nor reads as a secret', async () => {
    boot({ key: K1, id: '1' });
    await oauth.setHostOAuthClient({ provider: 'google', clientId: 'cid', clientSecret: 'oauth-plain' });
    const { DurableCollection } = await import('../src/host/hostExtPersistence.js');
    const raw = new DurableCollection<Record<string, unknown>>('connections:oauth-client', (r) => String(r.provider));
    await raw.put({ provider: 'slack', clientId: 'x', secret: 'not-a-record', updatedAt: new Date().toISOString() });
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    expect(await oauth.getHostOAuthClient('slack')).toBeNull();
    await expect(rewrap.countRowsNotUnderCurrentKey(storage)).resolves.toBe(1);
    const out = await runJobToEnd();
    expect(out.outcome).toBe('done');
    expect((await oauth.getHostOAuthClient('google'))?.clientSecret).toBe('oauth-plain');
    expect(loggedEntry('oauth_client_secret_malformed', (f) => f.provider === 'slack')).toBeDefined();
  });
});

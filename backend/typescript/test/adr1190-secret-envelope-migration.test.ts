/**
 * ADR 1190 (Data A+ WS15 SEC-2) — the `secret-envelope` backfill re-wraps every
 * legacy flat local secret (`{ v: 1, iv, ct, tag }`: no key id, not bound to its
 * row) into the ADR 1183 v2 envelope, verified by reading it back, and writes the
 * done marker the v1 read path's removal gate checks.
 *
 * Driven on the REAL in-memory SQLite adapter (`memory://`), the REAL ADR 1164
 * runner and the public resolver surface. The pg-mem and live-Postgres twins are
 * `adr1190-secret-envelope-pgmem.test.ts` and
 * `adr1190-secret-envelope-postgres-live.test.ts`.
 *
 * NOT RUN when written (the PR body says so): the shared heavy slot was held by a
 * peer's merge train. The sabotage witnesses below are the intended probes, not
 * recorded results.
 *
 * Red when, with the witness that should turn it red:
 *  1. a legacy row is left v1, changes its plaintext, or the OAuth client store is
 *     skipped — witness: make `isLegacyFlatRecord` return false, or drop the
 *     `extraStores` from `localCiphertextStores()`;
 *  2. a second run rewrites converted rows — witness: make `convertLegacyRow`
 *     re-encrypt when `!isLegacyFlatRecord` (the bytes of a converted row change);
 *  3. the v1 read fallback stops working before the marker — witness: delete the
 *     `v === 1` branch of `decrypt` (3a/3b red);
 *  4. a plaintext reaches a log line, the job state, the report or an error —
 *     witness: add `plaintext` to the `secret_envelope_batch` log fields;
 *  5. a row is re-sealed under another row's binding — witness: pass
 *     `store.binding('x')` instead of `store.binding(key)` (5 red: A cannot read);
 *  6. an unreadable legacy row lets the job write done, or stops the walk —
 *     witness: return 'gone' instead of a BlockedRow on decrypt failure;
 *  7. a read-back mismatch is accepted, or the original is not put back —
 *     witness: delete the read-back block in `convertLegacyRow`;
 *  8. the removal gate passes on a marker alone while a v1 row exists — witness:
 *     drop the live count from `assertLegacySecretsRetired`;
 *  9. a source file starts building v1 records again (a new legacy writer).
 *
 * ADR 1190 review fixes (also NOT RUN when written):
 * 10. a read-back holding ANOTHER writer's bytes is written over — witness:
 *     restore on `!sameRecord(after.record, next)` too (7c/7e red: a second write);
 * 11. a malformed read-back reads as "gone" — witness: make `inspect` return
 *     `absent` for an unparseable row (7f red: the original is not put back);
 * 12. a failed restore loses the original — witness: drop `quarantinePut` (7g red);
 * 13. the hold does not hold during a rotation — witness: drop the `heldLegacy`
 *     branch in `rewrapRow` (14 red: the held row becomes v2);
 * 14. a v1 row written after done stays v1 — witness: drop `reopen` from the job
 *     (15 red: `already-done`, the row stays v1);
 * 15. a cross-row v1 copy is sealed to its row — witness: pass an empty
 *     `duplicates` set to `convertLegacyRow` (16 red: both copies become v2);
 * 16. the shared detection (`legacyCopyDetect.ts`, also used by the ADR 1183
 *     rotation job) misses a copy that crosses stores — witness: run
 *     `findLegacyDuplicateCopiesIn` per store instead of over all of them (16b
 *     red: the OAuth copy and the flat copy are both converted).
 *
 * ADR 1190 grade fixes (also NOT RUN when written):
 * 17. a quarantine row copies names or metadata — witness: put `read.token` back
 *     into the row (ENV-2a red: clientId and updatedBy appear);
 * 18. deleting a secret or a tenant leaves its quarantine row — witness: drop the
 *     erase call in `removeSecret` / `deleteHostOAuthClient`, or the
 *     `registerTenantPurgeHook` line (ENV-2b / ENV-2c red);
 * 19. one attempt deletes another's row — witness: make
 *     `releaseSecretEnvelopeQuarantine` a plain `kvDelete` (ENV-3a red);
 * 20. the sweep deletes a peer's in-flight row — witness: drop the
 *     `QUARANTINE_IN_FLIGHT_MS` skip in `resolveQuarantine` (ENV-3b red);
 * 21. Data Health rescans on every load — witness: make `details` call
 *     `countSecretEnvelopeWork` (ENV-4 red);
 * 22. a reopen waits for the next boot — witness: restore the `clearInterval`
 *     on all-done in `startBackfills` (W3WF-5 red: mode `stopped`);
 * 23. the v1 ratchet misses another key order — witness: revert 9b's regex and
 *     add `{ iv, ct, tag, v: 1 }` to a source file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Storage } from '../src/storage/storage.js';
import type { EncryptedRecord } from '../src/byok/encryption.js';
import type { InspectedRow, LocalCiphertextStore } from '../src/byok/localKeyRewrap.js';

const logCalls: unknown[][] = [];
/** Lines the REAL logger wrote, in case another suite bound it first (`--no-isolate`). */
const rawOut: string[] = [];
const allLogText = (): string => JSON.stringify(logCalls) + rawOut.join('');
vi.mock('../src/observability/logger.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  const record = (...args: unknown[]): void => { logCalls.push(args); };
  return { ...orig, createLogger: () => ({ warn: record, error: record, info: record, debug: record }) };
});

const { openStorage } = await import('../src/storage/index.js');
const { initHostExtPersistence, DurableCollection } = await import('../src/host/hostExtPersistence.js');
const enc = await import('../src/byok/encryption.js');
const resolver = await import('../src/byok/secretResolver.js');
const rewrap = await import('../src/byok/localKeyRewrap.js');
const runner = await import('../src/host/backfill/backfillRunner.js');
const oauth = await import('../src/features/connections/oauthClientStore.js');
const mig = await import('../src/byok/secretEnvelopeMigration.js');

const K1 = '11'.repeat(32);
const K2 = '22'.repeat(32);
const K9 = '99'.repeat(32);
const ENV = ['OPENWOP_BYOK_ENCRYPTION_KEY', 'OPENWOP_BYOK_ENCRYPTION_KEY_ID', 'OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS', 'OPENWOP_BYOK_EPHEMERAL', 'NODE_ENV', mig.SECRET_ENVELOPE_MIGRATION_ENV] as const;
const saved: Record<string, string | undefined> = {};
const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

/** Distinctive plaintexts, so a leak anywhere is a substring match. */
const P = {
  host: 'plain-host-7f3a91',
  demo: 'plain-demo-c0ffee',
  other: 'plain-other-b4d5e6',
  oauth: 'plain-oauth-a1b2c3',
  managed: 'plain-managed-0d0e0f',
} as const;

let storage: Storage;
let dir: string;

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

/** A legacy v1 record exactly as pre-ADR 1183 code wrote it (no kid, no AAD). */
function legacyV1Record(plaintext: string, keyHex: string): EncryptedRecord {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf-8'), c.final()]);
  return { v: 1, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') };
}
const legacyV1 = (plaintext: string, keyHex: string): string => JSON.stringify(legacyV1Record(plaintext, keyHex));
const now = (): string => new Date().toISOString();

const stored = async (key: string): Promise<Record<string, unknown>> =>
  JSON.parse((await storage.getEncryptedSecret(key)) ?? 'null') as Record<string, unknown>;

interface OAuthRow { provider: string; clientId: string; secret: EncryptedRecord; updatedAt: string; updatedBy?: string }
/** The OAuth client collection, opened directly to plant a legacy row. */
const oauthRows = new DurableCollection<OAuthRow>('connections:oauth-client', (r) => r.provider);

/** Seed one legacy row in every place a v1 record can sit. */
async function seedLegacy(keyHex: string): Promise<void> {
  await storage.upsertEncryptedSecret('host-ref', legacyV1(P.host, keyHex), now());
  await storage.upsertEncryptedSecret('demo::openai', legacyV1(P.demo, keyHex), now());
  await storage.upsertEncryptedSecret('other::openai', legacyV1(P.other, keyHex), now());
  await storage.upsertEncryptedSecret('openwop-managed:anthropic', legacyV1(P.managed, keyHex), now());
  await oauthRows.put({ provider: 'google', clientId: 'cid', secret: legacyV1Record(P.oauth, keyHex), updatedAt: now() });
}

async function runToEnd(batchSize = 2): Promise<Awaited<ReturnType<typeof runner.runBackfillSlice>>> {
  runner.__resetBackfillsForTests();
  expect(mig.registerSecretEnvelopeBackfill()).toBe(true);
  const job = runner.listRegisteredBackfills().find((j) => j.id === mig.SECRET_ENVELOPE_JOB_ID)!;
  return runner.runBackfillSlice(storage, job, { ...noSleep, batchSize });
}

beforeEach(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  delete process.env.OPENWOP_BYOK_EPHEMERAL;
  delete process.env.NODE_ENV;
  delete process.env[mig.SECRET_ENVELOPE_MIGRATION_ENV];
  logCalls.length = 0;
  rawOut.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { rawOut.push(String(c)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => { rawOut.push(String(c)); return true; });
  dir = mkdtempSync(join(tmpdir(), 'owp-adr1190-'));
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

describe('ADR 1190 — legacy rows re-wrapped', () => {
  it('1. every legacy row becomes a v2 envelope under the current key and still decrypts to the same secret', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    expect(await mig.countLegacyFlatSecrets(storage)).toBe(5);

    const out = await runToEnd();
    expect(out.outcome).toBe('done');
    expect(await mig.countLegacyFlatSecrets(storage)).toBe(0);
    for (const key of ['host-ref', 'demo::openai', 'other::openai', 'openwop-managed:anthropic']) {
      expect(await stored(key)).toMatchObject({ v: 2, kid: '1' });
    }
    expect((await oauthRows.get('google'))?.secret).toMatchObject({ v: 2, kid: '1' });

    resolver.clearCache(); // read from storage, not the plaintext cache
    expect(await resolver.resolveSecret('host-ref')).toBe(P.host);
    expect(await resolver.resolveSecret('openai', { tenantId: 'demo' })).toBe(P.demo);
    expect(await resolver.resolveSecret('openai', { tenantId: 'other' })).toBe(P.other);
    expect((await oauth.getHostOAuthClient('google'))?.clientSecret).toBe(P.oauth);
    expect(enc.decrypt(JSON.parse((await storage.getEncryptedSecret('openwop-managed:anthropic'))!) as EncryptedRecord,
      resolver.getLocalKeyring(), enc.byokSecretsBinding('openwop-managed:anthropic'))).toBe(P.managed);

    const report = await runner.reportBackfills(storage);
    const row = report.jobs.find((j) => j.id === mig.SECRET_ENVELOPE_JOB_ID)!;
    expect(row).toMatchObject({ status: 'done', lastError: null });
    expect([0, null]).toContain(row.remaining); // null on a strict runner (#6314): checked by count above
  });

  it('1b. a legacy row written under a PREVIOUS key is re-wrapped under the CURRENT key', async () => {
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    await storage.upsertEncryptedSecret('host-ref', legacyV1(P.host, K1), now());
    // Only the SEC-2 job: this proves it converts by shape, not only during rotation.
    expect((await runToEnd()).outcome).toBe('done');
    expect(await stored('host-ref')).toMatchObject({ v: 2, kid: '2' });
    boot({ key: K2, id: '2' }); // the old key retired: the row still reads
    expect(await resolver.resolveSecret('host-ref')).toBe(P.host);
  });

  it('1c. remaining() counts legacy rows only; v2 rows and corrupt rows are not legacy', async () => {
    boot({ key: K1 });
    await resolver.setSecret('new-ref', 'n'); // v2 already
    await storage.upsertEncryptedSecret('corrupt-ref', 'not json', now());
    await storage.upsertEncryptedSecret('old-ref', legacyV1('o', K1), now());
    const job = mig.createSecretEnvelopeJob();
    expect(await job.remaining!(storage)).toBe(1);
  });
});

describe('ADR 1190 — idempotent and resumable', () => {
  it('2. a second run, and a run from a stale cursor, change no stored byte', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    expect((await runToEnd(1)).outcome).toBe('done');
    const before = await storage.getEncryptedSecret('demo::openai');
    const beforeOauth = JSON.stringify((await oauthRows.get('google'))?.secret);

    const job = mig.createSecretEnvelopeJob();
    expect(await job.runBatch(storage, null, { batchSize: 50 })).toMatchObject({ cursor: null });
    const stale = JSON.stringify({ store: 'byok_secrets', after: null, blocked: [], untracked: 0 });
    expect(await job.runBatch(storage, stale, { batchSize: 50 })).toMatchObject({ cursor: null });
    expect(await job.runBatch(storage, 'garbage-cursor', { batchSize: 50 })).toMatchObject({ cursor: null });
    expect(await storage.getEncryptedSecret('demo::openai')).toBe(before);
    expect(JSON.stringify((await oauthRows.get('google'))?.secret)).toBe(beforeOauth);

    // The runner never re-enters a done job.
    const again = await runner.runBackfillSlice(storage, job, noSleep);
    expect(again.outcome).toBe('already-done');
  });

  it('2b. a batch boundary resumes where it stopped (batch size 1, five rows, two stores)', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    const job = mig.createSecretEnvelopeJob();
    let cursor: string | null = null;
    let batches = 0;
    do {
      const r = await job.runBatch(storage, cursor, { batchSize: 1 });
      cursor = r.cursor;
      batches++;
      expect(batches).toBeLessThan(20);
    } while (cursor !== null);
    expect(await mig.countLegacyFlatSecrets(storage)).toBe(0);
  });
});

describe('ADR 1190 — the read fallback stays until the marker', () => {
  it('3a. before the job runs, and while it is held, a legacy row reads through the v1 fallback', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    expect(await resolver.resolveSecret('openai', { tenantId: 'demo' })).toBe(P.demo);

    process.env[mig.SECRET_ENVELOPE_MIGRATION_ENV] = 'hold';
    runner.__resetBackfillsForTests();
    expect(mig.registerSecretEnvelopeBackfill()).toBe(false);
    expect(runner.listRegisteredBackfills().map((j) => j.id)).not.toContain(mig.SECRET_ENVELOPE_JOB_ID);
    resolver.clearCache();
    expect(await resolver.resolveSecret('openai', { tenantId: 'demo' })).toBe(P.demo);
    expect(await stored('demo::openai')).toMatchObject({ v: 1 });
  });

  it('3b. the removal gate refuses without the marker, and with the marker but a v1 row written after it', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    await expect(mig.assertLegacySecretsRetired(storage)).rejects.toBeInstanceOf(runner.BackfillIncompleteError);
    expect((await runToEnd()).outcome).toBe('done');
    await expect(mig.assertLegacySecretsRetired(storage)).resolves.toBeUndefined();

    // A pre-ADR 1183 instance still running writes a v1 row after done.
    await storage.upsertEncryptedSecret('late-ref', legacyV1('late', K1), now());
    await expect(mig.assertLegacySecretsRetired(storage)).rejects.toBeInstanceOf(runner.BackfillIncompleteError);
    // …and the fallback still reads it, because the v1 path is not removed yet.
    expect(await resolver.resolveSecret('late-ref')).toBe('late');
  });
});

describe('ADR 1190 — no plaintext leaves memory', () => {
  it('4. no plaintext in any log line, the job state, the report, the outcome, or a blocked-row error', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    await storage.upsertEncryptedSecret('lost-ref', legacyV1('plain-lost-123abc', K9), now()); // no key opens it
    runner.__resetBackfillsForTests();
    mig.registerSecretEnvelopeBackfill();
    const job = runner.listRegisteredBackfills().find((j) => j.id === mig.SECRET_ENVELOPE_JOB_ID)!;
    const out = await runner.runBackfillSlice(storage, job, { ...noSleep, batchSize: 2, maxConsecutiveErrors: 1 });
    const state = await storage.getAppMeta(runner.stateKey(mig.SECRET_ENVELOPE_JOB_ID));
    const report = await runner.reportBackfills(storage);
    let thrown = '';
    try { await mig.createSecretEnvelopeJob().runBatch(storage, null, { batchSize: 50 }); } catch (e) { thrown = String(e) + JSON.stringify(e); }
    expect(thrown).toContain('secret_envelope_blocked');

    const haystack = [allLogText(), JSON.stringify(out), state ?? '', JSON.stringify(report), thrown].join('\n');
    for (const p of [...Object.values(P), 'plain-lost-123abc']) expect(haystack).not.toContain(p);
    for (const k of [K1, K9]) expect(haystack).not.toContain(k);
  });
});

describe('ADR 1190 — tenant scope', () => {
  it('5. a row is re-sealed under its own row only: the converted record does not open on another tenant\'s key', async () => {
    boot({ key: K1 });
    await storage.upsertEncryptedSecret('tenant-a::openai', legacyV1('plain-a-555', K1), now());
    await storage.upsertEncryptedSecret('tenant-b::openai', legacyV1('plain-b-666', K1), now());
    expect((await runToEnd()).outcome).toBe('done');

    // Copy A's converted envelope onto B's row: the AAD names A's row, so B reads nothing.
    const a = (await storage.getEncryptedSecret('tenant-a::openai'))!;
    await storage.upsertEncryptedSecret('tenant-b::openai', a, now());
    resolver.clearCache();
    expect(await resolver.resolveSecret('openai', { tenantId: 'tenant-b' })).toBeNull();
    expect(await resolver.resolveSecret('openai', { tenantId: 'tenant-a' })).toBe('plain-a-555');
  });
});

describe('ADR 1190 — a legacy row no key opens', () => {
  it('6. blocks done, does not stop the walk, and clears once the row is fixed', async () => {
    boot({ key: K1 });
    await storage.upsertEncryptedSecret('a-lost', legacyV1('x', K9), now());
    await storage.upsertEncryptedSecret('b-ok', legacyV1('plain-ok', K1), now());
    await storage.upsertEncryptedSecret('c-lost', legacyV1('y', K9), now());
    await storage.upsertEncryptedSecret('d-ok', legacyV1('plain-ok-2', K1), now());

    const job = mig.createSecretEnvelopeJob();
    let cursor: string | null = null;
    let error: unknown = null;
    for (let i = 0; i < 20; i++) {
      try {
        const r = await job.runBatch(storage, cursor, { batchSize: 1 });
        cursor = r.cursor;
        if (cursor === null) break;
      } catch (e) { error = e; break; }
    }
    expect(error).toBeInstanceOf(mig.SecretEnvelopeBlockedError);
    expect((error as InstanceType<typeof mig.SecretEnvelopeBlockedError>).blocked.map((b) => b.key).sort()).toEqual(['a-lost', 'c-lost']);
    // Rows after the blocked ones were still converted.
    expect(await stored('b-ok')).toMatchObject({ v: 2 });
    expect(await stored('d-ok')).toMatchObject({ v: 2 });
    expect(await runner.isBackfillDone(storage, mig.SECRET_ENVELOPE_JOB_ID)).toBe(false);

    await storage.deleteSecret('a-lost');
    boot({ key: K1, previous: `9:${K9}` }); // restore the key that wrote c-lost
    expect((await runToEnd()).outcome).toBe('done');
    expect(await stored('c-lost')).toMatchObject({ v: 2, kid: '1' });
  });
});

describe('ADR 1190 — read-back verification', () => {
  interface FakeOpts {
    /** After our write, another writer stores our record with one ciphertext byte flipped: the
     *  stored bytes (the token) AND the parsed record are both not ours (grade ENV-5: the
     *  fake used to flip only what `inspect` returned, so the stored token stayed ours and a
     *  check that compared tokens instead of records still passed). */
    corruptAfterWrite?: boolean;
    /** After our write, the row holds bytes that are not a sealed record (damage). */
    malformedAfterWrite?: boolean;
    /** After our write, another writer saves this row (raw bytes). */
    replaceAfterWrite?: string;
    /** The restore compare-and-swap fails. */
    failRestore?: boolean;
    raceOnce?: () => void;
  }
  /** A store over a Map, counting every write. */
  function fakeStore(rows: Map<string, string>, opts: FakeOpts): LocalCiphertextStore<string> & { writes: () => number } {
    let writes = 0;
    const inspect = async (key: string): Promise<InspectedRow<string>> => {
      const raw = rows.get(key);
      if (raw === undefined) return { state: 'absent' };
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return { state: 'malformed', token: raw }; }
      if (!rewrap.isSealedLocalRecord(parsed)) return { state: 'malformed', token: raw };
      return { state: 'record', record: parsed, token: raw };
    };
    return {
      name: 'test-store',
      binding: (key) => ({ store: 'test-store', key }),
      async listKeys() { return [...rows.keys()]; },
      async read(_s, key) {
        const r = await inspect(key);
        return r.state === 'record' ? { record: r.record, token: r.token } : null;
      },
      async inspect(_s, key) { return inspect(key); },
      async swap(_s, key, token, next) {
        if (opts.raceOnce) { const f = opts.raceOnce; opts.raceOnce = undefined; f(); }
        if (rows.get(key) !== token) return false;
        writes++;
        rows.set(key, JSON.stringify(next));
        if (opts.corruptAfterWrite) {
          const ct = Buffer.from(next.ct, 'base64');
          ct[0] ^= 0xff;
          rows.set(key, JSON.stringify({ ...next, ct: ct.toString('base64') }));
        }
        if (opts.malformedAfterWrite) rows.set(key, '{"v":2,"truncat');
        if (opts.replaceAfterWrite !== undefined) rows.set(key, opts.replaceAfterWrite);
        return true;
      },
      async restore(_s, key, current, original) {
        if (opts.failRestore) return false;
        if (rows.get(key) !== current) return false;
        writes++;
        rows.set(key, original);
        return true;
      },
      writes: () => writes,
    };
  }

  const quarantineRows = async (): Promise<ReadonlyArray<{ key: string; value: string }>> =>
    storage.kvList(mig.SECRET_ENVELOPE_QUARANTINE_PREFIX);

  it('ENV-N1. a row whose quarantine slot is already held is left alone: no swap, no overwrite of the held original', async () => {
    boot({ key: K1 });
    const rows = new Map([['k', legacyV1('plain-n1-held', K1)]]);
    const store = fakeStore(rows, {});
    const held = JSON.stringify({ attemptId: 'peer', record: legacyV1Record('plain-n1-held', K1), at: new Date().toISOString() });
    await storage.kvSet(`${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}test-store:k`, held);
    expect(await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring())).toBe('quarantine-held');
    expect(store.writes()).toBe(0);
    expect(await storage.kvGet(`${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}test-store:k`)).toBe(held);
  });

  it('7. a read-back holding bytes that are not ours is never written over (superseded); an unreadable one stays quarantined', async () => {
    boot({ key: K1 });
    const rows = new Map([['k', legacyV1('plain-verify-1', K1)]]);
    const store = fakeStore(rows, { corruptAfterWrite: true });
    expect(await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring())).toBe('superseded');
    expect(store.writes()).toBe(1); // our swap only: no restore over someone else's bytes
    expect(JSON.parse(rows.get('k')!)).toMatchObject({ v: 2 });
    // The stored row is the other writer's bytes, left as written: they open under no key.
    expect(() => enc.decrypt(JSON.parse(rows.get('k')!) as EncryptedRecord, resolver.getLocalKeyring(), { store: 'test-store', key: 'k' })).toThrow();
    // The replacement opens under no key, so the original is kept and the job cannot finish.
    const q = await quarantineRows();
    expect(q.map((r) => r.key)).toEqual([`${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}test-store:k`]);
    expect(q[0]!.value).not.toContain('plain-verify-1');
    expect(await mig.countQuarantinedSecrets(storage)).toBe(1);
  });

  it('7b. a concurrent write between read and swap wins; the job re-reads and leaves it alone', async () => {
    boot({ key: K1 });
    const rows = new Map([['k', legacyV1('plain-old', K1)]]);
    const newer = JSON.stringify(enc.encrypt('plain-new', resolver.getLocalKeyring(), { store: 'test-store', key: 'k' }));
    const store = fakeStore(rows, { raceOnce: () => rows.set('k', newer) });
    expect(await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring())).toBe('already');
    expect(rows.get('k')).toBe(newer);
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0); // the lost swap wrote nothing to keep
  });

  it('7c. a newer valid secret saved right after our swap wins: superseded, no second write, quarantine cleared', async () => {
    boot({ key: K1 });
    const newer = JSON.stringify(enc.encrypt('plain-newer', resolver.getLocalKeyring(), { store: 'test-store', key: 'k' }));
    const rows = new Map([['k', legacyV1('plain-older', K1)]]);
    const store = fakeStore(rows, { replaceAfterWrite: newer });
    expect(await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring())).toBe('superseded');
    expect(store.writes()).toBe(1);
    expect(rows.get('k')).toBe(newer);
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0);
  });

  it('7d. our own write reading back as a valid conversion clears the quarantine row', async () => {
    boot({ key: K1 });
    const rows = new Map([['k', legacyV1('plain-ok-7d', K1)]]);
    const store = fakeStore(rows, {});
    expect(await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring())).toBe('converted');
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0);
  });

  it('7e. a malformed read-back is damage, not "gone": the original is put back and the quarantine row cleared', async () => {
    boot({ key: K1 });
    const original = legacyV1('plain-verify-7e', K1);
    const rows = new Map([['k', original]]);
    const store = fakeStore(rows, { malformedAfterWrite: true });
    const err = await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(mig.SecretEnvelopeVerifyError);
    expect((err as InstanceType<typeof mig.SecretEnvelopeVerifyError>).restored).toBe(true);
    expect(rows.get('k')).toBe(original);
    expect(store.writes()).toBe(2); // our swap, then the restore over the damage
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0);
  });

  it('7f. the OAuth client store tells absent, malformed and sealed rows apart', async () => {
    boot({ key: K1 });
    const store = rewrap.localCiphertextStores().find((s) => s.name === 'connections:oauth-client')!;
    expect(await store.inspect(storage, 'nobody')).toEqual({ state: 'absent' });
    await storage.kvSet('hostext:connections:oauth-client:not-json', '{"provider":"not-json","secret":');
    expect((await store.inspect(storage, 'not-json')).state).toBe('malformed');
    await storage.kvSet('hostext:connections:oauth-client:unsealed', JSON.stringify({ provider: 'unsealed', clientId: 'c', secret: { v: 2 }, updatedAt: now() }));
    expect((await store.inspect(storage, 'unsealed')).state).toBe('malformed');
    await oauthRows.put({ provider: 'google', clientId: 'cid', secret: legacyV1Record(P.oauth, K1), updatedAt: now() });
    const ok = await store.inspect(storage, 'google');
    expect(ok.state).toBe('record');
    // A damaged row is restored with its exact original bytes.
    const original = (await oauthRows.getRaw('google'))!;
    await storage.kvSet('hostext:connections:oauth-client:google', 'garbage');
    expect(await store.restore(storage, 'google', 'garbage', original)).toBe(true);
    expect(await oauthRows.getRaw('google')).toBe(original);
  });

  it('7g. a failed restore leaves the quarantine row, and neither remaining() nor the removal gate can report done', async () => {
    boot({ key: K1 });
    const original = legacyV1('plain-verify-7g', K1);
    const rows = new Map([['k', original]]);
    const store = fakeStore(rows, { malformedAfterWrite: true, failRestore: true });
    const err = await mig.convertLegacyRow(storage, store, 'k', resolver.getLocalKeyring()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(mig.SecretEnvelopeVerifyError);
    expect((err as InstanceType<typeof mig.SecretEnvelopeVerifyError>).restored).toBe(false);

    const q = await quarantineRows();
    expect(q).toHaveLength(1);
    // The kept original is the sealed record only (grade ENV-2): no store row bytes, no
    // names or metadata, never the plaintext. It carries this attempt's id and is settled.
    const kept = JSON.parse(q[0]!.value) as Record<string, unknown>;
    expect(kept.record).toEqual(JSON.parse(original));
    expect(Object.keys(kept).sort()).toEqual(['at', 'attemptId', 'record', 'settled']);
    expect(kept.settled).toBe(true);
    expect(q[0]!.value).not.toContain('plain-verify-7g');
    expect(String(err)).not.toContain('plain-verify-7g');

    const job = mig.createSecretEnvelopeJob();
    expect(await job.remaining!(storage)).toBeGreaterThan(0);
    expect(await job.details!(storage)).toMatchObject({ quarantined: 1 });
    await storage.setAppMeta(runner.stateKey(mig.SECRET_ENVELOPE_JOB_ID), JSON.stringify({ id: mig.SECRET_ENVELOPE_JOB_ID, status: 'done' }));
    await expect(mig.assertLegacySecretsRetired(storage)).rejects.toBeInstanceOf(mig.LegacySecretsNotRetiredError);
    // The walk cannot finish either: the quarantine row is still unresolved.
    await expect(job.runBatch(storage, null, { batchSize: 50 })).rejects.toBeInstanceOf(mig.SecretEnvelopeQuarantinedError);
  });
});

describe('ADR 1190 review — the hold holds during a key rotation', () => {
  it('14. under hold, the rotation leaves v1 rows v1; a held row only an older key opens blocks the rotation', async () => {
    boot({ key: K2, id: '2', previous: `1:${K1}` });
    await storage.upsertEncryptedSecret('cur-ref', legacyV1('plain-cur', K2), now()); // opens under the current key
    await storage.upsertEncryptedSecret('old-ref', legacyV1('plain-old', K1), now()); // needs the previous key
    await storage.upsertEncryptedSecret('v2-ref', JSON.stringify(enc.encrypt('plain-v2', { currentId: '1', keys: new Map([['1', Buffer.from(K1, 'hex')]]) }, enc.byokSecretsBinding('v2-ref'))), now());
    process.env[mig.SECRET_ENVELOPE_MIGRATION_ENV] = 'hold';

    const job = rewrap.createLocalKeyRewrapJob();
    const err = await job.runBatch(storage, null, { batchSize: 50 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(rewrap.LocalKeyRewrapBlockedError);
    const blocked = (err as InstanceType<typeof rewrap.LocalKeyRewrapBlockedError>).blocked;
    expect(blocked.map((b) => [b.key, b.code])).toEqual([['old-ref', rewrap.HELD_LEGACY_UNDER_OLDER_KEY]]);
    expect(await stored('cur-ref')).toMatchObject({ v: 1 });
    expect(await stored('old-ref')).toMatchObject({ v: 1 });
    expect(await stored('v2-ref')).toMatchObject({ v: 2, kid: '2' }); // v2 rows still rotate
    expect(await rewrap.countRowsNotUnderCurrentKey(storage)).toBe(1); // old-ref only
    expect(String(err)).not.toContain('plain-');

    // Lifting the hold lets the rotation convert both.
    delete process.env[mig.SECRET_ENVELOPE_MIGRATION_ENV];
    expect(await job.runBatch(storage, null, { batchSize: 50 })).toMatchObject({ cursor: null });
    expect(await stored('cur-ref')).toMatchObject({ v: 2, kid: '2' });
    expect(await stored('old-ref')).toMatchObject({ v: 2, kid: '2' });
  });
});

describe('ADR 1190 review — a v1 row written after done reopens the job', () => {
  it('15. the runner reopens the done job, converts the late row and finishes again; Data Health shows the counts', async () => {
    boot({ key: K1 });
    await seedLegacy(K1);
    expect((await runToEnd()).outcome).toBe('done');
    await storage.upsertEncryptedSecret('late-ref', legacyV1('plain-late-15', K1), now());

    const job = runner.listRegisteredBackfills().find((j) => j.id === mig.SECRET_ENVELOPE_JOB_ID)!;
    const report = await runner.reportBackfills(storage);
    expect(report.jobs.find((j) => j.id === mig.SECRET_ENVELOPE_JOB_ID)?.details).toMatchObject({ legacySecrets: 1, quarantined: 0, duplicateCopies: 0 });

    const out = await runner.runBackfillSlice(storage, job, { ...noSleep, batchSize: 2 });
    expect(out.outcome).toBe('done');
    expect(await stored('late-ref')).toMatchObject({ v: 2, kid: '1' });
    await expect(mig.assertLegacySecretsRetired(storage)).resolves.toBeUndefined();
    // Nothing left: the next pass does not reopen.
    expect((await runner.runBackfillSlice(storage, job, noSleep)).outcome).toBe('already-done');
  });

  it('15b. the phase-2 gate names the operator action', async () => {
    boot({ key: K1 });
    await storage.upsertEncryptedSecret('left-ref', legacyV1('plain-left-15b', K1), now());
    const err = await mig.assertLegacySecretsRetired(storage).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(runner.BackfillIncompleteError);
    const msg = String((err as Error).message);
    expect(msg).toContain('secret_envelope_not_retired');
    expect(msg).toContain(mig.SECRET_ENVELOPE_MIGRATION_ENV);
    expect(msg).toContain('older than ADR 1183');
    expect(msg).not.toContain('plain-left-15b');
    // ADR 1215 D4 (MAN-W4-3): no required stop yet, so step (1) is the previous release.
    expect(msg).toContain('(1) go back to the previous release;');
    expect((err as InstanceType<typeof runner.BackfillIncompleteError>).finishOn).toBeUndefined();
  });

  it('15c. once a required stop is named, the refusal sends the operator to it (ADR 1215 D4)', () => {
    const counts = { legacy: 1, quarantined: 0, duplicateCopies: 0, done: false };
    const named = new mig.LegacySecretsNotRetiredError(counts, '0.30.0');
    expect(named.finishOn).toBe('0.30.0');
    expect(named.message).toContain('(1) go back to release 0.30.0, the required stop this conversion finishes on;');
    expect(named.message).not.toContain('previous release');
    expect(new mig.LegacySecretsNotRetiredError(counts).message).toContain('(1) go back to the previous release;');
  });
});

describe('ADR 1190 review — a cross-row v1 copy is not sealed to the wrong row', () => {
  it('16. rows sharing iv and ct block the job by name, stay v1, and the job finishes once the copy is removed', async () => {
    boot({ key: K1 });
    const copied = legacyV1('plain-copied-16', K1);
    await storage.upsertEncryptedSecret('tenant-a::openai', copied, now());
    await storage.upsertEncryptedSecret('tenant-b::openai', copied, now());
    await storage.upsertEncryptedSecret('z-ok', legacyV1('plain-ok-16', K1), now());
    expect((await mig.findLegacyDuplicateCopies(storage)).map((r) => r.key)).toEqual(['tenant-a::openai', 'tenant-b::openai']);

    const job = mig.createSecretEnvelopeJob();
    let cursor: string | null = null;
    let error: unknown = null;
    for (let i = 0; i < 20; i++) {
      try {
        const r = await job.runBatch(storage, cursor, { batchSize: 1 });
        cursor = r.cursor;
        if (cursor === null) break;
      } catch (e) { error = e; break; }
    }
    expect(error).toBeInstanceOf(mig.SecretEnvelopeDuplicateCopyError);
    const e = error as InstanceType<typeof mig.SecretEnvelopeDuplicateCopyError>;
    expect(e.rows.map((r) => r.key)).toEqual(['tenant-a::openai', 'tenant-b::openai']);
    // Keys, never values.
    const parsed = JSON.parse(copied) as { iv: string; ct: string };
    for (const v of [parsed.iv, parsed.ct, 'plain-copied-16']) expect(String(e) + allLogText()).not.toContain(v);
    expect(await stored('tenant-a::openai')).toMatchObject({ v: 1 });
    expect(await stored('tenant-b::openai')).toMatchObject({ v: 1 });
    expect(await stored('z-ok')).toMatchObject({ v: 2 });
    expect(await job.details!(storage)).toMatchObject({ duplicateCopies: 2 });

    await storage.deleteSecret('tenant-b::openai'); // the operator removes the copy
    expect((await runToEnd()).outcome).toBe('done');
    expect(await stored('tenant-a::openai')).toMatchObject({ v: 2, kid: '1' });
  });

  it('16b. a copy that crosses stores (flat secret -> OAuth client) is found by the shared detection and blocks by name', async () => {
    boot({ key: K1 });
    const copied = legacyV1Record('plain-crossed-16b', K1);
    await storage.upsertEncryptedSecret('host-ref', JSON.stringify(copied), now());
    await oauthRows.put({ provider: 'google', clientId: 'cid', secret: copied, updatedAt: now() });
    // The migration's finder and the shared module agree (the rotation job uses the latter).
    const names = (await mig.findLegacyDuplicateCopies(storage)).map((r) => `${r.store}:${r.key}`);
    expect(names).toEqual(['byok_secrets:host-ref', 'connections:oauth-client:google']);
    const { findLegacyDuplicateCopiesIn } = await import('../src/byok/legacyCopyDetect.js');
    expect(await findLegacyDuplicateCopiesIn(storage, rewrap.localCiphertextStores())).toEqual(await mig.findLegacyDuplicateCopies(storage));

    const err = await mig.createSecretEnvelopeJob().runBatch(storage, null, { batchSize: 50 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(mig.SecretEnvelopeDuplicateCopyError);
    for (const v of [copied.iv, copied.ct, 'plain-crossed-16b']) expect(String(err) + allLogText()).not.toContain(v);
    expect(await stored('host-ref')).toMatchObject({ v: 1 });
    expect((await oauthRows.get('google'))?.secret).toMatchObject({ v: 1 });
  });
});

describe('ADR 1190 grade — quarantine holds ciphertext only, and is erased with the secret (ENV-2)', () => {
  it('ENV-2a. a kept OAuth original holds the sealed record only: no clientId, no updatedBy, no raw row', async () => {
    boot({ key: K1 });
    await oauthRows.put({ provider: 'google', clientId: 'cid-env2a', secret: legacyV1Record(P.oauth, K1), updatedAt: now(), updatedBy: 'operator-env2a' });
    const real = rewrap.localCiphertextStores().find((s) => s.name === 'connections:oauth-client')!;
    let swapped = false;
    // The real store, except the read-back is damaged and the restore fails: the original is kept.
    const damaged: LocalCiphertextStore = {
      ...real,
      async inspect(s, k) { return swapped ? { state: 'malformed', token: 'damaged' } : real.inspect(s, k); },
      async swap(s, k, token, next) { swapped = await real.swap(s, k, token, next); return swapped; },
      async restore() { return false; },
    };
    const err = await mig.convertLegacyRow(storage, damaged, 'google', resolver.getLocalKeyring()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(mig.SecretEnvelopeVerifyError);
    const q = await storage.kvList(mig.SECRET_ENVELOPE_QUARANTINE_PREFIX);
    expect(q.map((r) => r.key)).toEqual([`${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}connections:oauth-client:google`]);
    for (const v of ['cid-env2a', 'operator-env2a', P.oauth, 'updatedBy', 'clientId', 'provider']) expect(q[0]!.value).not.toContain(v);
    expect(Object.keys(JSON.parse(q[0]!.value) as object).sort()).toEqual(['at', 'attemptId', 'record', 'settled']);
  });

  it('ENV-2b. removeSecret and deleteHostOAuthClient erase the quarantined original', async () => {
    boot({ key: K1 });
    const quarantine = await import('../src/byok/secretEnvelopeQuarantine.js');
    await resolver.setSecret('host-ref', 'v');
    await resolver.setSecret('openai', 'v', { tenantId: 'demo' });
    await quarantine.putSecretEnvelopeQuarantine(storage, 'byok_secrets', 'host-ref', legacyV1Record('plain-env2b-1', K1));
    await quarantine.putSecretEnvelopeQuarantine(storage, 'byok_secrets', 'demo::openai', legacyV1Record('plain-env2b-2', K1));
    await quarantine.putSecretEnvelopeQuarantine(storage, 'connections:oauth-client', 'google', legacyV1Record('plain-env2b-3', K1));
    expect(await mig.countQuarantinedSecrets(storage)).toBe(3);

    await resolver.removeSecret('host-ref');
    await resolver.removeSecret('openai', { tenantId: 'demo' });
    await oauth.deleteHostOAuthClient('google');
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0);
  });

  it('ENV-2c. tenant teardown erases that tenant\'s quarantine rows only (through the registered purge hook)', async () => {
    boot({ key: K1 });
    const quarantine = await import('../src/byok/secretEnvelopeQuarantine.js');
    const { purgeTenantHostExt } = await import('../src/host/hostExtPersistence.js');
    for (const key of ['demo::openai', 'demo::anthropic', 'demox::openai', 'host-ref']) {
      await quarantine.putSecretEnvelopeQuarantine(storage, 'byok_secrets', key, legacyV1Record(`plain-${key}`, K1));
    }
    await purgeTenantHostExt('demo');
    const left = (await storage.kvList(mig.SECRET_ENVELOPE_QUARANTINE_PREFIX)).map((r) => r.key).sort();
    expect(left).toEqual([
      `${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}byok_secrets:demox::openai`,
      `${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}byok_secrets:host-ref`,
    ]);
    // A tenant id that could not lead a composite key is refused outright.
    expect(await resolver.purgeTenantSecretQuarantine('de::mo')).toBe(0);
  });
});

describe('ADR 1190 grade — a runner deletes only its own quarantine row (ENV-3)', () => {
  it('ENV-3a. a release by one attempt never deletes a row another attempt wrote', async () => {
    boot({ key: K1 });
    const quarantine = await import('../src/byok/secretEnvelopeQuarantine.js');
    const a = await quarantine.putSecretEnvelopeQuarantine(storage, 'byok_secrets', 'k', legacyV1Record('plain-env3-a', K1));
    expect(a).not.toBeNull();
    // A peer's row written over ours by hand (a pre-ENV-N1 writer).
    const peer = JSON.stringify({ attemptId: 'peer', record: legacyV1Record('plain-env3-b', K1), at: new Date().toISOString() });
    await storage.kvSet(a!.kvKey, peer);
    expect(await quarantine.releaseSecretEnvelopeQuarantine(storage, a!)).toBe(false);
    expect(await storage.kvGet(a!.kvKey)).toBe(peer);
    await storage.kvDelete(a!.kvKey);
    expect(await mig.countQuarantinedSecrets(storage)).toBe(0);
  });

  it('ENV-N1. the quarantine put never overwrites: a second attempt backs off, and a lost keep throws instead of claiming "kept"', async () => {
    boot({ key: K1 });
    const quarantine = await import('../src/byok/secretEnvelopeQuarantine.js');
    const first = await quarantine.putSecretEnvelopeQuarantine(storage, 'byok_secrets', 'k1', legacyV1Record('plain-n1-a', K1));
    expect(first).not.toBeNull();
    // The peer's put finds the first attempt's row and backs off: the original survives.
    expect(await quarantine.putSecretEnvelopeQuarantine(storage, 'byok_secrets', 'k1', legacyV1Record('plain-n1-b', K1))).toBeNull();
    expect(await storage.kvGet(first!.kvKey)).toBe(first!.written);
    // A settle whose row is gone reports false; the migration turns that into a typed error.
    await storage.kvDelete(first!.kvKey);
    expect(await quarantine.settleSecretEnvelopeQuarantine(storage, first!)).toBe(false);
    expect(new quarantine.SecretEnvelopeQuarantineLostError('byok_secrets', 'k1').message).toContain('NOT kept');
  });

  it('ENV-3b. the end-of-walk sweep leaves a young unsettled row alone (walks again) and clears it once it is old', async () => {
    boot({ key: K1 });
    const kvKey = `${mig.SECRET_ENVELOPE_QUARANTINE_PREFIX}byok_secrets:gone-ref`;
    const young = JSON.stringify({ attemptId: 'peer-attempt', record: legacyV1Record('plain-env3b', K1), at: new Date().toISOString() });
    await storage.kvSet(kvKey, young);
    const job = mig.createSecretEnvelopeJob();
    const first = await job.runBatch(storage, null, { batchSize: 50 });
    expect(first.cursor).not.toBeNull(); // not done: a peer may be mid-conversion
    expect(await storage.kvGet(kvKey)).toBe(young);

    const old = JSON.stringify({ attemptId: 'peer-attempt', record: legacyV1Record('plain-env3b', K1), at: new Date(Date.now() - mig.QUARANTINE_IN_FLIGHT_MS - 1_000).toISOString() });
    await storage.kvSet(kvKey, old);
    expect(await job.runBatch(storage, null, { batchSize: 50 })).toMatchObject({ cursor: null });
    expect(await storage.kvGet(kvKey)).toBeNull(); // the live row is gone, so the original is obsolete
  });
});

describe('ADR 1190 grade — Data Health counts are cached, conversions are not (ENV-4)', () => {
  it('ENV-4. details() re-reads at most once per TTL, and a batch drops the cache', async () => {
    boot({ key: K1 });
    await storage.upsertEncryptedSecret('old-ref', legacyV1('plain-env4', K1), now());
    const job = mig.createSecretEnvelopeJob();
    const walks = vi.spyOn(storage, 'listSecretRefs');
    expect(await job.details!(storage)).toMatchObject({ legacySecrets: 1, quarantined: 0 });
    const afterFirst = walks.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    expect(await job.details!(storage)).toMatchObject({ legacySecrets: 1 });
    expect(walks.mock.calls.length).toBe(afterFirst); // served from the cache

    expect(await job.runBatch(storage, null, { batchSize: 50 })).toMatchObject({ cursor: null });
    expect(await job.details!(storage)).toMatchObject({ legacySecrets: 0 }); // the batch dropped it
    // remaining() is always live.
    await storage.upsertEncryptedSecret('late-ref', legacyV1('plain-env4-late', K1), now());
    expect(await job.remaining!(storage)).toBe(1);
  });
});

describe('ADR 1190 grade — a reopen is picked up without a reboot (W3WF-5)', () => {
  it('W3WF-5. once all jobs are done the runner keeps a slow re-check when a job declares reopen, and stops when none does', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'] });
    try {
      runner.__resetBackfillsForTests();
      let answer = false;
      let batches = 0;
      runner.registerBackfill({
        id: 'reopen-probe',
        description: 'probe',
        async runBatch() { batches++; return { cursor: null, processed: 1 }; },
        async reopen() { return answer; },
      });
      runner.startBackfills(storage, { ...noSleep, intervalMs: 1_000, reopenIntervalMs: 60_000 });
      await vi.waitFor(() => expect(runner.__backfillTimerModeForTests()).toBe('slow'));
      expect(batches).toBe(1);

      // Work appears after done: the next slow tick reopens and converts it, no reboot.
      answer = true;
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(batches).toBe(2));
      answer = false;
      expect(runner.__backfillTimerModeForTests()).toBe('slow');

      // A runner whose jobs never reopen stops as before.
      runner.__resetBackfillsForTests();
      // ENV-N3 — a job that keeps failing backs the runner off to the slow
      // cadence instead of re-running it every fast tick; once it succeeds and
      // nothing can reopen, the runner stops.
      let failing = true;
      let attempts = 0;
      runner.registerBackfill({
        id: 'blocked-probe',
        description: 'probe',
        async runBatch() { attempts++; if (failing) throw new Error('blocked'); return { cursor: null, processed: 1 }; },
      });
      runner.startBackfills(storage, { ...noSleep, intervalMs: 1_000, reopenIntervalMs: 60_000, maxConsecutiveErrors: 1 });
      await vi.waitFor(() => expect(runner.__backfillTimerModeForTests()).toBe('slow'));
      const afterBackoff = attempts;
      await vi.advanceTimersByTimeAsync(10_000); // ten fast intervals: no re-run
      expect(attempts).toBe(afterBackoff);
      failing = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(runner.__backfillTimerModeForTests()).toBe('stopped'));
      runner.__resetBackfillsForTests();
      runner.registerBackfill({ id: 'plain-probe', description: 'probe', async runBatch() { return { cursor: null, processed: 1 }; } });
      runner.startBackfills(storage, { ...noSleep, intervalMs: 1_000, reopenIntervalMs: 60_000 });
      await vi.waitFor(() => expect(runner.__backfillTimerModeForTests()).toBe('stopped'));
    } finally {
      runner.__resetBackfillsForTests();
      vi.useRealTimers();
    }
  });
});

describe('ADR 1190 — no new legacy writes', () => {
  it('9a. encrypt can only produce the envelope', () => {
    boot({ key: K1 });
    expect(enc.encrypt('x', resolver.getLocalKeyring(), enc.byokSecretsBinding('r')).v).toBe(2);
  });

  it('9b. no source file builds a v1 record (comments excluded)', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!p.endsWith('.ts')) continue;
        readFileSync(p, 'utf-8').split('\n').forEach((line, i) => {
          const t = line.trim();
          if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) return;
          // Grade ENV-5: any key order (`{ iv, ct, tag, v: 1 }` used to slip past).
          const versionOne = /(?:^|[^\w$.])v\s*:\s*1\b/.test(t) || /["']v["']\s*:\s*1\b/.test(t);
          if (versionOne && /\biv\b/.test(t)) offenders.push(`${p}:${i + 1}`);
        });
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

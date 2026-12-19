/**
 * ADR 1180 P7 (D5, DOC-10) — the JSONB copy, off Postgres: the eligibility rule
 * the writers and the backfill share, the refusal classifier, and the SQLite
 * side of the lockstep (mig 58 is a marker: no `v_json` column, the backfill is
 * not registered, writes behave exactly as before). The Postgres behaviour is in
 * `adr1180-kv-json-copy-postgres-live.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '../src/storage/index.js';
import { MIGRATIONS } from '../src/storage/sqlite/schema.js';
import type { Storage } from '../src/storage/storage.js';
import {
  isJsonbRefusal,
  KV_JSON_COPY_DEFAULT_MAX_BYTES,
  kvJsonCopyEligible,
  kvJsonCopyMaxBytes,
  kvJsonCopyWithinCap,
  withKvJsonCopy,
  KV_JSON_COPY_REFUSED_ESCAPE_SQL,
} from '../src/storage/kvJsonCopy.js';
import { __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { kvJsonCopyBackfill, registerKvJsonCopyBackfill } from '../src/host/backfill/kvJsonCopyBackfill.js';

describe('ADR 1180 P7 — kvJsonCopyEligible', () => {
  it('accepts JSON text of every kind, byte-for-byte as stored', () => {
    for (const v of ['{"a":1}', '{ "a" : [1, 2] }', '[]', '"s"', '42', 'true', 'null', '{"e":"😀x"}']) {
      expect(kvJsonCopyEligible(v), v).toBe(true);
    }
  });
  it('refuses non-JSON, empty, and the escapes jsonb rejects', () => {
    for (const v of ['', 'opaque', '{a:1}', '{"a":1', '{"s":"\\u0000"}', '{"s":"\\ud800"}', '{"s":"\\uDC00"}', '"\\ud83d\\ude00"']) {
      expect(kvJsonCopyEligible(v), v).toBe(false);
    }
  });
  it('refuses a value over the size cap, counted in UTF-8 bytes as octet_length counts them', () => {
    const at = `"${'a'.repeat(98)}"`; // 100 bytes
    expect(kvJsonCopyEligible(at, 100)).toBe(true);
    expect(kvJsonCopyEligible(`"${'a'.repeat(99)}"`, 100)).toBe(false);
    // 34 UTF-16 units, 2 + 32 * 3 = 98 bytes: the byte count decides, not .length.
    const wide = `"${'€'.repeat(32)}"`;
    expect(wide.length).toBe(34);
    expect(kvJsonCopyWithinCap(wide, 98)).toBe(true);
    expect(kvJsonCopyWithinCap(wide, 97)).toBe(false);
    expect(kvJsonCopyEligible(wide, 97)).toBe(false);
    expect(kvJsonCopyEligible('{}', 0)).toBe(false); // 0 turns the copy off
  });
});

describe('ADR 1180 P7 review — OPENWOP_KV_JSON_COPY_MAX_BYTES', () => {
  const saved = process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
  afterAll(() => {
    if (saved === undefined) delete process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
    else process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = saved;
  });
  it('defaults to 256 KiB, honours a non-negative integer, and falls back on anything else', () => {
    delete process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
    expect(kvJsonCopyMaxBytes()).toBe(KV_JSON_COPY_DEFAULT_MAX_BYTES);
    expect(KV_JSON_COPY_DEFAULT_MAX_BYTES).toBe(256 * 1024);
    process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = '1024';
    expect(kvJsonCopyMaxBytes()).toBe(1024);
    expect(kvJsonCopyEligible(`"${'a'.repeat(2000)}"`)).toBe(false);
    process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = '0';
    expect(kvJsonCopyMaxBytes()).toBe(0);
    for (const bad of ['', '  ', '-1', '1.5', 'lots']) {
      process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = bad;
      expect(kvJsonCopyMaxBytes(), bad).toBe(KV_JSON_COPY_DEFAULT_MAX_BYTES);
    }
  });
});

describe('ADR 1180 P7 — isJsonbRefusal / withKvJsonCopy', () => {
  const pgErr = (code: string): Error => Object.assign(new Error('x'), { code });
  it('classifies exactly the jsonb cast SQLSTATEs', () => {
    // 54000: a jsonb value over its size limits; 54001: nesting deeper than the stack.
    for (const c of ['22P02', '22P05', '22003', '54000', '54001']) expect(isJsonbRefusal(pgErr(c)), c).toBe(true);
    // Never broadened to every error: a retry after an unknown-outcome failure
    // (a lost connection, 08006) could report a landed swap as lost.
    for (const c of ['23505', '40001', '57014', '08006', '53300']) expect(isJsonbRefusal(pgErr(c)), c).toBe(false);
    expect(isJsonbRefusal(null)).toBe(false);
    expect(isJsonbRefusal('22P02')).toBe(false);
  });
  it('runs with the copy, re-runs without it on a refusal, and never retries another error', async () => {
    const calls: boolean[] = [];
    expect(await withKvJsonCopy('{"a":1}', async (copy) => { calls.push(copy); if (copy) throw pgErr('22003'); return 'ok'; })).toBe('ok');
    expect(calls).toEqual([true, false]);
    calls.length = 0;
    await expect(withKvJsonCopy('{"a":1}', async (copy) => { calls.push(copy); throw pgErr('23505'); })).rejects.toThrow('x');
    expect(calls).toEqual([true]);
    calls.length = 0;
    expect(await withKvJsonCopy('not json', async (copy) => { calls.push(copy); return 1; })).toBe(1);
    expect(calls).toEqual([false]);
  });
});

describe('ADR 1180 P7 — sqlite keeps v only (mig 58 is a lockstep marker)', () => {
  let dir: string;
  let storage: Storage;
  let raw: Database.Database;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1180-json-'));
    const path = join(dir, 'kv.db');
    storage = await openStorage(`sqlite://${path}`);
    raw = new Database(path);
  });
  afterAll(() => {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const columns = (): string[] => (raw.prepare(`PRAGMA table_info(host_ext_kv)`).all() as Array<{ name: string }>).map((c) => c.name);

  it('adds no column, and re-running the step changes nothing', () => {
    const before = columns();
    expect(before).not.toContain('v_json');
    MIGRATIONS[58]!(raw);
    MIGRATIONS[58]!(raw);
    expect(columns()).toEqual(before);
  });

  it('writes behave as before, JSON or not, and the backfill does not apply (ADR 1235 E1: registered, not-applicable)', async () => {
    await storage.kvSet('adr1180json:a', 'opaque');
    await storage.kvSet('adr1180json:b', '{"a":1}');
    expect(await storage.kvGet('adr1180json:a')).toBe('opaque');
    expect(await storage.kvGet('adr1180json:b')).toBe('{"a":1}');
    expect(await storage.kvCompareAndSwap('adr1180json:b', '{"a":1}', '{"a":2}')).toMatchObject({ swapped: true });
    __resetBackfillsForTests();
    expect(registerKvJsonCopyBackfill(storage)).toBe(false);
    expect(registerKvJsonCopyBackfill(await openStorage('memory://'))).toBe(false);
  });
});

describe('ADR 1180 grade fix KVJ-4 — a refused copy is logged with its code and size only', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('logs kv_json_copy_refused { code, bytes }, never the value', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as typeof process.stdout.write);
    const secret = '{"token":"s3cr3t-value-ü"}';
    await withKvJsonCopy(secret, async (copy) => { if (copy) throw Object.assign(new Error('refused'), { code: '22P05' }); return 'ok'; });
    const line = out.find((l) => l.includes('kv_json_copy_refused'));
    expect(line).toBeDefined();
    expect(line).toContain('22P05');
    expect(line).toContain(String(Buffer.byteLength(secret, 'utf8')));
    expect(line).not.toContain('s3cr3t');
  });
});

describe('ADR 1180 grade fix KVJ-1 — the backfill never reads a value over the cap', () => {
  it('asks for a capped page and reports the left-out rows from the separate count', async () => {
    const calls: Array<{ kind: string; opts: unknown }> = [];
    const rows = [
      { key: 'a', value: '{"a":1}', version: 0, updatedAt: '', ns: null },
      { key: 'b', value: 'not json', version: 0, updatedAt: '', ns: null },
    ];
    // A real (SQLite) storage with the three optional Postgres methods stubbed.
    const base = await openStorage('memory://');
    const storage: Storage = {
      ...base,
      async kvListWithoutJsonCopy(opts) { calls.push({ kind: 'list', opts }); return rows; },
      async kvCountJsonCopyTooLarge(opts) { calls.push({ kind: 'count', opts }); return 3; },
      async kvFillJsonCopyBatch(keys) { calls.push({ kind: 'fill', opts: keys }); return keys.length; },
    };
    const full = await kvJsonCopyBackfill.runBatch(storage, null, { batchSize: 2 });
    expect(calls[0]).toEqual({ kind: 'list', opts: { after: undefined, limit: 2, maxBytes: kvJsonCopyMaxBytes() } });
    // A full page: the count covers exactly its key range, up to its last key.
    expect(calls[1]).toEqual({ kind: 'count', opts: { upTo: 'b', maxBytes: kvJsonCopyMaxBytes() } });
    expect(full).toMatchObject({ cursor: 'b', processed: 2, counters: { copied: 1, notJson: 1, tooLarge: 3, skipped: 0 } });
    calls.length = 0;
    // A short (final) page: the count runs to the end of the table.
    const last = await kvJsonCopyBackfill.runBatch(storage, 'b', { batchSize: 5 });
    expect(calls[1]).toEqual({ kind: 'count', opts: { after: 'b', maxBytes: kvJsonCopyMaxBytes() } });
    expect(last.cursor).toBeNull();
  });

  it('the remaining() exclusion pattern matches what the writers refuse for good (KVJ-6)', () => {
    // The Postgres ARE, run through a JS RegExp: same escapes, same meaning here.
    const re = new RegExp(KV_JSON_COPY_REFUSED_ESCAPE_SQL);
    for (const v of ['{"s":"\\u0000"}', '{"s":"\\ud800"}', '{"s":"\\uDBFF"}']) {
      expect(re.test(v), v).toBe(true);
      expect(kvJsonCopyEligible(v), v).toBe(false);
    }
    for (const v of ['{"s":"\\u00e9"}', '{"s":"plain"}']) expect(re.test(v), v).toBe(false);
  });
});

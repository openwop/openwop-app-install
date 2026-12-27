/**
 * ADR 1180 (plan DOC-10 / BLOB-9) — no single `host_ext_kv` value over 256 KB.
 *
 * The cap lives at the `DurableCollection` write seam (`put`, `putIfAbsent`,
 * `compareAndSwap`). Outside production it THROWS a typed
 * `HostExtValueTooLargeError` and writes nothing (not even the tenant-index
 * marker) — but only under the test runner; everywhere else (dev, e2e, staging,
 * production) it logs `hostext_value_over_cap` with the namespace and size —
 * never the content, at most once per namespace per 5 minutes — and writes, so
 * live installs keep working. A thrown refusal that reaches a route answers 413
 * in the canonical envelope. The
 * namespaces known today to store larger values by design are exempt, and that
 * census is SHRINK-ONLY: it may lose a row (the namespace moved its bytes to the
 * blob store), never gain one.
 *
 * Sabotage (witnessed when this landed): with `checkValueSize` removed from
 * `put()`, the "refuses a 300 KB value" case goes red (the put resolves).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import {
  DurableCollection,
  HOSTEXT_VALUE_CAP_DEFAULT_BYTES,
  HOSTEXT_VALUE_CAP_EXEMPT,
  HOSTEXT_VALUE_CAP_LOG_WINDOW_MS,
  HostExtValueTooLargeError,
  __resetHostExtValueCapLog,
  hostExtValueCapMode,
  hostExtValueCapSnapshot,
  initHostExtPersistence,
} from '../src/host/hostExtPersistence.js';
import { valueCapCheck } from '../src/features/data-health/service.js';
import { errorEnvelopeMiddleware } from '../src/middleware/errorEnvelope.js';
import type { Storage } from '../src/storage/storage.js';

interface Row { id: string; tenantId: string; blob: string }
const big = (bytes: number): string => 'x'.repeat(bytes);
const ENV = ['OPENWOP_HOSTEXT_VALUE_CAP_MODE', 'OPENWOP_HOSTEXT_VALUE_CAP_BYTES', 'NODE_ENV', 'VITEST'] as const;

/** Leave the test runner, as far as the mode default can tell. */
function outsideTestRunner(nodeEnv: string): void {
  delete process.env.VITEST;
  process.env.NODE_ENV = nodeEnv;
}

function captureLogs(): { lines: () => Array<Record<string, unknown>>; raw: () => string } {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; });
  return {
    lines: () => chunks.flatMap((c) => c.split('\n')).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
      .filter((l): l is Record<string, unknown> => l !== null && l.msg === 'hostext_value_over_cap'),
    raw: () => chunks.join(''),
  };
}

let storage: Storage;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  delete process.env.OPENWOP_HOSTEXT_VALUE_CAP_MODE;
  delete process.env.OPENWOP_HOSTEXT_VALUE_CAP_BYTES;
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  __resetHostExtValueCapLog();
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.restoreAllMocks();
});

const col = (name = 'test:value-cap') => new DurableCollection<Row>(name, (r) => r.id, undefined, (r) => r.tenantId);

describe('ADR 1180 DOC-10 — the value-size cap at the write seam', () => {
  it('defaults to enforce only under the test runner, warn everywhere else', () => {
    process.env.NODE_ENV = 'production';
    process.env.VITEST = 'true';
    expect(hostExtValueCapMode()).toBe('enforce'); // the runner wins
    delete process.env.VITEST;
    process.env.NODE_ENV = 'test';
    expect(hostExtValueCapMode()).toBe('enforce');
    for (const env of ['production', 'development', 'staging', 'e2e', '']) {
      process.env.NODE_ENV = env;
      expect(hostExtValueCapMode(), env).toBe('warn');
    }
    delete process.env.NODE_ENV;
    expect(hostExtValueCapMode()).toBe('warn');
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_MODE = 'enforce';
    expect(hostExtValueCapMode()).toBe('enforce');
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_MODE = 'bogus';
    expect(hostExtValueCapMode()).toBe('warn');
  });

  it('refuses a 300 KB value in test mode, on every write path, and writes nothing', async () => {
    const c = col();
    const row: Row = { id: 'a', tenantId: 't1', blob: big(300 * 1024) };
    await expect(c.put(row)).rejects.toBeInstanceOf(HostExtValueTooLargeError);
    await expect(c.putIfAbsent(row)).rejects.toBeInstanceOf(HostExtValueTooLargeError);
    await expect(c.compareAndSwap(null, row)).rejects.toBeInstanceOf(HostExtValueTooLargeError);
    expect(await c.get('a')).toBeNull();
    // No tenant-index marker either: the check runs before the marker pre-write.
    expect(await storage.kvList('hostextidx:test:value-cap:')).toEqual([]);
    const err = await c.put(row).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'hostext_value_over_cap', namespace: 'test:value-cap', cap: HOSTEXT_VALUE_CAP_DEFAULT_BYTES });
    expect((err as HostExtValueTooLargeError).bytes).toBeGreaterThan(300 * 1024);
  });

  it('a CAS that would grow a row past the cap is refused and leaves the old row', async () => {
    const c = col();
    const small: Row = { id: 'a', tenantId: 't1', blob: 'ok' };
    await c.put(small);
    await expect(c.compareAndSwap(small, { ...small, blob: big(300 * 1024) })).rejects.toBeInstanceOf(HostExtValueTooLargeError);
    expect(await c.get('a')).toEqual(small);
  });

  it('a value at or under the cap is written', async () => {
    const c = col();
    await c.put({ id: 'a', tenantId: 't1', blob: big(200 * 1024) });
    expect((await c.get('a'))?.blob.length).toBe(200 * 1024);
  });

  it('counts UTF-8 bytes, not string length', async () => {
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_BYTES = String(10_000);
    const c = col();
    await expect(c.put({ id: 'a', tenantId: 't1', blob: 'é'.repeat(6_000) })).rejects.toBeInstanceOf(HostExtValueTooLargeError); // 12 kB
    await c.put({ id: 'b', tenantId: 't1', blob: 'e'.repeat(6_000) }); // 6 kB
  });

  it('OPENWOP_HOSTEXT_VALUE_CAP_BYTES overrides the cap; an invalid value keeps the default', async () => {
    const c = col();
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_BYTES = String(1024);
    await expect(c.put({ id: 'a', tenantId: 't1', blob: big(2048) })).rejects.toBeInstanceOf(HostExtValueTooLargeError);
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_BYTES = 'nope';
    await c.put({ id: 'a', tenantId: 't1', blob: big(2048) });
    expect(await c.get('a')).not.toBeNull();
  });

  it('warn mode (outside the runner) logs namespace and size, never content, and still writes', async () => {
    outsideTestRunner('development');
    const log = captureLogs();
    const c = col();
    const secret = `SECRET-${big(300 * 1024)}`;
    await c.put({ id: 'a', tenantId: 't1', blob: secret });
    vi.restoreAllMocks();
    expect((await c.get('a'))?.blob).toBe(secret);
    const hit = log.lines()[0];
    expect(hit).toMatchObject({ level: 'warn', namespace: 'test:value-cap', cap: HOSTEXT_VALUE_CAP_DEFAULT_BYTES, exempt: false, suppressed: 0 });
    expect(Number(hit?.bytes)).toBeGreaterThan(300 * 1024);
    expect(log.raw()).not.toContain('SECRET-');
  });

  it('warn mode logs one line per namespace per 5 minutes and counts what it suppressed', async () => {
    outsideTestRunner('production');
    let now = 1_700_000_000_000;
    const log = captureLogs();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const a = col('test:value-cap');
    const b = col('test:value-cap-b');
    for (let i = 0; i < 3; i++) await a.put({ id: `a${i}`, tenantId: 't1', blob: big(300 * 1024) });
    await b.put({ id: 'b0', tenantId: 't1', blob: big(300 * 1024) }); // another namespace has its own window
    now += HOSTEXT_VALUE_CAP_LOG_WINDOW_MS - 1;
    await a.put({ id: 'a3', tenantId: 't1', blob: big(300 * 1024) }); // still inside the window
    now += 1;
    await a.put({ id: 'a4', tenantId: 't1', blob: big(300 * 1024) }); // a new window: logs, carrying the 3 it swallowed
    vi.restoreAllMocks();
    expect(log.lines().map((l) => [l.namespace, l.suppressed])).toEqual([
      ['test:value-cap', 0],
      ['test:value-cap-b', 0],
      ['test:value-cap', 3],
    ]);
    expect(await a.get('a3')).not.toBeNull(); // a suppressed line still writes
  });

  it('warn mode logs an EXEMPT namespace at debug, not warn', async () => {
    outsideTestRunner('production');
    const log = captureLogs();
    const c = col('media:bytes');
    await c.put({ id: 'a', tenantId: 't1', blob: big(300 * 1024) });
    vi.restoreAllMocks();
    expect(log.lines().filter((l) => l.level !== 'debug')).toEqual([]);
    expect(await c.get('a')).not.toBeNull();
  });

  it('a refusal that reaches a route answers 413 hostext_value_over_cap in the flat envelope, not 500', async () => {
    const app = express();
    app.post('/write', async (_req, _res, next) => {
      try { await col().put({ id: 'a', tenantId: 't1', blob: big(300 * 1024) }); } catch (err) { next(err); }
    });
    app.use(errorEnvelopeMiddleware());
    const server = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/write`, { method: 'POST' });
      expect(res.status).toBe(413);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'hostext_value_over_cap', details: { cap: HOSTEXT_VALUE_CAP_DEFAULT_BYTES } });
      expect(typeof body.message).toBe('string');
      expect(JSON.stringify(body)).not.toContain('test:value-cap'); // the namespace stays in the log
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('off mode skips the check', async () => {
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_MODE = 'off';
    const c = col();
    await c.put({ id: 'a', tenantId: 't1', blob: big(300 * 1024) });
    expect(await c.get('a')).not.toBeNull();
  });

  it('an exempt namespace writes over the cap in enforce mode', async () => {
    const c = col('media:bytes');
    await c.put({ id: 'a', tenantId: 't1', blob: big(300 * 1024) });
    expect(await c.get('a')).not.toBeNull();
  });

  it('ADR 1220 P1: an over-cap write counts once, an under-cap one never, and the value-cap check reads the counts (no content)', async () => {
    expect(valueCapCheck(hostExtValueCapSnapshot())).toMatchObject({ id: 'value-cap', status: 'ok', code: 'clean' });
    const c = col();
    await c.put({ id: 'small', tenantId: 't1', blob: big(10 * 1024) });
    expect(hostExtValueCapSnapshot().overCap).toBe(0);
    // enforce (the runner default): refused, counted once as over-cap AND refused.
    await expect(c.put({ id: 'a', tenantId: 't1', blob: `SECRET-${big(300 * 1024)}` })).rejects.toBeInstanceOf(HostExtValueTooLargeError);
    // exempt in enforce: over-cap, not refused.
    await col('media:bytes').put({ id: 'm', tenantId: 't1', blob: big(300 * 1024) });
    const snap = hostExtValueCapSnapshot();
    expect(snap).toMatchObject({ mode: 'enforce', overCap: 2, refused: 1 });
    expect(snap.namespaces.map((n) => [n.namespace, n.overCap, n.refused, n.exempt])).toEqual([['test:value-cap', 1, 1, false], ['media:bytes', 1, 0, true]]);
    expect(JSON.stringify(snap)).not.toContain('SECRET-');
    const refused = valueCapCheck(snap);
    expect(refused).toMatchObject({ status: 'attention', code: 'refused', params: { refused: 1, overCap: 2, topCount: 2, ns0: 'test:value-cap', nsExempt1: 1 } });
    expect(JSON.stringify(refused)).not.toContain('SECRET-');
    // warn: stored and counted, never attention.
    outsideTestRunner('development');
    captureLogs();
    __resetHostExtValueCapLog();
    await c.put({ id: 'b', tenantId: 't1', blob: big(300 * 1024) });
    vi.restoreAllMocks();
    expect(valueCapCheck(hostExtValueCapSnapshot())).toMatchObject({ status: 'info', code: 'over-cap', params: { overCap: 1, refused: 0 } });
    process.env.OPENWOP_HOSTEXT_VALUE_CAP_MODE = 'off';
    expect(valueCapCheck(hostExtValueCapSnapshot())).toMatchObject({ status: 'info', code: 'off' });
  });
});

/** The census as it stood when the cap landed (2026-11-28). Shrink-only. */
const EXEMPT_BASELINE = [
  'agent:eval-suite',
  'brand:asset-slot',
  'brand:font',
  'cad:mesh',
  'campaign-ops:intake-bytes',
  'canvas',
  'canvas:version',
  'cms:page',
  'cms:pageversion',
  'cms:sharedsection',
  'collab:snapshot',
  'collab:update',
  'crm:lead-profile',
  'documents:version',
  'entity:record',
  'kb:document',
  'media:asset',
  'media:bytes',
  'roster',
  'runartifact',
];

function srcText(): string {
  const root = new URL('../src/', import.meta.url).pathname;
  const parts: string[] = [];
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) { if (n !== '__tests__') walk(p); }
      else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) parts.push(readFileSync(p, 'utf8'));
    }
  };
  walk(root);
  return parts.join('\n');
}

describe('ADR 1180 DOC-10 — the over-cap census is shrink-only', () => {
  it('no namespace is ADDED to the exemption list', () => {
    const added = [...HOSTEXT_VALUE_CAP_EXEMPT.keys()].filter((n) => !EXEMPT_BASELINE.includes(n)).sort();
    expect(added, 'A new namespace may not be exempted from the 256 KB cap. Store its bytes in the blob store and keep a reference in the row.').toEqual([]);
  });

  it('a REMOVED exemption is removed from the baseline too (the census only shrinks)', () => {
    const gone = EXEMPT_BASELINE.filter((n) => !HOSTEXT_VALUE_CAP_EXEMPT.has(n));
    expect(gone, `Remove these from EXEMPT_BASELINE: the ceiling is now ${HOSTEXT_VALUE_CAP_EXEMPT.size}.`).toEqual([]);
  });

  it('every exemption names a live collection and gives a reason', () => {
    const text = srcText();
    for (const [ns, why] of HOSTEXT_VALUE_CAP_EXEMPT) {
      expect(why.length, ns).toBeGreaterThan(20);
      expect(new RegExp(`DurableCollection(<[^>]*>)?\\(\\s*'${ns.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).test(text),
        `'${ns}' is exempt but no DurableCollection uses that namespace: delete the exemption`).toBe(true);
    }
  }, 60_000);
});

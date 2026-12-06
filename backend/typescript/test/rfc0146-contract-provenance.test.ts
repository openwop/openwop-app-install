/**
 * RFC 0146 — `contractProvenance` at the discovery root.
 *
 * WHY THE SABOTAGE LEG IS THE ONLY ONE THAT PROVES ANYTHING.
 *
 * "The advert matches the stamp file" is satisfied just as well by a hand-written
 * constant that happens to equal today's value — it would pass now and drift silently on
 * the first bump, which is precisely the defect RFC 0146 exists to detect. So leg 3
 * REWRITES the installed stamp and asserts the advertised value FOLLOWS it. A constant
 * cannot pass that.
 *
 * Leg 2 exists because the conformance scenario `contract-provenance.test.ts` treats a
 * silent host as INAPPLICABLE, not failing — so a green suite against a host that never
 * emits the field proves nothing at all. Presence has to be asserted here, locally, or
 * "conformance is green" is a statement about a test that never ran.
 *
 * Root placement (not the deprecated `capabilities` wrapper, not dotted) is RFC 0073's
 * document-root layout — the same path every other family took, and the one a consumer
 * actually reads.
 *
 * ADR 0812 P3c-0 — the field was a v1-DOCUMENT claim: the closed v2 capabilities root does
 * not declare it (`scripts/check-wire-claims.mjs` reports it NOT_IN_V2), so the advert legs
 * retired with major 1. Legs 1–3 now assert the DERIVATION (`contractProvenance()`, what the
 * v1 root emitted) directly — the sabotage leg still proves it follows the stamp — and leg 1
 * pins that the v2 root does not carry it.
 *
 * DEAD SUBJECT (round-2 grade, row CP146-DEAD-1, filed for grade-code): since
 * 4d6d53851 (ADR 0812 P4, "delete the v1 discovery builder") `contractProvenance()`
 * has NO production caller in backend/typescript/src: nothing emits the field on
 * any wire. Legs 2–4 pin a derivation no document carries; leg 1's v2-absence half
 * is the only live wire claim. Kept by ruling (PROTECTED-LOW) together with its
 * sibling `contract-provenance-image-fallback.test.ts` until the module, its
 * `__resetContractProvenance` seam and both files are retired or re-wired at v2
 * through an RFC.
 */
import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { corpusSchema } from './support/corpusSchema.js';
import { corpusStampPath, contractProvenance, readContractProvenanceFrom, __resetContractProvenance } from '../src/host/contractProvenance.js';

/** Every `{key, anchor}` family entry in the v2 declaration, wherever it nests. */
function findFamilies(node: unknown): Array<{ key: string; anchor?: string }> {
  if (Array.isArray(node)) return node.flatMap(findFamilies);
  if (node === null || typeof node !== 'object') return [];
  const out: Array<{ key: string; anchor?: string }> = [];
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'families' && Array.isArray(v)) out.push(...(v as Array<{ key: string; anchor?: string }>).filter((f) => f && typeof f.key === 'string'));
    else out.push(...findFamilies(v));
  }
  return out;
}

let BASE = '';
let server: http.Server;

const boot = async (): Promise<{ srv: http.Server; base: string }> => {
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 't', serviceVersion: '0.0.1', enableConsoleTracer: false });
  return await new Promise((r) => {
    const srv = app.listen(0, '127.0.0.1', () => r({ srv, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` }));
  });
};

const advert = async (base: string): Promise<Record<string, unknown>> => {
  const res = await fetch(`${base}/.well-known/openwop`, { headers: { 'OpenWOP-Version': '2' } });
  expect(res.status).toBe(200);
  return await res.json() as Record<string, unknown>;
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const b = await boot();
  server = b.srv; BASE = b.base;
}, 60_000);

afterAll(async () => { await new Promise<void>((r) => server?.close(() => r())); });

describe('RFC 0146 — contractProvenance', () => {
  it('leg 1: the derivation is an object; the closed v2 root does not carry it, and v2 deleted the family', async () => {
    __resetContractProvenance();
    const provenance = contractProvenance();
    expect(provenance).toBeTypeOf('object');

    // The closed v2 root admits only declared families, and contractProvenance is not one.
    const doc = await advert(BASE);
    expect(doc.contractProvenance).toBeUndefined();
    expect(doc['host.contractProvenance']).toBeUndefined();

    // RFC 0266 §D — this leg ALSO compiled the flat v1 `capabilities.schema.json`
    // §contractProvenance and validated the derivation against it. That
    // declaration has no v2 counterpart to port to: v2 DELETED the family
    // (RFC 0169 §A.5, "unfalsifiable self-declaration"), and spec-artifacts
    // 2.50.0 ships no v1 schema. What v2 does say is pinned instead: the v2
    // capabilities schema does not declare it, and the v2 declaration records
    // it as deleted — so the absence above is the corpus's ruling, not an
    // omission this host could be asked to fill.
    const caps = corpusSchema('capabilities.schema.json');
    expect(Object.keys(caps.properties ?? {}), 'the v2 capabilities schema declares no contractProvenance').not.toContain('contractProvenance');
    const declaration: unknown = createRequire(`${process.cwd()}/`)('@openwop/spec-artifacts/spec/v2/declaration.json');
    const families = findFamilies(declaration);
    expect(families.find((f) => f.key === 'contractProvenance')?.anchor, 'spec/v2/declaration.json records contractProvenance as deleted').toBe('deleted');
  });

  it('leg 2 (NON-VACUITY): the field is actually present, so the conformance leg is applicable', async () => {
    // The scenario soft-skips a silent host. Without this assertion a green conformance
    // run is compatible with the field never having been emitted once.
    __resetContractProvenance();
    const p = contractProvenance();
    expect(p).toBeDefined();
    expect(typeof p?.suiteVersion).toBe('string');
    expect(typeof p?.corpusCommit).toBe('string');
    expect(p?.suiteVersion.length ?? 0).toBeGreaterThan(0);
    expect(p?.corpusCommit?.length ?? 0).toBeGreaterThan(0);

    // …and it reports the INSTALLED package, which is requirement 2's whole content.
    const stampPath = corpusStampPath();
    expect(stampPath).toBeTruthy();
    const stamp = JSON.parse(readFileSync(stampPath!, 'utf8')) as Record<string, string>;
    // The stamp renamed this field at the major — 1.x wrote `suiteVersion`, 2.x
    // writes `version` — so read both spellings here exactly as the host does.
    // The assertion is unchanged in strength: the advertised value must still
    // equal what the INSTALLED stamp says, which is requirement 2's content.
    // Only the key it is read under widens.
    expect(p?.suiteVersion).toBe(stamp.suiteVersion ?? stamp.version);
    expect(p?.corpusCommit).toBe(stamp.corpusCommit);
  });

  it('leg 3 (SABOTAGE): point the derivation at a STALE stamp and the advertised value follows', async () => {
    const stampPath = corpusStampPath()!;
    const original = readFileSync(stampPath, 'utf8');
    const real = JSON.parse(original) as Record<string, string>;
    try {
      writeFileSync(stampPath, JSON.stringify({
        suiteVersion: '0.0.1-stale', corpusCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      }, null, 2));
      __resetContractProvenance();

      const p = contractProvenance();

      // A constant would still report the real values here. Derivation reports the stale ones.
      expect(p).toEqual({ suiteVersion: '0.0.1-stale', corpusCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
      expect(p?.suiteVersion).not.toBe(real.suiteVersion);
    } finally {
      writeFileSync(stampPath, original);
      __resetContractProvenance();
    }
  }, 60_000);

  it('leg 4: an unreadable stamp OMITS the field rather than advertising a placeholder', () => {
    // A guessed revision is a false statement about the contract; silence is merely
    // inapplicable. Omission is the honest failure mode, so it is pinned.
    __resetContractProvenance();
    expect(contractProvenance()).toBeTruthy();          // sanity: it resolves normally
    expect(readContractProvenanceFrom('/nonexistent/CORPUS-STAMP.json')).toBeUndefined();
  });
});

/**
 * ADR 0630 P3 / ADR 1241 G4 — the steward-only mark (core-shrink Wave 0).
 *
 * `distributions/bundles.json` `stewardOnly` names features that are the
 * steward's own (`manual-tests` first). The invariant (ADR 0630): nothing
 * steward-only is reachable from an adopter's build. So:
 *  - TIER GATE: a steward-only id may not be core, unless it carries an `inCore`
 *    reason (the exact backlog: manual-tests is core today, and Wave 1 moves it);
 *  - no sellable bundle may hold one;
 *  - every manifest must exclude each non-core steward-only id, including a
 *    manifest that excludes nothing. Only upstream's own `default` is exempt; in
 *    a FORK (`scripts/lib/fork-signal.mjs`) `default` is an adopter's fallback
 *    build and the white-label zip ships it, so it is covered (#6779 review);
 *  - the ids allowed to stay in core (`inCore`) are EXACTLY
 *    `scripts/steward-only-incore.ledger.json` (shrink-only), so a new
 *    steward-only id cannot be added already excepted.
 *
 * Sabotage (witnessed in the PR):
 *  1. delete the "is in core, which every adopter build ships" push in
 *     `checkStewardOnly` → the tier-gate cases go red;
 *  2. drop the fork condition from the `default` exemption in
 *     `stewardOnlyShipped` → "a fork's default ships it" goes red;
 *  3. drop the no-raise loop in `loadStewardInCoreLedger` → "is truly
 *     shrink-only" goes red.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStewardOnly, stewardOnlyShipped, checkBundleCatalog, generate, loadStewardInCoreLedger } from '../../../scripts/gen-distribution.mjs';
import { forkSignal } from '../../../scripts/lib/fork-signal.mjs';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
type Catalog = { core: string[]; stewardOnly?: Record<string, { why: string; inCore?: string }>; bundles: Record<string, { label?: string; features: string[]; sellable?: boolean }> };
const real = (): Catalog => JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as Catalog;
const registered = new Set(['manual-tests', 'users', 'kb', 'crm']);

describe('checkStewardOnly (pure)', () => {
  it('the tier gate: a steward-only id in core needs an inCore reason', () => {
    const errors = checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA' } }, core: ['manual-tests'], registered });
    expect(errors.some((e) => e.includes("steward-only 'manual-tests' is in core"))).toBe(true);
    expect(checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'Wave 1' } }, core: ['manual-tests'], registered })).toEqual([]);
  });

  it('an inCore reason on an id that left core is stale (the backlog is exact)', () => {
    const errors = checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'Wave 1' } }, core: [], registered });
    expect(errors.some((e) => e.includes("stewardOnly['manual-tests'].inCore is stale"))).toBe(true);
  });

  it('refuses a sellable bundle holding one; a `sellable: false` grouping is fine', () => {
    const mark = { 'manual-tests': { why: 'QA' } };
    const sold = checkStewardOnly({ stewardOnly: mark, core: [], bundles: { qa: { features: ['manual-tests'] } }, registered });
    expect(sold.some((e) => e.includes("is in sellable bundle 'qa'"))).toBe(true);
    expect(checkStewardOnly({ stewardOnly: mark, core: [], bundles: { qa: { features: ['manual-tests'], sellable: false } }, registered })).toEqual([]);
  });

  it('the inCore set is exact: a new id may not arrive already excepted, and a stale backlog id fails', () => {
    const marks = { 'manual-tests': { why: 'QA', inCore: 'Wave 1' }, kb: { why: 'QA too', inCore: 'later' } };
    const errors = checkStewardOnly({ stewardOnly: marks, core: ['manual-tests', 'kb'], registered, inCoreBacklog: ['manual-tests'] });
    expect(errors.some((e) => e.includes("stewardOnly['kb'].inCore is not in scripts/steward-only-incore.ledger.json"))).toBe(true);
    const stale = checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'Wave 1' } }, core: ['manual-tests'], registered, inCoreBacklog: ['manual-tests', 'users'] });
    expect(stale.some((e) => e.includes("lists 'users', which carries no stewardOnly inCore"))).toBe(true);
  });

  it('refuses an unregistered id and a mark with no reason', () => {
    const errors = checkStewardOnly({ stewardOnly: { ghost: { why: 'x' }, kb: { why: '' } }, core: [], registered });
    expect(errors.some((e) => e.includes("unregistered feature 'ghost'"))).toBe(true);
    expect(errors.some((e) => e.includes("'kb' has no why"))).toBe(true);
  });
});

describe('stewardOnlyShipped (pure)', () => {
  const stewardOnly = { 'manual-tests': { why: 'QA' } };
  it('an adopter manifest that does not exclude a non-core steward-only id ships it', () => {
    expect(stewardOnlyShipped({ name: 'kicktodo', excluded: new Set(), stewardOnly, core: [] })).toEqual(['manual-tests']);
    expect(stewardOnlyShipped({ name: 'kicktodo', excluded: new Set(['manual-tests']), stewardOnly, core: [] })).toEqual([]);
  });
  it('upstream\'s own default (the steward\'s full build) may ship it; a core id is the tier gate\'s backlog, not this check\'s', () => {
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(), stewardOnly, core: [] })).toEqual([]);
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(), stewardOnly, core: [], fork: false })).toEqual([]);
    expect(stewardOnlyShipped({ name: 'kicktodo', excluded: new Set(), stewardOnly, core: ['manual-tests'] })).toEqual([]);
  });
});

describe('a fork\'s default is not exempt', () => {
  const stewardOnly = { 'manual-tests': { why: 'QA' } };
  it('a fork\'s default ships a non-core steward-only id, so it fails; excluding it passes', () => {
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(), stewardOnly, core: [], fork: true })).toEqual(['manual-tests']);
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(['manual-tests']), stewardOnly, core: [], fork: true })).toEqual([]);
  });

  it('the fork signal is the shared helper: openwop-app reads as upstream, an adopter path makes a fork', () => {
    expect(forkSignal(REPO)).toEqual([]);
    const root = mkdtempSync(join(tmpdir(), 'owp-g4-fork-'));
    try {
      mkdirSync(join(root, 'frontend/react/src/adopter'), { recursive: true });
      expect(forkSignal(root)).toEqual(['frontend/react/src/adopter']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the inCore ledger', () => {
  it('the committed ledger is empty at its ceiling of 0 (manual-tests left core, ADR 1241 P5 Wave 1)', () => {
    expect(loadStewardInCoreLedger()).toEqual({ ids: [], errors: [] });
  });

  it('a ledger whose size is off its ceiling, or whose record has no reason, fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owp-g4-ledger-'));
    try {
      const p = join(dir, 'l.json');
      writeFileSync(p, JSON.stringify({ ceilingHistory: [{ date: '2026-12-11', count: 1, why: '' }], ids: ['manual-tests', 'kb'] }));
      const r = loadStewardInCoreLedger(p);
      expect(r.errors.some((e) => e.includes('needs a date, an integer count and a why'))).toBe(true);
      expect(r.errors.some((e) => e.includes('lists 2 id(s) but its last ceiling record says 1'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is truly shrink-only: an appended record that raises the ceiling (with a new inCore id to match) fails; a lowering passes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owp-g4-ledger-'));
    try {
      const raised = join(dir, 'raised.json');
      writeFileSync(raised, JSON.stringify({
        ceilingHistory: [{ date: '2026-12-11', count: 1, why: 'first' }, { date: '2026-12-12', count: 2, why: 'sneak kb in' }],
        ids: ['manual-tests', 'kb'],
      }));
      const r = loadStewardInCoreLedger(raised);
      expect(r.errors.some((e) => e.includes('record 1 raises the ceiling from 1 to 2'))).toBe(true);
      // The size matches the last record, so only the no-raise rule catches it.
      expect(r.errors.some((e) => e.includes('lists 2 id(s)'))).toBe(false);
      const lowered = join(dir, 'lowered.json');
      writeFileSync(lowered, JSON.stringify({
        ceilingHistory: [{ date: '2026-12-11', count: 1, why: 'first' }, { date: '2026-12-12', count: 0, why: 'manual-tests left core' }],
        ids: [],
      }));
      expect(loadStewardInCoreLedger(lowered).errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the committed catalog', () => {
  it('marks manual-tests steward-only, out of core with no inCore reason, in no bundle, and is valid (ADR 1241 P5 Wave 1)', () => {
    const c = real();
    expect(c.stewardOnly?.['manual-tests']?.why).toBeTruthy();
    expect(c.stewardOnly?.['manual-tests']?.inCore).toBeUndefined();
    expect(c.core).not.toContain('manual-tests');
    expect(Object.values(c.bundles).some((b) => b.features.includes('manual-tests'))).toBe(false);
    expect(checkBundleCatalog().filter((e) => /steward/i.test(e))).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('putting manual-tests back in core reds the real catalog (the tier gate runs inside checkBundleCatalog)', () => {
    const c = real();
    const errors = checkBundleCatalog({ ...c, core: [...c.core, 'manual-tests'] });
    expect(errors.some((e) => e.includes("steward-only 'manual-tests' is in core"))).toBe(true);
  });

  it('every committed manifest still generates, and none but default ships manual-tests', () => {
    for (const name of ['default', 'no-sales', 'slim-proof']) expect(() => generate(name, { write: false })).not.toThrow();
    expect(generate('no-sales', { write: false }).excludedBackend).toContain('manual-tests');
    expect(generate('slim-proof', { write: false }).excludedBackend).toContain('manual-tests');
  });
});

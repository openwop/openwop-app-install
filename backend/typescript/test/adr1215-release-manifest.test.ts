/**
 * ADR 1215 D3 (P1) — every data conversion this host can register is listed in
 * the release manifest, and every listed id is one this host registers.
 *
 * WHY. ADR 1165, 1168 and 1190 each said their conversion ids "must be listed
 * under `backfills` in the release that ships them". None was: the manifest had
 * no `backfills` on any entry, and nothing checked. `upgrade-plan` reads that
 * list to tell an operator what runs in the background and what to wait for at
 * a required stop, and ADR 1216's contract releases name ids from it.
 *
 * HOW. The conversions are registered through the SAME functions the boot calls
 * (`index.ts`, in the order it calls them), on SQLite and on the Postgres
 * adapter (pg-mem), with `OPENWOP_MEDIA_BYTES=blob` so the conditional ones
 * register too. The union, minus the per-rotation `byok-local-key-rewrap-to-<id>`
 * (its id is the operator's), must equal the ids in `backfills` of every
 * released entry up to `/VERSION` plus `releases.next.json` (the unreleased
 * release's fields; D3). Two source pins keep the boot list honest: `index.ts`
 * must call exactly the registrars this test calls, and `registerBackfill(` may
 * only be called from the files they live in, so a conversion registered
 * anywhere else reddens here instead of shipping unlisted.
 *
 * ADR 1215 D4 — every `finishOn:` in `src/` (the stop a removal-gate refusal
 * names) must be a string literal equal to `finishOnFor(...)` for each id of its
 * call, for the release `src/` ships in; `SECRET_ENVELOPE_FINISH_ON` (passed
 * positionally to `LegacySecretsNotRetiredError`) is pinned the same way.
 *
 * Sabotage (ADR 1215 P1/P2): delete `kv-namespace-stamp` from
 * `releases.next.json` → the parity case is red naming it; add an unregistered
 * id → red the other way; go back to "any requiredStop release passes" → the
 * rule case is red on a stop older than the conversion; set `SECRET_ENVELOPE_FINISH_ON = '0.14.0'` → the pin is red.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  return { pgMemAdapters: newDb().adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import type { Storage } from '../src/storage/storage.js';
import { openStorage } from '../src/storage/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { __resetBackfillsForTests, listRegisteredBackfills } from '../src/host/backfill/backfillRunner.js';
import { registerTenantKeyBackfills } from '../src/host/backfill/tenantKeyBackfills.js';
import { registerMediaBytesBackfill, registerMediaLegacyRowsBackfill } from '../src/host/backfill/mediaBytesBackfill.js';
import { registerKvNamespaceBackfill } from '../src/host/backfill/kvNamespaceBackfill.js';
import { registerKvJsonCopyBackfill } from '../src/host/backfill/kvJsonCopyBackfill.js';
import { registerKvJsonVerifyBackfill } from '../src/host/backfill/kvJsonVerifyBackfill.js';
import { registerKvExpiryBackfill } from '../src/host/backfill/kvExpiryBackfill.js';
import { registerRunCostHistoryBackfill } from '../src/host/backfill/runCostHistoryBackfill.js';
import { registerSecretEnvelopeBackfill, SECRET_ENVELOPE_FINISH_ON, SECRET_ENVELOPE_JOB_ID } from '../src/byok/secretEnvelopeMigration.js';
import { registerLocalKeyRewrapBackfill, LOCAL_KEY_REWRAP_JOB_PREFIX } from '../src/byok/localKeyRewrap.js';
import { configureSecretResolver } from '../src/byok/secretResolver.js';
import {
  compareVersions,
  finishOnFor,
  previewNextRelease,
  readManifest,
  readNextFragment,
  validateNextFragment,
  upgradingNotesProblems,
  UPGRADING_NOTES_FROM,
  type ReleaseEntry,
  type ReleaseManifest,
} from '../../../scripts/upgrade-plan.mjs';

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(BACKEND, '..', '..');
const SRC = join(BACKEND, 'src');

/** The boot's registrars, by the name `index.ts` calls them. */
const REGISTRARS: Record<string, (storage: Storage) => unknown> = {
  registerLocalKeyRewrapBackfill: () => registerLocalKeyRewrapBackfill(),
  registerSecretEnvelopeBackfill: () => registerSecretEnvelopeBackfill({}),
  registerTenantKeyBackfills: () => registerTenantKeyBackfills(),
  registerMediaBytesBackfill: () => registerMediaBytesBackfill(),
  registerMediaLegacyRowsBackfill: () => registerMediaLegacyRowsBackfill(),
  registerKvNamespaceBackfill: (s) => registerKvNamespaceBackfill(s),
  registerKvJsonCopyBackfill: (s) => registerKvJsonCopyBackfill(s),
  registerKvJsonVerifyBackfill: (s) => registerKvJsonVerifyBackfill(s),
  registerKvExpiryBackfill: (s) => registerKvExpiryBackfill(s),
  registerRunCostHistoryBackfill: () => registerRunCostHistoryBackfill(),
};
/** The only files allowed to call `registerBackfill(` (besides its definition). */
const REGISTERING_FILES = [
  'byok/localKeyRewrap.ts',
  'byok/secretEnvelopeMigration.ts',
  'host/backfill/kvExpiryBackfill.ts',
  'host/backfill/kvJsonCopyBackfill.ts',
  'host/backfill/kvJsonVerifyBackfill.ts',
  'host/backfill/kvNamespaceBackfill.ts',
  'host/backfill/mediaBytesBackfill.ts',
  'host/backfill/runCostHistoryBackfill.ts',
  'host/backfill/tenantKeyBackfills.ts',
];
/** Jobs on the same runner that no release ships and no upgrade waits for, so the
 *  manifest does not list them: each applies only after an operator starts it.
 *  - `host/orphanCleanup.ts` (ADR 1222 P7b): only while a confirmed cleanup waits. */
const OPERATOR_STARTED_FILES = ['host/orphanCleanup.ts'];
const isRotationId = (id: string): boolean => id.startsWith(LOCAL_KEY_REWRAP_JOB_PREFIX);

function srcFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? srcFiles(p) : /\.ts$/.test(n) ? [p] : [];
  });
}

async function registeredIds(storage: Storage): Promise<string[]> {
  __resetBackfillsForTests();
  for (const register of Object.values(REGISTRARS)) register(storage);
  const ids = listRegisteredBackfills().map((j) => j.id).filter((id) => !isRotationId(id));
  __resetBackfillsForTests();
  return ids;
}

/** Ids listed by every release up to `version`, plus the unreleased fragment. */
function listedIds(manifest: ReleaseManifest, version: string, fragmentBackfills: readonly string[]): string[] {
  const released = manifest.releases
    .filter((r) => compareVersions(r.version, version) <= 0)
    .flatMap((r) => r.backfills ?? []);
  return [...new Set([...released, ...fragmentBackfills])];
}

/** The parity rule. Returns the problems, empty when the two sets agree.
 *  ADR 1235 E2 — a listed id nothing registers passes only when it is retired
 *  (`retiredBackfills`, validated by `retiredBackfillProblems`); a retired id
 *  that is still registered is red too, since its code was meant to go. */
function parityProblems(registered: readonly string[], listed: readonly string[], retired: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const id of registered) {
    if (retired.includes(id)) out.push(`retired but still registered: ${id} (delete its code, or remove it from retiredBackfills)`);
    else if (!listed.includes(id)) out.push(`registered but not listed: ${id} (add it to backfills in releases.next.json)`);
  }
  for (const id of listed) {
    if (isRotationId(id)) out.push(`listed but per-rotation: ${id} (never list a byok-local-key-rewrap-to-<id> job)`);
    else if (!registered.includes(id) && !retired.includes(id)) out.push(`listed but not registered by this host: ${id}`);
  }
  return out;
}

/**
 * The finishOn rule over source text (ADR 1215 D4). Returns the problems.
 * Every `finishOn:` value must be a string literal (a name or an expression
 * cannot be checked here, so it is refused), it must sit in a call whose ids
 * are a literal array (`assertBackfillsDone(storage, ['id'], { finishOn: '…' })`),
 * and for each id it must EQUAL `finishOnFor(releases, requiredBy, id)`: the
 * newest required stop at or after the release that starts the id, below the
 * release this source ships in (`requiredBy`). "Some required stop" is not
 * enough: a stop older than the conversion would send an operator to a release
 * that never ran it.
 */
function finishOnProblems(sources: ReadonlyArray<{ file: string; text: string }>, manifest: ReleaseManifest, requiredBy: string): string[] {
  const rels = [...manifest.releases].sort((a, b) => compareVersions(a.version, b.version));
  const out: string[] = [];
  for (const { file, text } of sources) {
    const inCall = new Map<number, string[]>();
    // Keyed by where the `finishOn` it reaches begins (the lookahead stops there).
    for (const m of text.matchAll(/\[([^[\]]*)\]\s*,\s*\{[^{}]*?(?=\bfinishOn\s*:)/g)) {
      inCall.set(m.index + m[0].length, m[1]!.split(',').map((x) => x.trim()).filter(Boolean));
    }
    for (const m of text.matchAll(/\bfinishOn\s*:\s*([^,}\n]+)/g)) {
      const raw = m[1]!.trim();
      const lit = /^(['"`])([^'"`$]+)\1$/.exec(raw);
      if (!lit) { out.push(`${file}: finishOn ${raw} is not a string literal`); continue; }
      const v = lit[2]!;
      const ids = inCall.get(m.index);
      if (!ids) { out.push(`${file}: finishOn '${v}' is not in a call with a literal id array`); continue; }
      for (const idRaw of ids) {
        const id = /^(['"`])([^'"`$]+)\1$/.exec(idRaw)?.[2];
        if (!id) { out.push(`${file}: finishOn '${v}': id ${idRaw} is not a string literal`); continue; }
        const want = finishOnFor(rels, requiredBy, id);
        if (want === null) out.push(`${file}: finishOn '${v}' for ${id}: releases.json has no required stop at or after the release that starts ${id}, below ${requiredBy}`);
        else if (v !== want) out.push(`${file}: finishOn '${v}' for ${id} should be '${want}' (finishOnFor)`);
      }
    }
  }
  return out;
}

const manifest = readManifest();
const fragment = readNextFragment();
const VERSION = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim();
/** The release `src/` ships in: the one the fragment becomes. */
const NEXT = previewNextRelease(manifest, fragment).latest;

let dir: string;
let sqlite: Storage;
let postgres: Storage;
const savedMediaBytes = process.env.OPENWOP_MEDIA_BYTES;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'adr1215-manifest-'));
  sqlite = await openStorage(`sqlite://${join(dir, 'store.db')}`);
  // The boot configures the resolver before the BYOK registrars (index.ts).
  configureSecretResolver({ storage: sqlite, dataDir: dir });
  postgres = await openPostgresStorage('postgres://test/test');
  process.env.OPENWOP_MEDIA_BYTES = 'blob';
});

afterAll(async () => {
  if (savedMediaBytes === undefined) delete process.env.OPENWOP_MEDIA_BYTES;
  else process.env.OPENWOP_MEDIA_BYTES = savedMediaBytes;
  await sqlite?.close().catch(() => {});
  await postgres?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

describe('ADR 1215 D3 — registered conversions and the release manifest agree', () => {
  it('releases.next.json is valid and written after the newest release', () => {
    expect(validateNextFragment(manifest, fragment)).toEqual([]);
  });

  it('every conversion the boot registers (SQLite + Postgres) is listed, and every listed id is registered', async () => {
    const onSqlite = await registeredIds(sqlite);
    const onPostgres = await registeredIds(postgres);
    // ADR 1235 E1 — every conversion registers on every host; the ones that do
    // not apply (kv-json-copy off Postgres) are `not-applicable`, not missing.
    // So the two hosts register the same set, and the parity is host-independent.
    expect(onPostgres).toContain('kv-json-copy');
    expect(onSqlite).toContain('kv-json-copy');
    expect(onSqlite).toContain('media-bytes-to-object-storage');
    expect([...onSqlite].sort()).toEqual([...onPostgres].sort());
    const registered = [...new Set([...onSqlite, ...onPostgres])].sort();
    expect(registered.length).toBeGreaterThanOrEqual(8);
    expect(parityProblems(registered, listedIds(manifest, VERSION, fragment.backfills ?? []), (manifest.retiredBackfills ?? []).map((r) => r.id))).toEqual([]);
  });

  it('the rule is red either way: an unlisted registered id, or a listed id nothing registers', async () => {
    const registered = [...new Set([...(await registeredIds(sqlite)), ...(await registeredIds(postgres))])];
    const listed = listedIds(manifest, VERSION, fragment.backfills ?? []);
    expect(parityProblems(registered, listed.filter((id) => id !== 'kv-namespace-stamp')))
      .toEqual(['registered but not listed: kv-namespace-stamp (add it to backfills in releases.next.json)']);
    expect(parityProblems(registered, [...listed, 'no-such-conversion'])).toEqual(['listed but not registered by this host: no-such-conversion']);
    // ADR 1235 E2 — a retired id may be listed and unregistered; a retired id still registered is red.
    expect(parityProblems(registered, [...listed, 'no-such-conversion'], ['no-such-conversion'])).toEqual([]);
    expect(parityProblems(registered, listed, ['kv-namespace-stamp'])).toEqual([expect.stringMatching(/retired but still registered: kv-namespace-stamp/)]);
    expect(parityProblems(registered, [...listed, `${LOCAL_KEY_REWRAP_JOB_PREFIX}k2`])).toEqual([expect.stringMatching(/per-rotation/)]);
  });

  it('index.ts calls exactly these registrars, and only their files call registerBackfill(', () => {
    const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
    const called = [...new Set([...index.matchAll(/^\s*(register\w*Backfills?)\(/gm)].map((m) => m[1]!))].sort();
    expect(called).toEqual(Object.keys(REGISTRARS).sort());
    const callers = srcFiles(SRC)
      .filter((f) => !f.endsWith(join('host', 'backfill', 'backfillRunner.ts')))
      .filter((f) => /\bregisterBackfill\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f).split('\\').join('/'))
      .sort();
    expect(callers).toEqual([...REGISTERING_FILES, ...OPERATOR_STARTED_FILES].sort());
  });
});

describe('ADR 1215 D4 — a removal gate names the required stop its conversion finishes on', () => {
  it('every finishOn in src/ is a literal equal to finishOnFor for the release it ships in', () => {
    const sources = srcFiles(SRC).map((f) => ({ file: relative(SRC, f), text: readFileSync(f, 'utf8') }));
    expect(finishOnProblems(sources, manifest, NEXT)).toEqual([]);
  });

  it('SECRET_ENVELOPE_FINISH_ON (the literal LegacySecretsNotRetiredError names) equals finishOnFor (MAN-W4-3)', () => {
    const rels = [...manifest.releases].sort((a, b) => compareVersions(a.version, b.version));
    expect(SECRET_ENVELOPE_FINISH_ON).toBe(finishOnFor(rels, NEXT, SECRET_ENVELOPE_JOB_ID));
  });

  it('the phase-2 gate hands SECRET_ENVELOPE_FINISH_ON to its refusal (MAN-W4-3, review lane #6651)', () => {
    // While the constant is null, passing it and passing undefined behave the
    // same, so no behaviour test can see the pass-through drop. Pin the source:
    // the refusal assertLegacySecretsRetired throws must name the constant.
    const text = readFileSync(join(SRC, 'byok', 'secretEnvelopeMigration.ts'), 'utf8');
    const gate = text.slice(text.indexOf('export async function assertLegacySecretsRetired('));
    const body = gate.slice(0, gate.indexOf('\n}\n') + 2);
    expect(body).toMatch(/throw new LegacySecretsNotRetiredError\(\{ \.\.\.counts, done \}, SECRET_ENVELOPE_FINISH_ON \?\? undefined\)/);
  });

  it('the rule wants THE stop, not some stop, and refuses what it cannot read', () => {
    const rel = (version: string, extra: Partial<ReleaseEntry> = {}): ReleaseEntry => ({
      version, date: '2026-01-01', requiredStop: false, requiredStopReason: null, rollingSafe: true, rollingUnsafeReason: null,
      schemaVersion: { sqlite: 1, postgres: 1 }, appMigrationVersion: 0, breakingConfig: [], notes: '', ...extra,
    });
    const stop = { requiredStop: true, requiredStopReason: 'upgrade stop' };
    // 1.0.0 is a stop BEFORE the conversion starts (1.1.0); 1.2.0 is the stop it finishes on.
    const m: ReleaseManifest = {
      latest: '1.3.0',
      releases: [rel('1.3.0'), rel('1.2.0', stop), rel('1.1.0', { backfills: ['a'] }), rel('1.0.0', stop)],
    };
    const src = (finishOn: string, ids = "['a']") => [{ file: 'x.ts', text: `await assertBackfillsDone(storage, ${ids}, { finishOn: ${finishOn} });` }];
    expect(finishOnProblems(src("'1.2.0'"), m, '1.4.0')).toEqual([]);
    // A required stop, but one older than the conversion: the old rule passed it.
    expect(finishOnProblems(src("'1.0.0'"), m, '1.4.0')).toEqual(["x.ts: finishOn '1.0.0' for a should be '1.2.0' (finishOnFor)"]);
    expect(finishOnProblems(src("'1.3.0'"), m, '1.4.0')).toEqual(["x.ts: finishOn '1.3.0' for a should be '1.2.0' (finishOnFor)"]);
    expect(finishOnProblems(src("'1.2.0'", "['b']"), m, '1.4.0'))
      .toEqual(["x.ts: finishOn '1.2.0' for b: releases.json has no required stop at or after the release that starts b, below 1.4.0"]);
    expect(finishOnProblems(src('STOP'), m, '1.4.0')).toEqual(['x.ts: finishOn STOP is not a string literal']);
    expect(finishOnProblems(src("'1.2.0'", 'IDS'), m, '1.4.0')).toEqual(["x.ts: finishOn '1.2.0' is not in a call with a literal id array"]);
  });
});

describe('ADR 1217 D6 (P8) — the latest release carries its "Upgrading from" notes', () => {
  const entry = (over: Record<string, unknown>) => ({
    version: '0.27.0', date: '2027-01-05', requiredStop: false, requiredStopReason: null, rollingSafe: true, rollingUnsafeReason: null,
    schemaVersion: { sqlite: 70, postgres: 68 }, appMigrationVersion: 30, breakingConfig: [], notes: 'CHANGELOG.md#0270', ...over,
  });
  const manifest = (over: Record<string, unknown>) => ({ latest: '0.27.0', releases: [entry(over)] });
  const ACTION = 'Set OPENWOP_X=1 before the first boot, then restart once the conversion is done.';
  const notes = (block: string) => `## [Unreleased]\n\n## [0.27.0] — 2027-01-05\n\nIntro.\n\n${block}\n## [0.26.1] — 2026-12-20\n`;

  it('the real repo passes, and the floor exempts notes already published', () => {
    const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    const real = JSON.parse(readFileSync(join(ROOT, 'releases.json'), 'utf8'));
    expect(upgradingNotesProblems(real, changelog)).toEqual([]);
    expect(compareVersions(UPGRADING_NOTES_FROM, '0.26.1')).toBeGreaterThan(0);
  });

  it('a release that needs nothing needs no block', () => {
    expect(upgradingNotesProblems(manifest({}), notes(''))).toEqual([]);
  });

  it('a conversion or an action with no block fails; a block missing one id or one sentence fails', () => {
    const m = manifest({ backfills: ['kv-json-copy'], operatorActions: [ACTION] });
    expect(upgradingNotesProblems(m, notes(''))).toEqual([expect.stringContaining('no "#### Upgrading from" block')]);
    expect(upgradingNotesProblems(m, notes('#### Upgrading from 0.26.1\n\nRun it.\n'))).toEqual([
      expect.stringContaining('conversion id "kv-json-copy"'),
      expect.stringContaining('operatorActions sentence missing verbatim'),
    ]);
  });

  it('a block holding every id and the sentence (wrapped) passes; a block in the wrong release does not count', () => {
    const m = manifest({ backfills: ['kv-json-copy'], requiresBackfills: [], operatorActions: [ACTION] });
    const wrapped = '#### Upgrading from 0.26.1\n\n- `kv-json-copy` runs after the boot.\n- Set OPENWOP_X=1 before the first\n  boot, then restart once the conversion is done.\n';
    expect(upgradingNotesProblems(m, notes(wrapped))).toEqual([]);
    const elsewhere = `## [0.27.0] — 2027-01-05\n\nIntro.\n\n## [0.26.1] — 2026-12-20\n\n${wrapped}`;
    expect(upgradingNotesProblems(m, elsewhere)).toEqual([expect.stringContaining('no "#### Upgrading from" block')]);
  });

  it('a required stop or a rolling-unsafe release needs the block even with no ids', () => {
    for (const over of [{ requiredStop: true, requiredStopReason: 'x' }, { rollingSafe: false, rollingUnsafeReason: 'y' }, { breakingConfig: ['OPENWOP_Y'] }]) {
      expect(upgradingNotesProblems(manifest(over), notes(''))).toHaveLength(1);
      expect(upgradingNotesProblems(manifest(over), notes('#### Upgrading from 0.26.1\n\nStop first.\n'))).toEqual([]);
    }
  });
});

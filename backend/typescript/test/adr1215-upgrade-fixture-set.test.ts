/**
 * ADR 1215 D5 (P4) — the committed upgrade fixtures are exactly the releases
 * `upgrade-plan.mjs --fixture-set` names, plus the one extra D5 adds
 * (`0.23.0-50t`). A release that joins the set without a fixture is red, and so
 * is a directory the set does not name.
 *
 * P4 builds the newest three; the four oldest are P6's. Until P6 lands they are
 * listed in PENDING_P6, which may only shrink: a listed version must still be in
 * the set and must still have NO directory, so building one without removing it
 * from the list is red too. (Decision recorded in ADR 1215, implementation record,
 * 2026-12-09.)
 *
 * Each directory holds the manifest and the SQLite file, its manifest names the
 * release it was built from and both dumps' hashes, the committed tree stays under
 * the 5 MB D5 allows, and the Postgres dump lives on the `upgrade-fixtures`
 * release (P6a, `scripts/upgrade-fixture/pg-dumps.mjs`). A dump fetched into the
 * directory must match its manifest.
 *
 * Sabotage witness (P4 row): remove one fixture directory and the set case reds.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fixtureSet, readManifest } from '../../../scripts/upgrade-plan.mjs';
import { DUMP, dumpMatches } from '../../../scripts/upgrade-fixture/pg-dumps.mjs';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'upgrade');
/** D5's extra fixture: the 0.23.0 build seeded with 50 tenants. */
const EXTRAS: Record<string, string> = { '0.23.0-50t': '0.23.0' };
/** In the set, built by P6. Shrink-only. */
const PENDING_P6 = ['0.1.0', '0.2.0', '0.11.0', '0.14.0'];
/** D5: over 5 MB in total, the Postgres dumps move to a release asset. */
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
/** Committed per fixture. The Postgres dump is a release asset (P6a). */
const FILES = ['manifest.json', 'sqlite.db.gz'];

interface FixtureManifest {
  fixture: string;
  version: string;
  tag: string;
  commit: string;
  built: boolean;
  reason?: string;
  schemaVersion: { sqlite: number; postgres: number };
  postgres?: { major: number };
  rowCounts?: { sqlite: Record<string, number>; postgres: Record<string, number> };
  files?: Record<string, { bytes: number; sha256: string }>;
}

const manifest = readManifest();
const setVersions = fixtureSet(manifest).map((f) => f.version);
const dirs = existsSync(DIR) ? readdirSync(DIR).filter((d) => statSync(join(DIR, d)).isDirectory()).sort() : [];
const readFixture = (d: string): FixtureManifest => JSON.parse(readFileSync(join(DIR, d, 'manifest.json'), 'utf8')) as FixtureManifest;

describe('ADR 1215 D5 — the upgrade fixtures', () => {
  it('are exactly --fixture-set plus 0.23.0-50t, less the versions P6 has not built', () => {
    const expected = [...setVersions.filter((v) => !PENDING_P6.includes(v)), ...Object.keys(EXTRAS)].sort();
    expect(dirs).toEqual(expected);
  });

  it('lists in PENDING_P6 only versions the set still names and that have no directory', () => {
    for (const v of PENDING_P6) {
      expect(setVersions, `${v} left the fixture set: remove it from PENDING_P6`).toContain(v);
      expect(dirs, `${v} has a fixture now: remove it from PENDING_P6`).not.toContain(v);
    }
  });

  it('extras are built from a published release', () => {
    for (const [name, version] of Object.entries(EXTRAS)) {
      expect(manifest.releases.map((r) => r.version)).toContain(version);
      expect(readFixture(name).version).toBe(version);
    }
  });

  it.each(dirs)('%s holds its files, and its manifest matches them', (d) => {
    // A fetched Postgres dump may sit beside them (git ignores it).
    expect(readdirSync(join(DIR, d)).filter((f) => f !== DUMP).sort()).toEqual(FILES);
    const m = readFixture(d);
    expect(m.fixture).toBe(d);
    expect(m.version).toBe(EXTRAS[d] ?? d);
    expect(m.tag).toBe(`v${m.version}`);
    expect(m.commit).toMatch(/^[0-9a-f]{40}$/);
    if (!m.built) {
      // D5's rewind form: never silent, always with its reason.
      expect(m.reason ?? '').not.toBe('');
      return;
    }
    const entry = manifest.releases.find((r) => r.version === m.version);
    expect(m.schemaVersion).toEqual(entry?.schemaVersion);
    expect(m.postgres?.major ?? 0).toBeGreaterThanOrEqual(15);
    expect(Object.keys(m.rowCounts?.sqlite ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(m.rowCounts?.postgres ?? {}).length).toBeGreaterThan(0);
    const bytes = readFileSync(join(DIR, d, 'sqlite.db.gz'));
    expect(m.files?.['sqlite.db.gz']).toEqual({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    const dump = m.files?.[DUMP];
    expect(dump?.sha256 ?? '', `${d}: the manifest must name its Postgres dump's hash`).toMatch(/^[0-9a-f]{64}$/);
    if (dump && existsSync(join(DIR, d, DUMP))) {
      expect(dumpMatches(join(DIR, d, DUMP), dump), `${d}/${DUMP} differs from its manifest`).toBe(true);
    }
  });

  it('stay under the 5 MB D5 allows in the repository', () => {
    const total = dirs.flatMap((d) => FILES.map((f) => statSync(join(DIR, d, f)).size)).reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
  });
});

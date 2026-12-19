/**
 * ADR 1185 correction 2026-12-03, architect condition (d) — the host marker
 * `app.tenant_bypass` is the host scope under enforcement, so WHERE it can be
 * set is the security boundary. It may be set:
 *
 *  - only in the storage layer's existing files (`storage/tenantTxContext.ts`,
 *    the one place transactions open with it, and `storage/postgres/index.ts`);
 *  - only TRANSACTION-LOCAL (`set_config(…, true)`), so nothing outlives its
 *    transaction on a pooled connection;
 *  - with exactly one session-level exception: the migration client in
 *    `storage/postgres/index.ts`, which is destroyed after it migrates;
 *  - and, outside `src/`, only by the listed operator scripts, each a separate
 *    process that never serves a request (`-c app.tenant_bypass=on`).
 *
 * Any other occurrence of a SETTING form in `src/` or `scripts/` (either
 * scripts directory) fails. Reading it (`current_setting`) is not setting it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripLineComments } from './helpers/storageMethodTables.js';

const BACKEND = join(__dirname, '..');
const REPO = join(BACKEND, '..', '..');

/** A setting form, with how it is scoped. */
export interface MarkerSite { file: string; form: 'set_config' | 'SET' | 'option'; local: boolean }

const SET_CONFIG = /set_config\(\s*'app\.tenant_bypass'\s*,\s*[^,]+,\s*(true|false)\s*\)/g;
const SET_STMT = /\bSET\s+(LOCAL\s+|SESSION\s+)?app\.tenant_bypass\s*(?:=|\bTO\b)/gi;
const OPTION = /-c\s*app\.tenant_bypass\s*=/g;

export function markerSites(text: string, file: string): MarkerSite[] {
  const out: MarkerSite[] = [];
  for (const m of text.matchAll(SET_CONFIG)) out.push({ file, form: 'set_config', local: m[1] === 'true' });
  for (const m of text.matchAll(SET_STMT)) out.push({ file, form: 'SET', local: /LOCAL/i.test(m[1] ?? '') });
  for (const _ of text.matchAll(OPTION)) out.push({ file, form: 'option', local: false });
  return out;
}

function walk(dir: string, root: string, out: MarkerSite[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules') continue;
    if (statSync(p).isDirectory()) { walk(p, root, out); continue; }
    if (!/\.(?:[cm]?[jt]s|mts|sh|sql)$/.test(name)) continue;
    const raw = readFileSync(p, 'utf8');
    const text = name.endsWith('.sh') ? raw.split('\n').map((l) => (/^\s*#/.test(l) ? '' : l)).join('\n') : stripLineComments(raw);
    out.push(...markerSites(text, p.slice(root.length + 1)));
  }
}

const STORAGE_FILES = new Set([join('backend', 'typescript', 'src', 'storage', 'tenantTxContext.ts'), join('backend', 'typescript', 'src', 'storage', 'postgres', 'index.ts')]);
const MIGRATION_CLIENT_FILE = join('backend', 'typescript', 'src', 'storage', 'postgres', 'index.ts');
// Each a separate operator process that never serves a request. The migration
// backup hook (ADR 1169 F6) runs pg_dump for the same reason as restore-drill.sh
// (RLS-6): under FORCE row security a dump without the marker refuses or comes
// out empty.
const OPERATOR_SCRIPTS = new Set([join('scripts', 'restore-drill.sh'), join('scripts', 'era2-vendor-type-census.mjs'), join('scripts', 'lib', 'migration-backup-local.sh')]);

/** The rule, as a pure function of the sites found (the sabotage cases feed it). */
export function markerViolations(sites: readonly MarkerSite[]): string[] {
  const bad: string[] = [];
  let sessionInStorage = 0;
  for (const s of sites) {
    if (OPERATOR_SCRIPTS.has(s.file) && s.form === 'option') continue;
    if (!STORAGE_FILES.has(s.file)) { bad.push(`${s.file}: sets app.tenant_bypass (${s.form}) outside the storage layer`); continue; }
    if (s.local) continue;
    if (s.file === MIGRATION_CLIENT_FILE && s.form === 'set_config') { sessionInStorage += 1; continue; }
    bad.push(`${s.file}: sets app.tenant_bypass for the SESSION (${s.form})`);
  }
  if (sessionInStorage > 1) bad.push(`${MIGRATION_CLIENT_FILE}: ${sessionInStorage} session-level set_config sites; only the migration client may have one`);
  return bad;
}

describe('ADR 1185 condition (d) — where the host marker may be set', () => {
  const sites: MarkerSite[] = [];
  walk(join(BACKEND, 'src'), REPO, sites);
  walk(join(REPO, 'scripts'), REPO, sites);
  walk(join(BACKEND, 'scripts'), REPO, sites);

  it('finds the sites it is meant to police (a scan that found nothing would pass anything)', () => {
    const files = new Set(sites.map((s) => s.file));
    expect(files.has(join('backend', 'typescript', 'src', 'storage', 'tenantTxContext.ts'))).toBe(true);
    expect(sites.filter((s) => s.file === MIGRATION_CLIENT_FILE && !s.local)).toHaveLength(1);
    expect(files.has(join('scripts', 'restore-drill.sh'))).toBe(true);
  });

  it('only the storage layer sets it, only transaction-local, except the migration client and the operator scripts', () => {
    expect(markerViolations(sites)).toEqual([]);
  });

  it('refuses each form the rule exists for (sabotage cases)', () => {
    const route = join('backend', 'typescript', 'src', 'routes', 'x.ts');
    expect(markerViolations(markerSites(`await c.query("SELECT set_config('app.tenant_bypass', 'on', true)")`, route))).toHaveLength(1);
    expect(markerViolations(markerSites(`await c.query("SET LOCAL app.tenant_bypass = 'on'")`, route))).toHaveLength(1);
    expect(markerViolations(markerSites(`new Client({ options: '-c app.tenant_bypass=on' })`, join('scripts', 'new-tool.mjs')))).toHaveLength(1);
    const tx = join('backend', 'typescript', 'src', 'storage', 'tenantTxContext.ts');
    expect(markerViolations(markerSites(`set_config('app.tenant_bypass', 'on', false)`, tx))).toHaveLength(1);
    expect(markerViolations(markerSites(`SET app.tenant_bypass TO on`, tx))).toHaveLength(1);
    expect(markerViolations(markerSites(`set_config('app.tenant_bypass', 'on', false); set_config('app.tenant_bypass', 'on', false)`, MIGRATION_CLIENT_FILE))).toHaveLength(1);
    expect(markerViolations(markerSites(`current_setting('app.tenant_bypass', true) = 'on'`, route))).toEqual([]);
  });
});

/**
 * ADR 1237 — the Proofline kit entry point: emit (optional) + check. No app boot
 * unless asked to emit.
 *
 *   node node_modules/tsx/dist/cli.mjs src/proofline/kit/cli.ts [--emit] [--manifest <file>]
 *     [--catalog <docs/data-catalog.json>] [--config <proofline-kit.json>] [--adopter] [--json]
 *
 * `npm run proofline:kit` runs it with --emit and this repo's defaults.
 *
 *  --emit       boot the app once (src/proofline/emit.ts, in a child process) and
 *               write the manifest to --manifest (default: a temp file) first.
 *  --adopter    ADR 1217 D4 adopter mode: your own stores may be undeclared and
 *               absent from the upstream catalog; upstream-only ratchets are skipped
 *               and reported as skipped. Default when docs/steward/ is absent (the
 *               white-label bundle strips it).
 *
 * Prints one line per rule and a timing line; exits 1 when a rule is red or the
 * manifest is malformed, 2 on a usage error.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ManifestCatalog } from '../manifest.js';
import { runKit, type KitOptions } from './rules.js';

const BACKEND = resolve(import.meta.dirname, '..', '..', '..');
const REPO = resolve(BACKEND, '..', '..');
const argv = process.argv.slice(2);
const flag = (n: string): boolean => argv.includes(n);
const arg = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

function main(): number {
  const t0 = performance.now();
  const manifestPath = arg('--manifest') ?? join(mkdtempSync(join(tmpdir(), 'proofline-')), 'manifest.json');
  let emitMs = 0;
  if (flag('--emit')) {
    const r = spawnSync(process.execPath, [join(BACKEND, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(BACKEND, 'src', 'proofline', 'emit.ts'), '--out', manifestPath], {
      cwd: BACKEND, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8',
    });
    process.stderr.write(r.stderr.split('\n').filter((l) => l.startsWith('proofline-manifest')).map((l) => `${l}\n`).join(''));
    if (r.status !== 0) { process.stderr.write(`proofline-kit: the manifest emit failed (exit ${r.status}):\n${r.stderr.slice(-4000)}\n`); return 1; }
    emitMs = performance.now() - t0;
  } else if (!arg('--manifest')) { process.stderr.write('proofline-kit: give --manifest <file> or --emit\n'); return 2; }

  const adopter = flag('--adopter') || !existsSync(join(REPO, 'docs', 'steward'));
  const catalogPath = arg('--catalog') ?? join(REPO, 'docs', 'data-catalog.json');
  const configPath = arg('--config') ?? join(BACKEND, 'proofline-kit.json');
  const opts: KitOptions = { operatorOwn: adopter ? 'allow' : 'refuse' };
  if (existsSync(catalogPath)) opts.committed = JSON.parse(readFileSync(catalogPath, 'utf8')) as ManifestCatalog;
  if (!adopter) {
    if (!existsSync(configPath)) { process.stderr.write(`proofline-kit: upstream mode needs ${configPath}\n`); return 2; }
    const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as { schemalessCeiling?: number; schemaRequired?: string[] };
    opts.schemalessCeiling = cfg.schemalessCeiling;
    opts.schemaRequired = cfg.schemaRequired;
  }
  const t1 = performance.now();
  const results = runKit(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown, opts);
  const checkMs = performance.now() - t1;
  for (const r of results) {
    if (flag('--json')) { process.stdout.write(`${JSON.stringify({ ...r, violations: r.violations.slice(0, 50), violationCount: r.violations.length })}\n`); continue; }
    const state = r.skipped ? `SKIPPED (${r.skipped})` : r.ok ? 'ok' : `RED (${r.violations.length})`;
    process.stdout.write(`  ${r.skipped ? '·' : r.ok ? '✓' : '✗'} ${r.rule.padEnd(28)} ${state}  [${r.checked} checked]\n`);
    for (const v of r.violations.slice(0, 20)) process.stdout.write(`      - ${v}\n`);
    if (r.violations.length > 20) process.stdout.write(`      … ${r.violations.length - 20} more\n`);
  }
  process.stderr.write(`proofline-kit mode=${adopter ? 'adopter' : 'upstream'} emit_ms=${Math.round(emitMs)} check_ms=${checkMs.toFixed(1)} manifest=${manifestPath}\n`);
  return results.every((r) => r.ok) ? 0 : 1;
}

try { process.exit(main()); } catch (err) {
  process.stderr.write(`proofline-kit FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

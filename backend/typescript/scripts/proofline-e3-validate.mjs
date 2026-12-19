#!/usr/bin/env node
/**
 * ADR 1237 E3 — replay the conformance kit over past commits and compare its
 * verdicts with the original whole-app tests at each commit.
 *
 *   node scripts/proofline-e3-validate.mjs --scratch <worktree> --kit <backend dir with src/proofline> \
 *     --out <results.jsonl> <sha>...
 *
 * For each sha, in the SCRATCH worktree (never the shared checkout): check it
 * out, `npm ci` if the backend lockfile moved, overlay src/proofline from the
 * kit tree (and append the read-only `listSubjectExporters` accessor when the
 * commit predates it), emit the manifest, run the kit, then run the three
 * original test files with the JSON reporter and read the verdict of the exact
 * cases each rule replaces. Writes one JSON line per commit. Leaves the
 * scratch tree clean. `--patch <file>` applies a sabotage diff after checkout,
 * to check that both sides go red together.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const scratch = opt('--scratch');
const kit = opt('--kit');
const out = opt('--out');
const patch = opt('--patch');
const shas = args;
if (!scratch || !kit || !out || shas.length === 0) { console.error('usage: --scratch <wt> --kit <backend> --out <file> <sha>...'); process.exit(2); }

const BE = join(scratch, 'backend', 'typescript');
const git = (...a) => execFileSync('git', ['-C', scratch, ...a], { encoding: 'utf8' }).trim();
const node = (cwd, argv, extraEnv = {}) => {
  const t = performance.now();
  const r = spawnSync(process.execPath, argv, { cwd, encoding: 'utf8', env: { ...process.env, ...extraEnv }, maxBuffer: 1 << 28 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Math.round(performance.now() - t) };
};

const ACCESSOR = `
/** ADR 1237 E3 (validation overlay) — read-only copy of the exporter registry. */
export function listSubjectExporters(): { exporters: Array<{ id: string; mirrors: string[] }>; exemptions: Array<{ eraser: string; reason: string }> } {
  return {
    exporters: exporters.map((e) => ({ id: e.fn.name, mirrors: [...e.mirrors] })),
    exemptions: [...exemptions].map(([eraser, reason]) => ({ eraser, reason })),
  };
}
`;

/** The original cases each rule replaces: title regexps, searched in every file
 *  run (a case can move between files: the data-catalog ratchet cases moved from
 *  adr1169-data-catalog to test/steward/adr1182 in #6655). `?` marks a case that
 *  may not exist yet at an older commit. */
const ORIGINAL = {
  'stores-declared': [/^1\. the committed catalog/, /^2\. it is a real population/, [/^1b\. every upstream namespace/, '?']],
  'erasers-have-exporters': [/^7\. the boot registry/],
  'org-delete-covers-org-keyed': [/^M5: /],
};
const FILES = ['test/steward/adr1182-data-catalog-ratchet.test.ts', 'test/adr1169-data-catalog.test.ts', 'test/adr1170-subject-export.test.ts', 'test/adr1191-teardown-catalog-walk.test.ts'];

let lastLock = null;
for (const sha of shas) {
  const row = { sha, ok: true };
  try {
    git('checkout', '-q', '--detach', sha);
    if (patch) { git('apply', patch); row.patch = patch; }
    const lock = readFileSync(join(BE, 'package-lock.json'), 'utf8');
    if (lastLock !== null && lock !== lastLock) {
      const r = spawnSync('npx', ['-y', 'npm@10.9.8', 'ci'], { cwd: BE, encoding: 'utf8' });
      row.npmCi = r.status;
    }
    lastLock = lock;
    node(BE, ['scripts/gen-adopter-features.mjs']);
    cpSync(join(kit, 'src', 'proofline'), join(BE, 'src', 'proofline'), { recursive: true });
    const se = join(BE, 'src', 'host', 'subjectExport.ts');
    row.accessorOverlay = !readFileSync(se, 'utf8').includes('export function listSubjectExporters');
    if (row.accessorOverlay) appendFileSync(se, ACCESSOR);

    const dir = mkdtempSync(join(tmpdir(), 'proofline-e3-'));
    const manifest = join(dir, 'manifest.json');
    const tsx = join(BE, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const emit = node(BE, [tsx, 'src/proofline/emit.ts', '--out', manifest], { OPENWOP_PACK_DIR: '' });
    row.emit = { status: emit.status, wallMs: emit.ms, line: emit.stderr.split('\n').find((l) => l.startsWith('proofline-manifest')) ?? emit.stderr.slice(-400) };
    if (existsSync(manifest)) row.emit.sha256 = createHash('sha256').update(readFileSync(manifest)).digest('hex').slice(0, 16);
    const kitRun = node(BE, [tsx, 'src/proofline/kit/cli.ts', '--manifest', manifest, '--catalog', join(scratch, 'docs', 'data-catalog.json'), '--config', join(kit, 'proofline-kit.json')]);
    row.kit = { status: kitRun.status, wallMs: kitRun.ms, line: kitRun.stderr.trim().split('\n').pop() };
    row.kitRules = Object.fromEntries(kitRun.stdout.trim().split('\n').filter(Boolean).map((l) => { const j = JSON.parse(l); return [j.rule, { ok: j.ok, violations: j.violations }]; }));

    const report = join(dir, 'vitest.json');
    const v = node(BE, ['node_modules/vitest/vitest.mjs', 'run', ...FILES.filter((f) => existsSync(join(BE, f))), '--reporter=json', `--outputFile=${report}`]);
    row.original = { status: v.status, wallMs: v.ms, files: {} };
    const rep = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : { testResults: [] };
    for (const t of rep.testResults) row.original.files[t.name.slice(t.name.indexOf('test/'))] = { status: t.status, ms: Math.round(t.endTime - t.startTime) };
    row.agree = {};
    const assertions = rep.testResults.flatMap((t) => t.assertionResults);
    row.original.filesRun = FILES.filter((f) => existsSync(join(BE, f)));
    for (const [rule, specs] of Object.entries(ORIGINAL)) {
      const statuses = [];
      for (const spec of specs) {
        const [re, optional] = Array.isArray(spec) ? spec : [spec, ''];
        const hit = assertions.filter((x) => re.test(x.title));
        if (hit.length === 0) { if (!optional) statuses.push('missing'); continue; }
        statuses.push(...hit.map((x) => x.status));
      }
      const origOk = statuses.every((s) => s === 'passed');
      const kitOk = row.kitRules[rule]?.ok ?? null;
      row.agree[rule] = { original: statuses, originalOk: origOk, kitOk, agree: origOk === kitOk };
      if (origOk !== kitOk) row.ok = false;
    }
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    row.ok = false;
    row.error = err instanceof Error ? err.message : String(err);
  } finally {
    rmSync(join(BE, 'src', 'proofline'), { recursive: true, force: true });
    try { git('checkout', '-q', '--', '.'); } catch { /* ignore */ }
  }
  appendFileSync(out, `${JSON.stringify(row)}\n`);
  console.log(`${sha} ok=${row.ok} emit=${row.emit?.wallMs}ms kit=${row.kit?.wallMs}ms original=${row.original?.wallMs}ms ${JSON.stringify(Object.fromEntries(Object.entries(row.agree ?? {}).map(([k, a]) => [k, `${a.originalOk}/${a.kitOk}`])))}`);
}

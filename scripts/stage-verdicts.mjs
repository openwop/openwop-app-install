#!/usr/bin/env node
// ADR 1253 D1 / P1 — stage keys and the SHADOW report.
//
// A stage's key is a hash of the git objects for the paths it reads
// (scripts/stage-inputs.json), so the same key means the same inputs. This file
// computes keys and replays the stage-times log (ADR 1253 P0) to say what each
// gate COULD have reused. It reuses nothing and the gate does not call it.
//
//   node scripts/stage-verdicts.mjs shadow [--days 14] [--mode full|quick] [--json]
//   node scripts/stage-verdicts.mjs key <commit> <stage name>
//
// Read-only. A "mismatch" is the same key with a different verdict: either a
// flaky stage or an input the declaration misses. One mismatch disqualifies the
// stage's scope until it is explained.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';
import { parse } from './stage-times.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOT_STAGES = new Set(['wait', 'join', 'run-total', 'would-reuse']);

export function loadInputs(file = join(HERE, 'stage-inputs.json')) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  return { always: j.always, stages: j.stages.map((s) => ({ ...s, re: new RegExp(s.name) })) };
}

/** The declared scope for a stage, or null: the whole tree. */
export function scopeOf(inputs, name) {
  const hit = inputs.stages.find((s) => s.re.test(name));
  return hit ? { paths: [...new Set([...inputs.always, ...hit.inputs])].sort(), status: hit.status } : null;
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** Key of `paths` at `commit` (null = whole tree). Throws when the commit is not in this repo. */
export function keyAt(cwd, commit, paths) {
  const h = createHash('sha256');
  h.update(`v1\0node${process.versions.node.split('.')[0]}\0${process.platform}-${process.arch}\0`);
  if (!paths) return h.update(`tree\0${git(cwd, ['rev-parse', '--verify', `${commit}^{tree}`]).trim()}`).digest('hex').slice(0, 32);
  git(cwd, ['rev-parse', '--verify', `${commit}^{commit}`]);
  // One line per path that exists; a path absent at this commit contributes its absence.
  const present = new Map(git(cwd, ['ls-tree', commit, '--', ...paths]).split('\n').filter(Boolean).map((l) => { const [meta, p] = l.split('\t'); return [p, meta.split(' ')[2]]; }));
  for (const p of paths) h.update(`${p}\0${present.get(p) ?? '-'}\0`);
  return h.digest('hex').slice(0, 32);
}

/**
 * Replay complete, clean-tree runs in time order. For each stage: how often its
 * key had already been seen green (reusable), the seconds that would have saved,
 * and how often the same key carried a different verdict.
 */
export function shadow(rows, { cwd, inputs, mode = 'full', sinceMs = 0, wholeTreeOnly = false }) {
  const runs = new Map();
  for (const r of rows) { if (!runs.has(r.run)) runs.set(r.run, []); runs.get(r.run).push(r); }
  const usable = [...runs.values()]
    .filter((rs) => rs.some((r) => r.kind === 'run-total' && r.mode === mode && Date.parse(r.at) >= sinceMs))
    .sort((a, b) => a[0].at.localeCompare(b[0].at));
  const out = { runs: 0, skippedDirty: 0, skippedUnknownCommit: 0, totalSecs: 0, stages: new Map() };
  const seen = new Map(); // `${stage}\t${key}` → rc first seen
  const keyCache = new Map();
  for (const rs of usable) {
    const head = rs[0].head;
    if (head.endsWith('+dirty')) { out.skippedDirty += 1; continue; }
    const keyFor = (paths) => {
      const id = `${head}\t${paths ? paths.join(',') : '*'}`;
      if (!keyCache.has(id)) keyCache.set(id, keyAt(cwd, head, paths));
      return keyCache.get(id);
    };
    try { keyFor(null); } catch { out.skippedUnknownCommit += 1; continue; }
    out.runs += 1;
    out.totalSecs += rs.find((r) => r.kind === 'run-total').secs;
    for (const r of rs) {
      if (NOT_STAGES.has(r.kind)) continue;
      const id = `${r.kind}\t${r.name}`;
      const sc = wholeTreeOnly ? null : scopeOf(inputs, r.name);
      const key = keyFor(sc ? sc.paths : null);
      if (!out.stages.has(id)) out.stages.set(id, { kind: r.kind, name: r.name, scope: sc ? sc.status : 'whole-tree', n: 0, reusable: 0, savedSecs: 0, mismatches: 0 });
      const st = out.stages.get(id);
      st.n += 1;
      const prior = seen.get(`${id}\t${key}`);
      if (prior === undefined) { seen.set(`${id}\t${key}`, r.rc); continue; }
      if ((prior === 0) !== (r.rc === 0)) { st.mismatches += 1; continue; }
      if (prior === 0) { st.reusable += 1; st.savedSecs += r.secs; }
    }
  }
  return { ...out, stages: [...out.stages.values()].sort((a, b) => b.savedSecs - a.savedSecs || a.name.localeCompare(b.name)) };
}

function main(argv) {
  const arg = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
  const cwd = process.cwd();
  const inputs = loadInputs();
  if (argv[0] === 'key') {
    const sc = scopeOf(inputs, argv[2] ?? '');
    console.log(`${keyAt(cwd, argv[1], sc ? sc.paths : null)}  ${sc ? `${sc.status}: ${sc.paths.join(' ')}` : 'whole tree'}`);
    return;
  }
  if (argv[0] !== 'shadow') { console.error('usage: stage-verdicts.mjs shadow [--days N] [--mode full|quick] [--json] | key <commit> <stage name>'); process.exit(2); }
  const days = Number(arg('days', '14'));
  const mode = arg('mode', 'full');
  const dir = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const rows = readdirSync(dir).filter((f) => /^stage-times-.+\.tsv$/.test(f)).flatMap((f) => parse(readFileSync(join(dir, f), 'utf8')));
  const opts = { cwd, inputs, mode, sinceMs: Date.now() - days * 86400000 };
  const declared = shadow(rows, opts);
  const whole = shadow(rows, { ...opts, wholeTreeOnly: true });
  if (argv.includes('--json')) { console.log(JSON.stringify({ declared, whole }, null, 1)); return; }
  console.log(`stage verdicts (SHADOW, nothing is reused): ${declared.runs} clean ${mode} run(s) in ${days} day(s); skipped ${declared.skippedDirty} dirty, ${declared.skippedUnknownCommit} whose commit is not in this repo`);
  if (!declared.runs) { console.log('  no usable runs yet: gates write the log as they run (ADR 1253 P0)'); return; }
  const sum = (s) => s.stages.filter((x) => x.kind === 'step' || x.kind === 'lane-total').reduce((a, x) => a + x.savedSecs, 0);
  console.log(`  in-line steps + lanes that an identical-tree key would have skipped: ${sum(whole)} s of ${whole.totalSecs} s run time`);
  console.log(`  with the candidate scopes in stage-inputs.json (UNVALIDATED, an upper bound): ${sum(declared)} s`);
  console.log('  saved s  reuse/n  mismatch  scope       kind         name');
  for (const s of declared.stages.filter((x) => x.reusable || x.mismatches)) {
    console.log(`${String(s.savedSecs).padStart(9)} ${`${s.reusable}/${s.n}`.padStart(8)} ${String(s.mismatches).padStart(9)}  ${s.scope.padEnd(11)} ${s.kind.padEnd(12)} ${s.name.slice(0, 80)}`);
  }
}

if (isEntryModule(import.meta.url)) main(process.argv.slice(2));

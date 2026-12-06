#!/usr/bin/env node
/**
 * batch-auto-plan.mjs — the pure parts of `batch.sh auto` (ADR 1169 F2a), kept
 * here so they are testable without git or GitHub.
 *
 *   node batch-auto-plan.mjs plan < {"cap":25,"prs":[{"number":1,"files":["a/b.ts"]},…]}
 *        → {"cap":25,"subBatches":[[1,2],[3]],"areas":{"1":["…"]},"groups":[[1,2],[3]]}
 *   node batch-auto-plan.mjs cap <current> green|red      → the next cap, on stdout
 *   node batch-auto-plan.mjs area <path>…                  → one area per line
 *
 * PARTITION (first cut). Each changed file maps to an AREA: a feature package
 * (`backend/typescript/src/features/<x>`, `frontend/react/src/features/<x>`), a
 * source directory (`backend/typescript/src/<dir>`), a pack
 * (`packs/<x>`), `scripts`, a workspace root (`backend/typescript`), a single
 * docs file, or a single root file. Two PRs that share any area are in the same
 * GROUP (a disjoint-set union over the areas), so PRs that can interact gate
 * together and PRs that cannot are kept apart, and one red cannot hold the rest
 * hostage. A group larger than the cap is cut into consecutive chunks of at
 * most `cap` PRs, oldest PR first. Tracegate footprints are per test file, not
 * per PR, so they are not used yet (ADR 1169 F2a, open decision).
 *
 * CAP (the Zuul-style window). It starts at 25, halves after a red sub-batch and
 * grows by 5 after a green one, never below 5 or above 50
 * (OPENWOP_BATCH_AUTO_CAP_MIN / _MAX override the bounds).
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CAP_START = 25;
const CAP_MIN = Number(process.env.OPENWOP_BATCH_AUTO_CAP_MIN) || 5;
const CAP_MAX = Number(process.env.OPENWOP_BATCH_AUTO_CAP_MAX) || 50;

export function nextCap(cap, outcome) {
  const c = Number.isFinite(cap) && cap > 0 ? cap : CAP_START;
  const n = outcome === 'red' ? Math.floor(c / 2) : outcome === 'green' ? c + 5 : c;
  return Math.max(CAP_MIN, Math.min(CAP_MAX, n));
}

export function areaOf(path) {
  const s = path.split('/');
  const pre = (n) => s.slice(0, n).join('/');
  if (s.length === 1) return path; // a root file: CHANGELOG.md, FEATURES.md …
  if (/^(backend\/typescript|frontend\/react)\/src\/features\//.test(path)) return s.length > 5 ? pre(5) : path;
  if (/^(backend\/typescript|frontend\/react)\/(src|test)\//.test(path)) return s.length > 4 ? pre(4) : path;
  if (s[0] === 'scripts') return 'scripts';
  if (s[0] === 'docs') return path; // prose: one file is its own area
  if (s[0] === 'packs' || s[0] === 'examples') return s.length > 2 ? pre(2) : path;
  return s.length > 2 ? pre(2) : path;
}

export function plan(cap, prs) {
  const sorted = [...prs].sort((a, b) => a.number - b.number);
  const parent = new Map(sorted.map((p) => [p.number, p.number]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb)); };
  const owner = new Map(); // area → first PR seen with it
  const areas = {};
  for (const p of sorted) {
    const mine = [...new Set((p.files ?? []).map(areaOf))].sort();
    areas[p.number] = mine;
    for (const a of mine) { if (owner.has(a)) union(p.number, owner.get(a)); else owner.set(a, p.number); }
  }
  const byRoot = new Map();
  for (const p of sorted) { const r = find(p.number); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(p.number); }
  const groups = [...byRoot.values()].sort((a, b) => a[0] - b[0]);
  const size = nextCap(cap, 'same');
  const subBatches = [];
  for (const g of groups) for (let i = 0; i < g.length; i += size) subBatches.push(g.slice(i, i + size));
  return { cap: size, subBatches, groups, areas };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'plan') {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(`${JSON.stringify(plan(Number(input.cap), input.prs ?? []))}\n`);
  } else if (cmd === 'cap') {
    process.stdout.write(`${nextCap(Number(args[0]), args[1])}\n`);
  } else if (cmd === 'area') {
    for (const a of args) process.stdout.write(`${areaOf(a)}\n`);
  } else {
    process.stderr.write('usage: batch-auto-plan.mjs plan|cap <n> green|red|area <path>…\n');
    process.exit(2);
  }
}

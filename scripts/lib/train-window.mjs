#!/usr/bin/env node
/**
 * train-window.mjs — the merge train's adaptive batch size (ADR 1229 D2).
 *
 * A batch of n PRs is green with probability (1 - p)^n, so the right n depends
 * on the real per-PR red rate p, which nobody has measured (the report's
 * merge-queue math: Mergify's 5–10 below 2%, 3–5 at 2–5%). Zuul's answer is a
 * window that adapts: grow by one after a green train, halve after a red one.
 *
 *   green    a train (or one of its batches) merged every PR it gated → +1
 *   red      a PR was named as the culprit of a red gate               → halve
 *   neutral  nothing about the PRs was learned: a FLAKY landing counts
 *            as green (the red was the suite's), while a NOT-A-PR stop, a
 *            Tracegate do-not-bisect stop, a conflict or a moved main
 *            change nothing
 *
 * Bounds: start 5, floor 2, cap 8 (OPENWOP_TRAIN_WINDOW_START / _MIN / _MAX).
 * State: <git-common-dir>/train-window.json, shared by every worktree of the
 * clone and written only under the train lock (one train per clone).
 *
 *   node scripts/lib/train-window.mjs get [--root <dir>]
 *   node scripts/lib/train-window.mjs record --outcome green|red|neutral --prs <a,b> [--root <dir>]
 *   node scripts/lib/train-window.mjs chunks --size <n> <pr>…     # prints one batch per line
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const int = (v, d) => { const n = Number.parseInt(v ?? '', 10); return Number.isFinite(n) && n > 0 ? n : d; };
export function bounds(env = process.env) {
  const min = int(env.OPENWOP_TRAIN_WINDOW_MIN, 2);
  const max = Math.max(min, int(env.OPENWOP_TRAIN_WINDOW_MAX, 8));
  const start = Math.min(max, Math.max(min, int(env.OPENWOP_TRAIN_WINDOW_START, 5)));
  return { min, max, start };
}
export function next(size, outcome, b = bounds()) {
  const s = Math.min(b.max, Math.max(b.min, size));
  if (outcome === 'green') return Math.min(b.max, s + 1);
  if (outcome === 'red') return Math.max(b.min, Math.floor(s / 2));
  return s;
}
// Split PRs into consecutive batches of at most `size`, keeping their order.
// A last batch smaller than the floor joins the one before it when the two fit
// under the cap (6 PRs at size 5, floor 2: one batch of 6, not 5 + 1).
export function chunks(prs, size, b = bounds()) {
  const out = [];
  for (let i = 0; i < prs.length; i += size) out.push(prs.slice(i, i + size));
  if (out.length > 1 && out.at(-1).length < b.min && out.at(-2).length + out.at(-1).length <= b.max) out.push([...out.pop(), ...out.pop()].sort((x, y) => prs.indexOf(x) - prs.indexOf(y)));
  return out;
}

function stateFile(root) {
  if (process.env.OPENWOP_TRAIN_WINDOW_FILE) return process.env.OPENWOP_TRAIN_WINDOW_FILE;
  const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  return join(common, 'train-window.json');
}
export function read(root, b = bounds()) {
  const f = stateFile(root);
  let st = null;
  try { st = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; } catch { st = null; }
  const size = Number.isInteger(st?.size) ? Math.min(b.max, Math.max(b.min, st.size)) : b.start;
  return { file: f, size, history: Array.isArray(st?.history) ? st.history : [] };
}
export function record(root, outcome, prs, b = bounds()) {
  if (!['green', 'red', 'neutral'].includes(outcome)) throw new Error(`outcome must be green|red|neutral, not ${outcome}`);
  const st = read(root, b);
  const size = next(st.size, outcome, b);
  const history = [...st.history, { at: new Date().toISOString(), outcome, prs, from: st.size, to: size }].slice(-50);
  const tmp = `${st.file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ v: 1, size, history }, null, 1) + '\n');
  renameSync(tmp, st.file);
  return { from: st.size, to: size };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  let root = process.cwd(); let outcome = ''; let prs = ''; let size = 0; const pos = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--root') root = rest[++i];
    else if (rest[i] === '--outcome') outcome = rest[++i];
    else if (rest[i] === '--prs') prs = rest[++i];
    else if (rest[i] === '--size') size = int(rest[++i], 0);
    else pos.push(rest[i]);
  }
  root = resolve(root);
  if (cmd === 'get') console.log(read(root).size);
  else if (cmd === 'record') { const r = record(root, outcome, prs); console.log(`${r.from} -> ${r.to}`); }
  else if (cmd === 'chunks') { if (!size) { console.error('chunks needs --size <n>'); process.exit(2); } for (const c of chunks(pos, size)) console.log(c.join(' ')); }
  else { console.error('usage: train-window.mjs get | record --outcome green|red|neutral --prs <a,b> | chunks --size <n> <pr>…'); process.exit(2); }
}
const isEntry = (() => { try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1])); } catch { return false; } })();
if (isEntry) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(String(e?.message ?? e)); process.exit(1); }
}

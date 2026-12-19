#!/usr/bin/env node
// ADR 1237 P2 — the warm-pool verdict A/B.
//
// The backend lane runs most files in WARM vitest workers (isolate:false; one
// module graph per worker, reset per file by test/setup/warmReset.ts). That is
// only safe while a warm verdict equals the cold one. So the gate's FULL backend
// lane runs COLD (a fresh process per file, as before), then runs the same files
// WARM, and this script compares the two verdict logs
// (test/setup/verdictReporter.ts writes them). A file that passed one way and
// failed the other is a P0, the warm pool's equivalent of a Tracegate MISS:
//
//   - cold red, warm green: the warm pool HIDES a failure (state from an earlier
//     file makes it pass), so every partial gate could be green on a broken tree;
//   - cold green, warm red: a leak (a file depends on, or leaves behind, process
//     state), so partial gates go red on an unrelated change.
//
// Usage:
//   node scripts/lib/proofline-ab.mjs --cold <jsonl> --warm <jsonl> [--exclude-list <file>] [--only <file>] [--warm-exit <rc>] [--log <tsv>] [--head <sha>] | --list-cold-failed
// Exit 0 when every file both runs judged agrees; 1 on any difference (the P0),
// unless OPENWOP_PROOFLINE_AB=report (print and log only); 2 on a usage error.
import fs from 'node:fs';
import path from 'node:path';
import { isEntryModule } from './entry-module.mjs';

/** Parse a verdict log: the LAST line per file wins (a re-run supersedes). */
export function readVerdicts(text) {
  const out = new Map();
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const v = JSON.parse(line);
    if (typeof v.file === 'string' && typeof v.state === 'string') out.set(v.file, v);
  }
  return out;
}

/** Only pass/fail are verdicts; a skipped or queued file is not compared. */
const judged = (s) => s === 'passed' || s === 'failed';

/** Parse an exclude list (one lane-relative path per line, `#` comments). */
export function readExcludeList(text) {
  return new Set(String(text).split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean));
}

/**
 * The files whose cold and warm verdicts differ, plus what was compared.
 * `exclude`: files the warm pass deliberately does not run (the serial and
 * non-blocking lanes). Any OTHER file judged cold with no warm verdict at all
 * is a difference too (`warm-missing`): the warm pass never ran it, so its
 * agreement is unproven.
 */
export function compareVerdicts(cold, warm, exclude = new Set()) {
  const diffs = [];
  let compared = 0;
  for (const [file, c] of cold) {
    if (exclude.has(file) || !judged(c.state)) continue;
    const w = warm.get(file);
    // No warm row, or one the warm run never judged (skipped / pending / queued):
    // either way the warm pass gave this file no verdict, so agreement is unproven.
    if (!w || !judged(w.state)) { diffs.push({ file, cold: c.state, warm: w ? w.state : 'missing', kind: 'warm-missing' }); continue; }
    compared++;
    if (c.state !== w.state) diffs.push({ file, cold: c.state, warm: w.state, warmPool: w.pool, kind: c.state === 'failed' ? 'warm-hides-failure' : 'warm-leak' });
  }
  diffs.sort((a, b) => a.file.localeCompare(b.file));
  return { compared, diffs };
}

/**
 * A warm pass that exited non-zero is explained only by a failing file the
 * comparison judges: a failed warm row for a file the cold run also judged (and
 * did not exclude). A non-zero exit with no such row is a crashed pool or
 * unhandled errors, even when some OTHER file failed warm (one the cold run
 * never judged hides nothing the comparison would see).
 */
export function warmExitUnexplained(cold, warm, exclude, warmExit) {
  if (!warmExit) return false;
  for (const [file, w] of warm) {
    const c = cold.get(file);
    if (w.state === 'failed' && c && judged(c.state) && !exclude.has(file)) return false;
  }
  return true;
}

/**
 * The files the cold run judged FAILED (and did not exclude): on a cold red the
 * warm pass runs only these, since the dangerous difference (a warm green
 * hiding a cold failure) can only be on one of them.
 */
export function coldFailedFiles(cold, exclude = new Set()) {
  return [...cold].filter(([f, c]) => c.state === 'failed' && !exclude.has(f)).map(([f]) => f).sort();
}

/** Restrict a verdict map to the listed files (the warm pass ran only these). */
export function restrictTo(verdicts, only) {
  return new Map([...verdicts].filter(([f]) => only.has(f)));
}

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const coldPath = arg('--cold'); const warmPath = arg('--warm');
  if (!coldPath || !warmPath) { console.error('usage: proofline-ab.mjs --cold <jsonl> --warm <jsonl> [--exclude-list <file>] [--only <file>] [--warm-exit <rc>] [--log <tsv>] [--head <sha>] | --list-cold-failed'); return 2; }
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const excl = arg('--exclude-list');
  const cold = readVerdicts(read(coldPath)); const warm = readVerdicts(read(warmPath));
  const exclude = excl ? readExcludeList(read(excl)) : new Set();
  if (argv.includes('--list-cold-failed')) { for (const f of coldFailedFiles(cold, exclude)) console.log(f); return 0; }
  const onlyPath = arg('--only');
  const scoped = onlyPath ? restrictTo(cold, readExcludeList(read(onlyPath))) : cold;
  const { compared, diffs } = compareVerdicts(scoped, warm, exclude);
  const warmExit = Number(arg('--warm-exit') ?? 0);
  const crashed = warmExitUnexplained(scoped, warm, exclude, warmExit);
  if (crashed) console.log(`\u001b[31mP0 proofline A/B: the warm pass exited ${warmExit} with no failing file the comparison judges (a crashed pool or unhandled errors).\u001b[0m`);
  const report = process.env.OPENWOP_PROOFLINE_AB === 'report';
  if (compared === 0 && !diffs.length) {
    // A comparison over nothing must never read as agreement.
    console.error('proofline A/B: no file was judged by BOTH runs — the A/B compared nothing (a broken run, not agreement).');
    return process.env.OPENWOP_PROOFLINE_AB === 'report' ? 0 : 1;
  }
  const log = arg('--log');
  if (log && diffs.length) {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const at = new Date().toISOString(); const head = arg('--head') ?? '';
    fs.appendFileSync(log, diffs.map((d) => [at, head, d.file, d.cold, d.warm, d.kind].join('\t')).join('\n') + '\n');
  }
  if (!diffs.length) { console.log(`proofline A/B: ${compared} file(s) judged both ways, warm and cold agree on every one.`); return crashed && !report ? 1 : 0; }
  console.log(`\u001b[31mP0 proofline A/B: ${diffs.length} of ${compared} file(s) differ between the warm pool and cold (ADR 1237 P2):\u001b[0m`);
  for (const d of diffs) console.log(`  ${d.kind}: ${d.file} — cold ${d.cold}, warm ${d.warm}`);
  console.log('  A warm-only red is a leak: find the state it shares (warmReset.ts lists the classes) and fix it at the source,');
  console.log('  or add the file to backend/typescript/test/setup/cold-files.txt with the reason. A warm-only green hides a failure;');
  console.log('  warm-missing means the warm pass never ran a file the cold lane judged.');
  return process.env.OPENWOP_PROOFLINE_AB === 'report' ? 0 : 1;
}

// isEntryModule, not a hand-rolled comparison: import.meta.url is realpath-resolved
// and argv[1] is not, so run through a symlinked path (macOS /var → /private/var) the
// comparison was false, main() never ran, and the A/B exited 0 having compared
// nothing (found 2026-12-19 by scripts/test-proofline-ab-offgate.sh). Under
// OPENWOP_PROOFLINE_AB=on that is a P0 read as green.
if (isEntryModule(import.meta.url)) process.exit(main(process.argv.slice(2)));

#!/usr/bin/env node
/**
 * stage-times-share.mjs — let another machine read this machine's gate timing logs (ADR 1253 P0).
 *
 * WHY. The per-stage log (stage-times-<host>.tsv) and the repeat-gate log
 * (gate-verdicts-<host>.tsv) live in the git common dir of the machine that gates.
 * The baseline every later phase of ADR 1253 waits for could only be read there,
 * by asking a person or a session on that machine to paste it.
 *
 *   push          upload THIS host's logs to gs://<release bucket>/diagnostics/stage-times/
 *                 (the last MAX_LINES lines of each; overwrites this host's own copy)
 *   pull          download every host's copy into <git-common-dir>/shared-logs/
 *   then:         node scripts/stage-times.mjs --dir "$(git rev-parse --git-common-dir)/shared-logs"
 *
 * The logs hold stage names, commit shas, durations and host names. No secrets.
 * ADVISORY AND FAIL-OPEN: every failure prints one line and exits 0, so a caller
 * (the merge train) is never slowed past the timeout or failed by it.
 * OPENWOP_RELEASE_BUS=off or OPENWOP_STAGE_TIMES_SHARE=off turns it off.
 * Bucket: OPENWOP_RELEASE_BUS_BUCKET (default openwop-dev-release-queue), as the bus.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { isEntryModule } from './lib/entry-module.mjs';
import { gcloudStorageSync } from './lib/gcloud-storage.mjs';

export const MAX_LINES = 20000;
export const PREFIX = 'diagnostics/stage-times';
const NAME = /^(stage-times|gate-verdicts|blame)-([A-Za-z0-9][A-Za-z0-9._-]*)\.tsv$/;
// The train-blame log (ADR 1253 D3 / P4) lives in the Tracegate ledger, not the git dir.
// Shared beside the timing logs so `train-blame.mjs score --ledger <shared-logs> --host <h>`
// can score the gate host's red trains from any machine.
const LEDGER_LOGS = /^blame-/;

/** Pure: which files in a directory listing are this host's logs. Never another host's copy. */
export function ownLogs(names, host) {
  return names.filter((n) => { const m = NAME.exec(n); return m !== null && m[2] === host; }).sort();
}
/** Pure: is this object name one we would have written? (A pull writes nothing else to disk.) */
export function isSharedName(n) { return NAME.test(n) && !n.includes('/') && !n.includes('..'); }
/** Pure: the last `max` lines, always ending in a newline; '' stays ''. */
export function tail(text, max = MAX_LINES) {
  const lines = text.split('\n'); if (lines[lines.length - 1] === '') lines.pop();
  return lines.length ? `${lines.slice(-max).join('\n')}\n` : '';
}

function main(argv) {
  const cmd = argv[0];
  if (cmd !== 'push' && cmd !== 'pull') { console.error('usage: stage-times-share.mjs push | pull'); process.exitCode = 2; return; }
  if (process.env.OPENWOP_RELEASE_BUS === 'off' || process.env.OPENWOP_STAGE_TIMES_SHARE === 'off') { console.log('stage-times-share: off'); return; }
  const bucket = process.env.OPENWOP_RELEASE_BUS_BUCKET || 'openwop-dev-release-queue';
  const gs = (args) => gcloudStorageSync([...args, '--quiet'], { timeoutMs: 20_000 });
  let dir;
  try { dir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { console.log('stage-times-share: not a git checkout; nothing done'); return; }
  // Staged inside the git dir, not the system temp dir: pull renames each download
  // into <git-common-dir>/shared-logs, and a rename across filesystems (a Linux
  // tmpfs /tmp) throws EXDEV, which the catch below reports as "nothing more done".
  const tmp = mkdtempSync(join(dir, 'stage-times-share-'));
  try {
    if (cmd === 'push') {
      const host = hostname().split('.')[0];
      let n = 0;
      const ledger = process.env.OPENWOP_TRACEGATE_LEDGER || join(dir, 'tracegate');
      let ledgerNames = []; try { ledgerNames = readdirSync(ledger); } catch { /* no ledger on this machine */ }
      const files = [
        ...ownLogs(readdirSync(dir), host).filter((f) => !LEDGER_LOGS.test(f)).map((f) => [f, join(dir, f)]),
        ...ownLogs(ledgerNames, host).filter((f) => LEDGER_LOGS.test(f)).map((f) => [f, join(ledger, f)]),
      ];
      for (const [f, src] of files) {
        const body = tail(readFileSync(src, 'utf8'));
        if (!body) continue;
        writeFileSync(join(tmp, f), body);
        const r = gs(['cp', join(tmp, f), `gs://${bucket}/${PREFIX}/${f}`]);
        if (r.status !== 0) { console.log(`stage-times-share: could not upload ${f} (${r.noGcloud ? 'no gcloud' : r.timedOut ? 'timed out' : 'gcloud failed'}); skipped`); return; }
        n++;
      }
      console.log(`stage-times-share: pushed ${n} log(s) for ${host}`);
      return;
    }
    const ls = gs(['ls', `gs://${bucket}/${PREFIX}/`]);
    if (ls.status !== 0) {
      // An empty prefix is not an outage: nothing has been pushed yet.
      console.log(/matched no objects/.test(ls.stderr) ? 'stage-times-share: no logs shared yet; nothing pulled' : 'stage-times-share: could not list the shared logs; nothing pulled');
      return;
    }
    const out = join(dir, 'shared-logs'); mkdirSync(out, { recursive: true });
    let n = 0;
    for (const url of ls.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const name = url.slice(url.lastIndexOf('/') + 1);
      if (!isSharedName(name)) continue;
      const r = gs(['cp', url, join(tmp, name)]);
      if (r.status !== 0) { console.log(`stage-times-share: could not download ${name}; skipped`); continue; }
      renameSync(join(tmp, name), join(out, name)); n++;
    }
    console.log(`stage-times-share: pulled ${n} log(s) into ${out}`);
  } catch (e) { console.log(`stage-times-share: ${e?.message ?? e}; nothing more done`); }
  finally { rmSync(tmp, { recursive: true, force: true }); }
}

if (isEntryModule(import.meta.url)) main(process.argv.slice(2));

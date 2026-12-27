#!/usr/bin/env node
// ADR 1253 D3 / P4: which car does a red train's failure point at?  ADVISORY.
// See scripts/lib/train-blame.mjs for the rule and its limits.
//
//   train-blame.mjs predict --head <gated commit> --base <ref> --train <id> \
//                           --cars <pr>=<oid>[,<pr>=<oid>…] [--since <iso>] [--json] [--no-log]
//       Blame the red packets Tracegate wrote for <head>, print one line, and
//       log the prediction.
//   train-blame.mjs actual  --train <id> [--culprits <pr>[,<pr>…]]
//       Log what the bisect left open (nothing = it found no culprit).
//   train-blame.mjs score   [--host <h>] [--json]
//       How the predictions did against the bisects.
//   train-blame.mjs touching --files <f>[,<f>…] --cars-json <file> [--root <repo>] [--json]
//       For a red MAIN: which cars (e.g. every open PR, [{pr, changed:[paths]}])
//       change the failing tests, a whole-lane input, or what the tests' footprints
//       name. Candidate fixes, advisory (ADR 1253 D6). Never logged.
//
// Exit 0 always, except on a usage error (2): this must never redden a train.
import { resolve } from 'node:path';
import { defaultLedger, readPackets } from './lib/train-flaky.mjs';
import { readFileSync } from 'node:fs';
import { blame, blameFromStages, logRow, readLog, score, touching } from './lib/train-blame.mjs';
import { isEntryModule } from './lib/entry-module.mjs';

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2);
    if (k === 'json' || k === 'no-log') o[k] = true; else o[k] = argv[++i];
  }
  return o;
}
export function parseCars(s) {
  return String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const [pr, head] = x.split('='); return { pr: pr.replace(/^#/, ''), head }; }).filter((c) => c.pr && c.head);
}

export function main(argv) {
  const o = args(argv); const cmd = o._[0];
  const root = resolve(o.root ?? process.cwd());
  const ledger = o.ledger ?? defaultLedger(root);
  if (cmd === 'predict') {
    const cars = parseCars(o.cars);
    if (!o.head || !o.base || !o.train || !cars.length) { console.error('usage: train-blame.mjs predict --head <commit> --base <ref> --train <id> --cars <pr>=<oid>,…'); return 2; }
    let res;
    try {
      const packets = readPackets({ root, since: o.since ?? '', head: o.head });
      res = packets.length ? blame({ root, base: o.base, cars, packets, ledger })
        : (blameFromStages({ root, base: o.base, cars, head: o.head, since: o.since ?? '' }) ?? { verdict: 'unknown', among: cars.map((c) => c.pr), reason: 'no red packet for this commit, and no failed stage logged for it', files: [] });
    } catch (e) { res = { verdict: 'unknown', among: cars.map((c) => c.pr), reason: `blame failed: ${String(e?.message ?? e).split('\n')[0]}`, files: [] }; }
    if (!o['no-log'] && ledger) { try { logRow(ledger, { kind: 'predict', train: o.train, head: o.head.slice(0, 12), cars: cars.map((c) => c.pr), verdict: res.verdict, among: res.among, reason: res.reason }); } catch { /* advisory */ } }
    if (o.json) console.log(JSON.stringify(res));
    else {
      console.log(`blame (advisory): ${res.verdict}${res.among.length && res.verdict !== 'unknown' ? ` #${res.among.join(' #')}` : ''} — ${res.reason}`);
      for (const f of res.files.slice(0, 6)) console.log(`    ${f.file}: ${f.verdict}${f.suspects.length ? ` (${f.suspects.map((s) => `#${s.pr} ${s.why}`).join('; ')})` : ` (${f.reason})`}`);
      if (res.files.length > 6) console.log(`    … and ${res.files.length - 6} more`);
    }
    return 0;
  }
  if (cmd === 'touching') {
    const files = String(o.files ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!files.length || !o['cars-json']) { console.error('usage: train-blame.mjs touching --files <f>,… --cars-json <file>'); return 2; }
    let res;
    try {
      const cars = JSON.parse(readFileSync(o['cars-json'], 'utf8')).map((c) => ({ pr: String(c.pr).replace(/^#/, ''), changed: Array.isArray(c.changed) ? c.changed : null }));
      res = touching(files, cars, ledger);
    } catch (e) { res = { among: [], unknown: files, files: [], error: String(e?.message ?? e).split('\n')[0] }; }
    if (o.json) console.log(JSON.stringify({ among: res.among, unknown: res.unknown, ...(res.error ? { error: res.error } : {}) }));
    else console.log(`touching (advisory): ${res.among.length ? `#${res.among.join(' #')}` : 'no open PR'}${res.unknown.length ? `; no footprint for ${res.unknown.join(', ')}` : ''}${res.error ? ` (${res.error})` : ''}`);
    return 0;
  }
  if (cmd === 'actual') {
    if (!o.train) { console.error('usage: train-blame.mjs actual --train <id> [--culprits <pr>,…]'); return 2; }
    const among = String(o.culprits ?? '').split(/[,\s]+/).map((x) => x.replace(/^#/, '')).filter(Boolean);
    if (ledger) { try { logRow(ledger, { kind: 'actual', train: o.train, among, verdict: among.length ? 'left-open' : 'none' }); } catch { /* advisory */ } }
    return 0;
  }
  if (cmd === 'score') {
    const s = score(ledger ? readLog(ledger, o.host) : []);
    if (o.json) { console.log(JSON.stringify(s)); return 0; }
    console.log(`blame score: ${s.trains} red train(s) of two or more PRs with both a prediction and a bisect result (${s.oneCar} one-PR train(s) not scored; this machine's trains only)`);
    if (!s.trains) { console.log('  nothing to score yet'); return 0; }
    console.log(`  named a car:   ${s.named.n}, right ${s.named.right}`);
    console.log(`  narrowed:      ${s.narrowed.n}, culprit inside ${s.narrowed.right}, cars ruled out ${s.narrowed.ruledOut} of ${s.narrowed.of}`);
    console.log(`  not a car:     ${s.notACar.n}, right ${s.notACar.right}`);
    console.log(`  could not say: ${s.unknown}`);
    console.log(`  WRONG (a culprit it would have ruled out): ${s.wrong.length}${s.wrong.length ? ` — ${s.wrong.join(', ')}` : ''}`);
    return 0;
  }
  console.error('usage: train-blame.mjs predict|actual|score …'); return 2;
}

if (isEntryModule(import.meta.url)) process.exit(main(process.argv.slice(2)));

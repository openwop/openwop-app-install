#!/usr/bin/env node
// ADR 1253 D6 — a watchdog for the heavy slot: stalls surface in minutes.
//
// Reads the machine-wide slot (scripts/heavy.sh: the slot dir, the queue, the
// history) and names anything that is stuck. It changes nothing: it never
// clears a slot, never kills a holder, never reorders the queue.
//
//   node scripts/pipeline-watchdog.mjs            print findings; exit 1 if any
//   node scripts/pipeline-watchdog.mjs --notify   also raise a desktop notification
//                                                 for each finding not raised in the last hour
//   node scripts/pipeline-watchdog.mjs --bus      also post each such finding to the release
//                                                 bus, so other machines see it (ADR 1253 P5)
//
// scripts/setup-release-machine.sh installs it as a 5-minute timer with both.
//   node scripts/pipeline-watchdog.mjs --json
//
// Meant for a timer (every few minutes). Thresholds, in minutes:
//   OPENWOP_WATCHDOG_WAIT_MIN        a heavy waiter this old is a finding   (default 90)
//   OPENWOP_WATCHDOG_LIGHT_WAIT_MIN  a --light waiter this old is a finding (default 30)
//   OPENWOP_WATCHDOG_IDLE_MIN        waiters and no holder for this long    (default 5)
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { isEntryModule } from './lib/entry-module.mjs';

const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

export function thresholds(env = process.env) {
  return {
    waitS: num(env.OPENWOP_WATCHDOG_WAIT_MIN, 90) * 60,
    lightWaitS: num(env.OPENWOP_WATCHDOG_LIGHT_WAIT_MIN, 30) * 60,
    idleS: num(env.OPENWOP_WATCHDOG_IDLE_MIN, 5) * 60,
    leaseTtlS: num(env.OPENWOP_HEAVY_LEASE_TTL_S, 120),
    phaseGraceS: num(env.OPENWOP_HEAVY_PHASE_GRACE_S, 3600),
  };
}

/** Parse the slot dir's `owner` (key=value lines) and `lease` ("<epoch> <token>"). */
export function parseHolder(ownerText, leaseText) {
  if (ownerText == null) return null;
  const f = Object.fromEntries(ownerText.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const lease = leaseText ? Number(leaseText.trim().split(/\s+/)[0]) : NaN;
  return { owner: f.owner ?? '?', pid: Number(f.pid), cls: f.class ?? '?', startedS: Date.parse(f.started) / 1000, deadlineS: Number(f.deadline) || 0, leaseS: lease };
}

/** Parse one queue ticket: "<owner> waiting since <utc> class=<c> aged=fifo[ [light]]". */
export function parseTicket(text) {
  const m = /^(.*) waiting since (\S+) class=(\S+)/.exec(text.trim());
  if (!m) return null;
  return { owner: m[1], sinceS: Date.parse(m[2]) / 1000, cls: m[3], light: /\[light\]\s*$/.test(text.trim()) };
}

const mins = (s) => `${Math.round(s / 60)} min`;

/**
 * Pure: what is stuck, given the slot's state at `nowS`.
 * `pidAlive` is asked only about the holder. Each finding has a stable `id`, so a
 * caller can avoid raising the same one twice.
 */
export function findStalls({ holder, tickets, nowS, pidAlive = () => true }, t = thresholds({})) {
  const out = [];
  if (holder) {
    // An unreadable pid (the owner file caught mid-write) is not evidence of a dead holder.
    if (Number.isInteger(holder.pid) && holder.pid > 0 && !pidAlive(holder.pid)) out.push({ id: `dead-holder:${holder.owner}:${holder.pid}`, text: `the slot is held by ${holder.owner} (pid ${holder.pid}), and that process is gone. heavy.sh waiters take it over after the lease goes stale; if they have not, look at \`heavy.sh --status\`.` });
    else if (Number.isFinite(holder.leaseS) && nowS - holder.leaseS > 3 * t.leaseTtlS) out.push({ id: `stale-lease:${holder.owner}:${holder.pid}`, text: `${holder.owner} (pid ${holder.pid}) holds the slot but has not renewed its lease for ${mins(nowS - holder.leaseS)}. Its supervisor may be stopped or the machine slept.` });
    // heavy.sh lets a MERGING train run up to the phase grace past its max hold, and the
    // phase is private to the holder: so a train is given that grace before it is named.
    const grace = 300 + (holder.cls === 'train' ? t.phaseGraceS : 0);
    if (holder.deadlineS && nowS > holder.deadlineS + grace) out.push({ id: `past-deadline:${holder.owner}:${holder.pid}`, text: `${holder.owner} is ${mins(nowS - holder.deadlineS)} past its max hold and still holds the slot.` });
  }
  const live = tickets.filter(Boolean);
  for (const w of live) {
    const waited = nowS - w.sinceS;
    const limit = w.light ? t.lightWaitS : t.waitS;
    if (waited >= limit) out.push({ id: `long-wait:${w.owner}:${w.sinceS}`, text: `${w.owner} (${w.cls}${w.light ? ', light' : ''}) has waited ${mins(waited)} for the slot${holder ? `, behind ${holder.owner}` : ''}.` });
  }
  if (!holder && live.length) {
    const oldest = Math.min(...live.map((w) => w.sinceS));
    if (nowS - oldest >= t.idleS) out.push({ id: `idle-with-waiters:${oldest}`, text: `nobody holds the slot, yet ${live.length} job(s) have been queued for up to ${mins(nowS - oldest)}. The waiters may be stopped, or blocked on memory (\`heavy.sh --status\`).` });
  }
  return out;
}

export function readState(env = process.env) {
  const slot = env.OPENWOP_HEAVY_SLOT_DIR || join(homedir(), '.openwop-heavy-slot');
  const queue = env.OPENWOP_HEAVY_QUEUE_DIR || join(homedir(), '.openwop-heavy-queue');
  const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
  const holder = existsSync(slot) ? parseHolder(read(join(slot, 'owner')), read(join(slot, 'lease'))) : null;
  let tickets = [];
  try { tickets = readdirSync(queue).map((f) => parseTicket(read(join(queue, f)) ?? '')); } catch { /* no queue yet */ }
  return { holder, tickets, nowS: Date.now() / 1000, pidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } } };
}

/** Findings not raised in the last `quietS`; records the ones returned as raised now. */
export function unraised(findings, seen, nowS, quietS = 3600) {
  const fresh = findings.filter((f) => !(nowS - (seen[f.id] ?? 0) < quietS));
  for (const f of fresh) seen[f.id] = nowS;
  for (const id of Object.keys(seen)) if (nowS - seen[id] > 86400) delete seen[id];
  return fresh;
}

/**
 * The bus note for one finding. Its `re` carries no digits and its text none of
 * the words scripts/bus-actions.sh acts on (ready, void, hold, lift, rebase), so
 * a stall report can never reorder or block a train.
 */
export function busNote(finding, host = hostname().split('.')[0]) {
  const text = `${host}: ${finding.text}`.replace(/\b(ready|void|hold|lift(?:ed)?|rebase)\b/gi, (w) => `${w[0]}\u200b${w.slice(1)}`);
  return { kind: 'note', from: `watchdog@${host}`, to: '*', re: 'heavy-slot stall', text };
}

function main(argv) {
  const state = readState();
  const findings = findStalls(state, thresholds());
  if (argv.includes('--json')) console.log(JSON.stringify(findings, null, 1));
  else if (!findings.length) console.log('pipeline-watchdog: nothing stuck');
  else for (const f of findings) console.log(`pipeline-watchdog: ${f.text}`);
  const notify = argv.includes('--notify'); const bus = argv.includes('--bus');
  if ((notify || bus) && findings.length) {
    const dir = process.env.OPENWOP_HEAVY_STATE_DIR || join(homedir(), '.openwop-heavy-state');
    const file = join(dir, 'watchdog-seen.json');
    let seen = {};
    try { seen = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
    const fresh = unraised(findings, seen, state.nowS);
    try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(seen)); } catch { /* a notifier that cannot remember still notifies */ }
    for (const f of fresh) {
      // Arguments, not a script string built from the text: a job's name cannot inject AppleScript.
      if (notify) execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Pipeline watchdog"', '-e', 'end run', f.text], () => {});
      // Fail-open, like every bus call: an unreachable bus prints and moves on.
      if (bus) execFile(process.execPath, [join(import.meta.dirname, 'lib', 'release-bus.mjs'), 'publish', JSON.stringify(busNote(f))], { timeout: 30_000 }, () => {});
    }
  }
  process.exitCode = findings.length ? 1 : 0;
}

if (isEntryModule(import.meta.url)) main(process.argv.slice(2));

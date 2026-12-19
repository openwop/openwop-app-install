// ADR 1253 D6 — the heavy-slot watchdog.
//
// Why this exists: the watchdog is the only thing that tells a person the
// pipeline is stuck. One that stays quiet on a real stall, or that fires on a
// healthy slot until it is ignored, is worse than none.
//
// Sabotage-witnessed 2026-12-18: using the heavy threshold for light waiters
// reddens "a light waiter"; dropping the pid check reddens "a dead holder";
// dropping the `!holder` test reddens "a healthy slot"; ignoring `seen` in
// unraised() reddens "the same finding is raised once an hour".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { busNote, findStalls, parseHolder, parseTicket, thresholds, unraised } from './pipeline-watchdog.mjs';

const NOW = 1797620000;
const T = thresholds({});
const iso = (s) => new Date(s * 1000).toISOString().replace('.000', '');
const holder = (over = {}) => ({ owner: 'repo:ci', pid: 111, cls: 'train', startedS: NOW - 600, deadlineS: NOW + 3600, leaseS: NOW - 5, ...over });
const ticket = (ageS, over = {}) => ({ owner: 'repo:check', sinceS: NOW - ageS, cls: 'agent', light: false, ...over });
const ids = (f) => f.map((x) => x.id.split(':')[0]);

test('the real file formats parse', () => {
  const h = parseHolder('owner=prune:probes-3\npid=25612\nhost=m\nstarted=2026-12-18T19:00:57Z\nclass=agent\nlight=0\ntoken=804.25612\nprotocol=2\ndeadline=1797627657\ncommand=node x --a=b\n', '1797620718 804.25612\n');
  assert.deepEqual([h.owner, h.pid, h.cls, h.deadlineS, h.leaseS], ['prune:probes-3', 25612, 'agent', 1797627657, 1797620718]);
  assert.equal(parseHolder(null, null), null);
  const light = parseTicket('openwop-b1:p5 fixtures waiting since 2026-12-18T18:55:56Z class=agent aged=fifo [light]\n');
  assert.deepEqual([light.owner, light.cls, light.light, light.sinceS], ['openwop-b1:p5 fixtures', 'agent', true, Date.parse('2026-12-18T18:55:56Z') / 1000]);
  assert.equal(parseTicket('casavoga-92:r63 waiting since 2026-12-18T19:03:10Z class=pre-pr aged=fifo').light, false);
  assert.equal(parseTicket('garbage'), null);
});

test('a healthy slot with recent waiters is quiet', () => {
  assert.deepEqual(findStalls({ holder: holder(), tickets: [ticket(60), ticket(600, { light: true }), null], nowS: NOW }, T), []);
  assert.deepEqual(findStalls({ holder: null, tickets: [], nowS: NOW }, T), []);
  assert.deepEqual(findStalls({ holder: null, tickets: [ticket(20)], nowS: NOW }, T), []); // a grant is seconds away
});

test('a light waiter is flagged at its own, shorter limit; a heavy one at the longer', () => {
  assert.deepEqual(ids(findStalls({ holder: holder(), tickets: [ticket(T.lightWaitS + 1, { light: true })], nowS: NOW }, T)), ['long-wait']);
  assert.deepEqual(findStalls({ holder: holder(), tickets: [ticket(T.lightWaitS + 1)], nowS: NOW }, T), []);
  const f = findStalls({ holder: holder(), tickets: [ticket(T.waitS + 1)], nowS: NOW }, T);
  assert.deepEqual(ids(f), ['long-wait']);
  assert.match(f[0].text, /has waited 90 min for the slot, behind repo:ci/);
});

test('a dead holder, a stale lease and a holder past its deadline are each named', () => {
  assert.deepEqual(ids(findStalls({ holder: holder(), tickets: [], nowS: NOW, pidAlive: () => false }, T)), ['dead-holder']);
  assert.deepEqual(ids(findStalls({ holder: holder({ leaseS: NOW - 3 * T.leaseTtlS - 1 }), tickets: [], nowS: NOW }, T)), ['stale-lease']);
  assert.deepEqual(findStalls({ holder: holder({ leaseS: NOW - T.leaseTtlS }), tickets: [], nowS: NOW }, T), []);
  assert.deepEqual(ids(findStalls({ holder: holder({ cls: 'pre-pr', deadlineS: NOW - 301 }), tickets: [], nowS: NOW }, T)), ['past-deadline']);
  // A train may be merging: heavy.sh defers its stop by the phase grace, so the watchdog does too.
  assert.deepEqual(findStalls({ holder: holder({ cls: 'train', deadlineS: NOW - 301 }), tickets: [], nowS: NOW }, T), []);
  assert.deepEqual(ids(findStalls({ holder: holder({ cls: 'train', deadlineS: NOW - T.phaseGraceS - 301 }), tickets: [], nowS: NOW }, T)), ['past-deadline']);
  // An owner file read mid-write has no pid: that is not a dead holder.
  assert.deepEqual(findStalls({ holder: holder({ pid: NaN }), tickets: [], nowS: NOW, pidAlive: () => false }, T), []);
  assert.deepEqual(findStalls({ holder: holder({ deadlineS: 0 }), tickets: [], nowS: NOW }, T), []); // --max-hold 0: no deadline
});

test('waiters and no holder for five minutes is a finding', () => {
  const f = findStalls({ holder: null, tickets: [ticket(T.idleS + 1), ticket(30)], nowS: NOW }, T);
  assert.deepEqual(ids(f), ['idle-with-waiters']);
  assert.match(f[0].text, /2 job\(s\)/);
});

test('the same finding is raised once an hour, and a new one at once', () => {
  const seen = {};
  const a = [{ id: 'long-wait:x:1', text: 'a' }];
  assert.equal(unraised(a, seen, NOW).length, 1);
  assert.equal(unraised(a, seen, NOW + 600).length, 0);
  assert.equal(unraised([...a, { id: 'dead-holder:y:2', text: 'b' }], seen, NOW + 700).length, 1);
  assert.equal(unraised(a, seen, NOW + 3601).length, 1);
  unraised([], seen, NOW + 3601 + 86401);
  assert.deepEqual(seen, {});
});

test('thresholds read the environment in minutes and ignore junk', () => {
  assert.deepEqual(thresholds({ OPENWOP_WATCHDOG_WAIT_MIN: '10', OPENWOP_WATCHDOG_LIGHT_WAIT_MIN: 'x', OPENWOP_WATCHDOG_IDLE_MIN: '' }), { waitS: 600, lightWaitS: 1800, idleS: 300, leaseTtlS: 120, phaseGraceS: 3600 });
  assert.ok(iso(NOW).endsWith('Z'));
});

// ADR 1253 P5: "no stall over 15 min unalerted" needs the alert to leave this Mac.
test('a bus note for a finding cannot trigger bus-actions.sh', () => {
  const n = busNote({ id: 'long-wait:x:1', text: 'casavoga:train (train) has waited 95 min; the holder holds it, ready to lift or rebase, void' }, 'MacBook-Pro-48');
  assert.equal(n.kind, 'note'); assert.equal(n.to, '*');
  assert.doesNotMatch(n.re, /\d/);                                         // bus-actions takes PR numbers from `re`
  assert.doesNotMatch(n.text, /\b(ready|void|hold|lift(ed)?|rebase)\b/i); // ...and its intent from these words
  assert.match(n.text, /^MacBook-Pro-48: casavoga:train/);
});

test('--bus posts each new finding to the bus once, and not again within the hour', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-bus-'));
  const slot = path.join(tmp, 'slot'); const queue = path.join(tmp, 'queue'); const bin = path.join(tmp, 'bin'); const bus = path.join(tmp, 'bus');
  for (const d of [queue, bin, bus]) fs.mkdirSync(d, { recursive: true });
  // No holder and one waiter queued for 10 min: an idle-with-waiters finding.
  fs.writeFileSync(path.join(queue, 't1'), `repo:check waiting since ${new Date(Date.now() - 600e3).toISOString()} class=agent aged=fifo`);
  // The release bus writes with `gcloud storage cp <file> gs://.../events/<name>`: keep the body.
  fs.writeFileSync(path.join(bin, 'gcloud'), `#!/usr/bin/env bash\nif [ "$1" = storage ] && [ "$2" = cp ]; then cp "$3" "${bus}/$(basename "$4")"; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, OPENWOP_HEAVY_SLOT_DIR: slot, OPENWOP_HEAVY_QUEUE_DIR: queue, OPENWOP_HEAVY_STATE_DIR: path.join(tmp, 'state'), OPENWOP_RELEASE_BUS: 'on', OPENWOP_RELEASE_BUS_BUCKET: 'test-bucket' };
  const run = () => { try { execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'pipeline-watchdog.mjs'), '--bus'], { env, encoding: 'utf8' }); } catch (e) { return e.status; } return 0; };
  assert.equal(run(), 1);                                                  // a finding: exit 1
  const notes = () => fs.readdirSync(bus).map((f) => JSON.parse(fs.readFileSync(path.join(bus, f), 'utf8'))).filter((e) => e.kind === 'note');
  assert.equal(notes().length, 1);
  assert.equal(notes()[0].re, 'heavy-slot stall');
  assert.match(notes()[0].text, /nobody holds the slot/);
  run();
  assert.equal(notes().length, 1);                                         // same finding within the hour: not again
  fs.rmSync(tmp, { recursive: true, force: true });
});

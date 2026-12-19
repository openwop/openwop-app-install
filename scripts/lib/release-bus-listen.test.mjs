// node --test scripts/lib/release-bus-listen.test.mjs   (ADR 0991 D10; no network, no gcloud)
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { noteFor, fromSelf, notesIn, stampMinus, stampOf, takeOver } from './release-bus-listen.mjs';

const BUS = fileURLToPath(new URL('./release-bus.mjs', import.meta.url));

test('addresses: names match on any machine, roles only on their own', () => {
  const rm = ['openwop-app-76', 'release-manager'];
  assert.equal(noteFor({ to: '*' }, rm, 'Air'), true);
  assert.equal(noteFor({ to: 'openwop-app-76' }, rm, 'Air'), true);
  assert.equal(noteFor({ to: 'openwop-app-76@Pro' }, rm, 'Air'), true, 'a plain name keeps the old any-host match');
  assert.equal(noteFor({ to: 'release-manager@Air' }, rm, 'Air'), true);
  assert.equal(noteFor({ to: 'release-manager@Pro' }, rm, 'Air'), false, 'another machine\'s release manager');
  assert.equal(noteFor({ to: 'release-manager' }, rm, 'Air'), true, 'every release manager');
  assert.equal(noteFor({ to: 'release-manager@Air' }, ['decktalk-4a'], 'Air'), false, 'a role is not a name');
  assert.equal(noteFor({ to: 'decktalk-4a' }, rm, 'Air'), false);
});

test('a reader never wakes on its own note', () => {
  assert.equal(fromSelf({ from: 'openwop-app-76@Air' }, ['openwop-app-76'], 'Air'), true);
  assert.equal(fromSelf({ from: 'openwop-app-76@Pro' }, ['openwop-app-76'], 'Air'), false);
  const text = [
    JSON.stringify({ kind: 'note', from: 'openwop-app-76@Air', to: '*', text: 'mine' }),
    JSON.stringify({ kind: 'note', from: 'hyvefloor@Air', to: 'release-manager@Air', text: 'relay this' }),
    JSON.stringify({ kind: 'gate', phase: 'start' }),
    'not json',
  ].join('\n');
  assert.deepEqual(notesIn(text, ['openwop-app-76', 'release-manager'], 'Air').map((n) => n.text), ['relay this']);
});

test('the look-back stamp steps back across midnight', () => {
  assert.equal(stampOf('events/20261211T000030Z-Air-abc.json'), '20261211T000030Z');
  assert.equal(stampMinus('20261211T000030Z', 120_000), '20261210T235830Z');
});

function runWait(dir, args) {
  const child = spawn(process.execPath, [BUS, 'wait', ...args], {
    env: { ...process.env, OPENWOP_RELEASE_BUS_SPOOL: dir, OPENWOP_RELEASE_BUS_LISTENER: 'off', OPENWOP_RELEASE_BUS_HOST: 'Air', OPENWOP_RELEASE_BUS: '' },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  // A wait that never gets its note must FAIL, not hang the suite: kill it after 8 s.
  const timer = setTimeout(() => { out += '\n[test: wait never returned]'; child.kill('SIGKILL'); }, 8000);
  const done = new Promise((resolve) => child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); }));
  return { child, done, out: () => out };
}
const until = async (fn, ms = 5000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };

test('wait blocks until a note for it lands, prints it, exits 0; nothing between waits is lost', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bus-wait-'));
  try {
    writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'note', to: '*', text: 'before the first wait' })}\n`);
    const w = runWait(dir, ['--for', 'openwop-app-76,release-manager']);
    await until(() => w.out().includes('waiting for notes'));
    assert.equal(readdirSync(join(dir, 'waiters')).length, 1, 'registered as a waiter');
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'note', from: 'x@Pro', to: 'release-manager@Pro', text: 'not ours' })}\n`);
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'note', from: 'hyvefloor@Air', to: 'release-manager@Air', re: 'relay decktalk-4a', text: 'RELAY REQUEST' })}\n`);
    const { code, out } = await w.done;
    assert.equal(code, 0);
    assert.match(out, /1 note for openwop-app-76, release-manager/);
    assert.match(out, /RELAY REQUEST/);
    assert.doesNotMatch(out, /not ours|before the first wait/);
    assert.equal(readdirSync(join(dir, 'waiters')).length, 0, 'deregistered');

    // A note that lands while nobody waits is delivered by the next wait.
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ kind: 'note', from: 'b@Air', to: '*', text: 'while away' })}\n`);
    const w2 = runWait(dir, ['--for', 'release-manager,openwop-app-76']);
    const r2 = await w2.done;
    assert.match(r2.out, /while away/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a note written just before the spool rotates is still delivered', async () => {
  const { renameSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'bus-wait-'));
  try {
    const spool = join(dir, 'events.jsonl');
    writeFileSync(spool, `${JSON.stringify({ kind: 'gate' })}\n`.repeat(50));
    const w = runWait(dir, ['--for', 'app-9']);
    await until(() => w.out().includes('waiting for notes'));
    // The note lands, and the listener rotates before the waiter reads it.
    appendFileSync(spool, `${JSON.stringify({ kind: 'note', from: 'x@Air', to: 'app-9', text: 'just before rotation' })}\n`);
    renameSync(spool, `${spool}.1`);
    writeFileSync(spool, `${JSON.stringify({ kind: 'gate' })}\n`);
    const { out } = await w.done;
    assert.match(out, /just before rotation/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a rotation is seen even when the new spool has grown past the old offset', async () => {
  const { renameSync, statSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'bus-wait-'));
  try {
    const spool = join(dir, 'events.jsonl');
    writeFileSync(spool, `${JSON.stringify({ kind: 'gate' })}\n`.repeat(20));
    // A first wait sets the cursor, then exits on its note.
    const w1 = runWait(dir, ['--for', 'app-9']);
    await until(() => w1.out().includes('waiting for notes'));
    appendFileSync(spool, `${JSON.stringify({ kind: 'note', from: 'x@Air', to: 'app-9', text: 'first' })}\n`);
    await w1.done;
    const offset = statSync(spool).size;
    // While nobody waits: a note lands in the old file, the spool rotates, and the new spool
    // starts with a note and grows past the old offset before the next wait looks.
    appendFileSync(spool, `${JSON.stringify({ kind: 'note', from: 'x@Air', to: 'app-9', text: 'tail of the old spool' })}\n`);
    renameSync(spool, `${spool}.1`);
    writeFileSync(spool, `${JSON.stringify({ kind: 'note', from: 'x@Air', to: 'app-9', text: 'head of the new spool' })}\n${JSON.stringify({ kind: 'gate' })}\n`);
    appendFileSync(spool, `${JSON.stringify({ kind: 'gate' })}\n`.repeat(40));
    assert.ok(statSync(spool).size > offset, 'the new spool is past the old offset');
    const { out } = await runWait(dir, ['--for', 'app-9']).done;
    assert.match(out, /tail of the old spool/);
    assert.match(out, /head of the new spool/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a dead listener\'s lock is taken over by rename; a live one is put back', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'bus-lock-'));
  try {
    const lockFile = join(dir, 'listener.json');
    const dead = spawn(process.execPath, ['-e', '']);
    const deadPid = await new Promise((r) => dead.on('exit', () => r(dead.pid)));
    const mine = JSON.stringify({ pid: process.pid });
    const take = () => { try { writeFileSync(lockFile, mine, { flag: 'wx' }); return true; } catch { return false; } };

    writeFileSync(lockFile, JSON.stringify({ pid: deadPid }));
    assert.equal(takeOver(lockFile, take), true, 'a dead lock is taken over');
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, process.pid);

    // Another starter already replaced the dead lock with its own live one: put it back, stand down.
    const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: live.pid }));
      assert.equal(takeOver(lockFile, take), false, 'a live lock is not taken');
      assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, live.pid, 'and it is put back');
    } finally { live.kill(); }
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.stale')), [], 'no stale files left behind');
    assert.ok(existsSync(lockFile));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OPENWOP_RELEASE_BUS=off makes wait a no-op', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bus-wait-'));
  try {
    const child = spawn(process.execPath, [BUS, 'wait', '--for', 'x'], { env: { ...process.env, OPENWOP_RELEASE_BUS: 'off', OPENWOP_RELEASE_BUS_SPOOL: dir } });
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

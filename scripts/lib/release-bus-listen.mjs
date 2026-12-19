/**
 * release-bus-listen.mjs: push-style delivery for the release bus (ADR 0991 D10).
 *
 * Sessions do not read the bus, and polling it from a model loop costs a turn per look. This
 * moves the looking out of the model:
 *
 *   listen   ONE process per machine. Mirrors new bus events into a local spool every few
 *            seconds through the storage JSON API (0.2 s a look, no gcloud Python start-up),
 *            and writes presence/<host>.json so other machines (and hyvefloor) can see who is
 *            listening here. Started on demand by `wait`; exits by itself 30 min after the last
 *            waiter goes. Zero model tokens.
 *   wait     What a session runs in the background: blocks (fs.watch on the spool, no polling
 *            loop in the model) until a note for one of its names arrives, prints it, exits 0.
 *            The exit wakes the session; it acts, then runs `wait` again. A per-name cursor
 *            means nothing that lands between two waits is lost.
 *   who      Who is listening on each machine, from presence/*.json.
 *
 * Addresses: a note to `release-manager@<host>` is for the release manager on THAT machine
 * only; `release-manager` alone is for every release manager; `*` is for everyone; any other
 * `<name>` or `<name>@<host>` matches `<name>` on any machine, as before.
 *
 * Like the rest of the bus it is ADVISORY and fail-open: no auth or no network just means no
 * notes arrive; nothing here ever blocks a release. A note asks; it never approves.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, readSync,
  renameSync, statSync, unlinkSync, watch, writeFileSync,
} from 'node:fs';
import { homedir, hostname, setPriority } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ROLES, noteForAt } from './release-bus.mjs';

export { ROLES };
const API = 'https://storage.googleapis.com/storage/v1';
const UPLOAD = 'https://storage.googleapis.com/upload/storage/v1';
const SPOOL_MAX = 5 * 1024 * 1024;
const PRESENCE_EVERY_MS = 10 * 60_000;
const IDLE_EXIT_MS = 30 * 60_000;
const LOOKBACK_MS = 2 * 60_000; // re-list this far behind the cursor: uploads can land late
// FAIL-OPEN, documented: an event whose fetch fails is retried on each pass while it is inside
// this look-back; once the cursor is more than 2 minutes past it, it is dropped, never spooled.
// The bus is advisory (ADR 0991): a dropped note is still readable with `notes`.

// ── pure helpers (tested) ────────────────────────────────────────────────────

/** Is note `n` for any of `names` (a reader on `host`)? See "Addresses" above. One copy: release-bus.mjs. */
export const noteFor = noteForAt;

/** A note this reader sent itself never wakes it. */
export function fromSelf(n, names, host) {
  const [fromName, fromHost] = String(n?.from ?? '').split('@');
  return names.some((name) => String(name).split('@')[0] === fromName) && (!fromHost || fromHost === host);
}

/** `events/20261211T170200Z-host-abc.json` → the stamp, for the look-back window. */
export const stampOf = (name) => (String(name).match(/events\/(\d{8}T\d{6}Z)/) || [])[1] || null;
export const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
export const stampMinus = (s, ms) => {
  const m = String(s).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) return s;
  return stamp(new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - ms));
};

/** Parse spool lines from `text`, keeping only notes for the reader. */
export function notesIn(text, names, host) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.kind === 'note' && noteFor(e, names, host) && !fromSelf(e, names, host)) out.push(e);
  }
  return out;
}

export function formatNote(n) {
  return [`--- note ${n.at ?? '?'} from ${n.from ?? n.host ?? '?'} to ${n.to ?? '*'} [${n.re ?? ''}]`, String(n.text ?? '').trimEnd(), '--- end'].join('\n');
}

// ── spool ────────────────────────────────────────────────────────────────────
export function spoolDir(bucket) {
  const d = process.env.OPENWOP_RELEASE_BUS_SPOOL || join(homedir(), '.cache', 'openwop-release-bus', bucket);
  for (const sub of ['', 'waiters', 'cursors']) mkdirSync(join(d, sub), { recursive: true });
  return d;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const log = (...a) => console.log(`release-bus: ${a.join(' ')}`);

export function liveWaiters(dir) {
  const out = [];
  for (const f of readdirSync(join(dir, 'waiters'))) {
    const w = readJson(join(dir, 'waiters', f));
    if (w && alive(w.pid)) out.push(w);
    else try { unlinkSync(join(dir, 'waiters', f)); } catch { /* gone */ }
  }
  return out;
}

function listenerPid(dir) {
  const l = readJson(join(dir, 'listener.json'));
  return l && alive(l.pid) ? l.pid : null;
}

// ── listen ───────────────────────────────────────────────────────────────────
function accessToken() {
  const r = spawnSync('gcloud', ['auth', 'print-access-token', '--quiet'], { encoding: 'utf8', timeout: 20_000 });
  const t = (r.stdout || '').trim();
  if (r.status !== 0 || !t) throw new Error(`no gcloud token (${(r.stderr || r.error?.message || '').split('\n')[0]})`);
  return t;
}

async function gcs(url, token, init = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15_000);
  try {
    return await fetch(url, { ...init, signal: ctl.signal, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  } finally { clearTimeout(timer); }
}

export async function listen({ bucket, host, everyS = Number(process.env.OPENWOP_RELEASE_BUS_LISTEN_S) || 12 }) {
  const dir = spoolDir(bucket);
  const lockFile = join(dir, 'listener.json');
  // Two waiters can start a listener at the same moment: the lock is an exclusive create ('wx'),
  // so exactly one wins. A lock left by a dead listener is taken over by RENAME, not unlink: two
  // starters that both saw the dead lock could otherwise each unlink-and-create, the second
  // deleting the first's fresh lock, and two listeners would run.
  const lock = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), host, mode: 'poll', everyS });
  const take = () => { try { writeFileSync(lockFile, lock, { flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } };
  if (!take()) {
    if (listenerPid(dir)) { log(`already listening here (pid ${listenerPid(dir)})`); return; }
    if (!takeOver(lockFile, take)) { log('another listener started first'); return; }
  }
  try { setPriority(10); } catch { /* not permitted: fine */ }
  const release = () => { if (readJson(lockFile)?.pid === process.pid) try { unlinkSync(lockFile); } catch { /* gone */ } };
  process.on('exit', release);
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(0));

  const spool = join(dir, 'events.jsonl');
  const cursorFile = join(dir, 'cursor.json');
  let cursor = readJson(cursorFile)?.name || `events/${stamp(new Date(Date.now() - 10 * 60_000))}`;
  // Seed `seen` from the spool's tail, so a restarted listener does not spool the look-back twice.
  const seen = new Set();
  try { for (const l of readFrom(spool, Math.max(0, statSync(spool).size - 512 * 1024)).text.split('\n')) { const m = l.match(/^\{"name":"([^"]+)"/); if (m) seen.add(m[1]); } } catch { /* no spool yet */ }
  let token = null;
  let tokenAt = 0;
  let lastPresence = 0;
  let presenceKey = '';
  let lastWaiterAt = Date.now();
  let backoff = 0;
  log(`listening for ${bucket} on ${host} every ${everyS}s (spool ${spool})`);

  for (;;) {
    // Still ours? If a live listener holds the lock now, it listens and this one stops; a lock
    // that went missing is taken back.
    const holder = readJson(lockFile)?.pid;
    if (holder !== process.pid) {
      if (holder && alive(holder)) { log(`listener ${holder} holds the lock; stopping`); return; }
      if (!take() && !takeOver(lockFile, take)) { log('lost the lock; stopping'); return; }
    }
    try {
      if (!token || Date.now() - tokenAt > 40 * 60_000) { token = accessToken(); tokenAt = Date.now(); }
      // New events since the cursor, a little behind it in case an upload landed late.
      const from = `events/${stampMinus(stampOf(cursor) || stamp(), LOOKBACK_MS)}`;
      let page = '';
      const names = [];
      do {
        const q = new URLSearchParams({ prefix: 'events/', startOffset: from, fields: 'items(name),nextPageToken', maxResults: '500', ...(page ? { pageToken: page } : {}) });
        const r = await gcs(`${API}/b/${bucket}/o?${q}`, token);
        if (r.status === 401) { token = null; throw new Error('token expired'); }
        if (!r.ok) throw new Error(`list ${r.status}`);
        const j = await r.json();
        for (const it of j.items || []) if (!seen.has(it.name)) names.push(it.name);
        page = j.nextPageToken || '';
      } while (page);
      for (const name of names.sort()) {
        const r = await gcs(`${API}/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`, token);
        if (!r.ok) continue;
        let e;
        try { e = JSON.parse(await r.text()); } catch { e = null; }
        seen.add(name);
        if (e) appendFileSync(spool, `${JSON.stringify({ name, ...e })}\n`);
        if (name > cursor) cursor = name;
      }
      if (names.length) writeFileSync(cursorFile, JSON.stringify({ name: cursor }));
      if (seen.size > 5000) { const keep = [...seen].sort().slice(-2000); seen.clear(); keep.forEach((n) => seen.add(n)); }
      try { if (statSync(spool).size > SPOOL_MAX) renameSync(spool, `${spool}.1`); } catch { /* none yet */ }

      // Presence: who listens here, rewritten when it changes and every 10 min.
      const waiters = liveWaiters(dir);
      if (waiters.length) lastWaiterAt = Date.now();
      const key = JSON.stringify(waiters.map((w) => [w.names, w.session]).sort());
      if (process.env.OPENWOP_RELEASE_BUS_PRESENCE !== 'off' && (key !== presenceKey || Date.now() - lastPresence > PRESENCE_EVERY_MS)) {
        const body = JSON.stringify({ host, at: new Date().toISOString(), listener: { pid: process.pid, mode: 'poll', everyS }, waiters: waiters.map((w) => ({ names: w.names, session: w.session || null, since: w.since })) });
        const r = await gcs(`${UPLOAD}/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(`presence/${host}.json`)}`, token, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        if (r.ok) { presenceKey = key; lastPresence = Date.now(); }
      }
      if (Date.now() - lastWaiterAt > IDLE_EXIT_MS) { log('no session has waited for 30 min; stopping'); return; }
      backoff = 0;
    } catch (err) {
      backoff = Math.min(60, backoff ? backoff * 2 : 5);
      log(`listen: ${err instanceof Error ? err.message : String(err)}; retrying in ${backoff}s`);
    }
    await new Promise((r) => setTimeout(r, (backoff || everyS) * 1000));
  }
}

/**
 * Take over a lock whose holder is dead. rename() is atomic, so of several starters only one moves
 * a given lock file aside; the mover then checks that what it moved is the dead lock and not a
 * live one another starter took a moment ago. If it moved a live lock it puts it back (link()
 * fails rather than overwrite a newer lock) and stands down.
 */
export function takeOver(lockFile, take) {
  const aside = `${lockFile}.${process.pid}.${Date.now()}.stale`;
  try { renameSync(lockFile, aside); } catch { return take(); } // nothing to move: just try the create
  const moved = readJson(aside);
  if (moved?.pid && moved.pid !== process.pid && alive(moved.pid)) {
    try { linkSync(aside, lockFile); } catch { /* a newer lock is there: leave it */ }
    try { unlinkSync(aside); } catch { /* gone */ }
    return false;
  }
  try { unlinkSync(aside); } catch { /* gone */ }
  return take();
}

// ── wait ─────────────────────────────────────────────────────────────────────
const SELF = fileURLToPath(new URL('./release-bus.mjs', import.meta.url));

function ensureListener(dir, bucket) {
  if (process.env.OPENWOP_RELEASE_BUS_LISTENER === 'off' || listenerPid(dir)) return;
  const out = openSync(join(dir, 'listener.log'), 'a');
  const child = spawn(process.execPath, [SELF, 'listen'], { detached: true, stdio: ['ignore', out, out], env: { ...process.env, OPENWOP_RELEASE_BUS_BUCKET: bucket } });
  child.unref();
  closeSync(out);
}

function readFrom(file, offset) {
  const size = statSync(file).size;
  if (size <= offset) return { text: '', end: size };
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    return { text: buf.toString('utf8'), end: size };
  } finally { closeSync(fd); }
}

/**
 * Block until a note for one of `names` arrives; print it and resolve. `minutesBack` also
 * delivers notes already in the spool from the last N minutes (first run only).
 */
export async function wait({ bucket, host, names, session, minutesBack = 0, maxHours = 0 }) {
  const dir = spoolDir(bucket);
  const spool = join(dir, 'events.jsonl');
  if (!existsSync(spool)) writeFileSync(spool, '');
  const key = [...names].sort().join(',').replace(/[^\w.,@-]/g, '_');
  const cursorFile = join(dir, 'cursors', `${key}.json`);
  const me = join(dir, 'waiters', `${process.pid}.json`);
  writeFileSync(me, JSON.stringify({ pid: process.pid, ppid: process.ppid, names, session: session || null, since: new Date().toISOString(), host }));
  const done = () => { try { unlinkSync(me); } catch { /* gone */ } };
  process.on('exit', done);
  ensureListener(dir, bucket);

  const saved = readJson(cursorFile);
  let offset = saved?.offset;
  // The spool's inode marks which file the offset is in. A size check alone misses a rotation
  // when the new spool has already grown past the old offset: the wait would skip the old
  // file's tail and the new file's head.
  let ino = saved?.ino ?? null;
  let firstRun = offset == null;
  if (offset == null) { const st = statSync(spool); offset = st.size; ino = st.ino; }
  if (firstRun && minutesBack > 0) offset = 0;
  const cutoff = firstRun && minutesBack > 0 ? new Date(Date.now() - minutesBack * 60_000).toISOString() : null;

  log(`waiting for notes to ${names.join(', ')} on ${host} (listener ${listenerPid(dir) || 'starting'})`);
  return new Promise((resolve) => {
    let busy = false;
    const check = () => {
      if (busy) return;
      busy = true;
      try {
        let rotated = '';
        const st = statSync(spool);
        if (ino != null ? st.ino !== ino : st.size < offset) {
          // The listener rotated the spool (events.jsonl → events.jsonl.1): finish the old file from
          // our offset first, so a note written just before the rotation is not lost. Only if .1 is
          // the file our offset is in (with an old cursor that has no inode, assume it is).
          try {
            if (ino == null || statSync(`${spool}.1`).ino === ino) rotated = readFrom(`${spool}.1`, offset).text;
          } catch { /* no old file */ }
          offset = 0;
        }
        ino = st.ino;
        const read = readFrom(spool, offset);
        const text = rotated + read.text;
        const end = read.end;
        const hits = notesIn(text, names, host).filter((n) => !cutoff || String(n.at) >= cutoff);
        offset = end;
        firstRun = false;
        writeFileSync(cursorFile, JSON.stringify({ offset, ino }));
        if (hits.length) {
          log(`${hits.length} note${hits.length === 1 ? '' : 's'} for ${names.join(', ')}`);
          for (const n of hits) console.log(formatNote(n));
          console.log(`Act on ${hits.length === 1 ? 'it' : 'them'}, then wait again: node scripts/lib/release-bus.mjs wait --for ${names.join(',')}`);
          cleanup();
          resolve(hits);
        }
      } catch (err) {
        log(`wait: ${err instanceof Error ? err.message : String(err)}`);
      } finally { busy = false; }
    };
    const watcher = watch(dir, (_, f) => { if (!f || String(f).startsWith('events.jsonl')) check(); });
    // Belt and braces: fs.watch can miss events on some filesystems. Also notice when the
    // session that started us is gone (we get re-parented to launchd/init) and stop.
    const tick = setInterval(() => {
      if (process.ppid === 1) { log('the session that started this wait is gone; stopping'); cleanup(); resolve([]); return; }
      ensureListener(dir, bucket);
      check();
    }, 30_000);
    const limit = maxHours > 0 ? setTimeout(() => { log(`no note in ${maxHours} h; stopping`); cleanup(); resolve([]); }, maxHours * 3_600_000) : null;
    function cleanup() { watcher.close(); clearInterval(tick); if (limit) clearTimeout(limit); done(); }
    check();
  });
}

// ── who ──────────────────────────────────────────────────────────────────────
export async function who({ bucket }) {
  const token = accessToken();
  const q = new URLSearchParams({ prefix: 'presence/', fields: 'items(name)' });
  const r = await gcs(`${API}/b/${bucket}/o?${q}`, token);
  if (!r.ok) throw new Error(`list ${r.status}`);
  const items = (await r.json()).items || [];
  if (!items.length) { log('nobody has announced a listener yet'); return []; }
  const out = [];
  for (const it of items) {
    const p = await (await gcs(`${API}/b/${bucket}/o/${encodeURIComponent(it.name)}?alt=media`, token)).json().catch(() => null);
    if (!p) continue;
    const age = Math.round((Date.now() - Date.parse(p.at)) / 60_000);
    const fresh = age <= 25;
    out.push({ ...p, fresh });
    console.log(`${fresh ? 'LISTENING' : 'STALE    '} ${p.host} · ${age} min ago · ${(p.waiters || []).map((w) => w.names.join('/')).join(', ') || 'no session waiting'}`);
  }
  return out;
}

export const HOST = (process.env.OPENWOP_RELEASE_BUS_HOST || hostname()).split('.')[0];

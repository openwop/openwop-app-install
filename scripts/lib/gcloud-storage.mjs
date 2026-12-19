#!/usr/bin/env node
/**
 * gcloud-storage.mjs — run ONE `gcloud storage …` call that cannot leave
 * worker processes behind.
 *
 * WHY. MEASURED on MacBook-Pro-48, 2026-12-01: 147 Python processes running
 * `multiprocessing.spawn spawn_main` / `multiprocessing.resource_tracker`,
 * ~2.9 GB RSS, 98 orphaned to launchd (ppid 1), the oldest 19 days old. They
 * were `gcloud storage` workers: gcloud runs transfers in parallel with
 * multiprocessing (spawn on macOS), and the release-bus callers kill gcloud on
 * a timeout. A kill reaches only the parent, so its workers survive it.
 *
 * Two fixes, both here so no caller can forget one:
 *   1. `storage/process_count=1` and `storage/thread_count=1`. gcloud's own
 *      docs (`gcloud topic configurations`): "When process_count and
 *      thread_count are both 1, commands use sequential execution." Bus objects
 *      are a few hundred bytes, so parallelism bought nothing. MEASURED: a real
 *      `cp gs://… ./f` spawns a resource_tracker plus two spawn_main workers by
 *      default, and only the resource_tracker with these two set.
 *   2. gcloud runs as the leader of its own process group. On a timeout, or when
 *      this helper is signalled, the WHOLE group gets SIGTERM and then SIGKILL;
 *      after a normal exit, whatever is left of the group (orphans by then) gets
 *      SIGKILL.
 *
 * CLI:  node scripts/lib/gcloud-storage.mjs <timeout-ms> <storage args…>
 *       Runs `gcloud storage <args…>` with inherited stdio. Exit status is
 *       gcloud's; 124 on a timeout; 127 when there is no gcloud on PATH.
 * JS:   gcloudStorageSync(args, { timeoutMs, input, maxBuffer }) — the same
 *       through spawnSync; returns { status, stdout, stderr, timedOut, noGcloud }.
 *
 * Shell callers: `node "$ROOT/scripts/lib/gcloud-storage.mjs" 30000 ls gs://…`.
 * Only SIGKILL of THIS helper can still strand the group, because nothing can
 * catch it; every other way out goes through `stop()`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './entry-module.mjs';

const SELF = fileURLToPath(import.meta.url);
/** How long a group gets between SIGTERM and SIGKILL. */
const GRACE_MS = 500;
export const TIMEOUT_STATUS = 124;
export const NO_GCLOUD_STATUS = 127;

/** The environment every `gcloud storage` call runs with: sequential, no worker pool. */
export function storageEnv(env = process.env) {
  return { ...env, CLOUDSDK_STORAGE_PROCESS_COUNT: '1', CLOUDSDK_STORAGE_THREAD_COUNT: '1' };
}

/** Synchronous form for scripts written around spawnSync (release-bus.mjs). */
export function gcloudStorageSync(args, { timeoutMs = 10_000, input, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const ms = Math.max(1, Math.floor(timeoutMs));
  // The backstop only fires if the helper itself wedges; its SIGTERM still
  // reaches the helper's handler, which takes the group down with it.
  const r = spawnSync(process.execPath, [SELF, String(ms), ...args], {
    encoding: 'utf8', input, maxBuffer, timeout: ms + GRACE_MS + 2_000,
  });
  const timedOut = r.status === TIMEOUT_STATUS || r.signal != null || r.error?.code === 'ETIMEDOUT';
  return {
    status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error,
    timedOut, noGcloud: r.status === NO_GCLOUD_STATUS,
  };
}

function main(argv) {
  const [msArg, ...args] = argv;
  const ms = Number(msArg);
  if (!Number.isFinite(ms) || ms <= 0 || args.length === 0) {
    process.stderr.write('usage: gcloud-storage.mjs <timeout-ms> <storage args…>\n');
    process.exit(2);
  }
  const child = spawn('gcloud', ['storage', ...args], { stdio: 'inherit', env: storageEnv(), detached: true });
  let done = false;
  const group = (sig) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, sig); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  };
  // Stop the whole group, then exit with `code`. TERM first so gcloud can tidy
  // up; KILL after the grace whatever happens, because the leader can exit
  // before its workers do and they are still in the group.
  const stop = (code, why) => {
    if (done) return;
    done = true;
    if (why) process.stderr.write(`gcloud-storage: ${why}\n`);
    group('SIGTERM');
    setTimeout(() => { group('SIGKILL'); process.exit(code); }, GRACE_MS);
  };
  const timer = setTimeout(() => stop(TIMEOUT_STATUS, `timed out after ${ms} ms`), ms);
  for (const [sig, n] of [['SIGTERM', 15], ['SIGINT', 2], ['SIGHUP', 1]]) process.on(sig, () => stop(128 + n));
  child.on('error', (e) => {
    clearTimeout(timer);
    if (e.code === 'ENOENT') { process.stderr.write('gcloud-storage: no gcloud\n'); process.exit(NO_GCLOUD_STATUS); }
    stop(1, e.message);
  });
  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    if (done) return;
    done = true;
    // The leader is gone; anything still in its group is an orphan worker.
    group('SIGKILL');
    process.exit(code ?? 128 + (signal === 'SIGINT' ? 2 : 15));
  });
}

if (isEntryModule(import.meta.url)) main(process.argv.slice(2));

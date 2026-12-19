// ADR 1237 — the REMOTE PROVER: proofs travel between machines with no route
// between them, through a prefix in the release bus bucket.
//
//   <store>/<host>/            one prefix per machine, written only by that machine
//   <store>/<host>/STORE.json  its manifest: every footprint it holds, with sha256,
//                              written LAST (exportStore), so a reader that finds a
//                              manifest finds everything it lists
//   default <store>: gs://openwop-dev-release-queue/tracegate-proofs (a prefix in the
//   existing bucket; this creates no bucket and no other resource)
//
// ROLE, per machine (env OPENWOP_DAEMON_ROLE, else ledger config.json
// `proofs.role`, else `local`):
//   local     today's behaviour: nothing is published or fetched
//   prover    the daemon publishes this ledger's proofs after each tick
//   consumer  the daemon fetches every OTHER host's proofs before each tick, and
//             every gate (ci.sh tg_begin, so merge-train.sh too) before it selects
//   both      both
//
// FAIL-OPEN AND LOUD. Unauthenticated gcloud, an unreachable bucket, a timeout, a
// download that stops part-way: each prints one `tracegate remote:` line on stderr
// and imports NOTHING from that host (a partial download is never imported). The
// gate never waits on it beyond OPENWOP_TRACEGATE_REMOTE_TIMEOUT_S per call.
//
// SAFETY: an imported footprint goes through importStore, which applies every rule
// a local one meets (72 h, tombstones, a content proof, modsVersion, blobs), and
// decide() then judges it like any other (node version EXACTLY equal, lockfile,
// the content rule). The audit samples imported verdicts like local ones, and a
// MISS on one names its origin host in the misses log.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_STORE = 'gs://openwop-dev-release-queue/tracegate-proofs';
export const ROLES = ['local', 'prover', 'consumer', 'both'];

/** Does `version` (process.version) satisfy an .nvmrc text ("22", "22.13", "v22.13.1")? */
export function nodeMatchesNvmrc(version, nvmrc) {
  const want = String(nvmrc ?? '').trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!want) return { ok: false, why: `.nvmrc "${String(nvmrc ?? '').trim()}" is not a version` };
  const have = String(version).match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!have) return { ok: false, why: `node ${version} is not a version` };
  for (let i = 1; i <= 3; i++) if (want[i] !== undefined && want[i] !== have[i]) return { ok: false, why: `node ${version} does not match .nvmrc ${want[0]}` };
  return { ok: true };
}

export function makeRemote(c) {
  // c: { host, ledger, root, config(), exportStore(o), importStore(o) }
  const say = (m) => process.stderr.write(`tracegate remote: ${m}\n`);
  const gcloudBin = () => process.env.OPENWOP_TRACEGATE_GCLOUD || 'gcloud';
  const timeoutMs = () => 1000 * Number(process.env.OPENWOP_TRACEGATE_REMOTE_TIMEOUT_S || 180);
  const gc = (args, opts = {}) => execFileSync(gcloudBin(), args, { encoding: 'utf8', timeout: timeoutMs(), stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  function role() {
    const r = process.env.OPENWOP_DAEMON_ROLE || c.config().proofs?.role || 'local';
    if (!ROLES.includes(r)) { say(`unknown role "${r}" (${ROLES.join('|')}) — acting as local`); return 'local'; }
    return r;
  }
  const storeRoot = () => (process.env.OPENWOP_TRACEGATE_PROOF_STORE || c.config().proofs?.store || DEFAULT_STORE).replace(/\/+$/, '');
  const prefixOf = (h) => `${storeRoot()}/${h}`;
  // Any credential gcloud holds counts: a user login, or a service account made
  // active with `gcloud auth activate-service-account` (the bucket-only account a
  // prover such as the WSL2 PC uses). print-access-token answers for both.
  /** mkdir is atomic: the lock is a directory holding its owner's pid. A lock whose
   *  owner is gone, or older than 4 timeouts, is stale and taken over. */
  function takeLock(dir) {
    for (let i = 0; i < 2; i++) {
      try { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'pid'), String(process.pid)); return true; } catch { /* held */ }
      let pid = 0, age = 0; try { pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); age = Date.now() - fs.statSync(dir).mtimeMs; } catch { /* half-made */ }
      let alive = false; if (pid > 0) try { process.kill(pid, 0); alive = true; } catch { /* gone */ }
      if ((alive && age < 4 * timeoutMs()) || (!pid && age < 10_000)) return false; // held, or being made
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return false;
  }
  function authOk() {
    try { gc(['auth', 'print-access-token']); return true; } catch { return false; }
  }

  /** Prover: this ledger's proofs to <store>/<host>/. */
  function publish(o = {}) {
    const r = role();
    if (!o.force && r !== 'prover' && r !== 'both') return { skipped: 'role', role: r };
    let nvmrc = null; try { nvmrc = fs.readFileSync(path.join(c.root, '.nvmrc'), 'utf8'); } catch { /* none */ }
    const nm = nvmrc === null ? { ok: true } : nodeMatchesNvmrc(process.version, nvmrc);
    // A verdict proven under another node is unusable on a machine that gates under
    // .nvmrc's, and a Homebrew node can shadow nvm's (the 2026-11-30 trap): refuse.
    if (!nm.ok) { say(`NOT publishing: ${nm.why} (put the .nvmrc node first on PATH)`); return { refused: 'node', why: nm.why }; }
    if (!authOk()) { say(`NOT publishing: gcloud is not authenticated (run \`gcloud auth login\`); nothing was uploaded`); return { skipped: 'auth' }; }
    try {
      const res = c.exportStore({ to: prefixOf(c.host) });
      return { published: res.fps, to: prefixOf(c.host) };
    } catch (e) {
      say(`publish to ${prefixOf(c.host)} FAILED (${String(e.message).split('\n')[0]}); the previous manifest still stands, so readers see the last complete publish`);
      return { failed: String(e.message).split('\n')[0] };
    }
  }

  /** Consumer: every other host's proofs into this ledger. */
  function fetchAll(o = {}) {
    const r = role();
    if (!o.force && r !== 'consumer' && r !== 'both') return { skipped: 'role', role: r };
    if (!authOk()) { say(`NOT importing: gcloud is not authenticated (run \`gcloud auth login\`); this gate uses local verdicts only`); return { skipped: 'auth' }; }
    let hosts;
    try {
      hosts = gc(['storage', 'ls', `${storeRoot()}/`]).split('\n').map((l) => l.trim()).filter((l) => l.endsWith('/'))
        .map((l) => l.replace(/\/+$/, '').split('/').pop()).filter((h) => h && h !== c.host);
    } catch (e) { say(`cannot list ${storeRoot()}/ (${String(e.message).split('\n')[0]}); importing nothing`); return { failed: 'list' }; }
    const out = { hosts: {}, taken: 0 };
    for (const h of hosts) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-remote-'));
      try {
        // The manifest FIRST: everything it lists was uploaded before it.
        try { gc(['storage', 'cp', `${prefixOf(h)}/STORE.json`, path.join(tmp, 'STORE.json')]); }
        catch { say(`${h}: no manifest yet (nothing published, or a first publish in progress) — skipped`); out.hosts[h] = { skipped: 'no-manifest' }; continue; }
        let manifest; try { manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'STORE.json'), 'utf8')); } catch { manifest = null; }
        if (!manifest || manifest.format !== 1 || !manifest.files) { say(`${h}: manifest unreadable or of another format — skipped`); out.hosts[h] = { skipped: 'manifest' }; continue; }
        // A verdict holds only on the os and cpu it was proven on (native bindings):
        // a linux-x64 prover serves linux-x64 gates, never this Mac.
        if (manifest.platform !== process.platform || manifest.arch !== process.arch) {
          say(`${h}: proves on ${manifest.platform ?? '?'}-${manifest.arch ?? '?'}, this is ${process.platform}-${process.arch} — skipped (its verdicts cannot hold here)`);
          out.hosts[h] = { skipped: 'platform', platform: `${manifest.platform}-${manifest.arch}` }; continue;
        }
        // One import of a host at a time: the daemon and a gate share remote-staging/<host>.
        const lock = path.join(c.ledger, 'remote-staging', `${h}.lock`);
        fs.mkdirSync(path.dirname(lock), { recursive: true });
        if (!takeLock(lock)) { say(`${h}: another import of it is in progress — skipped this time`); out.hosts[h] = { skipped: 'busy' }; continue; }
        try {
        const staging = path.join(c.ledger, 'remote-staging', h);
        fs.mkdirSync(staging, { recursive: true });
        try { gc(['storage', 'rsync', '-r', prefixOf(h), staging]); }
        catch (e) { say(`${h}: download stopped part-way (${String(e.message).split('\n')[0]}) — NOTHING imported from it`); out.hosts[h] = { failed: 'download' }; continue; }
        const res = c.importStore({ from: staging, origin: h, manifest });
        out.hosts[h] = res; out.taken += res.taken;
        } finally { fs.rmSync(lock, { recursive: true, force: true }); }
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
    return out;
  }
  return { role, storeRoot, prefixOf, authOk, publish, fetchAll };
}

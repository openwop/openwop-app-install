/** ADR 0863 D9 static host (2026-12-08): reach a FIXED gate worker — the user's
 * Windows PC under WSL2, provisioned by scripts/remote-gate-wsl-provision.sh —
 * over plain SSH, with no GCE at all: no instance describe/start, no IAP relay, no
 * disabled-flag or budget read. The host is always on, so there is nothing to
 * start; a host that does not answer is a FALLBACK (gate locally) within
 * STATIC_REACH_MS, never a stall and never a red.
 *
 * Selected by OPENWOP_REMOTE_GATE_HOST=user@host[:port] (wins) or `staticHost` in
 * runner.json. The host key is pinned exactly as on the GCE path: the one
 * Ed25519 `publicHostKey` in runner.json becomes the only line of a private
 * known_hosts under a dedicated alias, with StrictHostKeyChecking=yes
 * (remote-gate-ssh.mjs). A different key is refused at once.
 */
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { remoteGateControl, runRemoteGate, sshConnector, WORKER_EXIT } from './remote-gate-controller.mjs';
import { pinnedHostKey, remoteGateSshPlan } from './remote-gate-ssh.mjs';

export const STATIC_REACH_MS = 30_000;
export const HOST_KEY_MISMATCH = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed/i;

/** `user@host[:port]` → { user, host, port }. The account and host rules are the
 * SSH plan's own (remote-gate-ssh.mjs re-checks them); this only splits. */
export function parseStaticHost(spec) {
  assert.equal(typeof spec, 'string', 'static host must be a string');
  const m = /^([a-z_][a-z0-9_-]{0,31})@([A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?$/.exec(spec);
  assert(m, 'static host must be user@host[:port]');
  const port = m[3] === undefined ? 22 : Number(m[3]);
  assert(port >= 1 && port <= 65535, 'static host port');
  return { user: m[1], host: m[2], port };
}

/** The static host spec, or null for the GCE path. */
export function staticHostSpec(config, env = process.env) {
  const spec = env.OPENWOP_REMOTE_GATE_HOST || config?.staticHost;
  return typeof spec === 'string' && spec.length ? spec : null;
}

export function assertStaticRunnerConfig(config) {
  assert(config && typeof config === 'object', 'runner config');
  for (const k of ['runnerId', 'policySha256', 'publicHostKey', 'identityFile']) {
    assert.equal(typeof config[k], 'string', `runner config ${k}`);
  }
  return config;
}

/** The reach bound: STATIC_REACH_MS, or lower (tests) via OPENWOP_REMOTE_GATE_REACH_MS.
 * It can never be raised past 30 s. */
export function reachBoundMs(env = process.env) {
  const v = Number(env.OPENWOP_REMOTE_GATE_REACH_MS);
  return Number.isFinite(v) && v > 0 ? Math.min(v, STATIC_REACH_MS) : STATIC_REACH_MS;
}

function tcpReachable(host, port, ms) {
  return new Promise(resolve => {
    const s = tcpConnect({ host, port });
    const done = err => { clearTimeout(t); s.destroy(); resolve(err); };
    const t = setTimeout(() => done('timed out'), ms);
    s.once('connect', () => done(null));
    s.once('error', e => done(e.code ?? e.message));
  });
}

/** Gate a candidate on the static host. Same outcomes as runRemoteGate, plus
 * `runner` (the runnerId) so merge-train can say where the gate ran. */
export async function runRemoteGateOnStaticHost({ config, hostSpec, reachMs = STATIC_REACH_MS, log = () => {}, ...gate }) {
  const runner = config.runnerId;
  const fallback = reason => ({ verdict: 'fallback', reason, runner });
  let trust;
  try {
    const { user, host, port } = parseStaticHost(hostSpec);
    trust = { runnerId: config.runnerId, policySha256: config.policySha256, publicHostKey: config.publicHostKey,
      hostKey: pinnedHostKey(config.publicHostKey), identityFile: config.identityFile, user, host, port };
    remoteGateSshPlan(trust, '/dev/null'); // every SSH-plan rule (no root account, a literal host, …) before any connection
  } catch (error) { return fallback(`static host config invalid: ${error.message}`); }
  const where = `${trust.host}:${trust.port}`;
  const began = performance.now();
  const left = () => reachMs - (performance.now() - began);

  // 1. TCP: cheap, and bounded even when the network drops packets silently.
  for (let lastErr = null; ;) {
    const remaining = left();
    if (remaining <= 0) return fallback(`remote gate host unreachable (${where}: ${lastErr ?? 'no answer'})`);
    lastErr = await tcpReachable(trust.host, trust.port, Math.min(5000, remaining));
    if (lastErr === null) break;
    if (left() > 0) await delay(Math.min(2000, Math.max(0, left())));
  }

  // 2. SSH: the pinned key and our identity, through a harmless control call. Each
  // probe races the same deadline; on expiry its ssh is killed, so nothing lingers.
  const live = new Set();
  const base = sshConnector({ trust, privateDir: gate.workRoot });
  const probeConnect = () => { const c = base(); live.add(c); c.exit.finally(() => live.delete(c)); return c; };
  for (;;) {
    const remaining = left();
    if (remaining <= 0) return fallback(`remote gate host did not answer SSH in time (${where})`);
    const timer = new AbortController();
    const probe = await Promise.race([
      remoteGateControl({ connect: probeConnect, operation: 'status', spoolRoot: gate.workRoot, requestBytes: Buffer.from('{}') })
        .catch(() => ({ code: WORKER_EXIT.ssh })),
      delay(remaining, { timedOut: true }, { signal: timer.signal }).catch(() => null),
    ]);
    timer.abort();
    if (probe?.timedOut) {
      for (const c of live) c.kill?.();
      return fallback(`remote gate host did not answer SSH in time (${where})`);
    }
    if (probe.code !== WORKER_EXIT.ssh) break;
    // A key that is not the pinned one is a security signal: stop at once.
    if (HOST_KEY_MISMATCH.test(probe.reason ?? '')) return fallback('remote gate host key mismatch');
    log(`static host ${where}: ssh not ready (${String(probe.reason ?? '').slice(0, 120)}); retrying`);
    if (left() > 0) await delay(Math.min(3000, Math.max(0, left())));
  }
  log(`static host ${where} (${runner}) is ready`);
  const outcome = await runRemoteGate({ ...gate, trust, connect: sshConnector({ trust, privateDir: gate.workRoot }), log });
  return { ...outcome, runner };
}

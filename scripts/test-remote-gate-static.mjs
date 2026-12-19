import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseStaticHost, reachBoundMs, runRemoteGateOnStaticHost, STATIC_REACH_MS, staticHostSpec } from './lib/remote-gate-static.mjs';

// ADR 0863 D9 static host (2026-12-08): the fixed WSL worker is reached over plain
// SSH with no gcloud call, an unreachable host is a bounded FALLBACK, a host key
// that is not the pinned one is refused at once, and the GCE path is unchanged.
const SCRIPTS = dirname(fileURLToPath(import.meta.url));

function edKey(fill) {
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}
function privateTmp(prefix) { const d = mkdtempSync(join(tmpdir(), prefix)); chmodSync(d, 0o700); return d; }
const baseConfig = dir => ({ runnerId: 'openwop-ci-wsl-test', policySha256: 'a'.repeat(64), publicHostKey: edKey(7),
  identityFile: join(dir, 'id_missing') });
async function freePort() {
  const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address(); await new Promise(r => s.close(r)); return port;
}

test('host spec: user@host[:port], env wins over runner.json, GCE when neither', () => {
  assert.deepEqual(parseStaticHost('ci@gatepc.tail1234.ts.net'), { user: 'ci', host: 'gatepc.tail1234.ts.net', port: 22 });
  assert.deepEqual(parseStaticHost('ci@100.101.102.103:2222'), { user: 'ci', host: '100.101.102.103', port: 2222 });
  for (const bad of ['gatepc', 'ci@', 'ci@host:0', 'ci@host:70000', 'ci@-oProxyCommand=x', 'ci@host;id', 'Root@host']) {
    assert.throws(() => parseStaticHost(bad), /static host/, bad);
  }
  assert.equal(staticHostSpec({ staticHost: 'ci@a' }, { OPENWOP_REMOTE_GATE_HOST: 'ci@b' }), 'ci@b');
  assert.equal(staticHostSpec({ staticHost: 'ci@a' }, {}), 'ci@a');
  assert.equal(staticHostSpec({ project: 'p' }, {}), null);
  assert.equal(staticHostSpec({}, { OPENWOP_REMOTE_GATE_HOST: '' }), null);
  assert.equal(reachBoundMs({}), STATIC_REACH_MS);
  assert.equal(reachBoundMs({ OPENWOP_REMOTE_GATE_REACH_MS: '1500' }), 1500);
  assert.equal(reachBoundMs({ OPENWOP_REMOTE_GATE_REACH_MS: '600000' }), STATIC_REACH_MS, 'the bound can never be raised past 30 s');
});

test('a root account or a malformed host key is a fallback, never an attempt', async () => {
  const dir = privateTmp('owci-static-');
  try {
    let out = await runRemoteGateOnStaticHost({ config: baseConfig(dir), hostSpec: 'root@127.0.0.1:1', reachMs: 500, workRoot: dir });
    assert.equal(out.verdict, 'fallback'); assert.match(out.reason, /static host config invalid/);
    out = await runRemoteGateOnStaticHost({ config: { ...baseConfig(dir), publicHostKey: 'ssh-rsa AAAA' }, hostSpec: 'ci@127.0.0.1:1', reachMs: 500, workRoot: dir });
    assert.match(out.reason, /static host config invalid/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unreachable (refused port): fallback within the bound, naming the host', async () => {
  const dir = privateTmp('owci-static-'); const port = await freePort();
  try {
    const t0 = performance.now();
    const out = await runRemoteGateOnStaticHost({ config: baseConfig(dir), hostSpec: `ci@127.0.0.1:${port}`, reachMs: 1500, workRoot: dir });
    const ms = performance.now() - t0;
    assert.equal(out.verdict, 'fallback');
    assert.match(out.reason, new RegExp(`host unreachable \\(127\\.0\\.0\\.1:${port}: ECONNREFUSED\\)`));
    assert.equal(out.runner, 'openwop-ci-wsl-test');
    assert(ms >= 1400 && ms < 3500, `bounded by reachMs, took ${Math.round(ms)} ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a host that accepts TCP and never speaks SSH: fallback at the bound, ssh killed, no stall', async () => {
  const dir = privateTmp('owci-static-');
  const sockets = new Set();
  const silent = createServer(s => { sockets.add(s); s.resume(); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  await new Promise(r => silent.listen(0, '127.0.0.1', r));
  try {
    const t0 = performance.now();
    // ssh's own ConnectTimeout is 15 s and its keepalive 45 s: only our deadline keeps this at 2 s.
    const out = await runRemoteGateOnStaticHost({ config: baseConfig(dir), hostSpec: `ci@127.0.0.1:${silent.address().port}`, reachMs: 2000, workRoot: dir });
    const ms = performance.now() - t0;
    assert.equal(out.verdict, 'fallback');
    assert.match(out.reason, /did not answer SSH in time/);
    assert(ms < 3500, `bounded by reachMs, took ${Math.round(ms)} ms`);
    // The killed ssh closes its socket promptly: nothing lingers past the outcome.
    for (let i = 0; i < 40 && sockets.size; i++) await delay(50);
    assert.equal(sockets.size, 0, 'the probe ssh was killed, not left connected');
  } finally { for (const s of sockets) s.destroy(); silent.close(); rmSync(dir, { recursive: true, force: true }); }
});

// A real (unprivileged) sshd with host key A. Pinning key B must be refused at once;
// pinning A with an identity it does not accept must NOT read as a mismatch.
const SSHD = '/usr/sbin/sshd';
test('known_hosts pin: a different host key is refused at once; the right key is not', { skip: !existsSync(SSHD) && 'no /usr/sbin/sshd' }, async t => {
  const dir = privateTmp('owci-static-sshd-');
  const port = await freePort();
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'hostkey')]);
  const realKey = readFileSync(join(dir, 'hostkey.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ');
  writeFileSync(join(dir, 'sshd_config'), [`HostKey ${join(dir, 'hostkey')}`, `PidFile ${join(dir, 'sshd.pid')}`, 'ListenAddress 127.0.0.1',
    'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'AuthorizedKeysFile /dev/null', 'StrictModes no', ''].join('\n'));
  const sshd = spawn(SSHD, ['-D', '-e', '-f', join(dir, 'sshd_config'), '-p', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let sshdErr = ''; sshd.stderr.on('data', d => { sshdErr += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up && sshd.exitCode === null; i++) {
      up = await new Promise(r => { const c = connect({ host: '127.0.0.1', port }); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });
      if (!up) await delay(100);
    }
    if (!up) { t.skip(`an unprivileged sshd would not start here: ${sshdErr.trim().split('\n').pop()}`); return; }
    assert.notEqual(realKey, edKey(7));

    let t0 = performance.now();
    const wrong = await runRemoteGateOnStaticHost({ config: baseConfig(dir), hostSpec: `ci@127.0.0.1:${port}`, reachMs: 10_000, workRoot: dir });
    assert.equal(wrong.verdict, 'fallback');
    assert.equal(wrong.reason, 'remote gate host key mismatch');
    assert(performance.now() - t0 < 8000, 'refused at once, not after the reach bound');

    t0 = performance.now();
    const right = await runRemoteGateOnStaticHost({ config: { ...baseConfig(dir), publicHostKey: realKey }, hostSpec: `ci@127.0.0.1:${port}`, reachMs: 2500, workRoot: dir });
    assert.equal(right.verdict, 'fallback');
    assert.match(right.reason, /did not answer SSH in time/, 'the pinned key authenticated the host; only our identity was refused');
    assert(performance.now() - t0 < 5000);
  } finally { sshd.kill('SIGTERM'); rmSync(dir, { recursive: true, force: true }); }
});

// remote-gate.mjs end to end, with a recording fake gcloud.
function cliFixture() {
  const dir = privateTmp('owci-static-cli-');
  const repo = join(dir, 'repo');
  const git = (...a) => execFileSync('/usr/bin/git', a, { cwd: repo, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: dir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' } }).trim();
  execFileSync('/usr/bin/git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'f'), 'x\n'); git('add', 'f'); git('commit', '-qm', 'c');
  const calls = join(dir, 'gcloud-calls');
  const gcloud = join(dir, 'gcloud');
  writeFileSync(gcloud, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv[2] === 'compute' && process.argv[3] === 'instances' && process.argv[4] === 'describe') {
  process.stdout.write(JSON.stringify({ status: 'RUNNING', metadata: { items: [{ key: 'openwop-ci-disabled', value: 'fixture' }] } }));
}
`);
  chmodSync(gcloud, 0o755);
  const conf = join(dir, 'conf');
  execFileSync('/bin/mkdir', ['-m', '700', conf]);
  return { dir, repo, head: git('rev-parse', 'HEAD'), gcloud, calls, conf };
}
function runCli(f, runner, env = {}) {
  writeFileSync(join(f.conf, 'runner.json'), JSON.stringify(runner));
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [join(SCRIPTS, 'remote-gate.mjs'), 'run', '--repo', f.repo, '--base', f.head], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: '/usr/bin:/bin', HOME: f.dir, OPENWOP_CI_CONFIG_DIR: f.conf, OPENWOP_GCLOUD: f.gcloud, ...env } });
  return { status: r.status, out: JSON.parse(r.stdout || 'null'), ms: performance.now() - t0, stderr: r.stderr };
}
const gceConfig = dir => ({ project: 'p', zone: 'z', instance: 'openwop-ci-gate', ...baseConfig(dir) });

test('CLI, static host: no gcloud command runs at all; unreachable is fallback (exit 3) within the bound', async () => {
  const f = cliFixture(); const port = await freePort();
  try {
    // A full GCE config plus the env var: the static host must still win and gcloud never run.
    const r = runCli(f, gceConfig(f.dir), { OPENWOP_REMOTE_GATE_HOST: `ci@127.0.0.1:${port}`, OPENWOP_REMOTE_GATE_REACH_MS: '1500' });
    assert.equal(r.status, 3, r.stderr);
    assert.equal(r.out.verdict, 'fallback');
    assert.match(r.out.reason, /host unreachable/);
    assert.equal(existsSync(f.calls), false, `gcloud was called: ${existsSync(f.calls) ? readFileSync(f.calls, 'utf8') : ''}`);
    assert(r.ms < 10_000, `took ${Math.round(r.ms)} ms`);
    // runner.json staticHost alone (no env var), with no GCE fields at all.
    const r2 = runCli(f, { ...baseConfig(f.dir), staticHost: `ci@127.0.0.1:${port}` }, { OPENWOP_REMOTE_GATE_REACH_MS: '1000' });
    assert.equal(r2.status, 3, r2.stderr); assert.match(r2.out.reason, /host unreachable/);
    assert.equal(existsSync(f.calls), false);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('CLI, GCE path unchanged: with no static host it reads the instance through gcloud and honours the disabled flag', () => {
  const f = cliFixture();
  try {
    const r = runCli(f, gceConfig(f.dir));
    assert.equal(r.status, 3, r.stderr);
    assert.deepEqual(r.out, { verdict: 'fallback', reason: 'remote gate disabled (fixture)' }, 'same outcome shape as before: no runner field');
    assert.equal(readFileSync(f.calls, 'utf8'), 'compute instances describe openwop-ci-gate --project=p --zone=z --format=json\n');
    // And a GCE config missing its GCE fields is still refused, as before.
    const bad = runCli(f, baseConfig(f.dir));
    assert.notEqual(bad.status, 0); assert.match(bad.stderr, /runner config project/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

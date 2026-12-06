/** Exact preserved pack data plus a CLOSED transport. No engine/admission algorithm. */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACK = 'core.openwop.ai', CHAT = 'core.ai.chatCompletion';
export const OPERATOR = 'user:core-ai-outcome-operator';
export const REGISTRY = 'https://core-ai-outcome.invalid';
export const MODEL = 'gemini-2.5-flash', REF = 'byok:google';
export const DUMMY_KEY = 'core-ai-outcome-local-NOT-a-vendor-key';
export const SEED = 'source-object-positive-2884', SEED_TASK = 'Return the evidence payload unchanged.';
export const EVIDENCE = 'upstream-scalar-evidence-2884', TASK = 'Use the complete evidence to prepare the campaign recommendation.';
export const OLD_ANSWER = 'completed-old-1.5.2-scalar-answer-2905';
export const LIVE_TRAP = 'UNEXPECTED-live-provider-answer-during-unchanged-upgrade-replay-2905';
// Independently fixed whole-data anchor, plus per-member anchors retained in data.
export const PACK_DATA_SHA256 = 'cd0ac7afec097c454e14afa17bc7700b43f35fe20a8c04d2f87c60730d6a920b';
export const PACK_ANCHORS = {
  "1.5.2": {
    "pack.json": "423f3a4acffeb1f5ef27c8dc38434ba629608843d0d1dbf8012211a281729f26",
    "index.mjs": "cf72b9bda7720477471b069f60302720d27be0489a6ccb7ff890248491c8985d"
  },
  "1.6.0": {
    "pack.json": "f91aa12433dd0d56e9f55a431a6ff0334d30f04617cbce726c134debc43b138b",
    "index.mjs": "56777af22f1a57bf9436590d36b6a429b9228c8830837b0b468383e212450a0f"
  }
} as const;
export const VERSIONS = ['1.5.2', '1.6.0'] as const;
export type Version = typeof VERSIONS[number];
export type Capsule = { root: string; nonce: string } & (
  { phase: 'prepared' } | { phase: 'old-exited'; oldPid: number; oldExitCode: 0; oldDigest: string }
);
export function record(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value)); return value as Record<string, unknown>;
}
export function text(value: unknown): string { assert.equal(typeof value, 'string'); return String(value); }
export function integer(value: unknown): number { assert(typeof value === 'number' && Number.isSafeInteger(value)); return value; }
export function layout(root: string) {
  return { root, packDir: join(root, 'packs'), assets: join(root, 'assets'), capsule: join(root, 'capsule.json'),
    database: join(root, 'host.sqlite'), home: join(root, 'home'), temp: join(root, 'tmp'),
    oldHost: join(root, 'host-old'), freshHost: join(root, 'host-fresh') };
}
function requirePrivate(path: string, directory: boolean): void {
  const getuid = process.getuid; assert(typeof getuid === 'function');
  const info = lstatSync(path); assert.equal(info.isSymbolicLink(), false);
  assert.equal(directory ? info.isDirectory() : info.isFile(), true);
  assert.equal(info.uid, getuid()); assert.equal(info.mode & 0o777, directory ? 0o700 : 0o600);
}
function privateFile(root: string, path: string, data: string | Buffer): void {
  const rel = relative(root, path); assert(rel && !rel.startsWith('..') && !isAbsolute(rel));
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 }); requirePrivate(path, false);
}
export function fileHash(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
export function childEnvironment(root: string): NodeJS.ProcessEnv {
  const p = layout(root); for (const path of [root, p.home, p.temp, p.oldHost, p.freshHost]) requirePrivate(path, true);
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', HOME: p.home, TMPDIR: p.temp };
  for (const name of ['PATH', 'LANG', 'LC_ALL', 'TZ'] as const) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}
export function writeCapsule(capsule: Capsule): void {
  const p = layout(capsule.root), next = join(capsule.root, 'capsule-next.json');
  requirePrivate(capsule.root, true); privateFile(capsule.root, next, JSON.stringify(capsule) + '\n');
  renameSync(next, p.capsule); chmodSync(p.capsule, 0o600);
}
export function readCapsule(path: string, nonce: string): Capsule {
  requirePrivate(path, false); const root = realpathSync(dirname(path)); requirePrivate(root, true);
  assert(basename(root).startsWith('core-ai-outcome-')); assert.equal(path, layout(root).capsule);
  const raw = record(JSON.parse(readFileSync(path, 'utf8'))); assert.equal(raw.root, root); assert.equal(raw.nonce, nonce);
  assert(/^[a-f0-9]{24}$/.test(nonce));
  if (raw.phase === 'prepared') return { root, nonce, phase: 'prepared' };
  assert.equal(raw.phase, 'old-exited'); assert.equal(raw.oldExitCode, 0);
  const oldPid = integer(raw.oldPid), oldDigest = text(raw.oldDigest); assert(oldPid > 0 && /^[a-f0-9]{64}$/.test(oldDigest));
  return { root, nonce, phase: 'old-exited', oldPid, oldExitCode: 0, oldDigest };
}
export function createFixture(): Capsule {
  assert.equal(process.env.NODE_ENV, 'test');
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'core-ai-outcome-'))); chmodSync(root, 0o700);
  const p = layout(root), nonce = randomBytes(12).toString('hex');
  try {
    for (const path of [p.packDir, p.assets, p.home, p.temp, p.oldHost, p.freshHost]) mkdirSync(path, { mode: 0o700 });
    const key = generateKeyPairSync('ed25519');
    privateFile(root, join(p.assets, 'key.pub'), key.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const dataPath = fileURLToPath(new URL('../fixtures/core-ai-outcome-1151/packs.json', import.meta.url));
    assert.equal(fileHash(dataPath), PACK_DATA_SHA256);
    const data = record(JSON.parse(readFileSync(dataPath, 'utf8')));
    for (const version of VERSIONS) {
      const source = join(root, 'source-' + version); mkdirSync(join(source, 'schemas'), { recursive: true, mode: 0o700 });
      const members = record(data[version]); assert.equal(Object.keys(members).length, 47);
      for (const [name, raw] of Object.entries(members)) {
        assert(name === 'pack.json' || name === 'index.mjs' || /^schemas\/[a-zA-Z0-9.-]+\.json$/.test(name));
        const member = record(raw), bytes = Buffer.from(text(member.utf8));
        assert.equal(createHash('sha256').update(bytes).digest('hex'), text(member.sha256)); privateFile(root, join(source, name), bytes);
      }
      for (const name of ['pack.json', 'index.mjs'] as const) assert.equal(fileHash(join(source, name)), PACK_ANCHORS[version][name]);
      const manifest = readFileSync(join(source, 'pack.json'));
      const parsed = record(JSON.parse(manifest.toString('utf8'))); assert.equal(parsed.name, PACK); assert.equal(parsed.version, version);
      const archive = join(p.assets, version + '.tgz');
      const tar = spawnSync('tar', ['-czf', archive, '-C', source, 'pack.json', 'index.mjs', 'schemas'], {
        encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
      assert.equal(tar.status, 0, tar.stderr); chmodSync(archive, 0o600);
      const integrity = 'sha256-' + createHash('sha256').update(readFileSync(archive)).digest('base64');
      privateFile(root, join(p.assets, version + '.sig'), sign(null, manifest, key.privateKey));
      privateFile(root, join(p.assets, version + '.json'), JSON.stringify({ name: PACK, version, integrity,
        signing: { keyId: 'core-ai-outcome-key', scheme: 'ed25519-canonical-json' } }));
    }
    const capsule: Capsule = { root, nonce, phase: 'prepared' }; writeCapsule(capsule); return capsule;
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
}
/** The repo's dev-mount `packs/` view WITHOUT the pack under test. That pack must reach both
 *  cold hosts only through the registry pin, as on a real deployment: otherwise the vendored
 *  copy (main's steward core.openwop.ai is 1.6.0) makes the old host's 1.5.2 pin a refused
 *  downgrade (ADR 0655 D5) and the old host never runs 1.5.2. Every other pack is mounted as before. */
function localPacksWithoutUnderTest(root: string): string {
  const view = join(root, 'local-packs');
  if (existsSync(view)) return view;
  const source = fileURLToPath(new URL('../../../../packs', import.meta.url));
  mkdirSync(view, { mode: 0o700 });
  for (const entry of readdirSync(source)) if (entry !== PACK) symlinkSync(join(source, entry), join(view, entry));
  return view;
}
export function childProfile(root: string, version: Version): Record<string, string> {
  return {
    OPENWOP_LOCAL_PACKS_DIR: localPacksWithoutUnderTest(root),
    OPENWOP_STORAGE_DSN: 'sqlite://' + layout(root).database, OPENWOP_PACK_DIR: layout(root).packDir,
    OPENWOP_REGISTRY_URL: REGISTRY, OPENWOP_INSTALL_PACKS: PACK + '@' + version,
    OPENWOP_MOUNT_LOCAL_PACKS: 'true', OPENWOP_RELEASE_BUS: 'off',
    OPENWOP_TEST_AUTH_ENABLED: 'true', OPENWOP_AUTH_DISABLE_COOKIES: 'false',
    OPENWOP_FEATURE_TOGGLES_DEV_OPEN: 'false', OPENWOP_DEMO_MODE: 'false',
    OPENWOP_SUPERADMIN_REQUIRE_MFA: 'false', OPENWOP_SUPERADMIN_TENANTS: OPERATOR,
    OPENWOP_SESSION_SECRET: 'core-ai-outcome-local-session-secret-at-least32', OPENWOP_SESSION_COOKIE_NAME: '__session',
    OPENWOP_BYOK_ENCRYPTION_KEY: Buffer.alloc(32, 23).toString('hex'),
    OPENWOP_I18N_LOCALES: '', OTEL_EXPORTER_OTLP_ENDPOINT: '', OPENWOP_BYOK_KMS_KEY: '',
    OPENWOP_MCP_SERVER_URL: '', OPENWOP_CLAMAV_HOST: '',
  };
}
export function closedTransport(root: string, phase: 'old' | 'fresh') {
  const p = layout(root), requests: string[] = [], unexpected: string[] = [], provider: Array<{ body: unknown }> = [];
  const replies = [EVIDENCE, phase === 'old' ? OLD_ANSWER : LIVE_TRAP];
  const previous = globalThis.fetch, native = previous.bind(globalThis); let ownOrigin: string | null = null;
  let closing = false; const lateBlocked: string[] = [];
  const replacement: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const key = method + ' ' + url.origin + url.pathname;
    if (closing) { lateBlocked.push(key); throw new Error('Transport attempted during owned cleanup'); }
    if (ownOrigin !== null && url.origin === ownOrigin) return native(input, { ...init, redirect: 'error' });
    if (url.href === 'https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':streamGenerateContent?alt=sse' && method === 'POST') {
      assert.equal(new Headers(init?.headers).get('x-goog-api-key'), DUMMY_KEY);
      assert.equal(typeof init?.body, 'string'); const body: unknown = JSON.parse(text(init?.body)); provider.push({ body });
      const reply = replies.shift(); assert.notEqual(reply, undefined, 'Unexpected additional provider call');
      return new Response('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } }) + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.origin !== REGISTRY || method !== 'GET') { unexpected.push(key); throw new Error('Unadmitted fixture transport: ' + key); }
    requests.push(url.href);
    if (url.pathname === '/.well-known/openwop-registry.json') return new Response(JSON.stringify({
      signingKeys: [{ keyId: 'core-ai-outcome-key', permittedNamespaces: ['core.*'] }],
      endpoints: { publicKey: '/keys/{keyId}.pub', versionManifest: '/v2/packs/{name}/-/{version}.json',
        v2: { versionManifest: '/v2/packs/{name}/-/{version}.json', versionTarball: '/v2/packs/{name}/-/{version}.tgz', versionSignature: '/v2/packs/{name}/-/{version}.sig' } },
    }));
    if (url.pathname === '/keys/core-ai-outcome-key.pub') return new Response(readFileSync(join(p.assets, 'key.pub'), 'utf8'));
    for (const version of VERSIONS) for (const ext of ['json', 'tgz', 'sig']) {
      if (url.pathname === '/v2/packs/' + PACK + '/-/' + version + '.' + ext) return new Response(new Uint8Array(readFileSync(join(p.assets, version + '.' + ext))));
    }
    unexpected.push(key); throw new Error('Unadmitted registry resource: ' + key);
  };
  globalThis.fetch = replacement;
  return { requests, provider, unexpected, lateBlocked,
    allowOrigin(origin: string) { const u = new URL(origin); assert.equal(u.hostname, '127.0.0.1'); assert.equal(u.protocol, 'http:'); ownOrigin = u.origin; },
    beginClose() { closing = true; },
    restore() { assert.equal(globalThis.fetch, replacement); globalThis.fetch = previous; },
  };
}

/**
 * WHD-18 / ADR 0735 — the deploy-side tools' PURE parts, pinned.
 *
 * `scripts/publish-evidence.sh` is operator-run against production (Secret
 * Manager, a cloudflared tunnel, a ten-minute suite run, a bucket write) and is
 * not run end-to-end anywhere. What a test CAN hold is every parse whose silent
 * misreading produces a WRONG CUT without failing — the class the 2026-09-21
 * manual cut fell into when a hand-grep passed two path segments to the suite as
 * profile opt-outs:
 *
 *   - the opt-out derivation (`scripts/lib/conformance-opt-outs.mjs`);
 *   - the verifier twin (`scripts/lib/bundle-v3-verify.mjs`) against the host's
 *     own (`src/host/certificationEvidence.ts`) — same verdict, every case;
 *   - the helpers (`scripts/lib/publish-evidence-helpers.mjs`);
 *   - the script's argument + config parsing (`--print-config`).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { MAJOR2_UNDECLARED_FAMILIES } from '../conformance/major2Ledger.js';
import { projectBoundId as hostProjectBoundId } from '../src/host/boundIdProjection.js';
import { verifyServedBundle as hostVerify } from '../src/host/certificationEvidence.js';

const ROOT = join(__dirname, '..', '..', '..');
const lib = (f: string): string => pathToFileURL(join(ROOT, 'scripts', 'lib', f)).href;

interface OptOutsModule {
  optedOutProfiles(major: number, root?: string, discovery?: unknown): string[];
  checkPostureOptOuts(discovery: unknown): string[];
  PRODUCTION_POSTURE_OPT_OUTS: ReadonlyArray<{ profile: string; advertised(d: unknown): boolean; why: string }>;
  readConstArray(source: string, name: string, file?: string): string[];
  EXTERNAL_TARGET_EXTRA: string;
}
interface VerifyModule {
  verifyServedBundle(doc: unknown, expect: { commit: string; major: 1 | 2; signingKeys: Record<string, unknown>[] }): { ok: boolean; reason?: string; keyId?: string };
}
interface HelpersModule {
  clientKeysFromBinding(v: string): string[];
  tenantBKeyFromBinding(v: string): string | null;
  tunnelUrlFromLog(t: string): string | null;
  webhookIds(r: unknown): string[];
  projectBoundId(id: string): string;
  triggerSweepIds(r: unknown, keep?: string[]): string[];
  keyMismatch(doc: unknown, keyId: string, pem: string): string | null;
  supersededLiveRevisions(doc: unknown, serving: string):
    { checked: false; why: string } | { checked: true; live: { revision: string; count: number; at: string }[] };
}

// Dynamic import by computed URL: these are plain `.mjs` outside this package,
// so they carry no types — the interfaces above are the contract this test
// holds them to.
const optOuts = (await import(lib('conformance-opt-outs.mjs'))) as OptOutsModule;
const verifyMjs = (await import(lib('bundle-v3-verify.mjs'))) as VerifyModule;
const helpers = (await import(lib('publish-evidence-helpers.mjs'))) as HelpersModule;

describe('opt-out derivation — read from the ledgers, never typed', () => {
  const m2 = optOuts.optedOutProfiles(2);
  const m1 = optOuts.optedOutProfiles(1);

  it('OPTED_OUT_PROFILES is read in full — pinned to the literal count', () => {
    // A floor would stay green if a reformat made the parser skip half the
    // lines. 25 is the count at this commit; changing the ledger moves this on
    // purpose, and that is the review hook.
    const base = m1.filter((p) => p !== optOuts.EXTERNAL_TARGET_EXTRA);
    expect(base).toHaveLength(25);
    expect(base[0]).toBe('openwop-production');
    expect(base).toContain('openwop-speech-synthesis-unadvertised');
  });

  it('major 2 adds EXACTLY the major-2 ledger (checked against its own export) and the external-target extra', () => {
    for (const f of MAJOR2_UNDECLARED_FAMILIES) expect(m2).toContain(f);
    expect(m2).toHaveLength(m1.length + MAJOR2_UNDECLARED_FAMILIES.length);
    for (const f of MAJOR2_UNDECLARED_FAMILIES) expect(m1).not.toContain(f);
    expect(m1).toContain('workflowChainPacks.hostExpansionSeam');
  });

  it('does NOT pick up the path segments the manual cut passed as opt-outs', () => {
    // `run.ts` has `resolve(…, 'conformance-fixtures', 'form-content')` 400 lines
    // below the array. A grep for quoted strings found them; this must not.
    for (const bogus of ['conformance-fixtures', 'form-content']) {
      expect(m2).not.toContain(bogus);
      expect(m1).not.toContain(bogus);
    }
  });

  it('skips comment lines (with apostrophes) and refuses an empty or unterminated array', () => {
    const src = [
      'const OPTED_OUT_PROFILES = [',
      "    'a-profile', // it's fine",
      "    // (the corpus schema's ladder — 'not-an-entry')",
      "    'b-profile',",
      '] as const;',
    ].join('\n');
    expect(optOuts.readConstArray(src, 'OPTED_OUT_PROFILES')).toEqual(['a-profile', 'b-profile']);
    expect(() => optOuts.readConstArray('const X = [\n];', 'X')).toThrow(/EMPTY/);
    expect(() => optOuts.readConstArray("const X = [\n  'a',\n", 'X')).toThrow(/terminator/);
    expect(() => optOuts.readConstArray('nothing here', 'X')).toThrow(/no `const X/);
  });

  it('the CLI prints the same list, comma-joined', () => {
    const out = execFileSync(process.execPath, [join(ROOT, 'scripts', 'lib', 'conformance-opt-outs.mjs'), '--major', '2'], { encoding: 'utf8' }).trim();
    expect(out.split(',')).toEqual(m2);
  });
});

describe('WHD-23 — production-posture opt-outs, checked against the TARGET discovery', () => {
  // Trimmed from production's live v1 discovery at c0e277b58 (2026-09-21): it
  // advertises safeFetch and artifact types, and none of the six posture families.
  const PROD = {
    capabilities: {
      httpClient: { supported: true, safeFetch: { supported: true } },
      artifactTypes: { supported: true },
      aiProviders: { selfHosted: [] },
    },
  };
  const POSTURE = [
    'openwop-anonymous-actor', 'openwop-workload-identity', 'openwop-workload-identity-delegation',
    'openwop-safefetch-live-audit', 'openwop-selfhosted-providers', 'openwop-channel-presence',
  ];

  it('the posture list is exactly the six reviewed profiles, and never an advertised artifact-type profile', () => {
    expect(optOuts.PRODUCTION_POSTURE_OPT_OUTS.map((e) => e.profile)).toEqual(POSTURE);
    for (const e of optOuts.PRODUCTION_POSTURE_OPT_OUTS) expect(e.why.length, e.profile).toBeGreaterThan(10);
    // Read from the PRODUCT list, not the test's own POSTURE literal (which could never fail).
    expect(optOuts.PRODUCTION_POSTURE_OPT_OUTS.some((e) => e.profile.startsWith('openwop-artifact-type'))).toBe(false);
  });

  it('major 1 with the target discovery = the ledgers + the six; major 2 and no-discovery are unchanged', () => {
    const m1 = optOuts.optedOutProfiles(1);
    expect(optOuts.optedOutProfiles(1, undefined, PROD)).toEqual([...m1, ...POSTURE]);
    expect(optOuts.optedOutProfiles(2, undefined, PROD)).toEqual(optOuts.optedOutProfiles(2));
  });

  it('REFUSES the cut when the target advertises any posture profile, naming each', () => {
    const contradicting = [
      [{ capabilities: { ...PROD.capabilities, anonymousActor: { supported: true } } }, 'openwop-anonymous-actor'],
      [{ capabilities: { ...PROD.capabilities, workloadIdentity: { supported: true, delegation: { supported: true } } } }, 'openwop-workload-identity-delegation'],
      [{ capabilities: { ...PROD.capabilities, toolHooks: { prePostEvents: true } } }, 'openwop-safefetch-live-audit'],
      [{ capabilities: { ...PROD.capabilities, aiProviders: { selfHosted: ['ollama'] } } }, 'openwop-selfhosted-providers'],
      [{ capabilities: { ...PROD.capabilities, channels: { presence: { supported: true } } } }, 'openwop-channel-presence'],
      [{ ...PROD.capabilities, anonymousActor: { supported: true } }, 'openwop-anonymous-actor'], // root-level family
    ] as const;
    for (const [doc, profile] of contradicting) {
      expect(() => optOuts.optedOutProfiles(1, undefined, doc), profile).toThrow(new RegExp(`ADVERTISES [^—]*${profile}`));
    }
  });

  it('refuses rather than guesses when the discovery document is missing', () => {
    expect(() => optOuts.checkPostureOptOuts(null)).toThrow(/no discovery document/);
  });
});

describe('verifier PARITY — the deploy-side twin agrees with the host, case by case', () => {
  const FIXTURE = readFileSync(join(__dirname, 'fixtures', 'certification-bundle-v3-27315b41c-major2.json'), 'utf8');
  const COMMIT = '27315b41c8f43e76e99f2e0f413acff14ba026fb';
  const KEY = { keyId: 'openwop-app-bundle-2', alg: 'ed25519', publicKey: 'WVhUJ8jHoQf9g9b8VPsfMS6kiOjUSbGdjbIAiemOVq4' };
  type J = Record<string, unknown>;
  const o = (v: unknown): J => v as J;
  const cases: Array<[string, (b: J) => void, Partial<{ commit: string; major: 1 | 2; signingKeys: J[] }>]> = [
    ['untampered', () => {}, {}],
    ['row detail flipped', (b) => { const r = (o(b['results'])['requirements'] as J[]).find((x) => typeof x['detail'] === 'string')!; r['detail'] = `${String(r['detail'])}!`; }, {}],
    ['build id flipped', (b) => { o(o(b['host'])['build'])['id'] = `0${COMMIT.slice(1)}`; }, {}],
    ['build id flipped, host at that id', (b) => { o(o(b['host'])['build'])['id'] = `0${COMMIT.slice(1)}`; }, { commit: `0${COMMIT.slice(1)}` }],
    ['signature flipped', (b) => { const s = o(b['signature']); s['sig'] = `A${String(s['sig']).slice(1)}`; }, {}],
    ['wrong major', () => {}, { major: 1 }],
    ['not v3', (b) => { b['bundleVersion'] = '2'; }, {}],
    ['totals', (b) => { o(o(b['results'])['totals'])['blocked'] = 1; }, {}],
    ['assertionCount', (b) => { b['assertionCount'] = 0; }, {}],
    ['over', (b) => { o(b['signature'])['over'] = []; }, {}],
    ['unknown key', () => {}, { signingKeys: [] }],
    ['retired before', () => {}, { signingKeys: [{ ...KEY, retiredAt: '2026-01-01T00:00:00Z' }] }],
    ['retired after', () => {}, { signingKeys: [{ ...KEY, retiredAt: '2027-01-01T00:00:00Z' }] }],
    ['kind', (b) => { o(o(b['host'])['build'])['kind'] = 'artifact-sha256'; }, {}],
  ];

  it.each(cases)('%s → the same verdict from both', (_name, mutate, over) => {
    const doc = JSON.parse(FIXTURE) as J;
    mutate(doc);
    const expectation = { commit: over.commit ?? COMMIT, major: over.major ?? 2, signingKeys: over.signingKeys ?? [KEY] };
    const host = hostVerify(doc, expectation);
    const twin = verifyMjs.verifyServedBundle(doc, expectation);
    expect(twin.ok).toBe(host.ok);
    expect(twin.ok ? 'ok' : twin.reason).toBe(host.ok ? 'ok' : host.reason);
  });

  it('non-vacuity: the cases span BOTH verdicts and several reasons', () => {
    const reasons = new Set(cases.map(([, mutate, over]) => {
      const doc = JSON.parse(FIXTURE) as J; mutate(doc);
      const v = hostVerify(doc, { commit: over.commit ?? COMMIT, major: over.major ?? 2, signingKeys: over.signingKeys ?? [KEY] });
      return v.ok ? 'ok' : v.reason;
    }));
    expect(reasons.has('ok')).toBe(true);
    // Floor = measured, wave 64 (2026-10-24): the 14 cases span 12 distinct
    // verdicts ('ok' + 11 reasons). It was 10, below the truth.
    expect(reasons.size).toBeGreaterThanOrEqual(12);
  });
});

describe('publish-evidence helpers', () => {
  it('client keys are the part before the FIRST colon, in order', () => {
    expect(helpers.clientKeysFromBinding('k1:conformance-prod,k2:conformance-b\n')).toEqual(['k1', 'k2']);
    expect(helpers.clientKeysFromBinding(' k1:tenant:with:colons , ')).toEqual(['k1']);
    expect(() => helpers.clientKeysFromBinding('  ')).toThrow(/no key/);
  });

  // The suite's cross-tenant legs read OPENWOP_TEST_TENANT_B_API_KEY; every prod cut
  // before 2026-09-24 recorded them `blocked` because only SECONDARY was exported.
  it('tenant-B key: the second key ONLY when it is on a different tenant', () => {
    expect(helpers.tenantBKeyFromBinding('k1:conformance-prod,k2:conformance-verify')).toBe('k2');
    expect(helpers.tenantBKeyFromBinding('k1:t1,k2:t1'), 'same tenant is not tenant B').toBeNull();
    expect(helpers.tenantBKeyFromBinding('k1:t1'), 'one key').toBeNull();
    expect(helpers.tenantBKeyFromBinding('k1,k2'), 'tenants unknown — cannot prove they differ').toBeNull();
    expect(helpers.tenantBKeyFromBinding('k1:t1,k2:'), 'empty tenant').toBeNull();
  });

  it('finds the trycloudflare URL in cloudflared\'s log, or null', () => {
    const log = '2026-09-21T10:28:01Z INF |  https://amber-flying-fish-idea.trycloudflare.com  |\nINF Registered tunnel';
    expect(helpers.tunnelUrlFromLog(log)).toBe('https://amber-flying-fish-idea.trycloudflare.com');
    expect(helpers.tunnelUrlFromLog('INF Requesting new quick Tunnel on trycloudflare.com...')).toBeNull();
  });

  it('webhook ids come back BARE (a projected tenant/uuid id would 404 as a path)', () => {
    // A bound id stays WHOLE and is `~`-projected into one segment (the v2 surface
    // refuses the bare form once 1.x is retired); a bare id projects to itself.
    expect(helpers.webhookIds({ subscriptions: [{ subscriptionId: 'a-1' }, { webhookId: 'conformance-prod/b-2' }] })).toEqual(['a-1', 'conformance-prod~2Fb-2']);
    expect(helpers.webhookIds({ subscriptions: [{ subscriptionId: 'anon:x/c~3' }] })).toEqual(['anon~3Ax~2Fc~7E3']);
    // The script's projection is a MIRROR of the host's (which is pinned to the
    // corpus codec): byte-equal over a vector set, so the two cannot drift.
    for (const v of ['a-1', 'conformance-prod/b-2', 'anon:x/c~3', 'user:Ab_9.z/€-é', '']) {
      expect(helpers.projectBoundId(v), v).toBe(hostProjectBoundId(v));
    }
    expect(helpers.webhookIds('{"subscriptions":[]}')).toEqual([]);
    // The trigger sweep: projected bound ids, PAUSED kept (a person parked it),
    // and an explicit keep-list honoured by bound OR bare id.
    const subs = { subscriptions: [
      { subscriptionId: 'conformance-prod/tgsub-a', state: 'active' },
      { subscriptionId: 'conformance-prod/tgsub-probe', state: 'paused' },
      { subscriptionId: 'conformance-prod/tgsub-dl', state: 'dead-lettered' },
      { subscriptionId: 'conformance-prod/tgsub-keep', state: 'active' },
    ] };
    expect(helpers.triggerSweepIds(subs, ['tgsub-keep'])).toEqual(['conformance-prod~2Ftgsub-a', 'conformance-prod~2Ftgsub-dl']);
    expect(helpers.triggerSweepIds(subs, ['conformance-prod/tgsub-keep'])).toEqual(['conformance-prod~2Ftgsub-a', 'conformance-prod~2Ftgsub-dl']);
    expect(() => helpers.triggerSweepIds({ error: 'gone' })).toThrow(/not a trigger-subscription list/);
    expect(() => helpers.webhookIds({ error: 'unauthorized' })).toThrow(/not a webhook list/);
  });

  it('refuses a signing key whose public half is not the published one, or is retired', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const raw = der.subarray(der.length - 32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const doc = (k: Record<string, unknown>) => ({ signingKeys: [{ keyId: 'k', alg: 'ed25519', ...k }] });
    expect(helpers.keyMismatch(doc({ publicKey: raw }), 'k', pem)).toBeNull();
    expect(helpers.keyMismatch(doc({ publicKey: 'WVhUJ8jHoQf9g9b8VPsfMS6kiOjUSbGdjbIAiemOVq4' }), 'k', pem)).toMatch(/does not match/);
    expect(helpers.keyMismatch(doc({ publicKey: raw, retiredAt: '2026-01-01T00:00:00Z' }), 'k', pem)).toMatch(/RETIRED/);
    expect(helpers.keyMismatch({ signingKeys: [] }, 'k', pem)).toMatch(/not in the live host/);
  });
});

describe('WHD-28 — a superseded revision with a live instance', () => {
  const NEW = 'svc-00829-c46';
  const OLD = 'svc-00828-dhw';
  /** One `instance_count` series, shaped as Cloud Monitoring returns it (int64 as a STRING). */
  const series = (rev: string, state: string, points: Array<[string, number]>) => ({
    metric: { labels: { state } },
    resource: { labels: { revision_name: rev } },
    points: points.map(([endTime, n]) => ({ interval: { endTime }, value: { int64Value: String(n) } })),
  });
  const T1 = '2026-10-02T15:02:43Z';
  const T2 = '2026-10-02T15:03:43Z';

  it('names the old revision that is still alive — the state measured live on 2026-10-02', () => {
    const doc = { timeSeries: [
      series(OLD, 'active', [[T2, 1], [T1, 1]]), series(OLD, 'idle', [[T2, 0], [T1, 0]]),
      series(NEW, 'active', [[T2, 1], [T1, 1]]), series(NEW, 'idle', [[T2, 0], [T1, 0]]),
    ] };
    expect(helpers.supersededLiveRevisions(doc, NEW)).toEqual({ checked: true, live: [{ revision: OLD, count: 1, at: T2 }] });
  });

  it('an IDLE instance on an old revision is still alive (its workers still run)', () => {
    const doc = { timeSeries: [series(OLD, 'active', [[T2, 0]]), series(OLD, 'idle', [[T2, 1]]), series(NEW, 'active', [[T2, 1]])] };
    expect(helpers.supersededLiveRevisions(doc, NEW)).toMatchObject({ checked: true, live: [{ revision: OLD, count: 1 }] });
  });

  it('reads the NEWEST point: an old revision that has since drained is not reported', () => {
    const doc = { timeSeries: [series(OLD, 'active', [[T1, 1], [T2, 0]]), series(NEW, 'active', [[T1, 1], [T2, 1]])] };
    expect(helpers.supersededLiveRevisions(doc, NEW)).toEqual({ checked: true, live: [] });
  });

  it('refuses to vouch when the answer cannot be about this service — empty is a broken query, not "nothing else runs"', () => {
    for (const doc of [{}, { timeSeries: [] }, null, { timeSeries: [series(OLD, 'active', [[T2, 1]])] }, { timeSeries: [series(NEW, 'active', [[T2, 0]])] }]) {
      expect(helpers.supersededLiveRevisions(doc, NEW)).toMatchObject({ checked: false });
    }
  });

  it('the CLI exit code carries the three outcomes the script branches on', () => {
    const cli = (doc: unknown) => spawnSync('node', [join(ROOT, 'scripts', 'lib', 'publish-evidence-helpers.mjs'), 'superseded-live', NEW], { input: JSON.stringify(doc), encoding: 'utf8' });
    const alone = cli({ timeSeries: [series(NEW, 'active', [[T2, 1]])] });
    expect([alone.status, alone.stdout]).toEqual([0, '']);
    const both = cli({ timeSeries: [series(NEW, 'active', [[T2, 1]]), series(OLD, 'active', [[T2, 1]])] });
    expect(both.status).toBe(1);
    expect(both.stdout).toBe(`${OLD}\t1\t${T2}\n`);
    const blind = cli({});
    expect(blind.status).toBe(3);
    expect(blind.stderr).toMatch(/no series/);
  });
});

describe('publish-evidence.sh — arguments and config, without touching anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owp-publish-evidence-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(ROOT, 'scripts', 'publish-evidence.sh');
  const env = (body: string): string => { const f = join(dir, `env-${Math.random().toString(36).slice(2)}`); writeFileSync(f, body); return f; };
  const GOOD = [
    'BASE=https://app.example/',
    'OPENWOP_DEPLOY_PROJECT=p',
    'OPENWOP_DEPLOY_ACCOUNT=deployer@example.invalid',
    'OPENWOP_CERT_BUNDLE_ORIGIN="gs://openwop-dev-certification-bundles/evidence/"',
    'OPENWOP_BUNDLE_SIGNING_KEY_ID=openwop-app-bundle-2',
    '# a comment',
    'export NOT_A_KEY=ignored',
  ].join('\n');
  // The script reads BASE/COMMIT/MAJORS and many OPENWOP_* keys from its
  // environment (an exported OPENWOP_EVIDENCE_BASE overrides `base=`, and the
  // "missing config" check reads `${!v}`), so an operator shell that sourced
  // deploy.env would turn these cases red, or green for the wrong reason. The
  // child gets the parent env with every such key removed: the env FILE is the
  // only config source under test.
  const CLEAN_ENV = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !k.startsWith('OPENWOP_') && !['BASE', 'COMMIT', 'MAJORS'].includes(k)));
  const run = (args: string[], envFile: string) =>
    spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...CLEAN_ENV, PUBLISH_EVIDENCE_ENV_FILE: envFile } });

  it('--print-config: defaults to major 2 only (v1 retired), strips trailing slashes, keys each object by the serving commit', () => {
    const r = run(['--print-config'], env(GOOD));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('base=https://app.example\n');
    expect(r.stdout).toContain('origin=gs://openwop-dev-certification-bundles/evidence\n');
    expect(r.stdout).toContain('majors=2\n');
    expect(r.stdout).toContain('max_workers=1\n');
    expect(r.stdout).toContain('allow_any_commit=0\n');
    expect(r.stdout).toContain('signing_secret=openwop-app-bundle-signing-key\n');
    expect(r.stdout).toContain('conformance_secret=openwop-conformance-api-key\n');
    expect(r.stdout).toContain('object[2]=gs://openwop-dev-certification-bundles/evidence/<serving-commit>/major-2.json\n');
    // v2 migration plan phase 1 — v1 is retired, so the DEFAULT plan has no major 1 at all.
    expect(r.stdout).not.toContain('major_1=');
  });

  it('--major / --max-workers / --allow-any-commit are honoured', () => {
    const r = run(['--major', '1', '--max-workers', '3', '--allow-any-commit', '--print-config'], env(GOOD));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('majors=1\n');
    // An EXPLICIT --major is never silently narrowed (CE-20).
    expect(r.stdout).not.toContain('major_1=only-if-advertised');
    expect(r.stdout).toContain('max_workers=3\n');
    expect(r.stdout).toContain('allow_any_commit=1\n');
  });

  it('--allow-superseded-instances is off unless asked for', () => {
    expect(run(['--print-config'], env(GOOD)).stdout).toContain('allow_superseded_instances=0\n');
    expect(run(['--allow-superseded-instances', '--print-config'], env(GOOD)).stdout).toContain('allow_superseded_instances=1\n');
  });

  it.each([
    [['--major', '3'], /--major must be 1 or 2/],
    [['--major'], /--major needs/],
    [['--max-workers', '0'], /positive integer/],
    [['--bogus'], /unknown argument/],
  ])('refuses %j with exit 2', (args, message) => {
    // `--print-config` FIRST, so a flag whose value is missing is really the
    // last argument (otherwise `--major --print-config` reads the next flag as
    // the value, which is a different refusal).
    const r = run(['--print-config', ...args], env(GOOD));
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(message);
  });

  it('refuses missing config and a non-gs origin — before any network', () => {
    const missing = run(['--print-config'], env('BASE=https://app.example\n'));
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/unset in .*OPENWOP_DEPLOY_PROJECT.*OPENWOP_CERT_BUNDLE_ORIGIN.*OPENWOP_BUNDLE_SIGNING_KEY_ID/);
    const https = run(['--print-config'], env(GOOD.replace('gs://openwop-dev-certification-bundles/evidence/', 'https://bucket/x')));
    expect(https.status).toBe(2);
    expect(https.stderr).toMatch(/must be gs:\/\//);
    expect(run(['--print-config'], join(dir, 'does-not-exist')).status).toBe(2);
  });
});

describe('ADR 1372 — the cert side service: teardown rail, env derivation, sign gate', () => {
  const SH = join(ROOT, 'scripts', 'cert-side.sh');
  const work = mkdtempSync(join(tmpdir(), 'cert-side-'));
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  const envFile = join(work, 'deploy.env');
  writeFileSync(envFile, 'OPENWOP_DEPLOY_PROJECT=p-test\nOPENWOP_DEPLOY_ACCOUNT=nobody@example.invalid\nOPENWOP_BUNDLE_SIGNING_KEY_ID=k\n');
  const sh = (...a: string[]) => spawnSync('bash', [SH, ...a], { encoding: 'utf8', env: { ...process.env, OPENWOP_DEPLOY_ENV: envFile } });

  it('teardown refuses every prod name, and every name it manages passes its own rail', () => {
    for (const prod of ['openwop-app-backend', 'openwop-app-pg', 'openwop-session-secret', 'openwop-conformance-api-key', 'openwop-app-bundle-signing-key', '']) {
      const r = sh('guard', prod);
      expect(r.status, `guard ${prod}`).not.toBe(0);
      expect(r.stderr).toMatch(/refusing to touch/);
    }
    const names = sh('names').stdout.trim().split('\n');
    expect(names).toContain('openwop-app-cert-side');
    expect(names).toContain('openwop-app-cert-pg');
    for (const n of names) expect(sh('guard', n).status, n).toBe(0);
    // Every delete in `down` is preceded by the rail on the same name.
    const src = readFileSync(SH, 'utf8');
    const down = src.split('cmd_down() {')[1]!.split('\n}')[0]!;
    expect(down.match(/guard_name/g)?.length).toBeGreaterThanOrEqual(4);
    // No credential on argv, and nothing written inside the repo.
    expect(src).not.toMatch(/--password "\$/);
    expect(src).not.toMatch(/-H "Authorization: Bearer \$\(/);
    expect(src).not.toMatch(/--operator-key/);
    expect(src).toMatch(/^umask 077/m);
    expect(src).toMatch(/OUT_DIR="\$\{OPENWOP_CERT_OUT_DIR:-\$HOME\//);
  });

  // Each case spawns `cert-side.sh` (a dozen node and stub processes) with a 60 s spawn
  // timeout; the 15 s default timed out five cases at load 70 on a run that passes alone.
  describe('teardown behaviour, with gcloud and curl stubbed on PATH', { timeout: 150_000 }, () => {
    const stub = (): { dir: string; env: NodeJS.ProcessEnv; log: () => string } => {
      const dir = mkdtempSync(join(work, 'stub-'));
      const bin = join(dir, 'bin'); const state = join(dir, 'state');
      for (const d of [bin, state]) spawnSync('mkdir', ['-p', d]);
      // The real signing key the preflight matches against prod's discovery.
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const der = publicKey.export({ type: 'spki', format: 'der' });
      const raw = der.subarray(der.length - 32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      writeFileSync(join(dir, 'signing.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
      writeFileSync(join(dir, 'discovery.json'), JSON.stringify({ signingKeys: [{ keyId: 'k', alg: 'ed25519', publicKey: raw }] }));
      writeFileSync(join(dir, 'discovery-other.json'), JSON.stringify({ signingKeys: [{ keyId: 'k', alg: 'ed25519', publicKey: 'WVhUJ8jHoQf9g9b8VPsfMS6kiOjUSbGdjbIAiemOVq4' }] }));
      writeFileSync(join(bin, 'cloudflared'), '#!/bin/bash\necho "cloudflared version 2026.1.0"\n', { mode: 0o755 });
      writeFileSync(join(bin, 'gcloud'), `#!/bin/bash
echo "gcloud $*" >> "$LOG"
case "$*" in
  "auth print-access-token"*) echo TOKEN-SECRET-123;;
  "sql databases delete"*) echo DROP >> "$STATE/drops";;
  "sql databases create"*) [ -n "$FAIL_DBCREATE" ] && { echo "ERROR: create failed" >&2; exit 1; }; echo "$4" >> "$STATE/dbs";;
  "secrets versions access latest --secret openwop-cert-storage-dsn"*) printf '%s' 'postgres://postgres:PG-PASS-SECRET@/openwop?host=/cloudsql/p:r:i';;
  "secrets versions access"*) cat "$DIR/signing.pem";;
  "secrets versions add openwop-cert-storage-dsn --data-file=/"*) [ -n "$FAIL_REPOINT" ] && { echo "ERROR: add failed" >&2; exit 1; }; f="\${5#--data-file=}"; cp "$f" "$STATE/dsn-added"; (stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f") > "$STATE/dsn-mode"; echo "projects/1/secrets/openwop-cert-storage-dsn/versions/7";;
  "run services update openwop-app-cert-side"*--update-secrets*) [ -n "$FAIL_UPDATE" ] && exit 1; touch "$STATE/updated";;
  "run services describe openwop-app-cert-side"*--format=json*) v=7; [ -n "$STALE_DSN" ] && v=6; e=""; for n in OPENWOP_STORAGE_DSN OPENWOP_SQL_PG_DSN OPENWOP_VECTOR_PG_DSN; do e="$e{\\"name\\":\\"$n\\",\\"valueFrom\\":{\\"secretKeyRef\\":{\\"name\\":\\"openwop-cert-storage-dsn\\",\\"key\\":\\"$v\\"}}},"; done; printf '{"status":{"traffic":[{"revisionName":"c-2","percent":100}],"latestReadyRevisionName":"c-2","latestCreatedRevisionName":"c-2"},"spec":{"template":{"spec":{"containers":[{"env":[%s]}]}}}}' "\${e%,}";;
  "run services describe openwop-app-backend"*"value(status.url)"*) echo https://prod.example;;
  "run services describe openwop-app-backend"*) [ -n "$SPLIT" ] && { printf '%s' '{"status":{"traffic":[{"revisionName":"r-a","percent":90},{"revisionName":"r-b","percent":10}]}}'; exit 0; }; printf '%s' '{"spec":{"template":{"spec":{"containers":[{"image":"gcr.io/x/y@sha256:NEWEST-AT-ZERO"}]}}},"status":{"traffic":[{"revisionName":"r-new","percent":0},{"revisionName":"r-serving","percent":100}]}}';;
  "run revisions describe r-serving"*) printf '%s' '{"metadata":{"name":"r-serving"},"spec":{"containers":[{"image":"gcr.io/x/y@sha256:SERVING","env":[{"name":"OPENWOP_BUNDLE_SIGNING_KEYS","value":"[{}]"},{"name":"OPENWOP_OIDC_ISSUER","value":"https://i"}]}]}}';;
  "run services describe openwop-app-cert-side"*) [ -f "$STATE/run" ] && echo https://side.example || exit 1;;
  "run deploy openwop-app-cert-side"*) touch "$STATE/run";;
  "sql instances describe"*) [ -f "$STATE/sql" ];;
  "sql instances create"*) touch "$STATE/sql";;
  "sql instances delete"*) rm -f "$STATE/sql";;
  # SA_LAG=N: a new SA stays invisible to describe for N calls (IAM propagation).
  "iam service-accounts describe"*) [ -f "$STATE/sa" ] || exit 1; [ -z "$SA_LAG" ] && exit 0; n=$(( $(cat "$STATE/salag" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/salag"; [ "$n" -gt "$SA_LAG" ];;
  # IAM_NOTFOUND=N: the first N bindings answer IAM's propagation-lag error; IAM_OTHER_ERR: a real refusal.
  "projects add-iam-policy-binding"*|"secrets add-iam-policy-binding"*) n=$(( $(cat "$STATE/iamn" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/iamn"
    [ -n "$IAM_OTHER_ERR" ] && { echo "ERROR: (gcloud.projects.add-iam-policy-binding) PERMISSION_DENIED: Policy update access denied." >&2; exit 1; }
    [ -n "$IAM_NOTFOUND" ] && [ "$n" -le "$IAM_NOTFOUND" ] && { echo "ERROR: (gcloud.projects.add-iam-policy-binding) INVALID_ARGUMENT: Service account openwop-cert-side@p.iam.gserviceaccount.com does not exist." >&2; exit 1; }
    exit 0;;
  "iam service-accounts create"*) touch "$STATE/sa";;
  "iam service-accounts delete"*) rm -f "$STATE/sa";;
  "secrets describe"*) exit 1;;
  "secrets create"*) [ -z "$FAIL_SECRETS" ];;
  # Real gcloud reads --data-file=- to EOF. A stub that exits first races the
  # writer: put_secret's printf takes EPIPE and pipefail fails \`up\` under load.
  "secrets versions add"*) cat > /dev/null;;
esac
`, { mode: 0o755 });
      // FAST_SLEEP: the IAM retries' backoff is logged, not slept, so a bounded wait is cheap to test.
      writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nif [ -n "$FAST_SLEEP" ]; then echo "sleep $*" >> "$LOG"; exit 0; fi\nexec /bin/sleep "$@"\n', { mode: 0o755 });
      writeFileSync(join(bin, 'curl'), `#!/bin/bash
echo "curl $*" >> "$LOG"
o=""; w=""; ref=""; prev=""
for a in "$@"; do [ "$prev" = -o ] && o="$a"; [ "$prev" = -w ] && w=1; [ "$a" = "Referer: https://app.openwop.dev/" ] && ref=1; prev="$a"; done
out() { if [ -n "$o" ]; then printf '%s' "$1" > "$o"; else printf '%s' "$1"; fi; }
case "$*" in
  # The browser key: refused (403) without the SPA's Referer, as Google does.
  *accounts:signInWithPassword*)
    if [ -n "$ref" ] && [ -z "$SIGNIN_403" ]; then out '{"error":{"code":400,"message":"INVALID_LOGIN_CREDENTIALS"}}'; printf 400
    else out '{"error":{"code":403,"message":"Permission denied on the service."}}'; printf 403; fi;;
  */.well-known/openwop*) [ -n "$DISCOVERY_FAIL" ] && exit 22; cat "$DIR/\${DISCOVERY:-discovery.json}";;
  *accounts:lookup*) if [ -n "$w" ]; then printf 200; else echo '{"users":[{"localId":"L1"}]}'; fi;;
  *accounts:update*) [ -n "$FAIL_ACCT" ] && exit 7; echo '{}';;
  */readiness*)
    o=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && o="$a"; prev="$a"; done
    [ -n "$o" ] && [ -n "$READY_BODY" ] && printf '%s' "$READY_BODY" > "$o"
    printf '%s' "\${READY_CODE:-200}";;
esac
exit 0
`, { mode: 0o755 });
      const log = join(dir, 'log');
      writeFileSync(log, '');
      return { dir, log: () => readFileSync(log, 'utf8'), env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log, STATE: state, DIR: dir, HOME: dir, TMPDIR: dir, OPENWOP_DEPLOY_ENV: envFile } };
    };
    const run = (env: NodeJS.ProcessEnv, ...a: string[]) => spawnSync('bash', [SH, ...a], { encoding: 'utf8', env, timeout: 60_000 });

    it('an up that fails after creating resources deletes the Cloud SQL instance, and no token reaches argv', () => {
      const t = stub();
      const r = run({ ...t.env, FAIL_SECRETS: '1' }, 'up');
      expect(r.status, r.stderr).not.toBe(0);
      expect(t.log()).toContain('gcloud sql instances create openwop-app-cert-pg');
      expect(r.stderr).toMatch(/up failed .* tearing down/);
      expect(t.log()).toContain('gcloud sql instances delete openwop-app-cert-pg');
      expect(t.log()).toContain('gcloud iam service-accounts delete');
      expect(t.log()).not.toContain('TOKEN-SECRET-123');
    });

    it('up deploys the digest prod SERVES, not the newest revision sitting at 0% traffic', () => {
      const t = stub();
      const r = run(t.env, 'up');
      expect(r.status, r.stderr).toBe(0);
      expect(t.log()).toMatch(/gcloud run deploy openwop-app-cert-side --image gcr\.io\/x\/y@sha256:SERVING /);
      expect(t.log()).not.toContain('NEWEST-AT-ZERO');
      expect(t.log()).not.toContain('TOKEN-SECRET-123');
    });

    it('up accepts the managed-tier-only 503 the side copy produces by design, and says the side copy has no managed tier', () => {
      const t = stub();
      const body = JSON.stringify({ status: 'degraded', checks: { managedProviders: [{ providerId: 'openwop-free', ready: false, detail: 'no server-held key for minimax — add it' }], config: { ok: true }, storage: { ok: true }, webSearch: { configured: false } } });
      const r = run({ ...t.env, READY_CODE: '503', READY_BODY: body }, 'up');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/readiness 503 accepted: the side copy has NO managed tier \(openwop-free/);
      expect(r.stdout).toMatch(/NOTE: the side copy has no managed/);
      const bad = JSON.stringify({ status: 'degraded', checks: { managedProviders: [], config: { ok: false, error: 'x' }, storage: { ok: true } } });
      const t2 = stub();
      const r2 = spawnSync('bash', [SH, 'up'], { encoding: 'utf8', env: { ...t2.env, READY_CODE: '503', READY_BODY: bad, OPENWOP_CERT_READY_TRIES: '1' }, timeout: 60_000 });
      expect(r2.status).not.toBe(0);
      expect(r2.stderr).toMatch(/never became ready \(last 503: readiness 503: config check failing\)/);
      expect(t2.log()).toContain('gcloud sql instances delete openwop-app-cert-pg');
    });

    it('preflight: up checks the browser sign-in (with the SPA Referer) and the signing key BEFORE creating anything', () => {
      const t = stub();
      const r = run(t.env, 'up');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/web-key sign-in: accepted with Referer https:\/\/app\.openwop\.dev\//);
      expect(r.stdout).toMatch(/signing key: matches kid k on prod's discovery/);
      const log = t.log();
      expect(log.indexOf('accounts:signInWithPassword')).toBeGreaterThan(-1);
      expect(log.indexOf('accounts:signInWithPassword')).toBeLessThan(log.indexOf('gcloud iam service-accounts create'));
      expect(log).not.toContain('TOKEN-SECRET-123');
    });

    it('preflight: a signing key that does not match prod\'s discovery stops up before anything is created', () => {
      const t = stub();
      const r = run({ ...t.env, DISCOVERY: 'discovery-other.json' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/preflight: the signing key does not match prod's discovery/);
      expect(t.log()).not.toContain('gcloud iam service-accounts create');
      expect(t.log()).not.toContain('gcloud sql instances create');
      expect(r.stderr).not.toMatch(/tearing down/);
    });

    const nothingCreated = (t: { log: () => string }, r: { stderr: string }): void => {
      expect(t.log()).not.toContain('gcloud iam service-accounts create');
      expect(t.log()).not.toContain('gcloud sql instances create');
      expect(r.stderr).not.toMatch(/tearing down/);
    };

    it('up refuses split prod traffic before creating anything (no serving digest to copy)', () => {
      const t = stub();
      const r = run({ ...t.env, SPLIT: '1' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/prod is not serving 100% from one revision/);
      expect(r.stderr).toMatch(/traffic is split/);
      nothingCreated(t, r);
    });

    // Step C (attempt 5 died here: a swallowed DROP of a database the live service held).
    const switchDb = (extra: Record<string, string> = {}) => { const t = stub(); return { t, r: run({ ...t.env, ...extra }, 'switch-db') }; };
    const stateOf = (t: { dir: string }, f: string): string => { try { return readFileSync(join(t.dir, 'state', f), 'utf8'); } catch { return ''; } };

    it('switch-db: a NEW database, the DSN repointed to it as a new version, the fresh revision pinned to that version, and no DROP', () => {
      const { t, r } = switchDb();
      expect(r.status, r.stderr).toBe(0);
      const db = stateOf(t, 'dbs').trim();
      expect(db).toMatch(/^openwop_[0-9]{14}_[0-9a-f]{6}$/);
      // ONLY the database path moved; the password rode a file, never argv or the log.
      expect(stateOf(t, 'dsn-added')).toBe(`postgres://postgres:PG-PASS-SECRET@/${db}?host=/cloudsql/p:r:i`);
      expect(t.log()).not.toContain('PG-PASS-SECRET');
      expect(r.stdout + r.stderr).not.toContain('PG-PASS-SECRET');
      // The file gcloud reads the password-bearing DSN from is owner-only when gcloud reads it.
      expect(stateOf(t, 'dsn-mode').trim()).toBe('600');
      const pin = 'openwop-cert-storage-dsn:7';
      expect(t.log()).toContain(`--update-secrets OPENWOP_STORAGE_DSN=${pin},OPENWOP_SQL_PG_DSN=${pin},OPENWOP_VECTOR_PG_DSN=${pin}`);
      expect(r.stdout).toContain(`database ${db}; DSN secret version 7`);
      expect(stateOf(t, 'drops')).toBe('');
      expect(t.log()).not.toMatch(/sql databases delete/);
      // …and nothing in the script can drop a database: `down` deletes the whole instance.
      expect(readFileSync(SH, 'utf8')).not.toMatch(/databases delete/);
    });

    it('switch-db: a failed database create stops before the DSN or the revision is touched', () => {
      const { t, r } = switchDb({ FAIL_DBCREATE: '1' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/could not create the database openwop_[0-9]{14}_[0-9a-f]{6} on openwop-app-cert-pg; stopping/);
      expect(t.log()).not.toMatch(/secrets versions add openwop-cert-storage-dsn/);
      expect(stateOf(t, 'updated')).toBe('');
    });

    it('switch-db: a failed DSN repoint stops before the fresh revision is minted', () => {
      const { t, r } = switchDb({ FAIL_REPOINT: '1' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/could not add a DSN secret version for openwop_[0-9]{14}_[0-9a-f]{6}; stopping/);
      expect(t.log()).not.toMatch(/run services update openwop-app-cert-side/);
      expect(stateOf(t, 'updated')).toBe('');
    });

    it('switch-db: a failed revision update stops, and the DSN version is never trusted as served', () => {
      const { t, r } = switchDb({ FAIL_UPDATE: '1' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/could not mint the fresh revision on DSN version 7; stopping/);
      expect(t.log()).not.toMatch(/run services describe openwop-app-cert-side.*--format=json/);
      expect(r.stdout).not.toMatch(/real cut/);
    });

    it('switch-db: a serving revision still on the old DSN version is refused', () => {
      const { r } = switchDb({ STALE_DSN: '1' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/the serving revision uses DSN version '6', not 7; refusing to run the real cut on the old database/);
    });

    it('preflight: more than one suite worker is refused before anything is created (a pinned receiver port needs one)', () => {
      const t = stub();
      const r = run({ ...t.env, OPENWOP_CERT_MAX_WORKERS: '2' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/OPENWOP_CERT_MAX_WORKERS=2 .* must run one worker/);
      nothingCreated(t, r);
      expect(readFileSync(SH, 'utf8')).toContain('--max-workers "${OPENWOP_CERT_MAX_WORKERS:-1}"');
    });

    it('preflight: an Identity Toolkit origin that is not loopback is refused before any token is sent', () => {
      const t = stub();
      for (const bad of ['https://evil.example', 'http://127.0.0.1@evil.example', 'http://127.0.0.1:80.evil.example']) {
        const r = run({ ...t.env, OPENWOP_CERT_IDT_ORIGIN: bad }, 'up');
        expect(r.status, bad).not.toBe(0);
        expect(r.stderr).toMatch(/OPENWOP_CERT_IDT_ORIGIN must be Google's origin or loopback/);
        nothingCreated(t, r);
      }
      expect(t.log()).not.toContain('evil.example');
    });

    it('preflight: a 403 on the web-key sign-in alone stops up before anything is created', () => {
      const t = stub();
      const r = run({ ...t.env, SIGNIN_403: '1' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/preflight: the web-key sign-in answered 403/);
      nothingCreated(t, r);
    });

    it('preflight: prod\'s discovery unreachable stops up before anything is created', () => {
      const t = stub();
      const r = run({ ...t.env, DISCOVERY_FAIL: '1' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/preflight: could not read prod's discovery/);
      nothingCreated(t, r);
    });

    // Attempt 6 (2026-12-28): the cloudsql.client binding right after the SA create answered
    // "Service account … does not exist" (IAM propagation). Retry ONLY that, bounded, loudly.
    const iamCalls = (t: { env: NodeJS.ProcessEnv }): number => { try { return Number(readFileSync(join(t.env.STATE!, 'iamn'), 'utf8')); } catch { return 0; } };
    const slept = (t: { log: () => string }): number => t.log().split('\n').filter((l) => l.startsWith('sleep ')).reduce((a, l) => a + Number(l.slice(6)), 0);

    it('up waits for a new service account to become visible, and retries a binding that says it does not exist', () => {
      const t = stub();
      const r = run({ ...t.env, FAST_SLEEP: '1', SA_LAG: '2', IAM_NOTFOUND: '2' }, 'up');
      expect(r.status, r.stderr).toBe(0);
      expect(iamCalls(t)).toBe(2 + 1 + 5); // two lags, the project binding, five secret bindings
      expect(r.stderr).toMatch(/IAM has not seen the service account yet; retrying/);
      expect(t.log()).not.toContain('gcloud iam service-accounts delete');
    });

    it('a binding error that is NOT the propagation lag is not retried: up stops at once and tears down', () => {
      const t = stub();
      const r = run({ ...t.env, FAST_SLEEP: '1', IAM_OTHER_ERR: '1' }, 'up');
      expect(r.status).not.toBe(0);
      expect(iamCalls(t)).toBe(1);
      expect(r.stderr).toMatch(/PERMISSION_DENIED/);
      expect(r.stderr).toMatch(/cloudsql\.client binding .* failed \(not an IAM propagation lag; not retried\)/);
      expect(t.log()).toContain('gcloud iam service-accounts delete');
    });

    it('the propagation retry is bounded (~60 s) and then fails loudly, never forever', () => {
      const t = stub();
      const r = run({ ...t.env, FAST_SLEEP: '1', IAM_NOTFOUND: '1000' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/still failed after \d+s of IAM propagation retries/);
      expect(r.stderr).toMatch(/does not exist/);
      expect(slept(t)).toBeGreaterThanOrEqual(55);
      expect(slept(t)).toBeLessThanOrEqual(70);
      expect(iamCalls(t)).toBeLessThan(15);
      expect(t.log()).toContain('gcloud iam service-accounts delete');
    });

    it('a service account that never becomes visible stops up after the bound, and tears down', () => {
      const t = stub();
      const r = run({ ...t.env, FAST_SLEEP: '1', SA_LAG: '1000' }, 'up');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/still not visible after \d+s/);
      expect(slept(t)).toBeLessThanOrEqual(70);
      expect(iamCalls(t)).toBe(0);
      expect(r.stderr).toMatch(/up failed .* tearing down/);
    });

    it('a down whose account step fails at the network level (curl exit 7) still deletes everything that bills', () => {
      const t = stub();
      writeFileSync(join(t.env.STATE!, 'sql'), ''); writeFileSync(join(t.env.STATE!, 'sa'), '');
      const r = run({ ...t.env, FAIL_ACCT: '1' }, 'down');
      expect(r.status).not.toBe(0); // the failure is reported…
      expect(r.stderr).toMatch(/still enabled/);
      expect(t.log()).toContain('gcloud sql instances delete openwop-app-cert-pg'); // …and the paid resources are gone anyway
      expect(t.log()).toContain('gcloud iam service-accounts delete');
      expect(t.log()).toMatch(/accounts:update/);
      expect(t.log()).not.toContain('TOKEN-SECRET-123');
    });
  });

  it('the env is derived from prod: secret refs and billing dropped, a distinct host name, and a harness/mock/private-egress key refused', async () => {
    const m = await import(lib('cert-side-env.mjs')) as { deriveEnv(s: unknown, n: string): Record<string, string>; NEVER_NAMES: Set<string>; BENIGN: Set<string>; SET: Record<string, unknown>; SEAM_SHAPE: RegExp };
    const prod = (extra: Record<string, string> = {}) => ({ spec: { template: { spec: { containers: [{ env: [
      { name: 'OPENWOP_OIDC_ISSUER', value: 'https://securetoken.google.com/p' },
      { name: 'OPENWOP_BUNDLE_SIGNING_KEYS', value: '[{"keyId":"k"}]' },
      { name: 'OPENWOP_STORAGE_DSN', valueFrom: { secretKeyRef: { name: 'openwop-storage-dsn' } } },
      { name: 'OPENWOP_BILLING_PLAN_PRICES', value: '{}' },
      { name: 'OPENWOP_SUPERADMIN_TENANTS', value: 'user:x' },
      { name: 'OPENWOP_DEMO_MODE', value: 'true' },
      ...Object.entries(extra).map(([name, value]) => ({ name, value })),
    ] }] } } } });
    const env = m.deriveEnv(prod(), 'openwop-app-cert-side');
    expect(env.OPENWOP_SERVICE_NAME).toBe('openwop-app-cert-side');
    expect(env.OPENWOP_SERVICE_NAME).not.toBe('openwop-workflow-engine');
    expect(env.OPENWOP_OIDC_ISSUER).toBe('https://securetoken.google.com/p');
    expect(env.OPENWOP_DEMO_MODE).toBe('false');
    for (const gone of ['OPENWOP_STORAGE_DSN', 'OPENWOP_BILLING_PLAN_PRICES', 'OPENWOP_SUPERADMIN_TENANTS']) expect(env[gone], gone).toBeUndefined();
    for (const bad of [...m.NEVER_NAMES, 'OPENWOP_TEST_SOMETHING_NEW', 'OPENWOP_FOO_MOCK']) {
      expect(() => m.deriveEnv(prod({ [bad]: 'true' }), 'openwop-app-cert-side'), bad).toThrow(/refusing/);
    }
    // RFC 0238 fixture: ONLY `tenant` moves, to the side's operator tenant (prod's cuts run as
    // conformance-prod; the side's operator key is bound elsewhere, so the fixture artifact was
    // never seeded and both ui-plugin rows failed in attempt 4). Every other field is byte-identical.
    const entry = { pack: 'core.openwop.conformance.ui-plugin-narrow', tenant: 'conformance-prod', publicKey: '-----BEGIN PUBLIC KEY-----\nAAA=\n-----END PUBLIC KEY-----\n', signature: 'c2ln+/=' };
    const md = m as unknown as { deriveEnv(s: unknown, n: string, t?: string): Record<string, string> };
    const side = JSON.parse(md.deriveEnv(prod({ OPENWOP_UI_PLUGIN_OPERATOR_TRUST: JSON.stringify([entry]) }), 'openwop-app-cert-side', 'side-op').OPENWOP_UI_PLUGIN_OPERATOR_TRUST) as Array<Record<string, string>>;
    expect(side).toEqual([{ ...entry, tenant: 'side-op' }]);
    for (const bad of ['not json', '{}', JSON.stringify([{ ...entry, extra: 'x' }]), JSON.stringify([{ pack: entry.pack, tenant: 't', publicKey: 'k' }]), JSON.stringify([{ ...entry, signature: 7 }])]) {
      expect(() => md.deriveEnv(prod({ OPENWOP_UI_PLUGIN_OPERATOR_TRUST: bad }), 'openwop-app-cert-side', 'side-op'), bad).toThrow(/refusing/);
    }
    expect(() => md.deriveEnv(prod({ OPENWOP_UI_PLUGIN_OPERATOR_TRUST: JSON.stringify([entry]) }), 'openwop-app-cert-side'), 'no tenant').toThrow(/refusing/);
    // …and the operator tenant has ONE source in cert-side.sh: the api-key binding, the env and the driver all read it.
    const shSrc = readFileSync(SH, 'utf8');
    expect(shSrc).toContain('put_secret openwop-cert-api-keys "$keyA:$OPERATOR_TENANT,$keyB:$TENANT_B"');
    expect(shSrc).toContain('--operator-tenant "$OPERATOR_TENANT" > "$WORK/env.yaml"');
    expect(shSrc).toMatch(/cert-side-driver\.mjs" --base "\$url" --out "\$WORK\/bound-\$tag\.env" --operator-tenant "\$OPERATOR_TENANT"/);
    // NEVER is built from the backend: every seam-shaped env name the source reads is
    // classified (never carried, a deliberate seam the side service sets, or benign).
    const found = new Set<string>();
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts')) for (const n of readFileSync(p, 'utf8').match(/\bOPENWOP_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []) if (m.SEAM_SHAPE.test(n)) found.add(n);
      }
    };
    walk(join(ROOT, 'backend', 'typescript', 'src'));
    expect(found.size).toBeGreaterThan(10);
    const unclassified = [...found].filter((n) => !m.NEVER_NAMES.has(n) && !m.BENIGN.has(n) && !(n in m.SET));
    expect(unclassified, 'classify each in scripts/lib/cert-side-env.mjs').toEqual([]);
  });

  it('driver: the web-key sign-in carries the SPA Referer, and no side-service request carries a Referer or Origin', async () => {
    // One local server plays Identity Toolkit (a browser key: 403 without the SPA's
    // Referer) and the side service (whose CSRF guard refuses a cookie request
    // carrying a foreign Referer or Origin).
    const seen: Array<{ path: string; referer?: string; origin?: string }> = [];
    const sessions = new Map<string, string>();
    let rootCreated = true;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += String(c); });
      req.on('end', () => {
        const path = new URL(req.url ?? '/', 'http://x').pathname;
        seen.push({ path, referer: req.headers.referer, origin: req.headers.origin });
        const send = (code: number, obj: unknown, headers: Record<string, string> = {}): void => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
        const b = (body ? JSON.parse(body) : {}) as { email?: string };
        const cookie = /__session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
        const auth = req.headers.authorization ?? '';
        if (path.endsWith('/accounts:signInWithPassword')) { // Identity Toolkit's own path, not the OpenWOP wire
          return req.headers.referer === 'https://app.openwop.dev/'
            ? send(200, { idToken: `id:${b.email}`, localId: `uid-${String(b.email).split('@')[0]}` })
            : send(403, { error: { code: 403, message: 'Permission denied on the service.' } });
        }
        if (path.endsWith('/accounts:lookup') || path.endsWith('/accounts')) return send(200, {});
        if (path === '/host/openwop-app/workspaces/default/ensure-root') return rootCreated ? send(201, { created: true }) : send(200, { created: false });
        if (path === '/host/openwop-app/me/workspaces') {
          if (auth.startsWith('Bearer id:')) { const c = `c-${auth.slice('Bearer id:'.length)}`; sessions.set(c, 'personal'); return send(200, { active: 'personal' }, { 'set-cookie': `__session=${c}; Path=/; HttpOnly; Secure` }); }
          return cookie && sessions.has(cookie) ? send(200, { active: sessions.get(cookie), selectionToken: 'sel' }) : send(401, {});
        }
        if (path === '/host/openwop-app/orgs/default/members') return send(201, {});
        if (path === '/host/openwop-app/workspaces/default/switch') { if (!cookie) return send(401, {}); sessions.set(cookie, 'default'); return send(200, {}); }
        if (path === '/host/openwop-app/developer-keys') {
          if (cookie) { const email = cookie.slice(2); return send(201, { token: `owk_${email}`, key: { keyId: `k-${email}`, tenantId: 'default', createdBy: `oidc:uid-${email.split('@')[0]}` } }); }
          return send(201, { token: 'owk_low', key: { keyId: 'k-low' } });
        }
        return send(404, {});
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const out = join(work, `bound-${Math.random()}.env`);
    const drive = (extra: string[] = []) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn('node', [join(ROOT, 'scripts', 'cert-side-driver.mjs'), '--base', origin, '--firebase-api-key', 'web-key',
        '--emails', 'cert-approver@openwop-cert.invalid,cert-second@openwop-cert.invalid', '--out', out, '--operator-tenant', 'default',
        '--set-passwords', 'p-test', '--admin-token-cmd', 'echo admin-token', ...extra],
      { env: { ...process.env, OPENWOP_CERT_OPERATOR_KEY: 'op-key', OPENWOP_CERT_IDT_ORIGIN: origin } });
      let so = ''; let se = '';
      c.stdout.on('data', (d) => { so += String(d); }); c.stderr.on('data', (d) => { se += String(d); });
      c.on('close', (cd) => resolve({ code: cd, stdout: so, stderr: se }));
    });
    try {
      // The real cut passes --expect-fresh-db: on a new database the root is created.
      const { code, stdout, stderr } = await drive(['--expect-fresh-db']);
      expect(code, stderr).toBe(0);
      expect(stdout).toMatch(/carry Referer https:\/\/app\.openwop\.dev\//);
      const signIns = seen.filter((x) => x.path.endsWith('/accounts:signInWithPassword'));
      expect(signIns).toHaveLength(2);
      for (const x of signIns) expect(x.referer).toBe('https://app.openwop.dev/');
      const side = seen.filter((x) => x.path.startsWith('/host/'));
      expect(side.length).toBeGreaterThanOrEqual(10);
      for (const x of side) { expect(x.referer, x.path).toBeUndefined(); expect(x.origin, x.path).toBeUndefined(); }
      expect(readFileSync(out, 'utf8')).toMatch(/OPENWOP_TEST_LOW_SCOPE_KEY='owk_low'/);
      // A root that already existed means the revision is still on the OLD database.
      rootCreated = false;
      const stale = await drive(['--expect-fresh-db']);
      expect(stale.code).not.toBe(0);
      expect(stale.stderr).toMatch(/--expect-fresh-db: default's workspace root already existed, so this revision is NOT on the new database/);
      // …and the cut wires the flag into the real run only.
      const src = readFileSync(SH, 'utf8');
      expect(src).toContain('CERT_EXPECT_FRESH_DB=1 run_one "$url" "$keyA" "$keyB" "$sha" "$real" real');
      expect(src).toContain('${CERT_EXPECT_FRESH_DB:+--expect-fresh-db}');
    } finally {
      server.close();
    }
  });

  it('driver: an Identity Toolkit origin that is not loopback is refused before the admin token is fetched', () => {
    const marker = join(work, `token-cmd-ran-${Math.random()}`);
    const r = spawnSync('node', [join(ROOT, 'scripts', 'cert-side-driver.mjs'), '--base', 'http://127.0.0.1:9', '--firebase-api-key', 'k',
      '--emails', 'a@x.invalid,b@x.invalid', '--out', join(work, 'never.env'), '--operator-tenant', 'default', '--set-passwords', 'p', '--admin-token-cmd', `touch ${marker}`],
    { encoding: 'utf8', env: { ...process.env, OPENWOP_CERT_OPERATOR_KEY: 'op', OPENWOP_CERT_IDT_ORIGIN: 'https://evil.example' }, timeout: 30_000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/OPENWOP_CERT_IDT_ORIGIN must be Google's origin or loopback; refusing https:\/\/evil\.example/);
    expect(() => readFileSync(marker)).toThrow();
  });

  it('db: the DSN swap moves only the database path, and the serving-version read refuses anything but one pinned number', async () => {
    const m = await import(lib('cert-side-db.mjs')) as { swapDatabase(d: unknown, n: unknown): string | null; servingDsnVersion(s: unknown): string | null; DSN_ENVS: string[]; DSN_SECRET: string };
    const n = 'openwop_20261228010203_0a1b2c';
    expect(m.swapDatabase('postgres://postgres:p%40ss@/openwop?host=/cloudsql/a:b:c', n)).toBe(`postgres://postgres:p%40ss@/${n}?host=/cloudsql/a:b:c`);
    for (const [d, name] of [['postgres://u:p@/a/b?h=1', n], ['mysql://u:p@h/openwop', n], ['postgres://u:p@h/openwop', 'x; DROP'], ['postgres://u:p@h/', n]] as const) expect(m.swapDatabase(d, name), d).toBeNull();
    const svc = (keys: string[], st: Record<string, unknown> = {}) => ({
      status: { traffic: [{ revisionName: 'r2', percent: 100 }], latestReadyRevisionName: 'r2', latestCreatedRevisionName: 'r2', ...st },
      spec: { template: { spec: { containers: [{ env: m.DSN_ENVS.map((name, i) => ({ name, valueFrom: { secretKeyRef: { name: m.DSN_SECRET, key: keys[i] } } })) }] } } },
    });
    expect(m.servingDsnVersion(svc(['7', '7', '7']))).toBe('7');
    expect(m.servingDsnVersion(svc(['7', '6', '7']))).toBeNull();
    expect(m.servingDsnVersion(svc(['latest', 'latest', 'latest']))).toBeNull();
    expect(m.servingDsnVersion(svc(['7', '7', '7'], { latestCreatedRevisionName: 'r3' }))).toBeNull(); // the new revision never became ready
    expect(m.servingDsnVersion(svc(['7', '7', '7'], { traffic: [{ revisionName: 'r2', percent: 50 }, { revisionName: 'r1', percent: 50 }] }))).toBeNull();
  });

  it('durability: the observation ceiling is the host\'s longest declared recovery bound plus margin, and an unreadable bound is refused', async () => {
    const m = await import(lib('cert-side-durability.mjs')) as { observationCeilingMs(b: unknown): number | null; MARGIN_MS: number; SUITE_DEFAULT_CEILING_MS: number };
    // The host's real shape (routes/durabilitySeam.ts): the top level names ONE class, the other sits beside it.
    const host = { class: 'leased', bound: 750_000, terms: [], classes: { unleased: { bound: 65_000, terms: [] }, leased: { bound: 750_000, terms: [] } } };
    expect(m.observationCeilingMs(host)).toBe(750_000 + m.MARGIN_MS);
    // The longest class governs even when the top level names the shorter one.
    expect(m.observationCeilingMs({ ...host, class: 'unleased', bound: 65_000, classes: { unleased: { bound: 65_000 }, leased: { bound: 900_000 } } })).toBe(900_000 + m.MARGIN_MS);
    expect(m.observationCeilingMs({ classes: [{ class: 'a', bound: 10_000 }] })).toBe(m.SUITE_DEFAULT_CEILING_MS);
    for (const bad of [null, {}, { bound: 'x' }, { classes: {} }, { bound: -1 }]) expect(m.observationCeilingMs(bad), JSON.stringify(bad)).toBeNull();
    // …and the cut derives it from the side service and hands it to the suite.
    const src = readFileSync(SH, 'utf8');
    expect(src).toMatch(/\/host\/durability\/bound" > "\$WORK\/bound\.json" \\\n\s+\|\| die/);
    expect(src).toContain('OPENWOP_DURABILITY_OBSERVATION_CEILING_MS="${DURABILITY_CEILING_MS:?derived in cmd_cut}"');
  });

  describe('readiness: a 503 is accepted only as the keyless managed tier (allow-list)', () => {
    type V = { ready: boolean; managedKeyless: string[]; reason: string };
    const verdict = async (code: string, checks: Record<string, unknown> | undefined): Promise<V> =>
      (await import(lib('cert-side-readiness.mjs')) as { readinessVerdict(c: string, b: unknown): V }).readinessVerdict(code, checks === undefined ? { status: 'degraded' } : { status: 'degraded', checks });
    const keyless = { providerId: 'openwop-free', ready: false, detail: 'no server-held key for minimax — add the managed:openwop-free key in Access → Connections (Host-global), or set MINIMAX_API_KEY and restart' };
    const base = (): Record<string, unknown> => ({ managedProviders: [keyless], config: { ok: true }, storage: { ok: true }, webSearch: { configured: false, source: null }, registryPacks: [], chainPacks: [] });

    it('readiness: a managed-only 503 (no server-held key) is ready, and names the keyless tier', async () => {
      const v = await verdict('503', base());
      expect(v.ready, v.reason).toBe(true);
      expect(v.managedKeyless).toEqual(['openwop-free']);
      expect((await verdict('200', undefined)).ready).toBe(true);
    });
    it('readiness: a 503 with the config check failing is refused', async () => {
      const v = await verdict('503', { ...base(), config: { ok: false, error: 'OPENWOP_SESSION_SECRET missing' } });
      expect(v.ready).toBe(false);
      expect(v.reason).toMatch(/config/);
    });
    it('readiness: a 503 with the storage check failing is refused', async () => {
      const v = await verdict('503', { ...base(), storage: { ok: false, error: 'connect ECONNREFUSED' } });
      expect(v.ready).toBe(false);
      expect(v.reason).toMatch(/storage/);
    });
    it('readiness: a managed provider failing for a reason other than a missing key is refused', async () => {
      const v = await verdict('503', { ...base(), managedProviders: [keyless, { providerId: 'openwop-free@x', ready: false, detail: 'managed-provider store not configured (configureManagedProvider was not called)' }] });
      expect(v.ready).toBe(false);
      expect(v.reason).toMatch(/another reason/);
    });
    it('readiness: an unrecognised extra check is refused, and so is a 503 with nothing failing or no checks', async () => {
      const v = await verdict('503', { ...base(), queueDepth: { ok: false } });
      expect(v.ready).toBe(false);
      expect(v.reason).toMatch(/unrecognised check "queueDepth"/);
      expect((await verdict('503', { ...base(), managedProviders: [] })).ready).toBe(false);
      expect((await verdict('503', undefined)).ready).toBe(false);
      expect((await verdict('500', base())).ready).toBe(false);
    });
  });

  it('the sign gate passes only a clean served-host bundle with the side service\'s own name', () => {
    const r256 = ['admission-order', 'clarification', 'provider-tool-suppressed', 'trust-approver', 'turn-recovery', 'turn-replay'];
    const bundle = (o: { host?: Record<string, unknown>; extra?: Array<{ id: string; result: string }>; fail0256?: boolean } = {}) => ({
      host: { name: 'openwop-app-cert-side', vendor: 'openwop-app', version: '1', build: { kind: 'image-digest', id: 'sha256:abc' }, ...(o.host ?? {}) },
      results: { requirements: [
        ...r256.map((x, i) => ({ id: `openwop.requirement.0256.${x}`, result: o.fail0256 && i === 3 ? 'executed-fail' : 'executed-pass' })),
        { id: 'openwop.requirement.other', result: 'inapplicable' },
        ...(o.extra ?? []),
      ] },
      claimedProfiles: [],
    });
    const gate = (b: unknown, prodName = 'openwop-workflow-engine') => { const f = join(work, `b-${Math.random()}.json`); writeFileSync(f, JSON.stringify(b)); return spawnSync('node', [join(ROOT, 'scripts', 'lib', 'cert-side-analyze.mjs'), f, '--expect-name', 'openwop-app-cert-side', '--prod-name', prodName], { encoding: 'utf8' }).status; };
    expect(gate(bundle())).toBe(0);
    expect(gate(bundle({ host: { deployment: 'anything-else' } }))).not.toBe(0); // allow-list: no deployment at all
    expect(gate(bundle({ host: { name: 'some-other-name' } }))).not.toBe(0);
    expect(gate(bundle(), 'openwop-app-cert-side')).not.toBe(0); // prod's live name equals ours
    expect(gate(bundle({ extra: [{ id: 'openwop.requirement.x', result: 'executed-fail' }] }))).not.toBe(0);
    expect(gate(bundle({ host: { deployment: 'colocated-companion' } }))).not.toBe(0);
    expect(gate(bundle({ host: { name: 'openwop-workflow-engine' } }))).not.toBe(0);
    expect(gate(bundle({ host: { build: { kind: 'commit', id: 'abc' } } }))).not.toBe(0);
    expect(gate(bundle({ extra: [{ id: 'openwop.requirement.x', result: 'blocked' }] }))).not.toBe(0);
    expect(gate(bundle({ fail0256: true }))).not.toBe(0);
  });
});

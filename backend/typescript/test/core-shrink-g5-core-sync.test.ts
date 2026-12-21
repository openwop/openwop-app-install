/**
 * ADR 1241 Q18 (core-shrink G5) — a fork carries only a DELTA over upstream core.
 *
 * - `distributions/upstream-core.json` (the release stamp) is produced ONCE, by
 *   openwop-app's `build-whitelabel-zip.sh`, from the ARCHIVED commit
 *   (`scripts/lib/stamp-upstream-core.mjs`). The openwop-app-install mirror
 *   tracks it, and its rebuild VERIFIES and keeps it, so the stamp still names
 *   openwop-app's commit (the round trip below).
 * - `distributions/core-delta.json` (`{ add: { <id>: <why> } }`) is adopter-owned,
 *   additions only.
 * - In a FORK (`scripts/lib/fork-signal.mjs`, a signal independent of the stamp),
 *   a missing stamp fails, an edited stamp fails (coreSha256), and bundles.json
 *   core must equal the core AT the commit the fork's pin records, so editing
 *   the stamp and the core together does not pass.
 *
 * Sabotage (witnessed in the PR):
 *  1. drop the "is a fork … but has no upstream-core.json" push in checkForkCore
 *     → "a fork with no stamp fails" goes red;
 *  2. make upstreamCoreStamp read the working tree instead of the commit →
 *     "the stamp is read from the archived commit" goes red.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCoreSync, checkCoreSyncList, checkForkCore, loadCoreDelta, generate } from '../../../scripts/gen-distribution.mjs';
import { upstreamCoreStamp, verifyStamp, coreDigest } from '../../../scripts/lib/stamp-upstream-core.mjs';
import { forkSignal } from '../../../scripts/lib/fork-signal.mjs';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';
import { IS_FORK, expectReadsAsUpstreamOrNamedFork } from './helpers/forkAware.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

let tmp: string;
beforeAll(() => { tmp = mkdtempSync(join(tmpdir(), 'owp-g5-')); });
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); });

function file(name: string, body: unknown): string {
  const p = join(tmp, name);
  writeFileSync(p, JSON.stringify(body), 'utf8');
  return p;
}

function put(root: string, rel: string, body: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body, 'utf8');
}

function gitIn(root: string) {
  return (...args: string[]): string => execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
}

/** A fresh git repo with a committed bundles.json core. Returns { root, head }. */
function repoWithCore(core: string[]): { root: string; head: string } {
  const root = mkdtempSync(join(tmp, 'repo-'));
  const git = gitIn(root);
  git('init', '-q');
  put(root, 'distributions/bundles.json', JSON.stringify({ core, bundles: {} }));
  put(root, 'package.json', JSON.stringify({ version: '9.9.9' }));
  git('add', '-A');
  git('commit', '-q', '-m', 'release');
  return { root, head: git('rev-parse', 'HEAD').trim() };
}

describe('the delta (pure)', () => {
  const base = {
    core: ['users', 'settings'],
    registered: new Set(['users', 'settings', 'kb', 'crm', 'voice']),
    bundled: new Map([['crm', 'crm']]),
    dependsOn: { voice: ['crm'] } as Record<string, string[]>,
  };

  it('passes a clean delta, and refuses one with no reason, unregistered, already core, bundled, or with a non-core hard dep', () => {
    expect(checkCoreSync({ ...base, delta: { add: { kb: 'fork pins kb' } } })).toEqual([]);
    const errors = checkCoreSync({ ...base, delta: { add: { kb: '', ghost: 'x', users: 'x', crm: 'x' } } });
    expect(errors.some((e) => e.includes("'kb' with no reason"))).toBe(true);
    expect(errors.some((e) => e.includes("'ghost', which is not a registered feature"))).toBe(true);
    expect(errors.some((e) => e.includes("'users', which is already upstream core"))).toBe(true);
    expect(errors.some((e) => e.includes("'crm', which is in bundle 'crm'"))).toBe(true);
    const open = checkCoreSync({ ...base, delta: { add: { voice: 'x' } } });
    expect(open.some((e) => e.includes("'voice', which hard-depends on non-core 'crm'"))).toBe(true);
  });

  it('the delta only adds: any other key is refused', () => {
    expect(() => loadCoreDelta(file('delta-remove.json', { add: {}, remove: ['users'] }))).toThrow(/only ADDS ids/);
    expect(loadCoreDelta(join(tmp, 'absent.json'))).toBeNull();
  });
});

describe('the stamp', () => {
  it('is read from the archived commit, never the working tree', () => {
    const { root, head } = repoWithCore(['a', 'b']);
    put(root, 'distributions/bundles.json', JSON.stringify({ core: ['a', 'b', 'dirty'], bundles: {} }));
    const stamp = upstreamCoreStamp(root, head);
    expect(stamp).toMatchObject({ commit: head, core: ['a', 'b'], version: '9.9.9', coreSha256: coreDigest(['a', 'b']) });
  });

  it('verifies: an intact stamp passes; an edited core without its digest fails; a different bundles.json core fails', () => {
    const stamp = { core: ['a', 'b'], coreSha256: coreDigest(['a', 'b']) };
    expect(verifyStamp(stamp, ['b', 'a'])).toEqual([]);
    expect(verifyStamp({ ...stamp, core: ['a', 'b', 'x'] }, ['a', 'b', 'x']).some((e) => e.includes('coreSha256 does not match'))).toBe(true);
    expect(verifyStamp(stamp, ['a', 'x']).some((e) => e.includes('+x -b'))).toBe(true);
  });
});

describe('fork detection and the fork check (fixture repos)', () => {
  it('upstream (no fork signal, no stamp) passes', () => {
    const { root } = repoWithCore(['a']);
    expect(forkSignal(root)).toEqual([]);
    expect(checkForkCore({ root, core: ['a'], stamp: undefined })).toMatchObject({ fork: false, errors: [] });
  });

  it('a fork with no stamp fails (the signal does not depend on the stamp)', () => {
    const { root } = repoWithCore(['a']);
    mkdirSync(join(root, 'backend/typescript/src/adopter'), { recursive: true });
    const r = checkForkCore({ root, core: ['a'], stamp: undefined });
    expect(r.fork).toBe(true);
    expect(r.errors.some((e) => e.includes('is a fork') && e.includes('has no distributions/upstream-core.json'))).toBe(true);
  });

  it('a fork that edits bundles.json core AND re-stamps consistently still fails against its pin', () => {
    const { root, head } = repoWithCore(['a', 'b']);
    const git = gitIn(root);
    put(root, 'distributions/upstream-core.json', JSON.stringify(upstreamCoreStamp(root, head)));
    git('add', '-A');
    git('commit', '-q', '-m', 'release with stamp');
    const pinned = git('rev-parse', 'HEAD').trim();
    put(root, 'acme/upstream.json', JSON.stringify({ distributionCommit: pinned }));
    // The fork edits its core and rewrites the stamp to match, digest and all.
    const forged = { core: ['a', 'b', 'x'], coreSha256: coreDigest(['a', 'b', 'x']), commit: pinned };
    const r = checkForkCore({ root, core: ['a', 'b', 'x'], stamp: forged });
    expect(r.fork).toBe(true);
    expect(r.errors.some((e) => e.includes('differs from the core at the pinned upstream commit') && e.includes('+x'))).toBe(true);
    expect(r.errors.some((e) => e.includes('differs from the stamp at the pinned upstream commit'))).toBe(true);
    // Positive control: the untouched release passes.
    const ok = checkForkCore({ root, core: ['a', 'b'], stamp: upstreamCoreStamp(root, pinned) });
    expect(ok.errors).toEqual([]);
  });

  it('a pin whose commit is not in the clone fails', () => {
    const { root } = repoWithCore(['a']);
    put(root, 'acme/upstream.json', JSON.stringify({ distributionCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }));
    const r = checkForkCore({ root, core: ['a'], stamp: { core: ['a'], coreSha256: coreDigest(['a']) } });
    expect(r.errors.some((e) => e.includes('is not in this clone'))).toBe(true);
  });
});

describe("this tree's files", () => {
  it('openwop-app reads as upstream and is green', () => {
    expectReadsAsUpstreamOrNamedFork(REPO);
    // ADR 1241 G4 fork overlay (2026-12-20): in a fork that runs this file, the fork's
    // OWN stamp and delta must pass G5 (upstream has neither, so it reads absent paths).
    const r = IS_FORK
      ? checkCoreSyncList()
      : checkCoreSyncList({ coreDeltaPath: join(tmp, 'absent.json'), upstreamCorePath: join(tmp, 'absent-stamp.json') });
    expect(r.errors).toEqual([]);
  });

  it('a delta id joins core: an include-mode manifest stops excluding it', () => {
    const without = generate('no-sales', { write: false, coreDeltaPath: join(tmp, 'absent.json') });
    expect(without.excludedBackend).toContain('computer-use');
    const delta = file('delta-cu.json', { add: { 'computer-use': 'fixture: the fork ships it in every build' } });
    expect(generate('no-sales', { write: false, coreDeltaPath: delta }).excludedBackend).not.toContain('computer-use');
  }, CATALOG_WALK_TIMEOUT_MS);
});

describe('the install-repo round trip (build → unzip into the mirror → git add → rebuild)', () => {
  const STUBS = [
    'README.md', 'CHANGELOG.md', 'RELEASES.md', 'ROADMAP.md', 'ARCHITECTURE.md', 'DESIGN.md', 'FEATURES.md', 'conformance.md',
    'DEPLOY.md', 'DEPLOY-SMOKE.md', 'OPENWOP-SYNC.md', 'OPENWOP-WHATSAPP.md',
    'providers.json', 'packs/p.json', 'schemas/v2/ids.schema.json', 'conformance-fixtures/f.json',
    'clients/desktop/branding.json', 'clients/desktop/src/main.js', 'clients/ios/project.yml', 'clients/ios/Sources/OpenWOP/Branding.swift',
    'deploy/README.md', 'deploy/compose/docker-compose.yml', 'deploy/gcp/up.sh', 'deploy/fly/fly.toml', 'deploy/render/render.yaml', 'deploy/aws/main.tf', 'deploy/azure/main.bicep',
  ];
  const build = (root: string) => spawnSync('bash', [join(root, 'scripts', 'build-whitelabel-zip.sh')], { cwd: root, encoding: 'utf8', env: { ...process.env, OUT_DIR: join(root, 'out') } });
  const stampIn = (root: string) => execFileSync('unzip', ['-p', join(root, 'out', 'openwop-demo-app.zip'), 'openwop-demo-app/distributions/upstream-core.json'], { encoding: 'utf8' });

  it('stamps once from openwop-app, and the mirror rebuild verifies and keeps it; a mirror whose core drifted fails', () => {
    const { root: up } = repoWithCore(['a', 'b']);
    const gitUp = gitIn(up);
    for (const s of STUBS) put(up, s, 'stub\n');
    for (const f of ['build-whitelabel-zip.sh', 'lib/stamp-upstream-core.mjs', 'lib/entry-module.mjs']) {
      mkdirSync(dirname(join(up, 'scripts', f)), { recursive: true });
      cpSync(join(REPO, 'scripts', f), join(up, 'scripts', f));
    }
    gitUp('add', '-A');
    gitUp('commit', '-q', '-m', 'release commit');
    const release = gitUp('rev-parse', 'HEAD').trim();
    const first = build(up);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(`stamped distributions/upstream-core.json from ${release.slice(0, 10)}`);
    const stamped = stampIn(up);
    expect(JSON.parse(stamped)).toMatchObject({ commit: release, core: ['a', 'b'] });

    // publish-install-repo.sh: unzip into the mirror and `git add -A` (the stamp becomes TRACKED).
    const mirror = mkdtempSync(join(tmp, 'mirror-'));
    const gitM = gitIn(mirror);
    gitM('init', '-q');
    execFileSync('unzip', ['-q', join(up, 'out', 'openwop-demo-app.zip'), '-d', join(mirror, '_x')]);
    cpSync(join(mirror, '_x', 'openwop-demo-app'), mirror, { recursive: true });
    rmSync(join(mirror, '_x'), { recursive: true, force: true });
    expect(existsSync(join(mirror, 'distributions/upstream-core.json'))).toBe(true);
    gitM('add', '-A');
    gitM('commit', '-q', '-m', 'sync: white-label bundle');

    // publish-release.yml: the mirror rebuilds with the same script.
    const second = build(mirror);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain('verified tracked distributions/upstream-core.json');
    expect(stampIn(mirror)).toBe(stamped); // byte for byte: still names openwop-app's commit

    // A mirror whose bundles.json drifted from its tracked stamp cannot publish.
    put(mirror, 'distributions/bundles.json', JSON.stringify({ core: ['a', 'b', 'x'], bundles: {} }));
    gitM('commit', '-q', '-am', 'drift');
    const third = build(mirror);
    expect(third.status).toBe(1);
    expect(third.stdout + third.stderr).toContain('fails verification');
  });

  it('upstream may never track distributions/core-delta.json (adopter-owned)', () => {
    const root = mkdtempSync(join(tmp, 'zip-'));
    const git = gitIn(root);
    git('init', '-q');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    cpSync(join(REPO, 'scripts', 'build-whitelabel-zip.sh'), join(root, 'scripts', 'build-whitelabel-zip.sh'));
    put(root, 'distributions/core-delta.json', '{"add":{}}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture');
    const r = build(root);
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain('distributions/core-delta.json');
    expect(r.stdout + r.stderr).not.toContain('archiving HEAD');
  });
});

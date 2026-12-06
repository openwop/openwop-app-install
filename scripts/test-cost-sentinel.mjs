import assert from 'node:assert/strict';
import test from 'node:test';
import { idleWarmRevisions, idleBurners, overCapacity, buildMinutes, runningVms, sqlTierDrift, evaluateProject, report } from './cost-sentinel/checks.mjs';

// ADR 1234: the cost sentinel's rules. The first case is the 2026-12-04
// incident's exact shape, read from myndhyve-prod before the fix.
const conformance = {
  name: 'workflow-runtime-conformance', region: 'us-central1',
  traffic: [
    { revisionName: 'wrc-00012-duc', tag: 'debug-fc' },
    { revisionName: 'wrc-00020-nis', tag: 'canary-1651' },
    { revisionName: 'wrc-00021-hxt', percent: 100, latestRevision: true },
  ],
};
const revs = { 'wrc-00012-duc': { minScale: 1 }, 'wrc-00020-nis': { minScale: 1 }, 'wrc-00021-hxt': { minScale: 0 } };

test('a tagged revision with minScale and 0% traffic fails, with the remove-tags fix', () => {
  const f = idleWarmRevisions('myndhyve-prod', conformance, revs);
  assert.equal(f.length, 2);
  assert.equal(f[0].level, 'fail');
  assert.match(f[0].fix, /--remove-tags debug-fc/);
});

test('a tag on a minScale-0 revision, or the serving revision, is not flagged', () => {
  const svc = { name: 's', region: 'r', traffic: [{ revisionName: 'a', tag: 'smoke' }, { revisionName: 'b', percent: 100, tag: 'live' }] };
  assert.deepEqual(idleWarmRevisions('p', svc, { a: { minScale: 0 }, b: { minScale: 1 } }), []);
});

test('instances billed with no requests is an idle burner; a serving backend is not', () => {
  const f = idleBurners('p', [
    { service: 'conformance', instances: 6, requests: 0 },
    { service: 'backend', instances: 1, requests: 4147 },
  ]);
  assert.deepEqual(f.map(x => x.what.split(':')[0]), ['conformance']);
});

test('capacity over the allowlist: unlisted fails, listed-but-over warns', () => {
  const f = overCapacity('p', [{ service: 'x', vcpu: 12 }, { service: 'backend', vcpu: 2.2 }, { service: 'ok', vcpu: 1 }], { backend: 1, ok: 1 });
  assert.deepEqual(f.map(x => [x.what.split(':')[0], x.level]), [['x', 'fail'], ['backend', 'warn']]);
});

test('build minutes warn and fail thresholds', () => {
  assert.equal(buildMinutes('p', 60).length, 0);
  assert.equal(buildMinutes('p', 200)[0].level, 'warn');
  assert.equal(buildMinutes('p', 2400)[0].level, 'fail');
});

test('running VMs off the allowlist fail; stopped or allowed ones do not', () => {
  const f = runningVms('p', [
    { name: 'gate', status: 'RUNNING', machineType: 'c2d-standard-16', zone: 'z' },
    { name: 'gate2', status: 'TERMINATED', machineType: 'x', zone: 'z' },
    { name: 'ok', status: 'RUNNING', machineType: 'x', zone: 'z' },
  ], ['ok']);
  assert.deepEqual(f.map(x => x.what.split(' ')[1]), ['gate']);
});

test('SQL tier drift and unlisted instances warn', () => {
  const f = sqlTierDrift('p', [{ name: 'a', tier: 'db-custom-1-3840' }, { name: 'b', tier: 'db-g1-small' }, { name: 'c', tier: 'db-g1-small' }], { a: 'db-g1-small', b: 'db-g1-small' });
  assert.deepEqual(f.map(x => x.rule), ['sql-tier-drift', 'sql-unlisted']);
});

test('an unreadable source is a warning, never a silent clean', () => {
  const f = evaluateProject({ project: 'p', unreadable: ['cloud run metrics (403)'] });
  assert.equal(f.length, 1);
  assert.equal(f[0].rule, 'unreadable');
});

test('report: fails sort first and set exit code 1; nothing found is clean, exit 0', () => {
  const r = report([{ level: 'warn', project: 'b', what: 'w', fix: 'x' }, { level: 'fail', project: 'a', what: 'f', fix: 'y' }]);
  assert.equal(r.code, 1);
  assert.match(r.text, /^FAIL {2}a/);
  assert.deepEqual(report([]), { text: 'cost-sentinel: clean', fails: 0, warns: 0, code: 0 });
});

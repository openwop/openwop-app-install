#!/usr/bin/env node
// ADR 1372 — the sign gate for a cert-side bundle: exit 0 only with ZERO blocked rows,
// ZERO failing rows (opted-out profiles are inapplicable, never fail), and all six
// openwop.requirement.0256.* rows executed-pass. Prints every
// non-pass row so a NOT CLEAN verdict names its rows. Also checks the bundle is NOT a
// companion bundle and does not carry prod's host name (the openwop session's rules).
import { readFileSync } from 'node:fs';
// usage: cert-side-analyze.mjs <bundle.json> --expect-name <side host name> --prod-name <prod's OPENWOP_SERVICE_NAME>
const argOf = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const EXPECT = argOf('--expect-name') ?? 'openwop-app-cert-side';
const PROD = argOf('--prod-name') ?? 'openwop-workflow-engine';
const b = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const rows = b.results?.requirements ?? [];
const by = {};
for (const r of rows) by[r.result] = (by[r.result] ?? 0) + 1;
console.log('host.build', b.host?.build, 'deployment', b.host?.deployment, 'signingKeyId', b.host?.signingKeyId);
console.log('totals', JSON.stringify(b.results?.totals), 'by-result', JSON.stringify(by));
console.log('claimedProfiles certified:', (b.claimedProfiles ?? []).filter((p) => p.certified).length, '/', (b.claimedProfiles ?? []).length);
const blocked = rows.filter((r) => r.result === 'blocked');
console.log(`BLOCKED rows: ${blocked.length}`);
for (const r of blocked) console.log('  blocked', r.id, '—', (r.detail ?? '').slice(0, 300));
const fails = rows.filter((r) => /fail/.test(r.result));
console.log(`FAILING rows: ${fails.length}`);
for (const r of fails) console.log('  ', r.result, r.id, '—', (r.detail ?? '').slice(0, 300));
const r256 = rows.filter((r) => r.id.startsWith('openwop.requirement.0256.'));
console.log(`RFC 0256 rows: ${r256.length}`);
for (const r of r256) console.log('  ', r.result, r.id, r.result === 'executed-pass' ? '' : '— ' + (r.detail ?? '').slice(0, 300));
// Allow-lists, not deny-lists: the side service's own name only, a served host only
// (no `deployment` field at all), and an image digest only.
const identityOk = b.host?.name === EXPECT && b.host?.name !== PROD && b.host?.name !== 'openwop-workflow-engine'
  && b.host?.deployment === undefined && b.host?.build?.kind === 'image-digest';
console.log('host', JSON.stringify({ name: b.host?.name, vendor: b.host?.vendor, version: b.host?.version, build: b.host?.build, deployment: b.host?.deployment }), identityOk ? '' : `— IDENTITY NOT AS RULED (want name ${EXPECT}, not prod's ${PROD}; no deployment; image-digest build)`);
const ok = identityOk && blocked.length === 0 && fails.length === 0 && r256.length === 6 && r256.every((r) => r.result === 'executed-pass');
console.log(ok ? 'VERDICT: CLEAN (served host, zero blocked, zero failing, six 0256 executed-pass)' : 'VERDICT: NOT CLEAN — do not sign');
process.exit(ok ? 0 : 3);

#!/usr/bin/env node
/**
 * ADR 1360 P2 — set up the RFC 0256 trust-approver people on a colocated
 * companion boot (`scripts/release-conformance.sh --keep`) through REAL routes
 * only, then write the env the certify run needs.
 *
 * The in-process lane (`backend/typescript/conformance/run.ts`) writes member
 * rows and keys straight into storage. A container cannot be reached that way,
 * and a seam that did it would witness a path production never takes. So this
 * drives the same routes a person and an operator use:
 *
 *   1. the operator key ensures the root org of its OWN tenant
 *      (`POST /host/openwop-app/workspaces/default/ensure-root`, ADR 1360 D10);
 *   2. the operator adds `oidc:<sub>` to that workspace (the member route);
 *   3. the person, as a cookieless OIDC bearer minted on an issuer at the URL the
 *      companion trusts, switches to it (`…/workspaces/default/switch`) — the
 *      deliberate switch the bearer lane honours (ADR 1360 D1/D9);
 *   4. the person issues their own key (`POST …/developer-keys`), which lands in
 *      that workspace with `createdBy` = the person.
 *
 * It does this for the bound person and for a second principal, checks each
 * result (a key in the wrong tenant, or a bearer still in its personal tenant,
 * fails the run), and closes its issuer so the suite can bind the same port.
 *
 * The suite later mints the bound person's tokens on its OWN harness issuer at
 * the same URL. The subject's home tenant is derived from `iss:sub`, so it is
 * the same person; the suite's issuer has a different `kid`, which the host
 * re-fetches the JWKS for.
 *
 * Usage:
 *   node scripts/companion-bound-person.mjs --out <env-file>
 * Env (defaults are the companion's, `release-conformance.sh`):
 *   OPENWOP_RC_BASE                 http://127.0.0.1:18099
 *   OPENWOP_RC_API_KEY              release-conformance-token
 *   OPENWOP_TEST_OIDC_ISSUER_URL    http://host.docker.internal:18102
 *   OPENWOP_TEST_OIDC_AUDIENCE      openwop-conformance
 *   OPENWOP_CONFORMANCE_HARNESS_HOST  set ⇒ the issuer binds 0.0.0.0 (as the suite does)
 *
 * The written file holds two `owk_` keys for an ephemeral `memory://` container.
 * It is created mode 0600 and never printed.
 */
import { createServer } from 'node:http';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';

const BASE = (process.env.OPENWOP_RC_BASE ?? 'http://127.0.0.1:18099').replace(/\/+$/, '');
const OP_KEY = process.env.OPENWOP_RC_API_KEY ?? 'release-conformance-token';
const ISSUER = (process.env.OPENWOP_TEST_OIDC_ISSUER_URL ?? 'http://host.docker.internal:18102').replace(/\/+$/, '');
const AUDIENCE = process.env.OPENWOP_TEST_OIDC_AUDIENCE?.trim() || 'openwop-conformance';
const WORKSPACE = 'default';
const H = '/host/openwop-app';

const outIdx = process.argv.indexOf('--out');
const OUT = outIdx > 0 ? process.argv[outIdx + 1] : undefined;
if (!OUT) {
  console.error('usage: node scripts/companion-bound-person.mjs --out <env-file>');
  process.exit(2);
}

const die = (msg) => { console.error(`✗ companion-bound-person: ${msg}`); process.exit(1); };
const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// ── a synthetic issuer at the URL the companion trusts ──
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = `companion-driver-${randomBytes(6).toString('hex')}`;
const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
const discovery = JSON.stringify({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json`, id_token_signing_alg_values_supported: ['RS256'] });
const port = Number(new URL(ISSUER).port || 80);
const bind = process.env.OPENWOP_CONFORMANCE_HARNESS_HOST?.trim() ? '0.0.0.0' : '127.0.0.1';
const issuerServer = createServer((req, res) => {
  if (req.url === '/.well-known/jwks.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(jwks); return; }
  if (req.url === '/.well-known/openid-configuration') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(discovery); return; }
  res.writeHead(404); res.end();
});
await new Promise((ok, fail) => { issuerServer.once('error', fail); issuerServer.listen(port, bind, ok); })
  .catch((e) => die(`could not serve the issuer on ${bind}:${port} (${e.message}) — is a suite run holding it?`));

function mint(sub) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid, typ: 'JWT' };
  const payload = { iss: ISSUER, aud: AUDIENCE, sub, iat: now, exp: now + 300, auth_time: now, nonce: randomBytes(8).toString('hex') };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${b64url(createSign('sha256').update(input).sign(privateKey))}`;
}

async function call(token, method, path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'OpenWOP-Version': '2' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json };
}

/** One person through the real routes; returns their key. Never prints it. */
async function person(sub, label) {
  const member = await call(OP_KEY, 'POST', `${H}/orgs/${WORKSPACE}/members`, { displayName: label, subject: `oidc:${sub}`, roles: ['owner'] });
  if (member.status !== 201) die(`${label}: adding oidc:${sub} to ${WORKSPACE} answered ${member.status} ${JSON.stringify(member.body)}`);
  const before = await call(mint(sub), 'GET', `${H}/me/workspaces`);
  if (before.status !== 200) die(`${label}: GET /me/workspaces as the bearer answered ${before.status} ${JSON.stringify(before.body)}`);
  const personal = before.body.personal;
  const sw = await call(mint(sub), 'POST', `${H}/workspaces/${WORKSPACE}/switch`, {});
  if (sw.status !== 200) die(`${label}: the switch answered ${sw.status} ${JSON.stringify(sw.body)}`);
  // A NEW token and no cookie: the bearer lane must now land in the workspace.
  const after = await call(mint(sub), 'GET', `${H}/me/workspaces`);
  if (after.body.active !== WORKSPACE) {
    die(`${label}: after the switch a cookieless bearer is active in ${after.body.active}, not ${WORKSPACE} — the host does not honour the deliberate switch (ADR 1360), so the person's key would land in their personal tenant`);
  }
  const key = await call(mint(sub), 'POST', `${H}/developer-keys`, { name: `conformance ${label} (RFC 0256 trust-approver, companion)`, scopes: ['*'] });
  if (key.status !== 201 || typeof key.body.token !== 'string') die(`${label}: issuing the key answered ${key.status} ${JSON.stringify({ ...key.body, token: undefined })}`);
  if (key.body.key?.tenantId !== WORKSPACE) die(`${label}: the key landed in ${key.body.key?.tenantId}, not ${WORKSPACE}`);
  if (key.body.key?.createdBy !== `oidc:${sub}`) die(`${label}: the key's createdBy is ${key.body.key?.createdBy}, not oidc:${sub}`);
  console.log(`✓ ${label}: oidc:${sub} is a member of ${WORKSPACE}, switched from ${personal}, key ${key.body.key.keyId ?? '(id hidden)'} in ${WORKSPACE}`);
  return key.body.token;
}

try {
  const ensured = await call(OP_KEY, 'POST', `${H}/workspaces/${WORKSPACE}/ensure-root`, { name: 'Default' });
  if (ensured.status !== 201 && ensured.status !== 200) die(`ensure-root answered ${ensured.status} ${JSON.stringify(ensured.body)}`);
  console.log(`✓ ${WORKSPACE} has a workspace root (${ensured.status === 201 ? 'created' : 'already there'})`);
  const stamp = randomBytes(4).toString('hex');
  const boundSub = `conformance-bound-approver-${stamp}`;
  const boundKey = await person(boundSub, 'bound approver');
  const secondKey = await person(`conformance-second-principal-${stamp}`, 'second principal');
  const lines = [
    '# Written by scripts/companion-bound-person.mjs (ADR 1360 P2). Ephemeral memory:// container keys.',
    `export OPENWOP_TEST_OIDC_ISSUER_URL='${ISSUER}'`,
    `export OPENWOP_TEST_OIDC_AUDIENCE='${AUDIENCE}'`,
    `export OPENWOP_TEST_BOUND_OIDC_SUB='${boundSub}'`,
    `export OPENWOP_TEST_BOUND_CREATOR_API_KEY='${boundKey}'`,
    `export OPENWOP_TEST_SECOND_PRINCIPAL_API_KEY='${secondKey}'`,
    '',
  ];
  // `mode` applies only when the file is CREATED: an existing file keeps its
  // permissions. Unlink first so the keys never land in a wider-mode file.
  try { unlinkSync(OUT); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  writeFileSync(OUT, lines.join('\n'), { mode: 0o600, flag: 'wx' });
  chmodSync(OUT, 0o600);
  console.log(`✓ wrote ${OUT} (mode 0600; keys not printed)`);
} finally {
  await new Promise((ok) => issuerServer.close(() => ok()));
}

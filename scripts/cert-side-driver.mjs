#!/usr/bin/env node
/**
 * ADR 1372 §3 — the bound people for a served-host RFC 0256 cut, through the
 * app's NORMAL sign-in and real routes only. No harness issuer, no test seam.
 *
 *   OPENWOP_CERT_OPERATOR_KEY=<env key> node scripts/cert-side-driver.mjs --base <side service url> --operator-tenant <tenant>
 *     --firebase-api-key <public web key> --emails <approver>,<second> --out <env file>
 *     [--set-passwords <project> --admin-token-cmd "<cmd printing an access token>"]
 *
 * For each account:
 *   1. (with --set-passwords) create the account if absent and set a FRESH random
 *      password through the Identity Toolkit admin API. The password exists only
 *      in this process; nothing stores it.
 *   2. sign in the way the browser does (`accounts:signInWithPassword`), giving a
 *      Firebase ID token from the issuer prod trusts;
 *   3. one bearer request to the side service; with cookies on, the bearer lane
 *      mints the app's session cookie (ADR 1360). From then on only the cookie;
 *   4. the operator ensures the operator tenant's root and adds `oidc:<uid>` as a member;
 *   5. the person switches to that tenant with their cookie, reads the selection
 *      token, and self-issues an `owk_` key (checked: that tenant, issued by
 *      that person).
 * The env file (mode 0600, unlinked first) carries:
 *   OPENWOP_TEST_BOUND_APPROVER_HEADERS     {"Cookie": …, "x-openwop-workspace-selection": …}
 *   OPENWOP_TEST_BOUND_CREATOR_API_KEY      the approver's own key
 *   OPENWOP_TEST_SECOND_PRINCIPAL_HEADERS   the second person's session headers
 *   OPENWOP_TEST_SECOND_PRINCIPAL_API_KEY   the second person's own key
 *   OPENWOP_TEST_LOW_SCOPE_KEY              an operator-minted key with runs:read, proposals:read/write
 * Nothing secret is printed.
 *
 * The public web key is Firebase's auto-created BROWSER key, restricted to the SPA's
 * referrers. A Node fetch sends no Referer, so Google answers 403 (MEASURED
 * 2026-12-26, the second ADR 1372 attempt). `accounts:signInWithPassword` therefore
 * carries the SPA's own `Referer`, exactly what the browser sends. ONLY that call:
 * the side service's CSRF guard refuses a cookie request whose Referer is a foreign
 * origin, so no request to the side service carries one.
 */
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
const die = (m) => { console.error(`✗ cert-side-driver: ${m}`); process.exit(1); };
const BASE = (arg('--base') ?? '').replace(/\/$/, '');
const OP = process.env.OPENWOP_CERT_OPERATOR_KEY; // env, never argv: argv is visible to every process on the machine
const WEB_KEY = arg('--firebase-api-key');
const EMAILS = (arg('--emails') ?? '').split(',').filter(Boolean);
const OUT = arg('--out');
const PROJECT = arg('--set-passwords');
const TOKEN_CMD = arg('--admin-token-cmd');
/** The tenant the operator key is bound to (cert-side.sh's OPERATOR_TENANT): the people join it. */
const TENANT = arg('--operator-tenant');
if (!BASE || !OP || !WEB_KEY || EMAILS.length !== 2 || !OUT || !TENANT || !/^[A-Za-z0-9._-]+$/.test(TENANT)) die('usage: see the header');
const T = encodeURIComponent(TENANT);
const H = `${BASE}/host/openwop-app`;
/** Identity Toolkit's origin (tests point it at a local stub). */
const IDT = (process.env.OPENWOP_CERT_IDT_ORIGIN ?? 'https://identitytoolkit.googleapis.com').replace(/\/$/, '');
// A test hook only: the admin calls carry the deploy account's bearer token, so any
// origin but Google's own must be loopback.
if (IDT !== 'https://identitytoolkit.googleapis.com' && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(IDT)) {
  die(`OPENWOP_CERT_IDT_ORIGIN must be Google's origin or loopback; refusing ${IDT}, which would receive the deploy account's token`);
}
/** The SPA origin the browser key allows; sent only on the web-key call. */
const WEB_KEY_REFERER = 'https://app.openwop.dev/';
console.log(`  identity toolkit web-key calls carry Referer ${WEB_KEY_REFERER} (browser-key referrer restriction); no side-service request does`);

async function j(method, url, { headers = {}, body } = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json = {}; try { json = text ? JSON.parse(text) : {}; } catch { /* not json */ }
  return { status: r.status, json, setCookie: r.headers.getSetCookie?.() ?? [] };
}
const why = (r) => JSON.stringify(r.json?.error ?? r.json?.message ?? r.json).slice(0, 200);

async function adminPassword(email) {
  const tok = execSync(TOKEN_CMD, { encoding: 'utf8' }).trim();
  const h = { Authorization: `Bearer ${tok}`, 'X-Goog-User-Project': PROJECT };
  const base = `${IDT}/v1/projects/${PROJECT}`;
  const password = randomBytes(24).toString('base64url');
  const found = await j('POST', `${base}/accounts:lookup`, { headers: h, body: { email: [email] } });
  const localId = found.json?.users?.[0]?.localId;
  if (localId) {
    const u = await j('POST', `${base}/accounts:update`, { headers: h, body: { localId, password, disableUser: false } });
    if (u.status !== 200) die(`could not set ${email}'s password (${u.status} ${why(u)})`);
  } else {
    const c = await j('POST', `${base}/accounts`, { headers: h, body: { email, password, displayName: email.split('@')[0], emailVerified: false } });
    if (c.status !== 200) die(`could not create ${email} (${c.status} ${why(c)})`);
    console.log(`✓ created test account ${email}`);
  }
  return password;
}

async function signIn(email, password) {
  const r = await j('POST', `${IDT}/v1/accounts:signInWithPassword?key=${encodeURIComponent(WEB_KEY)}`, { headers: { Referer: WEB_KEY_REFERER }, body: { email, password, returnSecureToken: true } });
  if (r.status !== 200 || !r.json.idToken) die(`sign-in failed for ${email} (${r.status} ${why(r)})`);
  return { idToken: r.json.idToken, uid: r.json.localId };
}

const jar = (setCookie, prev = {}) => {
  const out = { ...prev };
  for (const c of setCookie) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
  return out;
};
const cookieHeader = (c) => Object.entries(c).map(([k, v]) => `${k}=${v}`).join('; ');

async function person(email, label) {
  const password = PROJECT ? await adminPassword(email) : die('--set-passwords is required (no stored passwords)');
  const { idToken, uid } = await signIn(email, password);
  const subject = `oidc:${uid}`;
  // 3. the one bearer request: the session cookie is minted here.
  const first = await j('GET', `${H}/me/workspaces`, { headers: { Authorization: `Bearer ${idToken}` } });
  if (first.status !== 200) die(`${label}: the first signed-in request answered ${first.status} ${why(first)}`);
  let cookies = jar(first.setCookie);
  if (Object.keys(cookies).length === 0) die(`${label}: no session cookie was set (are cookies on?)`);
  const personal = first.json.active;
  // 4. the operator makes them a member of the operator tenant.
  const add = await j('POST', `${H}/orgs/${T}/members`, { headers: { Authorization: `Bearer ${OP}` }, body: { displayName: label, subject, roles: ['owner'] } });
  if (add.status !== 201 && add.status !== 409) die(`${label}: adding ${subject} answered ${add.status} ${why(add)}`);
  // 5. cookie only from here.
  const sw = await j('POST', `${H}/workspaces/${T}/switch`, { headers: { Cookie: cookieHeader(cookies) }, body: {} });
  if (sw.status !== 200) die(`${label}: switch answered ${sw.status} ${why(sw)}`);
  cookies = jar(sw.setCookie, cookies);
  const ws = await j('GET', `${H}/me/workspaces`, { headers: { Cookie: cookieHeader(cookies) } });
  if (ws.status !== 200 || ws.json.active !== TENANT) die(`${label}: the session is not in ${TENANT} after the switch (${ws.status}, active ${ws.json.active})`);
  cookies = jar(ws.setCookie, cookies);
  const headers = { Cookie: cookieHeader(cookies), ...(typeof ws.json.selectionToken === 'string' ? { 'x-openwop-workspace-selection': ws.json.selectionToken } : {}) };
  const key = await j('POST', `${H}/developer-keys`, { headers, body: { name: `ADR 1372 cert ${label}`, scopes: ['*'] } });
  if (key.status !== 201 || !key.json.token) die(`${label}: self-issuing a key answered ${key.status} ${why(key)}`);
  if (key.json.key?.tenantId !== TENANT) die(`${label}: the key landed in ${key.json.key?.tenantId}, not ${TENANT}`);
  if (key.json.key?.createdBy !== subject) die(`${label}: the key was issued by ${key.json.key?.createdBy}, not ${subject}`);
  console.log(`✓ ${label}: ${subject} signed in (personal ${personal}), member of ${TENANT}, session in ${TENANT}, key ${key.json.key.keyId} in ${TENANT}`);
  return { headers, key: key.json.token };
}

const root = await j('POST', `${H}/workspaces/${T}/ensure-root`, { headers: { Authorization: `Bearer ${OP}` }, body: { name: 'Default' } });
if (root.status !== 201 && root.status !== 200) die(`ensure-root on ${TENANT} answered ${root.status} ${why(root)}`);
// The real cut runs on a NEW database (cert-side.sh step C). If the root was already
// there, the revision is still on the old one: stop before any suite row.
if (process.argv.includes('--expect-fresh-db') && root.json.created !== true) die(`--expect-fresh-db: ${TENANT}'s workspace root already existed, so this revision is NOT on the new database`);
console.log(`✓ ${TENANT} has a workspace root (${root.json.created ? 'created' : 'already there'})`);
const approver = await person(EMAILS[0], 'bound approver');
const second = await person(EMAILS[1], 'second principal');
const expires = new Date(Date.now() + 2 * 3600e3).toISOString();
const low = await j('POST', `${H}/developer-keys`, { headers: { Authorization: `Bearer ${OP}` }, body: { name: 'ADR 1372 low-scope', scopes: ['runs:read', 'proposals:read', 'proposals:write'], expiresAt: expires } });
if (low.status !== 201 || !low.json.token) die(`minting the low-scope key answered ${low.status} ${why(low)}`);
console.log(`✓ low-scope key ${low.json.key?.keyId} (runs:read, proposals:read/write)`);

const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const lines = [
  `OPENWOP_TEST_BOUND_APPROVER_HEADERS=${q(JSON.stringify(approver.headers))}`,
  `OPENWOP_TEST_BOUND_CREATOR_API_KEY=${q(approver.key)}`,
  `OPENWOP_TEST_SECOND_PRINCIPAL_HEADERS=${q(JSON.stringify(second.headers))}`,
  `OPENWOP_TEST_SECOND_PRINCIPAL_API_KEY=${q(second.key)}`,
  `OPENWOP_TEST_LOW_SCOPE_KEY=${q(low.json.token)}`,
  '',
];
try { unlinkSync(OUT); } catch (e) { if (e.code !== 'ENOENT') throw e; }
writeFileSync(OUT, lines.join('\n'), { mode: 0o600, flag: 'wx' });
chmodSync(OUT, 0o600);
console.log(`✓ wrote ${OUT} (mode 0600; nothing secret printed)`);

/**
 * ADR 1191 review (H1, M5) — the account-delete route's teardown progress
 * record, through the real route (`DELETE /host/openwop-app/account`).
 *
 * WHY THIS EXISTS. The route records each teardown step so a delete that
 * stops part-way can be seen. The review found that a throw AFTER `done()` (the
 * erased event, the reply) reached the catch, whose `progress.failed()` wrote
 * the deleted record back as `failed`: a finished teardown reported as broken,
 * forever. The unit tests cover the recorder; this one covers the route.
 *
 * Red when: a successful delete leaves a record (done); a delete that throws
 * mid-way leaves none, leaves it `running`, or stores the raw tenant id
 * (failed); or a throw after the teardown finished writes a `failed` record
 * back (throw-after-done).
 *
 * Written while a peer's merge train held the shared heavy slot: NOT YET RUN
 * when committed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express, { type Express } from 'express';
import http from 'node:http';
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { authMiddleware, _resetOidcVerifier } from '../src/middleware/auth.js';
import { registerPersonalTenantSessionAuthority, registerSessionAuthority } from '../src/host/sessionAuthority.js';
import { usersPersonalTenantSessionAuthority, usersSessionAuthority } from '../src/features/users/feature.js';
import { registerAccountRoutes } from '../src/routes/account.js';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, __resetHostExtPersistence, registerTenantPurgeHook } from '../src/host/hostExtPersistence.js';
import { configureSecretResolver, clearCache } from '../src/byok/secretResolver.js';
import { configureKmsClient, createLocalAesKmsClient, _resetKmsForTesting } from '../src/byok/kmsEncryption.js';
import { readTeardownProgress, TEARDOWN_PROGRESS_PREFIX } from '../src/host/tenantTeardownWalk.js';
import type { Storage } from '../src/storage/storage.js';
import { OpenwopError } from '../src/types.js';

const b64url = (buf: Buffer | string): string => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

let appServer: http.Server;
let appPort: number;
let issuerServer: http.Server;
let issuer: string;
let privateKey: KeyObject;
let storage: Storage;

/** The tenant whose hostext purge throws (set per test). */
let failTenant = '';

beforeAll(async () => {
  const { publicKey, privateKey: priv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKey = priv;
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', alg: 'RS256', use: 'sig' }] };
  const issuerApp = express();
  issuerApp.get('/.well-known/jwks.json', (_req, res) => res.json(jwks));
  issuerServer = await new Promise<http.Server>((r) => { const s = issuerApp.listen(0, '127.0.0.1', () => r(s)); });
  const address = issuerServer.address();
  if (!address || typeof address === 'string') throw new Error('issuer did not bind');
  issuer = `http://127.0.0.1:${address.port}`;

  process.env.OPENWOP_OIDC_ISSUER = issuer;
  process.env.OPENWOP_OIDC_AUDIENCE = 'openwop-test-aud';
  process.env.OPENWOP_OIDC_JWKS_URL = `${issuer}/.well-known/jwks.json`;
  registerSessionAuthority(usersSessionAuthority);
  registerPersonalTenantSessionAuthority(usersPersonalTenantSessionAuthority);
  _resetOidcVerifier();

  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  configureSecretResolver({ storage, dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1191-')) });
  configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
  // The failed path: this hook runs inside the hostext step, after six steps finished.
  registerTenantPurgeHook('adr1191-route-boom', async (tenantId) => {
    if (failTenant !== '' && tenantId === failTenant) throw new Error('hostext purge failed');
    return 0;
  });

  const app: Express = express();
  app.use(express.json());
  // The throw-after-done path: the FIRST reply this request sends throws, which
  // happens after the teardown finished (`res.json` is the route's last call).
  app.use((req, res, next) => {
    if (req.headers['x-adr1191-throw-reply']) {
      const original = res.json.bind(res);
      let thrown = false;
      res.json = (body?: unknown) => {
        if (!thrown) { thrown = true; throw new Error('the reply failed after the teardown finished'); }
        return original(body);
      };
    }
    next();
  });
  app.use(authMiddleware());
  registerAccountRoutes(app, { storage });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof OpenwopError) { res.status(err.httpStatus).json({ error: err.code, message: err.message }); return; }
    res.status(500).json({ error: 'internal_error', message: err instanceof Error ? err.message : String(err) });
  });
  appServer = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const appAddress = appServer.address();
  if (!appAddress || typeof appAddress === 'string') throw new Error('app did not bind');
  appPort = appAddress.port;
});

afterAll(async () => {
  await new Promise<void>((r) => appServer.close(() => r()));
  await new Promise<void>((r) => issuerServer.close(() => r()));
  await storage.close();
  __resetHostExtPersistence();
  _resetOidcVerifier();
  _resetKmsForTesting();
  clearCache();
  delete process.env.OPENWOP_OIDC_ISSUER;
  delete process.env.OPENWOP_OIDC_AUDIENCE;
  delete process.env.OPENWOP_OIDC_JWKS_URL;
});

/** `tenantIdFromOidc` for a sub against the synthetic issuer. */
const personalTenantOfSub = (sub: string): string => `user:${createHash('sha256').update(`${issuer}:${sub}`).digest('hex').slice(0, 32)}`;

function mintToken(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' };
  const payload = { iss: issuer, aud: 'openwop-test-aud', sub, iat: now, exp: now + 300 };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${signingInput}.${b64url(createSign('sha256').update(signingInput).sign(privateKey))}`;
}

const callDelete = (sub: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`http://127.0.0.1:${appPort}/host/openwop-app/account`, {
  method: 'DELETE', headers: { authorization: `Bearer ${mintToken(sub)}`, ...headers },
});

describe('ADR 1191 review — the account route\'s teardown progress record', () => {
  it('done: a delete that finishes leaves no record', async () => {
    const sub = 'adr1191-done';
    const res = await callDelete(sub);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await readTeardownProgress(storage, personalTenantOfSub(sub), 'account')).toBeNull();
  });

  it('failed: a delete that throws mid-way keeps the record, failed, at the last finished step, hashed', async () => {
    const sub = 'adr1191-failed';
    const tenantId = personalTenantOfSub(sub);
    failTenant = tenantId;
    try {
      const res = await callDelete(sub);
      expect(res.status).toBe(500);
    } finally { failTenant = ''; }
    const rec = await readTeardownProgress(storage, tenantId, 'account');
    expect(rec).toMatchObject({ lane: 'account', status: 'failed', lastStep: 'approval-index' });
    expect(rec?.steps.map((x) => x.step)).toEqual(['usage-buckets', 'sql-tables', 'secret-cache', 'kanban', 'owned-workflow-defs', 'approval-index']);
    expect(rec?.expiresAt).toBeDefined();
    // Review H2: the stored record never holds the raw tenant id.
    const stored = await storage.kvList(TEARDOWN_PROGRESS_PREFIX);
    expect(stored.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored)).not.toContain(tenantId);

    // A retry that finishes removes it.
    const again = await callDelete(sub);
    expect(again.status, await again.clone().text()).toBe(200);
    expect(await readTeardownProgress(storage, tenantId, 'account')).toBeNull();
  });

  it('throw-after-done (H1): a failure after the teardown finished never writes a failed record back', async () => {
    const sub = 'adr1191-throw-after-done';
    const res = await callDelete(sub, { 'x-adr1191-throw-reply': '1' });
    // The reply threw, so the caller sees the error handler's 500...
    expect(res.status).toBe(500);
    expect(((await res.json()) as { message?: string }).message).toContain('after the teardown finished');
    // ...but the teardown had finished: no record, and certainly not `failed`.
    expect(await readTeardownProgress(storage, personalTenantOfSub(sub), 'account')).toBeNull();
  });
});

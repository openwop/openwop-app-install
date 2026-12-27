/**
 * ADR 0745 D4 — a Cloud Run service refuses to boot trusting the conformance
 * harness's OIDC issuer. The guard is a pure function of the env; the last leg pins
 * that `main()` actually calls it, because a guard nothing invokes is the
 * gate-that-cannot-fail this repo keeps rediscovering.
 *
 * Tracker TST-BAB-6. Red when (sabotage-witnessed, wave 60): single-label hosts,
 * CGNAT, IPv4-mapped IPv6, site-local IPv6 or trailing-dot internal names pass;
 * a public `fd…` hostname is read as a ULA; a Postgres DSN stops marking a
 * deployment; the suite audience is accepted; `main()` stops exiting on a refusal.
 * CEILING: the `main()` leg reads source — calling `main()` would exit the worker.
 * Since ADR 0981 D3 `main()` reaches this guard through `serverStartupErrors()`
 * (`host/startupChecks.ts`), so the last leg proves both halves: the collector
 * returns this guard's refusal for a deployed env, and `main()` exits when the
 * collector returns anything. Sabotage-witnessed (2026-10-26): dropping
 * `process.exit(1)` after the collector reds the second; dropping this guard from
 * the collector reds the first.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { oidcTrustRootStartupError } from '../src/host/oidcTrustGuard.js';
import { serverStartupErrors } from '../src/host/startupChecks.js';

const PROD = {
  K_SERVICE: 'openwop-app-backend',
  OPENWOP_OIDC_ISSUER: 'https://securetoken.google.com/openwop-dev',
  OPENWOP_OIDC_AUDIENCE: 'openwop-dev',
  OPENWOP_OIDC_JWKS_URL: 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
};

describe('oidcTrustRootStartupError', () => {
  it('CONTROL: the production Firebase configuration boots', () => {
    expect(oidcTrustRootStartupError(PROD)).toBeNull();
  });

  it('off Cloud Run it never fires — the release-image lane trusts the harness by design', () => {
    const { K_SERVICE: _k, ...local } = PROD;
    expect(oidcTrustRootStartupError({ ...local, OPENWOP_OIDC_ISSUER: 'http://host.docker.internal:18102', OPENWOP_OIDC_AUDIENCE: 'openwop-conformance' })).toBeNull();
  });

  it.each([
    ['http issuer', { OPENWOP_OIDC_ISSUER: 'http://issuer.example.com' }],
    ['docker-host issuer', { OPENWOP_OIDC_ISSUER: 'https://host.docker.internal:18102' }],
    ['loopback issuer', { OPENWOP_OIDC_ISSUER: 'https://127.0.0.1:18102' }],
    ['private-range issuer', { OPENWOP_OIDC_ISSUER: 'https://10.1.2.3' }],
    ['IPv6 loopback issuer', { OPENWOP_OIDC_ISSUER: 'https://[::1]:8443' }],
    ['IPv4-mapped IPv6 loopback (URL normalises it to hex)', { OPENWOP_OIDC_ISSUER: 'https://[::ffff:127.0.0.1]' }],
    ['IPv4-mapped metadata address', { OPENWOP_OIDC_ISSUER: 'https://[::ffff:169.254.169.254]' }],
    ['CGNAT issuer', { OPENWOP_OIDC_ISSUER: 'https://100.64.0.1' }],
    ['site-local IPv6 issuer', { OPENWOP_OIDC_ISSUER: 'https://[fec0::1]' }],
    ['trailing-dot internal name', { OPENWOP_OIDC_ISSUER: 'https://metadata.google.internal.' }],
    ['single-label host', { OPENWOP_OIDC_ISSUER: 'https://metadata/' }],
    ['private JWKS url', { OPENWOP_OIDC_JWKS_URL: 'https://192.168.1.5/jwks.json' }],
    ['harness issuer env present', { OPENWOP_TEST_OIDC_ISSUER_URL: 'https://tunnel.example.com' }],
    ['harness host env present', { OPENWOP_CONFORMANCE_HARNESS_HOST: 'host.docker.internal' }],
    ['the suite audience', { OPENWOP_OIDC_AUDIENCE: 'openwop-conformance' }],
  ])('refuses on Cloud Run: %s', (_label, override) => {
    expect(oidcTrustRootStartupError({ ...PROD, ...override })).toMatch(/ADR 0745 D4/);
  });

  // ADR 0754 — "deployed" is not "Cloud Run". Each marker alone arms the guard.
  it.each([
    ['Kubernetes', { KUBERNETES_SERVICE_HOST: '10.96.0.1' }],
    ['Fly.io', { FLY_APP_NAME: 'acme-openwop' }],
    ['AWS ECS', { ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/x' }],
    ['AWS Lambda', { AWS_LAMBDA_FUNCTION_NAME: 'openwop' }],
    ['Azure App Service', { WEBSITE_SITE_NAME: 'openwop' }],
    ['Heroku', { DYNO: 'web.1' }],
    ['Render', { RENDER_SERVICE_ID: 'srv-1' }],
    ['Railway', { RAILWAY_ENVIRONMENT: 'production' }],
    ['the auth posture', { OPENWOP_DEPLOY_POSTURE: 'auth' }],
    ['a Postgres store', { OPENWOP_STORAGE_DSN: 'postgres://u:p@db/openwop' }],
  ])('refuses a harness issuer on %s, not only Cloud Run', (_label, marker) => {
    const { K_SERVICE: _k, ...offCloudRun } = PROD;
    expect(oidcTrustRootStartupError({ ...offCloudRun, ...marker, OPENWOP_OIDC_ISSUER: 'http://host.docker.internal:18102' })).toMatch(/ADR 0745 D4/);
    expect(oidcTrustRootStartupError({ ...offCloudRun, ...marker, OPENWOP_TEST_OIDC_ISSUER_URL: 'https://tunnel.example.com' })).toMatch(/ADR 0745 D4/);
  });

  it('CONTROL: the release-image lane (memory://, no platform marker) still boots with the harness issuer', () => {
    const { K_SERVICE: _k, ...local } = PROD;
    expect(oidcTrustRootStartupError({ ...local, OPENWOP_STORAGE_DSN: 'memory://', NODE_ENV: 'production', OPENWOP_OIDC_ISSUER: 'http://host.docker.internal:18102', OPENWOP_CONFORMANCE_HARNESS_HOST: 'host.docker.internal' })).toBeNull();
  });

  // ADR 1360 P2 — the companion's oidc lane lists the harness issuer (the lane's
  // `issuers[]` is `[OPENWOP_OIDC_ISSUER]`), and the bound-person driver mints on
  // that same URL. Production must never list it, so pin the guard against the
  // EXACT boot the companion uses, read from the script that boots it, plus the
  // driver's harness env: on any deployment marker it must refuse. Red if the
  // script's trusted issuer and the driver's default drift apart (then the lane
  // would not list the URL the suite mints on), or if the guard stops refusing it.
  it('the companion\'s own boot, as release-conformance.sh writes it, is refused on every deployment marker', () => {
    const root = resolve(import.meta.dirname, '..', '..', '..');
    const rc = readFileSync(resolve(root, 'scripts', 'release-conformance.sh'), 'utf8');
    const harnessHost = /HARNESS_HOST="\$\{OPENWOP_CONFORMANCE_HARNESS_HOST:-([^}]+)\}"/.exec(rc)?.[1];
    const oidcPort = /OIDC_PORT="\$\{OPENWOP_RC_OIDC_PORT:-(\d+)\}"/.exec(rc)?.[1];
    const issuerLine = /-e OPENWOP_OIDC_ISSUER="([^"]+)"/.exec(rc)?.[1];
    const audience = /-e OPENWOP_OIDC_AUDIENCE=(\S+)/.exec(rc)?.[1];
    expect([harnessHost, oidcPort, issuerLine, audience]).not.toContain(undefined);
    const issuer = issuerLine!.replace('${HARNESS_HOST}', harnessHost!).replace('${OIDC_PORT}', oidcPort!);
    expect(issuer).toBe('http://host.docker.internal:18102');
    const driver = readFileSync(resolve(root, 'scripts', 'companion-bound-person.mjs'), 'utf8');
    expect(driver, 'the driver mints on the issuer the companion trusts').toContain(`process.env.OPENWOP_TEST_OIDC_ISSUER_URL ?? '${issuer}'`);
    const companion = { OPENWOP_OIDC_ISSUER: issuer, OPENWOP_OIDC_AUDIENCE: audience!, OPENWOP_TEST_OIDC_ISSUER_URL: issuer, OPENWOP_TEST_OIDC_AUDIENCE: audience! };
    // CONTROL: the companion itself (memory://, no marker) boots.
    expect(oidcTrustRootStartupError({ ...companion, OPENWOP_STORAGE_DSN: 'memory://', NODE_ENV: 'production' })).toBeNull();
    for (const marker of [{ K_SERVICE: 'openwop-app-backend' }, { KUBERNETES_SERVICE_HOST: '10.0.0.1' }, { OPENWOP_STORAGE_DSN: 'postgres://u:p@db/openwop' }]) {
      expect(oidcTrustRootStartupError({ ...companion, ...marker }), JSON.stringify(marker)).toMatch(/ADR 0745 D4/);
    }
  });

  it('does not mistake a public hostname that merely starts with "fc"/"fd" for a private IPv6', () => {
    expect(oidcTrustRootStartupError({ ...PROD, OPENWOP_OIDC_ISSUER: 'https://fdauth.example.com' })).toBeNull();
  });

  describe('main() calls it and exits on a refusal', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('the startup collector returns this guard\'s refusal for a deployed env', () => {
      vi.stubEnv('K_SERVICE', 'openwop-app-backend');
      vi.stubEnv('OPENWOP_OIDC_ISSUER', 'http://host.docker.internal:18102');
      expect(serverStartupErrors('memory://')).toContainEqual(expect.stringMatching(/ADR 0745 D4/));
    });

    it('main() exits when the collector returns anything', () => {
      const src = readFileSync(resolve(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
      const main = src.slice(src.indexOf('async function main('));
      expect(main).toMatch(/const startupErrors = serverStartupErrors\(config\.storageDsn\);\s*if \(startupErrors\.length > 0\) \{[\s\S]{0,300}?process\.exit\(1\);/);
    });
  });
});

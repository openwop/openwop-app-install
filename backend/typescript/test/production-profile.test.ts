/**
 * ADR 0981 P1 — the strict production profile reports EVERY missing control at
 * once (D3) and readiness labels the profile without naming hatches (D5, Q5).
 * Witness S02-T1, cases 1–3 and 5 for the rows that exist today.
 *
 * Why: before this, each guard in `main()` exited on its own failure, so an
 * operator missing three controls found them over three failed boots. The
 * strict/evaluation label makes "evaluation remains clearly labeled" something a
 * deploy smoke can read.
 *
 * Sabotage-witnessed (w77): dropping the KMS row from
 * `productionProfileStartupErrors` reds the per-row, three-at-once, cross-owner
 * and hatch cases; making `serverStartupErrors` keep only the first entry reds
 * three-at-once, cross-owner and the P3 together case; letting one hatch clear
 * another's row reds the hatch cases; hard-coding the label or adding hatch names
 * to the readiness body reds the readiness case.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { deployProfile, productionProfileStartupErrors } from '../src/host/deployPosture.js';
import { serverStartupErrors, strictProfileRuleErrors } from '../src/host/startupChecks.js';
import { createApp } from '../src/index.js';

const PG = 'postgres://u:p@h/db';
const NODE_ENV_ROW = /requires NODE_ENV=production/;
const DSN_ROW = /requires a durable control-plane store/;
const KMS_ROW = /requires BYOK secret encryption/;

/** A coherent strict deploy: auth posture, production, KMS key, real session secret. */
function strictEnv(): void {
  vi.stubEnv('OPENWOP_DEPLOY_POSTURE', 'auth');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('OPENWOP_BYOK_KMS_KEY', 'projects/p/locations/l/keyRings/r/cryptoKeys/k');
  vi.stubEnv('OPENWOP_SESSION_SECRET', 'x'.repeat(48));
  vi.stubEnv('OPENWOP_ALLOW_INSECURE_AUTH_POSTURE', '');
  vi.stubEnv('OPENWOP_ALLOW_EPHEMERAL_STORAGE', '');
  vi.stubEnv('OPENWOP_TEST_AUTH_ENABLED', '');
  vi.stubEnv('OPENWOP_WORKSPACE_REQUIRE_DURABLE', '');
  // ADR 0981 P3 rows: membership enforced, no superadmins listed, no hatches.
  vi.stubEnv('OPENWOP_AUTHORIZATION_ENFORCEMENT', 'true');
  vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', '');
  vi.stubEnv('OPENWOP_SUPERADMIN_REQUIRE_MFA', '');
  vi.stubEnv('OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION', '');
  vi.stubEnv('OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA', '');
  // The trust-root guard reads these; a developer shell must not leak them in.
  for (const k of ['OPENWOP_TEST_OIDC_ISSUER_URL', 'OPENWOP_TEST_OIDC_AUDIENCE', 'OPENWOP_CONFORMANCE_HARNESS_HOST', 'OPENWOP_CONFORMANCE_OIDC_PORT', 'OPENWOP_OIDC_ISSUER']) {
    vi.stubEnv(k, '');
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('ADR 0981 D3 — every strict-profile row, reported together', () => {
  it('a coherent strict deploy has no startup errors and is labelled strict', () => {
    strictEnv();
    expect(serverStartupErrors(PG)).toEqual([]);
    expect(deployProfile()).toBe('strict');
  });

  it('SAML pointed at a personal workspace refuses to start; `default` and a shared name do not', () => {
    strictEnv();
    for (const k of ['IDP_SSO_URL', 'IDP_CERT', 'SP_ENTITY_ID', 'ACS_URL']) vi.stubEnv(`OPENWOP_SAML_${k}`, 'x');
    for (const personal of ['user:abc', 'anon:abc', ' user:abc']) {
      vi.stubEnv('OPENWOP_SAML_TENANT', personal);
      expect(serverStartupErrors(PG)).toEqual([expect.stringContaining('OPENWOP_SAML_TENANT names a personal workspace')]);
    }
    for (const fine of [undefined, '', 'default', 'acme']) {
      vi.stubEnv('OPENWOP_SAML_TENANT', fine);
      expect(serverStartupErrors(PG)).toEqual([]);
    }
    vi.stubEnv('OPENWOP_SAML_TENANT', 'user:abc');
    vi.stubEnv('OPENWOP_SAML_ACS_URL', '');
    expect(serverStartupErrors(PG), 'SAML is off').toEqual([]);
  });

  it('each missing row reports exactly its own error', () => {
    strictEnv();
    vi.stubEnv('NODE_ENV', 'test');
    const insecure = productionProfileStartupErrors(PG);
    expect(insecure).toHaveLength(1);
    expect(insecure[0]).toMatch(NODE_ENV_ROW);

    strictEnv();
    const ephemeral = productionProfileStartupErrors('sqlite://./data/x.db');
    expect(ephemeral).toHaveLength(1);
    expect(ephemeral[0]).toMatch(DSN_ROW);

    strictEnv();
    vi.stubEnv('OPENWOP_BYOK_KMS_KEY', '');
    const noKms = productionProfileStartupErrors(PG);
    expect(noKms).toHaveLength(1);
    expect(noKms[0]).toMatch(KMS_ROW);
  });

  it('three missing rows come back in one report, not one per boot', () => {
    strictEnv();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('OPENWOP_BYOK_KMS_KEY', '');
    const errors = serverStartupErrors('memory://');
    expect(errors).toHaveLength(3);
    expect(errors.some((e) => NODE_ENV_ROW.test(e))).toBe(true);
    expect(errors.some((e) => DSN_ROW.test(e))).toBe(true);
    expect(errors.some((e) => KMS_ROW.test(e))).toBe(true);
  });

  it('collects across owners: a profile row and the test-login seam refusal together', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_BYOK_KMS_KEY', '');
    vi.stubEnv('OPENWOP_TEST_AUTH_ENABLED', 'true');
    const errors = serverStartupErrors(PG);
    expect(errors).toHaveLength(2);
    expect(errors.some((e) => KMS_ROW.test(e))).toBe(true);
    expect(errors.some((e) => /OPENWOP_TEST_AUTH_ENABLED/.test(e))).toBe(true);
  });

  it('a named hatch clears only its own row; the KMS row has no hatch', () => {
    strictEnv();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('OPENWOP_BYOK_KMS_KEY', '');

    vi.stubEnv('OPENWOP_ALLOW_INSECURE_AUTH_POSTURE', 'true');
    const insecureOnly = productionProfileStartupErrors('memory://');
    expect(insecureOnly).toHaveLength(2);
    expect(insecureOnly[0]).toMatch(DSN_ROW);
    expect(insecureOnly[1]).toMatch(KMS_ROW);

    vi.stubEnv('OPENWOP_ALLOW_INSECURE_AUTH_POSTURE', '');
    vi.stubEnv('OPENWOP_ALLOW_EPHEMERAL_STORAGE', 'true');
    const ephemeralOnly = productionProfileStartupErrors('memory://');
    expect(ephemeralOnly).toHaveLength(2);
    expect(ephemeralOnly[0]).toMatch(NODE_ENV_ROW);
    expect(ephemeralOnly[1]).toMatch(KMS_ROW);

    vi.stubEnv('OPENWOP_ALLOW_INSECURE_AUTH_POSTURE', 'true');
    const errors = productionProfileStartupErrors('memory://');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(KMS_ROW);
  });

  it('an evaluation posture requires none of the rows and is labelled evaluation', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_DEPLOY_POSTURE', 'cookie-per-visitor');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('OPENWOP_BYOK_KMS_KEY', '');
    expect(productionProfileStartupErrors('memory://')).toEqual([]);
    expect(deployProfile()).toBe('evaluation');
  });
});

describe('ADR 0981 P3 — the membership and superadmin-MFA rows (D2 rows 7–8)', () => {
  const MEMBERSHIP_ROW = /requires membership authorization/;
  const MFA_ROW = /requires a superadmin second factor/;

  it('membership enforcement off is refused, naming the census and the hatch', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_AUTHORIZATION_ENFORCEMENT', '');
    const errors = serverStartupErrors(PG);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(MEMBERSHIP_ROW);
    expect(errors[0]).toMatch(/profile-census/);
    expect(errors[0]).toMatch(/OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION=true/);
  });

  it('only the exact string "true" counts as enforced, matching the rule itself', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_AUTHORIZATION_ENFORCEMENT', 'TRUE');
    expect(strictProfileRuleErrors()).toEqual([expect.stringMatching(MEMBERSHIP_ROW)]);
  });

  it('the membership hatch clears only its own row', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_AUTHORIZATION_ENFORCEMENT', '');
    vi.stubEnv('OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION', 'true');
    expect(serverStartupErrors(PG)).toEqual([]);
    // Only its own: a listed superadmin's MFA row survives the membership hatch.
    vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', 'user:op1');
    expect(serverStartupErrors(PG)).toEqual([expect.stringMatching(MFA_ROW)]);
  });

  it('listed superadmins without the MFA requirement are refused, naming enrollment and the hatch', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', 'user:op1,user:op2');
    const errors = serverStartupErrors(PG);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(MFA_ROW);
    expect(errors[0]).toMatch(/Settings → Security/);
    expect(errors[0]).toMatch(/OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA=true/);
  });

  it('the MFA row is met by the requirement or its hatch, and absent with no superadmins listed', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', 'user:op1');
    vi.stubEnv('OPENWOP_SUPERADMIN_REQUIRE_MFA', 'true');
    expect(strictProfileRuleErrors()).toEqual([]);
    vi.stubEnv('OPENWOP_SUPERADMIN_REQUIRE_MFA', '');
    vi.stubEnv('OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA', 'true');
    expect(strictProfileRuleErrors()).toEqual([]);
    vi.stubEnv('OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA', '');
    vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', ' , ');
    expect(strictProfileRuleErrors()).toEqual([]);
  });

  it('both new rows report together with the older rows in one list', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_AUTHORIZATION_ENFORCEMENT', '');
    vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', 'user:op1');
    vi.stubEnv('OPENWOP_BYOK_KMS_KEY', '');
    const errors = serverStartupErrors(PG);
    expect(errors).toHaveLength(3);
    expect(errors.some((e) => MEMBERSHIP_ROW.test(e))).toBe(true);
    expect(errors.some((e) => MFA_ROW.test(e))).toBe(true);
    expect(errors.some((e) => KMS_ROW.test(e))).toBe(true);
  });

  it('an evaluation profile requires neither row', () => {
    strictEnv();
    vi.stubEnv('OPENWOP_DEPLOY_POSTURE', 'cookie-per-visitor');
    vi.stubEnv('OPENWOP_AUTHORIZATION_ENFORCEMENT', '');
    vi.stubEnv('OPENWOP_SUPERADMIN_TENANTS', 'user:op1');
    expect(strictProfileRuleErrors()).toEqual([]);
  });
});

describe('ADR 0981 D5 — readiness carries the profile label and no hatch names', () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    vi.stubEnv('OPENWOP_STORAGE_DSN', 'memory://');
    vi.stubEnv('OPENWOP_AUTH_DISABLE_COOKIES', 'true');
    const app = await createApp({
      port: 0,
      storageDsn: 'memory://',
      serviceName: 'production-profile-test',
      serviceVersion: '0.0.1',
      enableConsoleTracer: false,
    });
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        res();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    vi.unstubAllEnvs();
  });

  it('reports evaluation, and a set hatch never reaches the public body', async () => {
    vi.stubEnv('OPENWOP_ALLOW_EPHEMERAL_STORAGE', 'true');
    vi.stubEnv('OPENWOP_DEPLOY_POSTURE', 'cookie-per-visitor');
    // The body is the claim: readiness is a 503 here when no managed key is set.
    const read = async (): Promise<{ text: string; profile: string | undefined }> => {
      const text = await (await fetch(`${base}/readiness`)).text();
      return { text, profile: (JSON.parse(text) as { profile?: string }).profile };
    };
    const evaluation = await read();
    expect(evaluation.profile).toBe('evaluation');
    expect(evaluation.text).not.toMatch(/OPENWOP_ALLOW_/);

    // The label follows the posture, and strict names no hatch either.
    vi.stubEnv('OPENWOP_DEPLOY_POSTURE', 'auth');
    const strict = await read();
    expect(strict.profile).toBe('strict');
    expect(strict.text).not.toMatch(/OPENWOP_ALLOW_/);
  });
});

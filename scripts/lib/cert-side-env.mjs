#!/usr/bin/env node
/**
 * ADR 1372 — the cert side service's env, DERIVED from prod's live service
 * description, never typed by hand. Prints a gcloud `--env-vars-file` YAML.
 *
 *   node scripts/lib/cert-side-env.mjs --prod <prod-service.json> --service openwop-app-cert-side
 *
 * Rules (ADR 1372 §1):
 *  - every prod SECRET reference is dropped (the side service binds its own
 *    `openwop-cert-*` secrets on the deploy command line);
 *  - the names in DROP are dropped (billing, OAuth, providers, domains, prod
 *    URLs, superadmins, KMS, the GCS bucket, prod's bundle origin);
 *  - SET overrides or adds (the seams the suite needs, real authorization,
 *    memory blob, a distinct host name);
 *  - NEVER_NAMES must not appear, whatever prod has: a harness issuer, a mock
 *    provider, private egress. Nor may any other seam-shaped name that is not one of
 *    SET's deliberate seams. The script exits 1 if one would.
 * No secret VALUE ever passes through here: secret refs are dropped by kind, and
 * the plain values kept are prod's public configuration.
 */
import { readFileSync } from 'node:fs';
import { isEntryModule } from './entry-module.mjs';

export const DROP = new Set([
  'OPENWOP_BYOK_KMS_KEY', 'OPENWOP_SUPERADMIN_TENANTS', 'OPENWOP_CERT_BUNDLE_ORIGIN',
  'OPENWOP_PUBLIC_BASE_URL', 'OPENWOP_A2A_PUBLIC_BASE_URL', 'OPENWOP_STREAM_BASE_URL', 'OPENWOP_MCP_PUBLIC_URL',
  'OPENWOP_CORS_ORIGINS', 'OPENWOP_OAUTH_CALLBACK_BASE_URL', 'OPENWOP_SPA_SHELL_URL', 'OPENWOP_TRUSTED_PROXY_CIDRS',
  'OPENWOP_BLOB_GCS_BUCKET', 'OPENWOP_ALERT_DELIVERY', 'OPENWOP_DSN_ROTATED_AT', 'OPENWOP_REVISION_NONCE', 'OPENWOP_RESTART_NONCE',
  'OPENWOP_OAUTH_GITHUB_COPILOT_CLIENT_ID', 'OPENWOP_CALENDAR_MCP_ENABLED', 'OPENWOP_BILLING_FUNNEL_WEEKLY_SUMMARY',
  'OPENWOP_MANAGED_SYSTEM_PROMPT', 'OPENWOP_MANAGED_DAILY_TOKEN_CAP', 'OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP', 'OPENWOP_MANAGED_TENANT_DAILY_TOKEN_CAP',
  'OPENWOP_PG_POOL_MAX',
]);
const DROP_PREFIXES = ['OPENWOP_BILLING_', 'OPENWOP_CUSTOM_DOMAIN_', 'OPENWOP_RATELIMIT_'];

export const SET = {
  OPENWOP_SERVICE_NAME: null, // filled with --service: the DISTINCT host.name (openwop ruling)
  OPENWOP_DEMO_MODE: 'false',
  OPENWOP_SURFACE_BLOB: 'memory',
  OPENWOP_TEST_SEAM_ENABLED: 'true',
  OPENWOP_PACKS_TEST_NAMESPACE_ENABLED: 'true',
  OPENWOP_ENABLE_CONFORMANCE_NODES: 'true',
  OPENWOP_FORM_CONTENT_CONFORMANCE_FIXTURES: '/app/conformance-fixtures/form-content',
  OPENWOP_RATELIMIT_DISABLED: 'true',
  OPENWOP_PG_POOL_MAX: '4',
};

/**
 * Every backend env name that turns on a mock, private egress or a test harness.
 * BUILT from a grep of `backend/typescript/src` (names matching MOCK, ALLOW_PRIVATE or
 * OPENWOP_TEST_*), and pinned: `whd18-scripts.test.ts` fails when the source gains such
 * a name that is in none of NEVER_NAMES, the deliberate seams in SET, or BENIGN.
 */
export const NEVER_NAMES = new Set([
  'OPENWOP_MOCK_PROVIDER_ENABLED', 'OPENWOP_VOICE_MOCK', 'OPENWOP_COMPAT_PROVIDER_ENABLED',
  'OPENWOP_SAFEFETCH_ALLOW_PRIVATE', 'OPENWOP_WEBHOOK_ALLOW_PRIVATE', 'OPENWOP_AUTH_DISABLE_COOKIES',
  'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_TEST_BOUND_OIDC_SUB', 'OPENWOP_TEST_COMPAT_ENDPOINT',
  'OPENWOP_TEST_CROSS_ENGINE_HARNESS', 'OPENWOP_TEST_MULTI_REGION_SIMULATOR',
  'OPENWOP_TEST_OIDC_AUDIENCE', 'OPENWOP_TEST_OIDC_ISSUER_URL',
  'OPENWOP_TEST_SAML_IDP_URL', 'OPENWOP_TEST_SAML_IDP_URL_B', 'OPENWOP_TEST_SCIM_URL',
  'OPENWOP_TEST_SANDBOX_MVP', 'OPENWOP_TEST_TRIGGER_COMPACTION',
]);
/** Names the grep matches that are ordinary configuration, not a seam. */
export const BENIGN = new Set(['OPENWOP_EMAIL_TEST_SEND_PER_HOUR']);
/** The shape the grep uses, so a name nobody has classified is refused too. */
export const SEAM_SHAPE = /MOCK|ALLOW_PRIVATE|^OPENWOP_TEST_/;

/** The entry shape of OPENWOP_UI_PLUGIN_OPERATOR_TRUST (features/ui-plugins/operatorTrustedPacks.ts). */
const TRUST_KEYS = ['pack', 'publicKey', 'signature', 'tenant'];

/**
 * The side service's UI-plugin operator trust: prod's entries with ONLY `tenant`
 * rewritten to the side's operator tenant. Prod names `conformance-prod`, the tenant
 * its own cuts run as; the side's operator key is bound elsewhere, so the RFC 0238
 * fixture artifact was never seeded for the caller and both ui-plugin rows failed
 * their control read (MEASURED 2026-12-26, the fourth attempt). The operator's
 * signature covers {entries, manifestSha256, pack, version}, not `tenant`, so every
 * other field stays the same string and verification is unchanged. Anything that
 * is not an array of exactly that shape is refused, never passed through.
 */
export function sideOperatorTrust(raw, operatorTenant) {
  if (typeof operatorTenant !== 'string' || !/^[A-Za-z0-9._-]+$/.test(operatorTenant)) throw new Error('refusing: no valid operator tenant for OPENWOP_UI_PLUGIN_OPERATOR_TRUST');
  let entries;
  try { entries = JSON.parse(raw); } catch { throw new Error('refusing: OPENWOP_UI_PLUGIN_OPERATOR_TRUST does not parse'); }
  if (!Array.isArray(entries)) throw new Error('refusing: OPENWOP_UI_PLUGIN_OPERATOR_TRUST is not an array');
  return JSON.stringify(entries.map((e, i) => {
    const keys = e && typeof e === 'object' && !Array.isArray(e) ? Object.keys(e).sort() : [];
    if (keys.join(',') !== TRUST_KEYS.join(',') || TRUST_KEYS.some((k) => typeof e[k] !== 'string')) {
      throw new Error(`refusing: OPENWOP_UI_PLUGIN_OPERATOR_TRUST entry ${i} is not {pack, tenant, publicKey, signature}`);
    }
    return { ...e, tenant: operatorTenant };
  }));
}

export function deriveEnv(prodService, serviceName, operatorTenant) {
  const env = prodService?.spec?.template?.spec?.containers?.[0]?.env ?? [];
  const out = {};
  for (const e of env) {
    if (e.valueFrom) continue; // a prod secret: never carried
    if (DROP.has(e.name) || DROP_PREFIXES.some((p) => e.name.startsWith(p))) continue;
    out[e.name] = String(e.value ?? '');
  }
  if (out.OPENWOP_UI_PLUGIN_OPERATOR_TRUST !== undefined) out.OPENWOP_UI_PLUGIN_OPERATOR_TRUST = sideOperatorTrust(out.OPENWOP_UI_PLUGIN_OPERATOR_TRUST, operatorTenant);
  for (const [k, v] of Object.entries(SET)) out[k] = v ?? serviceName;
  const bad = Object.keys(out).filter((k) => NEVER_NAMES.has(k)
    || (SEAM_SHAPE.test(k) && !BENIGN.has(k) && !Object.prototype.hasOwnProperty.call(SET, k)));
  if (bad.length) throw new Error(`refusing: the side service env would carry ${bad.join(', ')}`);
  if (!out.OPENWOP_BUNDLE_SIGNING_KEYS) throw new Error('prod publishes no OPENWOP_BUNDLE_SIGNING_KEYS; the side service could not advertise the signing kid');
  if (!out.OPENWOP_OIDC_ISSUER) throw new Error("prod has no OPENWOP_OIDC_ISSUER; the side service would have no normal sign-in");
  return out;
}

const yamlQuote = (s) => `'${s.replace(/'/g, "''")}'`;

if (isEntryModule(import.meta.url)) {
  const a = process.argv.slice(2);
  const prodPath = a[a.indexOf('--prod') + 1];
  const service = a[a.indexOf('--service') + 1];
  const tenant = a.indexOf('--operator-tenant') >= 0 ? a[a.indexOf('--operator-tenant') + 1] : undefined;
  if (!prodPath || !service || !tenant || a.indexOf('--prod') < 0 || a.indexOf('--service') < 0) {
    process.stderr.write('usage: cert-side-env.mjs --prod <json> --service <name> --operator-tenant <tenant>\n'); process.exit(2);
  }
  try {
    const env = deriveEnv(JSON.parse(readFileSync(prodPath, 'utf8')), service, tenant);
    process.stdout.write(Object.entries(env).map(([k, v]) => `${k}: ${yamlQuote(v)}`).join('\n') + '\n');
  } catch (e) { process.stderr.write(`cert-side-env: ${e.message}\n`); process.exit(1); }
}

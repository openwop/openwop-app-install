#!/usr/bin/env node
/**
 * ADR 1372 — is the cert side service ready? Reads one /readiness answer.
 *
 *   node scripts/lib/cert-side-readiness.mjs <http-code> <body.json>
 *   → exit 0 (ready) or 1 (not ready), with one line saying why.
 *
 * A 200 is ready. A 503 is ready ONLY in the one shape the side copy produces
 * by design: ADR 1372 §1 drops every prod secret, so the managed ("Try it
 * free") tier has no server-held key, and `routes/health.ts` reports that as
 * degraded. Everything else stays refused. The body is read as an ALLOW-LIST:
 *  - `checks.config.ok` and `checks.storage.ok` are both true;
 *  - every entry of `checks.managedProviders` that is not ready fails because
 *    no server-held key exists, and at least one does (else the 503 is unexplained);
 *  - every other key under `checks` is one this file knows to be informational
 *    (never gating `ready` in health.ts). An unrecognised check is refused.
 */
import { readFileSync } from 'node:fs';
import { isEntryModule } from './entry-module.mjs';

/** health.ts checks that never gate `ready` (see its comments). */
export const INFORMATIONAL_CHECKS = new Set(['webSearch', 'registryPacks', 'chainPacks']);
/** The detail `getManagedProviderStatuses` gives for a provider with no key. */
export const NO_KEY_DETAIL = /^no server-held key for /;

/** @returns {{ ready: boolean, managedKeyless: string[], reason: string }} */
export function readinessVerdict(code, body) {
  const no = (reason) => ({ ready: false, managedKeyless: [], reason });
  if (String(code) === '200') return { ready: true, managedKeyless: [], reason: 'readiness 200' };
  if (String(code) !== '503') return no(`readiness answered ${code || 'nothing'}`);
  const checks = body && typeof body === 'object' ? body.checks : undefined;
  if (!checks || typeof checks !== 'object') return no('readiness 503 with no checks block');
  for (const k of Object.keys(checks)) {
    if (k === 'managedProviders' || k === 'config' || k === 'storage') continue;
    if (!INFORMATIONAL_CHECKS.has(k)) return no(`readiness 503 carries an unrecognised check "${k}"`);
  }
  if (checks.config?.ok !== true) return no('readiness 503: config check failing');
  if (checks.storage?.ok !== true) return no('readiness 503: storage check failing');
  const mp = checks.managedProviders;
  if (!Array.isArray(mp)) return no('readiness 503 without a managedProviders list');
  const down = mp.filter((p) => p?.ready !== true);
  if (down.length === 0) return no('readiness 503 with every check passing (unexplained)');
  const other = down.find((p) => typeof p?.detail !== 'string' || !NO_KEY_DETAIL.test(p.detail));
  if (other) return no(`readiness 503: managed provider "${other?.providerId}" failing for another reason: ${other?.detail}`);
  const ids = down.map((p) => String(p.providerId));
  return {
    ready: true,
    managedKeyless: ids,
    reason: `readiness 503 accepted: the side copy has NO managed tier (${ids.join(', ')} keyless by design, ADR 1372); config and storage ok`,
  };
}

if (isEntryModule(import.meta.url)) {
  let body = null;
  try { body = JSON.parse(readFileSync(process.argv[3], 'utf8')); } catch { /* an unreadable body is refused below */ }
  const v = readinessVerdict(process.argv[2], body);
  process.stdout.write(`${v.reason}\n`);
  process.exit(v.ready ? 0 : 1);
}

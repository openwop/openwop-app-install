#!/usr/bin/env node
/**
 * ADR 1372 — the real cut's NEW database (cert-side.sh step C). Two pure helpers:
 *
 *   node cert-side-db.mjs --swap-db <name> < dsn  → the same postgres URL with ONLY its
 *     database path replaced (password, user, host and query untouched); exit 1 when the
 *     input is not a postgres URL with a one-segment database path.
 *   gcloud run services describe … --format=json | node cert-side-db.mjs --serving-dsn-version
 *     → the openwop-cert-storage-dsn version every DSN binding of the revision serving
 *     100% pins; exit 1 when the bindings disagree, ride `latest`, or traffic is split.
 *
 * Attempt 5 (2026-12-28) died dropping a database the live side service still held. The
 * fix creates a new database per cut and repoints the DSN; these helpers make the
 * repoint exact and let the script prove the revision actually moved.
 */
import { readFileSync } from 'node:fs';
import { isEntryModule } from './entry-module.mjs';

export const DSN_SECRET = 'openwop-cert-storage-dsn';
export const DSN_ENVS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SQL_PG_DSN', 'OPENWOP_VECTOR_PG_DSN'];
const DB_NAME = /^openwop(_[0-9]{14}_[0-9a-f]{6})?$/;

/** @returns {string | null} */
export function swapDatabase(dsn, name) {
  if (typeof dsn !== 'string' || !DB_NAME.test(name ?? '')) return null;
  const m = /^(postgres(?:ql)?:\/\/[^/?#]*\/)([^/?#]+)((?:\?[^#]*)?)$/.exec(dsn.trim());
  return m ? `${m[1]}${name}${m[3]}` : null;
}

/** The DSN version the serving revision's template pins, or null. Reads a `services describe` JSON. */
export function servingDsnVersion(svc) {
  const traffic = (svc?.status?.traffic ?? []).filter((t) => t.percent > 0);
  if (traffic.length !== 1 || traffic[0].percent !== 100) return null;
  // The template is the LATEST CREATED revision; it describes the serving one only when
  // that revision is also the latest ready one and takes all the traffic.
  const st = svc?.status ?? {};
  if (!st.latestCreatedRevisionName || st.latestCreatedRevisionName !== st.latestReadyRevisionName || traffic[0].revisionName !== st.latestReadyRevisionName) return null;
  const env = svc?.spec?.template?.spec?.containers?.[0]?.env ?? [];
  const versions = DSN_ENVS.map((n) => {
    const ref = env.find((e) => e.name === n)?.valueFrom?.secretKeyRef;
    return ref && ref.name === DSN_SECRET && /^[0-9]+$/.test(String(ref.key)) ? String(ref.key) : null;
  });
  return versions.every((v) => v !== null && v === versions[0]) ? versions[0] : null;
}

if (isEntryModule(import.meta.url)) {
  const a = process.argv.slice(2);
  const input = readFileSync(0, 'utf8');
  if (a[0] === '--swap-db') {
    const out = swapDatabase(input, a[1]);
    if (out === null) { process.stderr.write('not a postgres URL with a database path, or a bad database name\n'); process.exit(1); }
    process.stdout.write(out);
  } else if (a[0] === '--serving-dsn-version') {
    let v = null; try { v = servingDsnVersion(JSON.parse(input)); } catch { /* refused below */ }
    if (v === null) { process.stderr.write('the serving revision does not pin one numbered DSN version on every DSN binding\n'); process.exit(1); }
    process.stdout.write(v);
  } else { process.stderr.write('usage: cert-side-db.mjs --swap-db <name> | --serving-dsn-version\n'); process.exit(2); }
}

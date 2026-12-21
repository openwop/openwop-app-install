/**
 * Expand now, contract later (ADR 1169 F6, decision 2026-12-20).
 *
 * The Postgres boot runner (`applyMigrations` in
 * backend/typescript/src/storage/postgres/schema.ts) stops BEFORE the first
 * declared contract the revision was not granted, and boots at the version
 * below it. The grant is `OPENWOP_PG_CONTRACT_GRANT` on the revision: unset (or
 * `all`) applies everything, as before; an integer N lets contracts at
 * versions <= N run. deploy.sh sets it from what the migration guard decided.
 *
 * The deploy scripts must predict the version that boot reaches without a
 * database, so they need the same answer the runner computes. This file is that
 * answer for the scripts. The runner reads the contracts from `PG_CONTRACTS`
 * in schema.ts; the scripts read the `// migration-kind: contract expands=pg:N`
 * declarations, and `adr1163-migration-lock.test.ts` (ADR 1169 F6 block) holds the two equal.
 *
 * No dependencies: the deploy fixtures copy this file on its own.
 */

/** postgres MIGRATIONS → Map<version, body text>. */
export function pgEntries(src) {
  const start = src.indexOf('MIGRATIONS');
  let end = src.indexOf('LATEST_SCHEMA_VERSION', start);
  if (end < 0) end = src.length;
  const body = src.slice(start, end);
  const heads = [...body.matchAll(/^ {2}(\d+):\s*(?:async\s*)?\(/gm)];
  const out = new Map();
  heads.forEach((m, i) => out.set(Number(m[1]), body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : body.length)));
  return out;
}

const stripComments = (code) => code
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1')
  .replace(/(^|\s)--[^\n]*/g, '$1');

/** A declared kind: `// migration-kind: expand|contract [expands=pg:N|app:N]`, or `kind: 'expand'` (+ `expands: 'pg:N'`). */
export function declaredKind(text) {
  const c = /migration-kind:\s*(expand|contract)\b(?:[^\n]*?\bexpands=(pg|app):(\d+))?/.exec(text);
  if (c) return { kind: c[1], expands: c[2] ? { family: c[2] === 'pg' ? 'postgres' : 'app', version: Number(c[3]) } : null };
  const code = stripComments(text);
  const k = /\bkind:\s*['"](expand|contract)['"]/.exec(code);
  if (k) {
    const e = /\bexpands:\s*['"](pg|app):(\d+)['"]/.exec(code);
    return { kind: k[1], expands: e ? { family: e[1] === 'pg' ? 'postgres' : 'app', version: Number(e[2]) } : null };
  }
  return null;
}

/** The declared Postgres contracts in a schema.ts source: Map<version, expands-version|null>. */
export function pgContracts(src) {
  const out = new Map();
  for (const [v, text] of pgEntries(src)) {
    const d = declaredKind(text);
    if (d?.kind === 'contract') out.set(v, d.expands?.family === 'postgres' ? d.expands.version : null);
  }
  return out;
}

/**
 * Parse a grant value. Same rules as the runner's `parseContractGrant`:
 * unset or '' or 'all' → 'all' (every contract may run, the behaviour before
 * this decision); a non-negative integer → that ceiling; anything else → 0
 * (no contract may run) with `invalid` set, because a typo must never widen it.
 */
export function parseContractGrant(raw) {
  const s = raw === undefined || raw === null ? '' : String(raw).trim();
  if (s === '' || s.toLowerCase() === 'all') return { grant: 'all' };
  if (/^\d+$/.test(s)) return { grant: Number(s) };
  return { grant: 0, invalid: s };
}

export const grantAllows = (grant, version) => grant === 'all' || version <= grant;

/**
 * The version a boot reaches: start at `from` (the database's version), apply
 * each step in order, stop before the first declared contract the grant does
 * not allow. Mirrors `applyMigrations`.
 */
export function pgReached(src, grant, from = 0) {
  const versions = [...pgEntries(src).keys()];
  const latest = versions.length ? Math.max(...versions) : 0;
  const contracts = pgContracts(src);
  for (let v = from + 1; v <= latest; v++) {
    if (contracts.has(v) && !grantAllows(grant, v)) return { reached: v - 1, deferred: v, latest };
  }
  return { reached: Math.max(from, latest), deferred: null, latest };
}

/**
 * ADR 1180 grade fix W3WF-4 — `host_ext_kv.v_json` is never READ for a
 * hash- or definition-bearing namespace.
 *
 * `jsonb` reorders keys, drops duplicate keys and normalises numbers. ADR
 * 0473's approve-what-you-see pins `expectedDefinitionHash` over the stored
 * definition, and workflow definitions (`wfreg:`) and revisions
 * (`hostext:workflow:revision:`) live in `host_ext_kv`. A read phase that served
 * those keys from `v_json` would change the hash input and break approval
 * re-verification and revision replay.
 *
 * Today NOTHING reads `v_json`. This ratchet keeps it that way until a read
 * phase lands, and then makes that phase route every read through
 * `kvJsonCopyReadable(key)`:
 *  1. only the known writer files mention `v_json` at all (a new file must be
 *     added here on purpose, next to the read rule);
 *  2. no SQL in `src/` puts `v_json` in a SELECT list or applies a JSON
 *     operator to it (a NULL test in a WHERE clause is not a read of the value);
 *  3. the never-read prefixes are pinned, and `kvJsonCopyReadable` refuses them.
 *
 * Red when: a reader of `v_json` is added anywhere; the prefix list loses
 * `wfreg:` or the revision namespace; `kvJsonCopyReadable` lets one through.
 *
 * The first read phase is ADR 1220 D3's declared indexes: `hostExtIndexDdl.ts`
 * builds `(v_json #>> '{…}')` index expressions. It is the one READ_PHASE file,
 * and only that one expression template is let through: the `CREATE INDEX`
 * columns and, since ADR 1220 P8b, the indexed read that matches them
 * (`postgresHostExtIndexRead`; the adapter calls it and names no operator). The namespace is
 * routed through `kvJsonCopyReadable` at declaration (`dataCatalog.ts`
 * `validateIndexDeclarations`; `adr1180-kv-columns.test.ts` refuses
 * `workflow:revision` with "never read"). A query that filters on such an
 * expression is still a new read, in another file, and still red here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { KV_JSON_COPY_NEVER_READ_PREFIXES, kvJsonCopyReadable } from '../src/storage/kvJsonCopy.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const files = walk(SRC).map((f) => ({ rel: path.relative(SRC, f).split(path.sep).join('/'), text: readFileSync(f, 'utf8') }));

/** The files that write or describe the copy, and nothing else. */
const WRITERS = new Set([
  'storage/postgres/index.ts',
  'storage/postgres/schema.ts',
  'storage/sqlite/schema.ts',
  'storage/storage.ts',
  'storage/kvJsonCopy.ts',
  'host/backfill/kvJsonCopyBackfill.ts',
  // ADR 1180 D5: the verification sweep. It compares the copy in SQL and never reads it.
  'host/backfill/kvJsonVerifyBackfill.ts',
]);

/** Read phases that route their namespace through `kvJsonCopyReadable` (see the header). */
const READ_PHASE = new Map<string, RegExp>([
  // ADR 1220 D3: index expressions inside `postgresHostExtIndexDdl` only.
  // ADR 1220 P9a adds the projection template beside it (`'<path>', v_json #> '{…}'`
  // inside `jsonb_build_object` in `postgresHostExtIndexRead`): same file, same
  // declaration gate, and it reads only the declared projection paths.
  ['storage/hostExtIndexDdl.ts', /\(v_json #>> '\{\$\{p\.split\('\.'\)\.join\(','\)\}\}'\)|\(v_json #>> '\{a,b\}'\)|v_json #> '\{\$\{p\.split\('\.'\)\.join\(','\)\}\}'/g],
]);

describe('ADR 1180 W3WF-4 — v_json is never read for definitions or hashes', () => {
  it('only the known writer files mention v_json', () => {
    const mentioning = files.filter((f) => /\bv_json\b/.test(f.text)).map((f) => f.rel).sort();
    expect(mentioning.filter((f) => !WRITERS.has(f) && !READ_PHASE.has(f))).toEqual([]);
    // Not stale either: each read phase still reads.
    for (const f of READ_PHASE.keys()) expect(mentioning).toContain(f);
    // The list is not stale: the Postgres adapter is a writer today.
    expect(mentioning).toContain('storage/postgres/index.ts');
  });

  it('no SQL selects v_json or applies a JSON operator to it', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (!/\bv_json\b/.test(f.text)) continue;
      const allowed = READ_PHASE.get(f.rel);
      const text = allowed ? f.text.replace(allowed, '(index expression)') : f.text;
      // A JSON operator on the column is a read of its value.
      for (const m of text.matchAll(/\bv_json\s*(?:->>?|#>>?|@>|<@|\?[|&]?)/g)) offenders.push(`${f.rel}: ${m[0]}`);
      // A SELECT list naming the column (between SELECT and its FROM).
      for (const m of text.matchAll(/\bSELECT\b((?:(?!\bFROM\b)[\s\S]){0,600}?)\bFROM\b/g)) {
        if (/\bv_json\b/.test(m[1] ?? '')) offenders.push(`${f.rel}: SELECT … v_json … FROM`);
      }
      // A RETURNING of the column hands its value back too.
      for (const m of text.matchAll(/\bRETURNING\b[^`;]*\bv_json\b/g)) offenders.push(`${f.rel}: ${m[0].slice(0, 60)}`);
    }
    expect(offenders).toEqual([]);
  });

  it('the hash- and definition-bearing prefixes always read v', () => {
    expect([...KV_JSON_COPY_NEVER_READ_PREFIXES]).toEqual(expect.arrayContaining(['wfreg:', 'hostext:workflow:revision:']));
    expect(kvJsonCopyReadable('wfreg:wf-1')).toBe(false);
    expect(kvJsonCopyReadable('hostext:workflow:revision:t:wf-1:3')).toBe(false);
    expect(kvJsonCopyReadable('hostext:crm:contact:t:1')).toBe(true);
    expect(Object.isFrozen(KV_JSON_COPY_NEVER_READ_PREFIXES)).toBe(true);
  });
});

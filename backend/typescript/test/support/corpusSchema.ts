/**
 * Load a canonical OpenWOP v2 schema from the CORPUS PACKAGE, not from the
 * repo's vendored `schemas/` copy.
 *
 * WHY. A test that validates against a vendored copy certifies conformance to
 * whatever that copy happens to say. Measured instance (RFC 0145 G2): the
 * vendored `capabilities.schema.json` sat SEVEN properties behind upstream —
 * missing the five RFC 0144 declared families plus `anonymousActor` and
 * `replay` — and everything stayed green, because nothing compared them. A
 * discovery advert validated against that copy would have been certified
 * against a contract that no longer existed.
 *
 * `scripts/check-vendored-schemas.mjs` now guards those two copies, which
 * DETECTS the drift. Importing from the package is strictly better: there is no
 * second copy, so the drift cannot occur. The version is pinned by the lockfile
 * and moves only when someone deliberately bumps it — which is exactly the
 * property a conformance assertion needs.
 *
 * SCOPE — this is for TEST-VALIDATED schemas only. The rest of `schemas/` stays
 * vendored on purpose: the Docker image loads them at runtime and
 * `gcloud run deploy --source .` uploads only this repo, so a devDependency
 * would not exist in the deployed image. Do not "finish the job" by pointing
 * runtime loaders here.
 *
 * `createRequire` is safe in this file specifically because tests are NOT
 * bundled by esbuild — the `esbuild-banner-createrequire-collision` hazard
 * applies to `src/`, which this is not.
 */
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const require = createRequire(`${process.cwd()}/`);

/** A JSON Schema document with the `$defs` map the run-event payload legs read. */
export interface CorpusSchema {
  $defs?: Record<string, unknown>;
  properties?: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * Resolve + parse `<name>` from the v2 corpus schema tree,
 * `@openwop/spec-artifacts/schemas/v2/<name>`. `name` is a bare filename
 * (`'capabilities.schema.json'`); a path (`'v2/…'`, `'envelopes/…'`) is refused.
 *
 * CORRECTED 2026-11-29 (RFC 0266 §D). This resolved `schemas/<name>` — the FLAT
 * v1 tree — from `@openwop/spec-artifacts`, falling back to the 1.x
 * `@openwop/openwop-conformance/schemas/`. spec-artifacts 2.50.0 ships no flat
 * schema at all (2.49.16 is the last that does), and the 1.x conformance line
 * is long unpinned (2.x ships only `schemas/CORPUS-STAMP.json`). So a bare name
 * meant "the v1 contract" on a host whose v1 wire answers 410 (ADR 0812), and it
 * would have stopped resolving on the next bump. Every name a caller passes
 * exists 1:1 under `schemas/v2/` (measured against 2.49.9 and 2.50.0), so the
 * rule is one directory, no mapping table and no fallback.
 *
 * Earlier history, kept because the throw below is its lesson. 2026-09-04: this
 * resolved from the conformance package ONLY, and when #3634 pinned the corpus
 * to the v2 line every caller started throwing — 12 assertions across 8 files,
 * red on `origin/main` from that merge onward. The loud throw was RIGHT: it said
 * "the packaging changed, NOT that the schema is optional", which is exactly
 * what had happened. A correct error message is not a substitute for someone
 * reading it, but an empty-object fallback would have been worse: a validation
 * that passes everything.
 */
const CORPUS_PACKAGE = '@openwop/spec-artifacts';

function packageVersion(pkg: string): string {
  try {
    return (require(`${pkg}/package.json`) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'absent';
  }
}

export function corpusSchema(name: string): CorpusSchema {
  if (name.includes('/')) {
    throw new Error(`corpusSchema: pass a bare filename, not a path ('${name}'); the helper reads schemas/v2/ only.`);
  }
  const spec = `${CORPUS_PACKAGE}/schemas/v2/${name}`;
  try {
    return require(require.resolve(spec)) as CorpusSchema;
  } catch (err) {
    throw new Error(
      `corpusSchema: cannot load ${spec} (${CORPUS_PACKAGE}@${packageVersion(CORPUS_PACKAGE)}). ` +
      `These are pinned at stable tarball paths (check-npm-pack-contents.sh); ` +
      `a failure here means the packaging changed, NOT that the schema is optional. ` +
      `Cause: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The `$id` of a v2 corpus schema (`https://openwop.dev/spec/v2/<name>`), plus an optional JSON pointer. */
export function corpusSchemaId(name: string, pointer = ''): string {
  const id = corpusSchema(name).$id;
  if (typeof id !== 'string') throw new Error(`corpusSchema: ${name} has no $id`);
  return pointer ? `${id}#${pointer}` : id;
}

/**
 * Register EVERY v2 corpus schema with `ajv`, keyed by its `$id`, so a v2
 * document's relative sibling `$ref`s (`ids.schema.json#/$defs/runId`) resolve.
 * The v2 tree leans on `ids.schema.json` almost everywhere, which the flat v1
 * tree did not; hand-registering one sibling per caller is how a compile ends up
 * failing on the next `$ref` a corpus bump adds. Compile a fragment with
 * `ajv.getSchema(corpusSchemaId(name, '/$defs/x'))`, never by spreading the
 * fragment out of its document (that loses the base URI its `$ref`s need).
 */
export function registerCorpusSchemas<A extends { addSchema(s: object): unknown }>(ajv: A): A {
  const dir = dirname(require.resolve(`${CORPUS_PACKAGE}/schemas/v2/ids.schema.json`));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.schema.json')).sort()) {
    try {
      ajv.addSchema(corpusSchema(file));
    } catch (err) {
      // Already registered by this caller — anything else is a real failure.
      if (!/already exists/.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }
  return ajv;
}

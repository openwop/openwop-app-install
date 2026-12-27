#!/usr/bin/env node
/**
 * ADR 1217 D5 (P3, plan MAN-3 / WL-11) — draft a declaration for every
 * collection this install registers but nobody declared.
 *
 *   node scripts/draft-collection-declarations.mjs        (from backend/typescript)
 *
 * Boots the app in memory (like the data-catalog test), takes every
 * `declared: false` catalog entry and writes
 * `src/adopter/collectionDeclarations.draft.ts`: one `declareCollection` call per
 * namespace, with what can be read mechanically (namespace; owner when it names
 * an adopter feature directory; `tenantKey: 'indexed'` when the collection has a
 * tenant index) and a `REVIEW:` marker on every field a person must decide.
 *
 * THE DRAFT IS NOT IMPORTED. The teardown walk (ADR 1191) and the delete engine
 * (ADR 1188) act on declarations, so a guessed tenant key or an unchecked empty
 * `pii` list would be acted on. Review it, remove every `REVIEW:` marker, rename
 * it to `collectionDeclarations.ts`, and run `node scripts/gen-adopter-features.mjs`,
 * which imports it from then on and refuses it while a `REVIEW:` marker remains.
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DRAFT_REL = 'src/adopter/collectionDeclarations.draft.ts';

const q = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * The draft module for `entries` (catalog entries; declared ones are skipped).
 * `adopterFeatureIds` are the directories under src/adopter/features/.
 */
export function renderDraft(entries, adopterFeatureIds = []) {
  const ids = new Set(adopterFeatureIds);
  const undeclared = entries.filter((e) => e.declared === false && e.registered !== false)
    .sort((a, b) => a.namespace.localeCompare(b.namespace));
  const head = [
    '// DRAFT — written by scripts/draft-collection-declarations.mjs (ADR 1217 D5). NOT IMPORTED.',
    '// Decide every REVIEW: field, delete each REVIEW: marker, then rename this file to',
    '// collectionDeclarations.ts. gen-adopter-features.mjs imports it from then on and',
    '// refuses it while any REVIEW: marker remains. See ADR 1182 for what each field means.',
    "import { declareCollection } from '../host/dataCatalog.js';",
    '',
  ];
  if (undeclared.length === 0) return [...head, '// Every registered collection is declared. Nothing to draft.', ''].join('\n');
  const body = undeclared.map((e) => {
    const owner = ids.has(e.owner) ? `owner: ${q(e.owner)},` : `owner: ${q(e.owner)}, // REVIEW: the owning feature id (a guess from the namespace)`;
    const tenantKey = e.indexed
      ? "tenantKey: 'indexed', // read: the collection has a tenant index"
      : "tenantKey: 'field', // REVIEW: 'id-prefix' | 'field' | 'host-global' — how a row names its tenant";
    return [
      `declareCollection(${q(e.namespace)}, {`,
      `  ${owner}`,
      "  description: 'REVIEW: one sentence: what a row is',",
      `  ${tenantKey}`,
      '  pii: [], // REVIEW: the fields that hold personal data, or [] after checking',
      "  erasure: 'tenant-only', // REVIEW: 'eraser' (name its eraser) | 'not-subject-keyed' | 'tenant-only' (a stated gap)",
      "  retention: { kind: 'permanent', reason: 'REVIEW: why kept, or operational/event/scratch with a period' },",
      '  references: [], // REVIEW: ids of other records this row holds, with onDelete',
      '});',
    ].join('\n');
  });
  return [...head, ...body.flatMap((b) => [b, '']), ''].join('\n').replace(/\n{3,}$/, '\n');
}

/** Adopter feature directory ids under `pkgRoot`. */
export function adopterFeatureIds(pkgRoot = PKG_ROOT) {
  const dir = join(pkgRoot, 'src/adopter/features');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort();
}

/** Write the draft for `entries` under `pkgRoot`. Returns its path (null when there is nothing to draft) and how many it drafted. */
export function writeDraft(entries, pkgRoot = PKG_ROOT) {
  const drafted = entries.filter((e) => e.declared === false && e.registered !== false).length;
  if (drafted === 0) return { file: null, drafted };
  const file = join(pkgRoot, DRAFT_REL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderDraft(entries, adopterFeatureIds(pkgRoot)));
  return { file, drafted };
}

const invokedDirectly = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invokedDirectly) {
  // The app is TypeScript. The tsx CLI (a dev dependency, as `npm run dev` uses)
  // boots it in memory and calls writeDraft (src/scripts/draftCollectionDeclarations.ts).
  const tsx = join(PKG_ROOT, 'node_modules', '.bin', 'tsx');
  const r = spawnSync(tsx, [join(PKG_ROOT, 'src/scripts/draftCollectionDeclarations.ts')], {
    cwd: PKG_ROOT, stdio: 'inherit', env: { OPENWOP_MOUNT_LOCAL_PACKS: 'false', ...process.env },
  });
  if (r.error) console.error(`draft-collection-declarations: ${r.error.message} (run npm ci in backend/typescript first)`);
  process.exit(r.status ?? 1);
}

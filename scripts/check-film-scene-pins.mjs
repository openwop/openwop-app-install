#!/usr/bin/env node
/**
 * check-film-scene-pins (ADR 1208 D3a, "App build") — the app copy of every adopter
 * scene renderer and transition cannot ship unpinned.
 *
 * For each descriptor under `contracts/adopter/film-scenes/<feature-id>/<name>.ts`:
 *  - it must carry `sourceSha256: '<64 hex>'`;
 *  - its module must exist at
 *    `frontend/react/src/adopter/features/<feature-id>/film-scenes/<name>.ts`;
 *  - SHA-256 of that module's LF-normalised source must equal the pin;
 *  - the module may import nothing except `import type` from `contracts/` (it is
 *    inlined, uncompiled-against-anything, into the offline release and the MP4 path).
 * And every module under `src/adopter/features/<id>/film-scenes/` must have a
 * descriptor. openwop-app ships none, so upstream this passes trivially.
 *
 * Runs in the frontend `npm run build` chain. Exits 1 on any issue.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DESCRIPTORS_REL = 'contracts/adopter/film-scenes';
export const MODULES_REL = 'frontend/react/src/adopter/features';

/** Same rule as contracts/filmSceneCompiler.ts `lfNormalise`. */
export const lfNormalise = (source) => source.replace(/\r\n?/g, '\n');
export const sourceSha256 = (source) => createHash('sha256').update(lfNormalise(source), 'utf8').digest('hex');

/** D3a: a pinned module may import nothing except `import type` from `contracts/`. */
export function filmSceneImportIssues(source) {
  const issues = [];
  const text = lfNormalise(source);
  for (const m of text.matchAll(/^\s*(import|export)\b([^;]*?)\bfrom\s*['"]([^'"]+)['"]/gm)) {
    const [, keyword, clause, from] = m;
    const typeOnly = keyword === 'import' && /^\s*type\b/.test(clause);
    if (!typeOnly) issues.push(`${keyword} from '${from}' (only \`import type\` is allowed)`);
    else if (!/(^|\/)contracts\//.test(from)) issues.push(`import type from '${from}' (only contracts/ types)`);
  }
  for (const m of text.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)) issues.push(`side-effect import '${m[1]}'`);
  if (/\bimport\s*\(/.test(text)) issues.push('dynamic import()');
  if (/\brequire\s*\(/.test(text)) issues.push('require()');
  return issues;
}

const tsFiles = (dir) => existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts')).sort() : [];
const dirs = (dir) => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort() : [];

/** Every pin issue under `root` (a repo root). `[]` = pass. */
export function filmScenePinIssues(root = ROOT) {
  const issues = [];
  const pinned = new Set();
  for (const feature of dirs(join(root, DESCRIPTORS_REL))) {
    for (const file of tsFiles(join(root, DESCRIPTORS_REL, feature))) {
      const where = `${DESCRIPTORS_REL}/${feature}/${file}`;
      const src = readFileSync(join(root, DESCRIPTORS_REL, feature, file), 'utf8');
      if (!/\bexport\s+const\s+film(Scene|Transition)Descriptor\b/.test(src)) continue; // the generator/boot check reports these
      const pin = /\bsourceSha256\s*:\s*['"]([a-f0-9]{64})['"]/.exec(src)?.[1];
      const modulePath = `${MODULES_REL}/${feature}/film-scenes/${file}`;
      pinned.add(modulePath);
      if (!pin) { issues.push(`${where}: no sourceSha256 literal (ADR 1208 D3a)`); continue; }
      if (!existsSync(join(root, modulePath))) { issues.push(`${where}: its module ${modulePath} does not exist`); continue; }
      const source = readFileSync(join(root, modulePath), 'utf8');
      const actual = sourceSha256(source);
      if (actual !== pin) issues.push(`${modulePath}: source SHA-256 ${actual} differs from its pin ${pin} in ${where} — re-pin in the same commit`);
      for (const i of filmSceneImportIssues(source)) issues.push(`${modulePath}: ${i}`);
    }
  }
  for (const feature of dirs(join(root, MODULES_REL))) {
    for (const file of tsFiles(join(root, MODULES_REL, feature, 'film-scenes'))) {
      const modulePath = `${MODULES_REL}/${feature}/film-scenes/${file}`;
      if (!pinned.has(modulePath)) issues.push(`${modulePath}: no descriptor at ${DESCRIPTORS_REL}/${feature}/${file}`);
    }
  }
  return issues;
}

const invokedDirectly = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invokedDirectly) {
  const issues = filmScenePinIssues();
  if (issues.length) {
    console.error(`check-film-scene-pins FAIL — ${issues.length} issue(s):`);
    for (const i of issues) console.error(`  ✗ ${i}`);
    process.exit(1);
  }
  console.log('✓ check-film-scene-pins: every adopter film module matches its descriptor pin (none upstream).');
}

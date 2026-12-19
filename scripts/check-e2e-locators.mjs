#!/usr/bin/env node
/**
 * Brittle-locator RATCHET for the Playwright specs (frontend/react/e2e/).
 *
 * The functional browser specs stay in the merge gate. What makes a functional spec
 * fail on an intended UI change, rather than on a regression, is usually HOW it finds
 * the element: a CSS class, a position, an XPath, or a click on raw text. A restyle,
 * a reorder or a copy edit then reads as a broken product. Role and label locators
 * (`getByRole`, `getByLabel`, `getByTestId`) survive all three.
 *
 * Counted, per selector string passed to `locator()`, `$()`/`$$()`/`$eval()`,
 * `waitForSelector()`, `querySelector(All)()`, `closest()` or `matches()`:
 *   class   a CSS class selector (`.btn`, `div.card > span`)
 *   nth     `:nth-child()`, `:nth-of-type()`, `nth=`
 *   xpath   `xpath=…`, or a selector starting `//` or `(//`
 *   text    a text engine selector (`text=…`, `:has-text()`, `:text()`)
 * and, outside selector strings:
 *   text    `getByText(…)` that is then clicked, filled or checked — something you can
 *           click has a role, so `getByRole(…, { name })` exists for it. A `getByText`
 *           that only asserts visible copy is fine and is not counted.
 *
 * A NO-GROWTH ratchet, like the frontend's check-spacing-literals: it fails only when the
 * total goes UP, and says "lower BASELINE" when it goes down. Override from the
 * environment can only tighten (frontend/react/scripts/gateBaseline.mjs).
 *
 *   node scripts/check-e2e-locators.mjs [--root <repo>] [--list]
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const at = argv.indexOf('--root');
const ROOT = at >= 0 ? resolve(argv[at + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIST = argv.includes('--list');
const E2E = join(ROOT, 'frontend/react/e2e');
const { readGateBaseline } = await import(join(ROOT, 'frontend/react/scripts/gateBaseline.mjs'));

/** Lower this whenever a cleanup removes brittle locators; it must never be raised. */
const BASELINE = readGateBaseline('check-e2e-locators', 'OPENWOP_E2E_LOCATOR_BASELINE', 115);

function walk(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (!/-snapshots$|^fixtures$|^assets$|^node_modules$/.test(e.name)) walk(p, acc); }
    else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

const CALL = /(?:\.locator|\$\$?|\$\$?eval|waitForSelector|querySelector(?:All)?|closest|matches)\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const CLASS = /(?:^|[\s>+~,(]|[a-zA-Z\]*)])\.(?![0-9])[A-Za-z_-][\w-]*/;
const NTH = /:nth-(?:child|of-type)\(|(?:^|>>\s*)nth=/;
const XPATH = /^\s*(?:xpath=|\(?\/\/)/;
const TEXT = /^\s*text=|:has-text\(|:text(?:-is|-matches)?\(/;
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

export function scan(files) {
  const hits = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    const where = (idx) => `${relative(ROOT, f)}:${lineOf(text, idx)}`;
    for (const m of text.matchAll(CALL)) {
      // Template parts are runtime values, not selector syntax.
      const sel = m[2].replace(/\$\{[^}]*\}/g, 'X');
      if (XPATH.test(sel)) hits.push({ kind: 'xpath', at: where(m.index), sel });
      else if (TEXT.test(sel)) hits.push({ kind: 'text', at: where(m.index), sel });
      if (NTH.test(sel)) hits.push({ kind: 'nth', at: where(m.index), sel });
      // A class inside an attribute value or a string match is not a class selector.
      const bare = sel.replace(/\[[^\]]*\]/g, '[]').replace(/(['"]).*?\1/g, '""');
      if (!XPATH.test(sel) && CLASS.test(bare)) hits.push({ kind: 'class', at: where(m.index), sel });
    }
    for (const m of text.matchAll(/getByText\(([^)]*)\)((?:\.(?:first|last|nth)\([^)]*\))*)\s*\.\s*(click|dblclick|fill|check|uncheck|press|tap|selectOption)\(/g)) {
      hits.push({ kind: 'text', at: where(m.index), sel: `getByText(${m[1].slice(0, 40)}).${m[3]}()` });
    }
  }
  return hits;
}

const files = existsSync(E2E) ? walk(E2E).sort() : [];
const hits = scan(files);
const count = hits.length;
const by = (k) => hits.filter((h) => h.kind === k).length;
const summary = `class ${by('class')}, nth ${by('nth')}, xpath ${by('xpath')}, text ${by('text')}`;

if (LIST) for (const h of hits) console.log(`  ${h.kind.padEnd(5)} ${h.at}  ${h.sel.slice(0, 90)}`);
if (count > BASELINE) {
  console.error(`✗ check-e2e-locators: ${count} brittle locator(s) in ${files.length} e2e file(s) (${summary}); baseline ${BASELINE}. You ADDED ${count - BASELINE}.`);
  console.error('  Prefer getByRole(…, { name }), getByLabel(…) or getByTestId(…): they survive a restyle, a reorder and a copy edit.');
  console.error('  Every brittle locator (run with --list to see them all):');
  for (const h of hits.slice(0, 400)) console.error(`    ${h.kind.padEnd(5)} ${h.at}  ${h.sel.slice(0, 90)}`);
  process.exit(1);
}
const note = count < BASELINE ? ` — down ${BASELINE - count}; lower BASELINE to ${count} in this file.` : '';
console.log(`✓ check-e2e-locators: ${count} brittle locator(s) in ${files.length} e2e file(s) (${summary}; baseline ${BASELINE}, ratchet holds).${note}`);

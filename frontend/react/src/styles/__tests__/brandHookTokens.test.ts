/**
 * ADR 0916 (Book AI P13 + P17) — two brand hooks with unchanged defaults:
 * `--rule-control` (a field's boundary) and `--ink-muted-recess` (muted text on
 * the recess fill). Red under: a hook WITHOUT its fallback (an unset brand would
 * render no border).
 * Ceiling: jsdom resolves neither custom-property fallbacks nor media queries, so
 * the declaration text IS the claim. Sabotage-witnessed: w55g1-bh-* (round 1),
 * w55g1-bh-*-r2 (round 2).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../global.css'), 'utf8');
const rule = (selector: string): string => {
  const i = css.indexOf(`${selector} {`);
  expect(i, selector).toBeGreaterThan(-1);
  return css.slice(i, css.indexOf('}', i));
};

describe('brand hook tokens (ADR 0916)', () => {
  // ADR 1243 D8 — the card form's fields restate the border and dropped the fallback, so
  // every brand that does not set the optional hook (stock included) drew no border at
  // all (MEASURED: computed "0px none" on a white-label contact page). No use of the hook
  // anywhere may lack its fallback.
  it('every use of --rule-control carries the --rule fallback (the card form included)', () => {
    expect(rule('.fp-formcard__card .form-card :is(input:not([type="checkbox"]):not([type="radio"]), textarea, select)')).toMatch(/border:\s*1\.5px solid var\(--rule-control, var\(--rule\)\)/);
    // Every stylesheet under src/, not only global.css: the CMS sheets had the same bug.
    const src = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const sheets = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.css') && !f.includes('node_modules'));
    expect(sheets.length).toBeGreaterThan(3);
    const bare = sheets.filter((f) => /var\(--rule-control\)/.test(readFileSync(resolve(src, f), 'utf8')));
    expect(bare).toEqual([]);
  });
});

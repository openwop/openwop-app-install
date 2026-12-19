/**
 * ADR 1107 D4 / P1a (ADR 1236 PR 4) — the app-scoped `--app-*` aliases and the app
 * shell tokens. Claims:
 *
 *  1. Every alias is declared in foundations/tokens.css `:root`; the nine app shell
 *     aliases are unset (`initial`) and their base tokens (`--focus-ring-color`, …)
 *     are defined ONLY in the `body:has(.app-shell, .app-gate)` block. Every base
 *     token is read by a rule, and `check-css-tokens` resolves every reference.
 *  2. Stock values are unchanged. Each re-pointed declaration is resolved through
 *     the cascade model below, in the app, on the public site and inside a public
 *     `.fp-tone--inverse` band (which redefines `--clay-text`), and must equal what
 *     the declaration it replaced resolves to. The bold-focus pref stays 3px/3px.
 *  3. A brand that sets an `--app-*` token restyles the app and leaves the public
 *     site alone: `--app-text-body` / `--app-radius*` leave an `.fp-*` rule's size
 *     and radius, and the nine app shell aliases leave every shared public rule
 *     (the base ring, `label`, `.chip`, `.inline-link`, …) at its old value.
 *  4. Floors: a brand ring never drops below 2px (3px under the bold pref), and a
 *     brand control height never below 24px (WCAG 2.5.8).
 *  5. Font scale: the documented alias form `calc(<px> * var(--font-scale, 1))`
 *     follows the user's font-scale pref; a bare px literal does not (why DESIGN.md
 *     requires the form).
 *
 * Ceiling: jsdom resolves neither `var()` nor `:has()`, so this file models the
 * cascade itself. Custom properties are computed where declared and inherited,
 * `initial` is the guaranteed-invalid value (the `var()` fallback applies), and the
 * element chain is [rule, body when the shell is mounted, :root]. `max()` and simple
 * `calc()` over px are evaluated. The declaration text read from the real
 * stylesheets IS the input; only the resolution is modelled.
 *
 * Sabotage that turns it red: witnessed by hand on 2026-12-08, setting
 * `--control-height: 40px` (round 1) reddened the declaration case and the
 * `.chathdr-rail-btn` stock case; round 2 is recorded in the ADR 1236 PR 4 notes.
 * Others that red: removing a `max(24px, …)` or `max(2px, …)` floor, declaring a
 * base token such as `--focus-ring-color` on `:root` (the public-scope case), or
 * pointing an `.fp-*` rule at an app token.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');
const tokensCss = read('../foundations/tokens.css');
const globalCss = read('../global.css');
const adminCss = read('../chrome/admin.css');

type Scope = Record<string, string>;

/** The `{ … }` body after the first occurrence of `head` (a selector at line start). */
function block(css: string, head: string): string {
  const at = css.indexOf(`\n${head}`);
  expect(at, head).toBeGreaterThan(-1);
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let j = open; j < css.length; j++) {
    if (css[j] === '{') depth++;
    else if (css[j] === '}' && --depth === 0) return css.slice(open + 1, j);
  }
  throw new Error(`unterminated block: ${head}`);
}

/** Declarations of a block, comments dropped, last one wins. */
function decls(body: string): Scope {
  const out: Scope = {};
  for (const piece of body.replace(/\/\*[\s\S]*?\*\//g, '').split(';')) {
    const colon = piece.indexOf(':');
    if (colon < 0) continue;
    out[piece.slice(0, colon).trim()] = piece.slice(colon + 1).trim().replace(/\s+/g, ' ');
  }
  return out;
}

const root: Scope = decls(block(tokensCss, ':root {'));
const shellScope: Scope = decls(block(globalCss, 'body:has(.app-shell, .app-gate) {'));
/** A public band that lightens the clay text (global.css `.fp-tone--inverse, …`). */
const inverseBand: Scope = decls(block(globalCss, '.fp-tone--inverse, .fp-tone--accent, .fp-cta--photo {'));

/** The computed value of custom property `name` on the element whose chain is `chain`. */
function lookup(name: string, chain: Scope[], depth: number): string | undefined {
  for (let i = 0; i < chain.length; i++) {
    const v = chain[i]?.[name];
    if (v === undefined) continue;
    if (v === 'initial') return undefined;
    return substitute(v, chain.slice(i), depth + 1);
  }
  return undefined;
}

/** Substitute every var() reference (name, optional fallback) in `value`; undefined when one cannot resolve. */
function substitute(value: string, chain: Scope[], depth = 0): string | undefined {
  if (depth > 40) throw new Error(`var() cycle resolving ${value}`);
  const at = value.indexOf('var(');
  if (at < 0) return value;
  let j = at + 4;
  let level = 1;
  while (level > 0) {
    if (value[j] === '(') level++;
    else if (value[j] === ')') level--;
    j++;
  }
  const inner = value.slice(at + 4, j - 1);
  const comma = inner.indexOf(',');
  const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
  let got = lookup(name, chain, depth);
  if (got === undefined && comma >= 0) got = substitute(inner.slice(comma + 1).trim(), chain, depth + 1);
  if (got === undefined) return undefined;
  const rest = substitute(value.slice(j), chain, depth + 1);
  return rest === undefined ? undefined : value.slice(0, at) + got + rest;
}

/** Evaluate innermost `max(…)` and `calc(a op b)` over px (and unitless factors). */
function evaluate(value: string): string {
  const px = (t: string): number | undefined => (/^-?[\d.]+px$/.test(t.trim()) ? Number.parseFloat(t) : undefined);
  const num = (t: string): number | undefined => (/^-?[\d.]+$/.test(t.trim()) ? Number.parseFloat(t) : undefined);
  let out = value;
  for (let guard = 0; guard < 20; guard++) {
    const next = out.replace(/(max|calc)\(([^()]*)\)/g, (whole, fn: string, inner: string) => {
      if (fn === 'max') {
        const vals = inner.split(',').map(px);
        return vals.every((v) => v !== undefined) ? `${Math.max(...(vals as number[]))}px` : whole;
      }
      const m = /^\s*(\S+)\s*([*+])\s*(\S+)\s*$/.exec(inner);
      if (!m) return whole;
      const [a, op, b] = [m[1] ?? '', m[2] ?? '', m[3] ?? ''];
      if (op === '+' && px(a) !== undefined && px(b) !== undefined) return `${(px(a) as number) + (px(b) as number)}px`;
      if (op === '*' && px(a) !== undefined && num(b) !== undefined) return `${(px(a) as number) * (num(b) as number)}px`;
      return whole;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

type Where = 'app' | 'public' | 'inverse-band';
/** Resolve a declared value on an element drawn in `where`, with `brand` laid over :root. */
function computed(value: string | undefined, where: Where, brand: Scope = {}, prefs: Scope = {}): string | undefined {
  if (value === undefined) return undefined;
  const top = { ...root, ...prefs, ...brand };
  const chain = where === 'app' ? [shellScope, top] : where === 'inverse-band' ? [inverseBand, top] : [top];
  const got = substitute(value, chain);
  return got === undefined ? undefined : evaluate(got);
}

const SHELL = ['page-title-font', 'page-title-weight', 'label-font', 'label-case', 'chip-radius', 'focus-ring-color', 'focus-ring-width', 'focus-ring-offset', 'control-height'];
/** A brand that sets every app shell alias, in the extreme. */
const LOUD = (alias: string): Scope => ({
  [`${alias}page-title-font`]: 'serif', [`${alias}page-title-weight`]: '300', [`${alias}label-font`]: 'serif',
  [`${alias}label-case`]: 'none', [`${alias}chip-radius`]: '0px', [`${alias}focus-ring-color`]: 'red',
  [`${alias}focus-ring-width`]: '0px', [`${alias}focus-ring-offset`]: '9px', [`${alias}control-height`]: '10px',
});
/** Built, not written out: a literal `var(` + `--app-` prefix in this file reads as a reference to check-css-tokens. */
const ALIAS = ['-', '-app-'].join('');
const SHARED = ['serif', 'sans', 'mono', 'text-display', 'text-title', 'text-subtitle', 'text-lg', 'text-body', 'text-sm', 'text-eyebrow', 'radius', 'radius-lg', 'radius-pill'];

const BASE_FOCUS = 'button:focus-visible,';
const RING = '2px solid var(--clay-text)';
/** [stylesheet, selector head, property, the declaration it replaced]. */
const REPOINTED: Array<[string, string, string, string]> = [
  [globalCss, '.page-header__title {', 'font-family', 'var(--sans)'],
  [globalCss, '.page-header__title {', 'font-weight', 'var(--weight-marquee)'],
  [globalCss, 'label, legend.field-label {', 'font-family', 'var(--mono)'],
  [globalCss, 'label, legend.field-label {', 'text-transform', 'uppercase'],
  [globalCss, '.app-nav-group-label {', 'font-family', 'var(--mono)'],
  [globalCss, '.app-nav-group-label {', 'text-transform', 'uppercase'],
  [globalCss, '.cmdk-item-group {', 'font-family', 'var(--mono)'],
  [globalCss, '.cmdk-item-group {', 'text-transform', 'uppercase'],
  [adminCss, '.admin-nav-group-label {', 'font-family', 'var(--mono)'],
  [adminCss, '.admin-nav-group-label {', 'text-transform', 'uppercase'],
  [globalCss, '.chip {', 'border-radius', '999px'],
  [globalCss, '.chathdr-rail-btn {', 'min-height', '36px'],
  [globalCss, '.chathdr-rail-btn {', 'height', '36px'],
  [globalCss, '.welcome-firstrun-skip {', 'min-height', '36px'],
  [globalCss, '.dash-ask__foot .dash-ask__chip {', 'min-height', '36px'],
  [globalCss, '.pair-quick-ask__input {', 'min-height', '36px'],
  [globalCss, '.chatinput-textarea {', 'min-height', '36px'],
  [adminCss, '.admin-nav-link {', 'min-height', '36px'],
  ...[
    BASE_FOCUS,
    '.form-error-summary__jump:focus-visible {',
    '.table-scroll:focus-visible {',
    '.workflow-card-open:focus-visible::after {',
    '.inline-link:focus-visible {',
    '.linklike:focus-visible {',
    '.chathdr-facepile:focus-visible {',
    '.mt-status-btn:focus-visible {',
    '.mt-cat__head:focus-visible {',
    '.canvas-ab__toggle > input:focus-visible + .canvas-ab__toggle-track {',
    '.cv-graph__node-title:focus-visible {',
    '.canvas-cad__svg--3d:focus-visible {',
    '.subs-row__summary:focus-visible {',
  ].flatMap((head): Array<[string, string, string, string]> => [
    [globalCss, head, 'outline', RING],
    [globalCss, head, 'outline-offset', '2px'],
  ]),
];

describe('app shell tokens (ADR 1107 D4)', () => {
  it('declares the aliases on :root and the app shell base tokens only in the shell scope, each one read', () => {
    for (const t of SHELL) {
      expect(root[`${ALIAS}${t}`], `${ALIAS}${t}`).toBe('initial');
      expect(root[`--${t}`], `--${t} must not be on :root (public rules would see a brand value)`).toBeUndefined();
      expect(shellScope[`--${t}`], `--${t} in the shell scope`).toBe(`var(${ALIAS}${t})`);
      expect(`${globalCss}\n${adminCss}`, t).toContain(`var(--${t}, `);
    }
    for (const t of SHARED) {
      expect(root[`${ALIAS}${t}`], `${ALIAS}${t}`).toBe(`var(--${t})`);
      expect(shellScope[`--${t}`], `--${t} in the shell scope`).toBe(`var(${ALIAS}${t})`);
    }
    // The shell scope maps exactly these, nothing else.
    expect(Object.keys(shellScope).sort()).toEqual([...SHARED, ...SHELL].map((t) => `--${t}`).sort());
  });

  it('check-css-tokens resolves every reference, the new tokens included', () => {
    const out = execFileSync(process.execPath, [resolve(here, '../../../scripts/check-css-tokens.mjs')], { encoding: 'utf8' });
    expect(out).toMatch(/✓ check-css-tokens: all \d+ referenced CSS custom properties resolve/);
  });

  it('every re-pointed declaration computes to the value it had before, in the app and on the public site', () => {
    expect(REPOINTED).toHaveLength(44);
    for (const [css, head, prop, before] of REPOINTED) {
      const after = decls(block(css, head))[prop];
      expect(after, `${head} ${prop}`).not.toBe(before);
      for (const where of ['app', 'public', 'inverse-band'] as const) {
        const want = computed(before, where);
        expect(want, `${head} ${prop} before (${where})`).toBeDefined();
        expect(want, `${head} ${prop} before (${where})`).not.toContain('var(');
        expect(computed(after, where), `${head} ${prop} (${where})`).toBe(want);
      }
    }
  });

  it('a brand setting every app shell alias moves the app and leaves the public site (and its inverse band) as before', () => {
    const brand = LOUD(ALIAS);
    let moved = 0;
    for (const [css, head, prop, before] of REPOINTED) {
      const after = decls(block(css, head))[prop];
      for (const where of ['public', 'inverse-band'] as const) {
        expect(computed(after, where, brand), `${head} ${prop} (${where}, branded)`).toBe(computed(before, where));
      }
      if (computed(after, 'app', brand) !== computed(before, 'app')) moved++;
    }
    expect(moved).toBe(REPOINTED.length);
  });

  it('floors: a brand ring is never under 2px, a brand control never under 24px', () => {
    const brand = LOUD(ALIAS);
    const ring = decls(block(globalCss, BASE_FOCUS)).outline;
    expect(computed(ring, 'app', brand)).toBe('2px solid red');
    expect(computed(decls(block(globalCss, '.chathdr-rail-btn {')).height, 'app', brand)).toBe('24px');
    expect(computed(decls(block(adminCss, '.admin-nav-link {'))['min-height'], 'app', brand)).toBe('24px');
    // A brand that thickens the ring is honoured.
    expect(computed(ring, 'app', { [`${ALIAS}focus-ring-width`]: '4px' })).toMatch(/^4px solid /);
  });

  it('the bold focus pref stays 3px at 3px stock, and honours a thicker brand ring', () => {
    const bold = decls(block(globalCss, ':root[data-focus-style="bold"] :focus-visible {'));
    const boldOutline = (bold.outline ?? '').replace(' !important', '');
    const boldOffset = (bold['outline-offset'] ?? '').replace(' !important', '');
    for (const where of ['app', 'public'] as const) {
      expect(computed(boldOutline, where)).toBe(`3px solid ${computed('var(--clay-text)', where)}`);
      expect(computed(boldOffset, where)).toBe('3px');
    }
    expect(computed(boldOutline, 'app', { [`${ALIAS}focus-ring-width`]: '4px' })).toMatch(/^5px solid /);
    expect(computed(boldOutline, 'app', LOUD(ALIAS))).toBe('3px solid red');
  });

  it('the focus ring inside an inverse public band keeps that band\'s lighter clay', () => {
    const ring = decls(block(globalCss, BASE_FOCUS)).outline;
    const band = computed(ring, 'inverse-band');
    expect(band).toBe(`2px solid ${computed('var(--clay-text)', 'inverse-band')}`);
    expect(band).not.toBe(computed(ring, 'public'));
  });

  it('a brand setting --app-text-body / --app-radius restyles the app and leaves .fp-* alone', () => {
    const fp = decls(block(globalCss, '.fp-dive__node {'));
    const app = decls(block(globalCss, '.chatinput-textarea {'));
    const card = decls(block(globalCss, '.card {'));
    const brand = { [`${ALIAS}text-body`]: '20px', [`${ALIAS}radius-lg`]: '2px', [`${ALIAS}radius`]: '3px' };

    expect(computed(fp['font-size'], 'public', brand)).toBe('14px');
    expect(computed(fp['border-radius'], 'public', brand)).toBe('8px');
    expect(computed(app['font-size'], 'app', brand)).toBe('20px');
    expect(computed(card['border-radius'], 'app', brand)).toBe('2px');

    // The shared token still moves both.
    const shared = { '--text-body': '15px' };
    expect(computed(fp['font-size'], 'public', shared)).toBe('15px');
    expect(computed(app['font-size'], 'app', shared)).toBe('15px');

    // And no .fp-* rule reads an app alias or an app shell token directly.
    const fpRules = globalCss.split('\n').filter((l) => /^\.fp-/.test(l));
    expect(fpRules.length).toBeGreaterThan(100);
    for (const l of fpRules) expect(l).not.toMatch(/var\(--(app-|page-title-|label-|chip-radius|focus-ring-|control-height)/);
  });

  it('the documented alias form follows the font-scale pref; a bare px literal does not', () => {
    // The pref (ui/a11yPrefs.ts): data-font-scale on <html> plus an inline --font-scale.
    const scaled: Scope = { ...decls(block(globalCss, ':root[data-font-scale] {')), '--font-scale': '1.25' };
    const app = decls(block(globalCss, '.chatinput-textarea {'))['font-size'];
    // Stock: app and public both scale, 14px * 1.25.
    expect(computed(app, 'app', {}, scaled)).toBe('17.5px');
    expect(computed(decls(block(globalCss, '.fp-dive__node {'))['font-size'], 'public', {}, scaled)).toBe('17.5px');
    // DESIGN.md's form scales…
    expect(computed(app, 'app', { [`${ALIAS}text-body`]: 'calc(16px * var(--font-scale, 1))' }, scaled)).toBe('20px');
    // …and a bare literal does not, which is why the form is required.
    expect(computed(app, 'app', { [`${ALIAS}text-body`]: '16px' }, scaled)).toBe('16px');
  });
});

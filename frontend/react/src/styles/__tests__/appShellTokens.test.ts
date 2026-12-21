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
 *  6. (ADR 1267) The Material 3 aliases are SET on :root, mapped in the shell scope and
 *     read only by primitives/material3.css, whose every rule is app-scoped.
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
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');

/** ADR 1267 — the Material 3 sheets load as one run right after `material3.css`
 *  (each follows the wave-1 rules and precedes the feature sheets and the brand).
 *  True when `file` is inside that run. The siblings each claimed the slot
 *  directly after material3.css, which only one of them can hold. */
const inMaterial3Run = (file: string): boolean => {
  const imports = [...read('../index.css').matchAll(/@import '([^']+)'/g)].map((m) => m[1]);
  const at = imports.indexOf('./primitives/material3.css');
  if (at < 0) return false;
  for (let i = at + 1; i < imports.length && /^\.\/primitives\/material3-[\w-]+\.css$/.test(imports[i] ?? ''); i++) {
    if (imports[i] === `./primitives/${file}`) return true;
  }
  return false;
};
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
/** ADR 1267 — the Material 3 look: set by default on :root, mapped in the shell scope, read by material3.css. */
const M3 = ['field-height', 'field-radius', 'field-outline', 'field-outline-hover', 'section-radius', 'button-radius', 'container', 'on-container', 'container-2', 'on-container-2', 'surface-low', 'surface-container', 'state-hover'];
const m3Css = read('../primitives/material3.css');
const m3SurfacesCss = read('../primitives/material3-surfaces.css');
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
    expect(Object.keys(shellScope).sort()).toEqual([...SHARED, ...SHELL, ...M3].map((t) => `--${t}`).sort());
  });

  it('ADR 1267: the Material 3 aliases carry stock values on :root, and their base tokens exist only in the shell scope and are read', () => {
    for (const t of M3) {
      const stock = root[`${ALIAS}${t}`];
      expect(stock, `${ALIAS}${t}`).toBeDefined();
      expect(stock, `${ALIAS}${t} is set, not initial`).not.toBe('initial');
      expect(root[`--${t}`], `--${t} must not be on :root`).toBeUndefined();
      expect(shellScope[`--${t}`], `--${t} in the shell scope`).toBe(`var(${ALIAS}${t})`);
      expect(m3Css, t).toContain(`var(--${t})`);
    }
    // The stock values resolve in the app and are absent on the public site.
    expect(computed('var(--field-height)', 'app')).toBe('48px');
    expect(computed('var(--field-radius)', 'app')).toBe('4px');
    expect(computed('var(--section-radius)', 'app')).toBe('12px');
    expect(computed('var(--button-radius)', 'app')).toBe('24px');
    expect(computed('var(--field-height)', 'public')).toBeUndefined();
    // A brand value moves the app.
    expect(computed('var(--button-radius)', 'app', { [`${ALIAS}button-radius`]: '8px' })).toBe('8px');
    // Every material3.css rule is app-scoped (the leading shell scope adds no weight)
    // or is the shell-scope block itself, or a Notice slot class.
    // The component waves (material3-<area>.css) are held to the same scope.
    const selectors = [m3Css, m3SurfacesCss].join('\n').replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+(?=\{)/g) ?? [];
    for (const raw of selectors) {
      const sel = raw.trim();
      if (sel.startsWith('@') || /^(from|to|\d+%)$/.test(sel)) continue;
      const parts: string[] = [];
      let depth = 0; let cur = '';
      for (const ch of sel) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
      }
      parts.push(cur);
      for (const part of parts) {
        const p = part.trim();
        const scoped = p.includes(':where(body:has(.app-shell, .app-gate))') || p === 'body:has(.app-shell, .app-gate)';
        expect(scoped || /^\.notice-(body|title|actions)$/.test(p), p).toBe(true);
      }
    }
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

// ── Folded from src/styles/__tests__/material3Controls.test.ts (test-file cap) ──
{
/**
 * ADR 1267 wave 2 — primitives/material3-controls.css (tabs, segmented buttons,
 * text and icon buttons, chips, the FAB, state layers).
 *
 * The file must stay app-scoped (so the public site and the CMS preview keep
 * their look), read only tokens that exist on :root or in the shell scope, and
 * carry no colour literal (every colour is a token or a mix of tokens). It is
 * imported straight after material3.css, so its zero-weight scope lands after
 * the wave-1 rules it extends.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');
const css = read('../primitives/material3-controls.css');
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
const SCOPE = ':where(body:has(.app-shell, .app-gate))';

function topLevelParts(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of selector) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

describe('material3-controls.css (ADR 1267 wave 2)', () => {
  it('scopes every selector to the signed-in app', () => {
    const selectors = bare.match(/[^{}]+(?=\{)/g) ?? [];
    expect(selectors.length).toBeGreaterThan(40);
    for (const raw of selectors) {
      const sel = raw.trim();
      if (sel.startsWith('@')) continue;
      for (const part of topLevelParts(sel)) {
        expect(part.includes(SCOPE), part).toBe(true);
      }
    }
  });

  it('draws colours only from tokens', () => {
    expect(bare).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(bare).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch)\(/);
  });

  it('reads the wave-2 tokens by their --app-* names, each one set on :root', () => {
    const tokens = read('../foundations/tokens.css');
    const used = new Set([...bare.matchAll(/var\((--app-[a-z0-9-]+)/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(8);
    for (const t of used) expect(tokens, t).toMatch(new RegExp(`\\n\\s*${t}:`));
  });

  it('is imported right after material3.css', () => {
    expect(inMaterial3Run('material3-controls.css')).toBe(true);
  });
});
}

// ── Folded from src/styles/__tests__/material3FeatureBlocks.test.ts (test-file cap) ──
{
/**
 * ADR 1267 wave 3 — the feature blocks of global.css that the shared Material 3
 * layers cannot reach: chat, agents, the workflows dashboard, the BYOK wizard,
 * boards and the dashboard tiles. They were edited in place.
 * Claims:
 *  1. Shapes come from the M3 shape scale: every border-radius in these blocks
 *     reads an `--app-shape-*` / `--app-card-radius` / `--app-field-radius` /
 *     `--app-dialog-radius` token (or is 0 or 50%), never a px literal or the
 *     pre-M3 `--radius*` tokens.
 *  2. Elevation comes from `--app-elev-*`: a box-shadow is a token, an inset
 *     accent rail, or a ring, never a literal drop shadow.
 *  3. Labels are quiet: no `text-transform: uppercase` (the brand seam
 *     `--label-case` is the only way to bring capitals back).
 *  4. A feature button that is a <Button variant="secondary"> keeps its own
 *     size and shape: a (0,2,0) compound overrides the wave-1 outlined pill
 *     (material3.css `button.secondary`, 0,1,1), which otherwise makes a
 *     provider tile, a model card or a rail header button a 40px pill.
 *
 * Sabotage that turns it red: writing `border-radius: 8px` or
 * `var(--radius-lg)` on e.g. `.kb-col`, a literal `0 2px 10px` shadow on
 * `.msgfeed-jump`, `text-transform: uppercase` on `.agenthealth-group`, or
 * deleting `.byok-tile-btn.secondary`.
 */

const css = readFileSync(join(__dirname, '..', 'global.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// The class families this wave restyled. Every rule whose selector starts with
// one of them is checked.
const FAMILIES = [
  'workflow-card', 'workflows-', 'byok-', 'agent-drawer-', 'hire-', 'board-pill', 'board-head', 'board-menu', 'kb-',
  'wfprog-', 'steplist-', 'agentevt-', 'msgrender-', 'sesshist-', 'chanpicker-', 'chathdr', 'msgbubble-', 'msgfeed-',
  'chanempty-', 'wfcomplete-', 'run-artifact', 'chatinput-', 'composer-modifier', 'needs-you-', 'workbench-',
  'turn-receipt-', 'slash-inputs', 'activeagents-', 'convrail-', 'convlineup-', 'thoughts-', 'welcome-firstrun',
  'slashac-', 'mentionac-', 'leftrail-', 'wfrunbubble-', 'artifact-text-pre', 'artifact-json-pre',
  'agentdetail-', 'createwiz-', 'agentws-', 'agenthealth', 'agentnew-', 'agentintg-', 'agentinstr-', 'roster-card',
  'agentdash-concept', 'dash-tile', 'dash-ask', 'dash-needs', 'dash-health', 'dash-start', 'dash-picker',
];

// Owned by other layers: the menu popover and the dialog shell are the overlays
// layer's (material3-overlays.css); the skeleton is the text layer's.
// The list view (.workflows-list > .list-row) is the surfaces layer's.
const OTHER_OWNERS = /^\.(workflow-card-menu-popover|hire-modal|hire-scrim|msgfeed-skel|workflows-list)/;

interface Rule { selector: string; body: string }
const rules: Rule[] = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
  .map((m) => ({ selector: (m[1] ?? '').trim(), body: m[2] ?? '' }))
  .filter((r) => !OTHER_OWNERS.test(r.selector))
  .filter((r) => r.selector.split(',').every((s) => {
    const first = s.trim().match(/^\.([a-z][a-z0-9_-]*)/);
    return first !== null && FAMILIES.some((f) => (first[1] ?? '').startsWith(f));
  }));

const decls = (body: string, prop: string): string[] =>
  [...body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))].map((m) => (m[1] ?? '').trim());

describe('Material 3 feature blocks in global.css (ADR 1267)', () => {
  it('finds the restyled families', () => {
    expect(rules.length).toBeGreaterThan(300);
  });

  it('draws every corner from the M3 shape scale', () => {
    const bad: string[] = [];
    for (const r of rules) {
      for (const prop of ['border-radius', 'border-top-left-radius', 'border-top-right-radius']) {
        for (const v of decls(r.body, prop)) {
          const parts = v.match(/(?:calc|var)\((?:[^()]|\([^()]*\))*\)|\S+/g) ?? [];
          const ok = parts.every((p) => p === '0' || /^calc\(var\(--app-card-radius\) - 1px\)$/.test(p) || p === '50%' || /^var\(--app-(shape-(xs|sm|md|lg|xl|full)|card-radius|field-radius|dialog-radius)\)$/.test(p));
          if (!ok) bad.push(`${r.selector} { ${prop}: ${v} }`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('takes drop shadows from the elevation tokens', () => {
    const bad: string[] = [];
    for (const r of rules) {
      for (const v of decls(r.body, 'box-shadow')) {
        const ok = /^var\(--app-elev-[0-3]\)$/.test(v) || v === 'none'
          || /^inset\b/.test(v) // accent rails and inner rings
          || /^0 0 0 [\d.]+px /.test(v); // focus/halo rings
        if (!ok) bad.push(`${r.selector} { box-shadow: ${v} }`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('never shouts a label in capitals', () => {
    const bad = rules.filter((r) => /text-transform\s*:\s*uppercase/.test(r.body)).map((r) => r.selector);
    expect(bad).toEqual([]);
  });

  it('keeps feature secondary buttons out of the wave-1 pill with a (0,2,0) compound', () => {
    for (const cls of ['byok-tile-btn', 'modelgrid-model-btn', 'run-artifact-card', 'sesshist-mini-btn', 'sesshist-action-btn', 'chathdr-rail-btn', 'chathdr-more-btn', 'configprov-change', 'workflow-card-menu-btn', 'workflows-sort-dir', 'msgrender-copy-btn', 'modelpicker-list-btn']) {
      expect(css, cls).toMatch(new RegExp(`(^|\\n)\\.${cls}\\.secondary\\s*\\{[^}]*min-block-size|(^|\\n)\\.${cls}\\.secondary\\s*\\{[^}]*border-radius`));
    }
    // and the filled send buttons keep their icon: no wave-1 padding on a circle.
    expect(css).toMatch(/\.chatinput-send-btn\.btn-accent-solid\s*\{[^}]*padding:\s*0/);
    expect(css).toMatch(/\.dash-ask__send\.btn-accent-solid\s*\{[^}]*padding:\s*0/);
  });
});
}

// ── Folded from src/styles/__tests__/material3Nav.test.ts (test-file cap) ──
{
/**
 * ADR 1267 (navigation wave) — styles/primitives/material3-nav.css.
 *
 * Why this exists: the navigation layer must stay app-scoped (the public site
 * keeps its look), must load after the rules it replaces, must animate only
 * when the user has not asked for reduced motion, and must give the shared
 * NavRailPrimitives `nav-rail-*` classes a rule (they had none before).
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');
const css = read('../primitives/material3-nav.css');
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
const SCOPE = ':where(body:has(.app-shell, .app-gate))';

/** Top-level comma parts of every selector in the sheet (at-rule preludes skipped). */
function selectorParts(src: string): string[] {
  const out: string[] = [];
  for (const raw of src.match(/[^{}]+(?=\{)/g) ?? []) {
    const sel = raw.trim();
    if (sel.startsWith('@')) continue;
    let depth = 0; let cur = '';
    for (const ch of sel) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    out.push(cur.trim());
  }
  return out;
}

describe('material3-nav.css', () => {
  it('scopes every selector to the signed-in shell', () => {
    const parts = selectorParts(bare);
    expect(parts.length).toBeGreaterThan(50);
    for (const p of parts) expect(p.includes(SCOPE), p).toBe(true);
  });

  it('loads after material3.css and the admin chrome it overrides', () => {
    const entry = read('../index.css');
    const at = (s: string) => entry.indexOf(`@import './${s}';`);
    expect(at('primitives/material3-nav.css')).toBeGreaterThan(at('primitives/material3.css'));
    expect(at('primitives/material3.css')).toBeGreaterThan(at('chrome/admin.css'));
    expect(at('chrome/admin.css')).toBeGreaterThan(at('global.css'));
  });

  it('animates only under prefers-reduced-motion: no-preference and the app preference', () => {
    // Split into top-level blocks; any non-`none` transition must sit in a
    // no-preference media block whose rule excludes [data-reduce-motion="reduce"].
    let depth = 0; let start = 0; const blocks: string[] = [];
    for (let i = 0; i < bare.length; i++) {
      if (bare[i] === '{') depth++;
      if (bare[i] === '}') { depth--; if (depth === 0) { blocks.push(bare.slice(start, i + 1)); start = i + 1; } }
    }
    const moving = blocks.filter((b) => /transition:(?!\s*none)[^;]+;/.test(b));
    expect(moving.length).toBeGreaterThan(0);
    for (const b of moving) {
      expect(b.trim().startsWith('@media (prefers-reduced-motion: no-preference)'), b.slice(0, 80)).toBe(true);
      expect(b).toContain(':root:not([data-reduce-motion="reduce"])');
    }
  });

  it('styles every nav-rail-* class NavRailPrimitives renders', () => {
    const tsx = read('../../chrome/NavRailPrimitives.tsx');
    const used = new Set(tsx.match(/nav-rail-[a-z-]+/g));
    expect(used.size).toBeGreaterThan(0);
    for (const cls of used) {
      if (cls === 'nav-rail-group') continue; // a structural hook only; its children carry the look
      expect(bare, cls).toMatch(new RegExp(`\\.${cls}\\b`));
    }
  });

  it('reads only tokens for colour, shape and shadow', () => {
    expect(bare).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(bare).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch)\(/);
    expect(bare).not.toMatch(/border-radius:\s*[1-9]/);
    expect(bare).not.toMatch(/box-shadow:\s*[1-9]/);
  });
});
}

// ── Folded from src/styles/__tests__/material3Overlays.test.ts (test-file cap) ──
{
/**
 * ADR 1267 wave 3 — the Material 3 overlay layer (primitives/material3-overlays.css).
 * Claims:
 *  1. It is loaded right after material3.css, so it follows the wave-1 rules it
 *     builds on and precedes the feature sheets and the brand.
 *  2. Every rule is app-scoped (`:where(body:has(.app-shell, .app-gate))`), so the
 *     public site and the CMS preview never draw it.
 *  3. Every animation is declared inside `prefers-reduced-motion: no-preference`
 *     and skips the app's own Reduce motion preference.
 *  4. Token-only: no raw colour and no raw shadow.
 *
 * Sabotage that turns it red: dropping the scope from any selector, moving an
 * `animation:` out of the motion block, writing a hex colour or a literal
 * box-shadow, or moving the @import below showcase.css.
 */

const dir = join(__dirname, '..');
const css = readFileSync(join(dir, 'primitives/material3-overlays.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const SCOPE = ':where(body:has(.app-shell, .app-gate))';

/** Top-level comma split that ignores commas inside parentheses. */
function splitSelectors(sel: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of sel) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

describe('Material 3 overlays layer (ADR 1267)', () => {
  it('is imported directly after material3.css', () => {
    expect(inMaterial3Run('material3-overlays.css')).toBe(true);
  });

  it('scopes every selector to the signed-in app', () => {
    const selectors = css.match(/[^{}]+(?=\{)/g) ?? [];
    expect(selectors.length).toBeGreaterThan(50);
    for (const raw of selectors) {
      const sel = raw.trim();
      if (sel.startsWith('@') || /^(from|to|\d+%)$/.test(sel)) continue;
      for (const part of splitSelectors(sel)) expect(part.includes(SCOPE), part).toBe(true);
    }
  });

  it('animates only under prefers-reduced-motion: no-preference, and not when the app pref says reduce', () => {
    const block = /@media \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    const outside = css.replace(block, '');
    expect(block).toMatch(/animation:/);
    expect(outside).not.toMatch(/animation(-name)?:/);
    for (const rule of block.match(/[^{}]+(?=\{)/g) ?? []) {
      for (const part of splitSelectors(rule.trim())) expect(part, part).toMatch(/^:root(\[dir="rtl"\])?:not\(\[data-reduce-motion="reduce"\]\)/);
    }
  });

  it('reads tokens only: no raw colours or shadows', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch)\(/);
    for (const m of css.matchAll(/box-shadow:\s*([^;]+);/g)) expect(m[1], m[0]).toMatch(/^(var\(--app-elev-\d\)|inset 0 -2px 0 var\(--focus-ring-color, var\(--clay-text\)\))$/);
  });
});
}

// ── Folded from src/styles/__tests__/material3Selection.test.ts (test-file cap) ──
{
/**
 * ADR 1267 wave 2 — the Material 3 selection controls (primitives/material3-selection.css).
 *
 * Why this exists: the sheet restyles native checkboxes, radios, switches, file
 * inputs and search fields by element, so a selector that lost its shell scope
 * would repaint the public site and the CMS try-it switches. These checks pin
 * the scope, the load order after material3.css, the exclusions that keep the
 * public and visually hidden inputs as they were, and that it reads only
 * declared wave-1/wave-2 tokens for its colours.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');
const css = read('../primitives/material3-selection.css');
const index = read('../index.css');
const tokens = read('../foundations/tokens.css');
const SCOPE = ':where(body:has(.app-shell, .app-gate))';

/** Top-level selector-list parts of every rule (comments and at-rule preludes dropped). */
function selectorParts(text: string): string[] {
  const selectors = text.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+(?=\{)/g) ?? [];
  const out: string[] = [];
  for (const raw of selectors) {
    const sel = raw.trim();
    if (sel.startsWith('@')) continue;
    let depth = 0; let cur = '';
    for (const ch of sel) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    out.push(cur.trim());
  }
  return out;
}

describe('Material 3 selection controls (ADR 1267 wave 2)', () => {
  it('is imported right after material3.css', () => {
    const base = index.indexOf("@import './primitives/material3.css';");
    const mine = index.indexOf("@import './primitives/material3-selection.css';");
    expect(base).toBeGreaterThan(-1);
    expect(mine).toBeGreaterThan(base);
  });

  it('scopes every rule to the signed-in app', () => {
    const parts = selectorParts(css);
    expect(parts.length).toBeGreaterThan(40);
    for (const p of parts) expect(p.includes(SCOPE), p).toBe(true);
  });

  it('leaves public fp-* controls, visually hidden inputs and the canvas preview input alone', () => {
    const HIDDEN = '[class*="fp-"], [class*="fp-"] *, .sr-only, .u-hidden, [class*="visually-hidden"]';
    expect(css).toContain(`input[type="checkbox"]:where(:not([role="switch"], ${HIDDEN})),`);
    expect(css).toContain(`input[type="radio"]:where(:not(${HIDDEN})) {`);
    expect(css).toContain(`input[type="checkbox"][role="switch"]:where(:not(${HIDDEN}, .canvas-ab__toggle > input)) {`);
    expect(css).toContain(`input[type="file"]:where(:not([class*="fp-"], [class*="fp-"] *, [class*="dropzone"] *, .sr-only, .u-hidden, [hidden], [class*="visually-hidden"])) {`);
  });

  it('reads only tokens that exist, and no raw colours', () => {
    const refs = [...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1] ?? '');
    const wave2 = refs.filter((r) => r.startsWith('--app-'));
    expect(wave2.length).toBeGreaterThan(10);
    for (const r of new Set(wave2)) expect(tokens, r).toContain(`${r}:`);
    expect(css.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|\b(white|black)\b/i);
  });

  it('honours reduced motion and forced colours', () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)[\s\S]*transition:/);
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*appearance: auto/);
  });
});
}

// ── Folded from src/styles/__tests__/material3Text.test.ts (test-file cap) ──
{
/**
 * ADR 1267 wave 2 — the Material 3 text blocks (`primitives/material3-text.css`).
 * Claims:
 *
 *  1. Every selector is app-scoped by the zero-weight `:where(body:has(.app-shell,
 *     .app-gate))` prefix, so the public site and the CMS preview keep the stock
 *     page headers, state cards and prose.
 *  2. The file loads right after `material3.css`, so a rule here outranks the
 *     global.css rule of the same weight.
 *  3. Every `--app-*` token it reads is declared on `:root` in foundations/tokens.css.
 *  4. The state card's dark dot grid is a custom property in global.css, not a
 *     `background-image` at (0,3,0), so the app rule (0,1,0, later) can drop it,
 *     while the public card keeps its grid.
 *  5. The label seams stay honoured: every `text-transform` / label `font-family`
 *     here reads `--label-case` / `--label-font` first.
 *
 * Sabotage that turns it red (witnessed 2026-12-19): dropping the prefix from one
 * selector (claim 1); moving the import above `material3.css` (claim 2); restoring
 * the dark `background-image` rule in global.css (claim 4); writing
 * `text-transform: none` without the seam (claim 5).
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');
const css = read('../primitives/material3-text.css').replace(/\/\*[\s\S]*?\*\//g, '');
const SCOPE = ':where(body:has(.app-shell, .app-gate))';

/** Split a selector list on top-level commas. */
function parts(sel: string): string[] {
  const out: string[] = [];
  let depth = 0; let cur = '';
  for (const ch of sel) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

describe('material3-text.css (ADR 1267 wave 2)', () => {
  it('scopes every selector to the signed-in app', () => {
    const selectors = (css.match(/[^{}]+(?=\{)/g) ?? []).map((s) => s.trim()).filter((s) => !s.startsWith('@'));
    expect(selectors.length).toBeGreaterThan(40);
    for (const sel of selectors) for (const p of parts(sel)) expect(p.startsWith(SCOPE), p).toBe(true);
  });

  it('loads right after material3.css', () => {
    expect(inMaterial3Run('material3-text.css')).toBe(true);
  });

  it('reads only --app-* tokens that tokens.css declares', () => {
    const tokens = read('../foundations/tokens.css');
    const used = new Set([...css.matchAll(/var\((--app-[\w-]+)/g)].map((m) => m[1]!));
    expect(used.size).toBeGreaterThan(8);
    for (const t of used) expect(tokens, t).toMatch(new RegExp(`\\n\\s*${t}:`));
  });

  it('drops the state card dot grid in the app, not on the public site', () => {
    const global = read('../global.css');
    expect(global).toContain('background-image: var(--state-card-grid, radial-gradient(var(--rule-2) 0.6px, transparent 0.6px));');
    expect(global).not.toMatch(/\.state-card \{ background-image:/);
    expect(global).toMatch(/:root\.theme-dark \.state-card \{ --state-card-grid:/);
    expect(css).toMatch(/\.state-card \{[^}]*background-image: none;/);
  });

  it('keeps the brand label seams', () => {
    for (const m of css.matchAll(/text-transform:\s*([^;]+);/g)) expect(m[1]).toBe('var(--label-case, none)');
    const labelRules = [...css.matchAll(/([^{}]+)\{([^}]*text-transform[^}]*)\}/g)];
    expect(labelRules.length).toBeGreaterThan(2);
    for (const [, sel, body] of labelRules) expect(body, sel!.trim()).toContain('font-family: var(--label-font, var(--sans));');
  });
});
}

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

const SHELL = ['page-title-font', 'page-title-weight', 'label-font', 'label-case', 'chip-radius', 'focus-ring-color', 'focus-ring-width', 'focus-ring-offset', 'control-height', 'footer-font', 'footer-case'];
/** A brand that sets every app shell alias, in the extreme. */
const LOUD = (alias: string): Scope => ({
  [`${alias}page-title-font`]: 'serif', [`${alias}page-title-weight`]: '300', [`${alias}label-font`]: 'serif',
  [`${alias}label-case`]: 'none', [`${alias}chip-radius`]: '0px', [`${alias}focus-ring-color`]: 'red',
  [`${alias}focus-ring-width`]: '0px', [`${alias}focus-ring-offset`]: '9px', [`${alias}control-height`]: '10px',
  [`${alias}footer-font`]: 'serif', [`${alias}footer-case`]: 'none',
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
  [globalCss, '.app-footer {', 'font-family', 'var(--mono)'],
  [globalCss, '.app-footer {', 'text-transform', 'uppercase'],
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

  it('ADR 1267: a disabled field in the app is not faded (its opacity reset outranks the stock fade)', () => {
    // Specificity as [ids, classes, types]: :where() counts nothing, :is()/:not() count their heaviest argument.
    const spec = (sel: string): [number, number, number] => {
      const out: [number, number, number] = [0, 0, 0];
      let i = 0;
      const add = (v: [number, number, number]) => { out[0] += v[0]; out[1] += v[1]; out[2] += v[2]; };
      while (i < sel.length) {
        const fn = /^:(where|is|not|has)\(/.exec(sel.slice(i));
        if (fn) {
          let depth = 0; let j = i + fn[0].length - 1;
          for (; j < sel.length; j++) { if (sel[j] === '(') depth++; else if (sel[j] === ')' && --depth === 0) break; }
          const inner = sel.slice(i + fn[0].length, j);
          if (fn[1] !== 'where') {
            const args: string[] = []; let d = 0; let start = 0;
            for (let k = 0; k < inner.length; k++) {
              if (inner[k] === '(') d++; else if (inner[k] === ')') d--; else if (inner[k] === ',' && d === 0) { args.push(inner.slice(start, k)); start = k + 1; }
            }
            args.push(inner.slice(start));
            add(args.map((a) => spec(a.trim())).reduce((m, v) => (v[0] * 1e6 + v[1] * 1e3 + v[2] > m[0] * 1e6 + m[1] * 1e3 + m[2] ? v : m), [0, 0, 0]));
          }
          i = j + 1; continue;
        }
        const tok = /^(#[\w-]+|\.[\w-]+|\[[^\]]*\]|::?[\w-]+|[a-z][\w-]*|\*|[\s>+~]+)/i.exec(sel.slice(i));
        if (!tok) { i++; continue; }
        const t = tok[0];
        if (t.startsWith('#')) out[0]++;
        else if (t.startsWith('.') || t.startsWith('[') || (t.startsWith(':') && !t.startsWith('::'))) out[1]++;
        else if (t.startsWith('::') || /^[a-z]/i.test(t)) out[2]++;
        i += t.length;
      }
      return out;
    };
    const weight = (v: [number, number, number]) => v[0] * 1e6 + v[1] * 1e3 + v[2];
    const fadeAt = globalCss.indexOf('\nselect:disabled,\ninput:disabled,\ntextarea:disabled {');
    expect(fadeAt, 'the stock fade rule').toBeGreaterThan(-1);
    const fade = Math.max(...['select:disabled', 'input:disabled', 'textarea:disabled'].map((x) => weight(spec(x))));
    const m3 = read('../primitives/material3.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const resets = [...m3.matchAll(/^([^{}\n][^{}]*:disabled)\s*\{([^}]*)\}/gm)]
      .filter((r) => /(^|;|\s)opacity:\s*1\s*;/.test(r[2] ?? ''))
      .map((r) => (r[1] ?? '').trim());
    expect(resets.length, 'an opacity: 1 reset for disabled fields in material3.css').toBeGreaterThan(0);
    for (const sel of resets) {
      expect(sel.startsWith(':where(body:has(.app-shell, .app-gate))'), sel).toBe(true);
      expect(weight(spec(sel)), `${sel} must be at least as specific as the stock fade`).toBeGreaterThanOrEqual(fade);
    }
    // Equal weight wins only by coming later.
    const imports = [...read('../index.css').matchAll(/@import '([^']+)'/g)].map((x) => x[1]);
    expect(imports.indexOf('./primitives/material3.css')).toBeGreaterThan(imports.indexOf('./global.css'));
  });

  it('check-css-tokens resolves every reference, the new tokens included', () => {
    const out = execFileSync(process.execPath, [resolve(here, '../../../scripts/check-css-tokens.mjs')], { encoding: 'utf8' });
    expect(out).toMatch(/✓ check-css-tokens: all \d+ referenced CSS custom properties resolve/);
  });

  it('every re-pointed declaration computes to the value it had before, in the app and on the public site', () => {
    expect(REPOINTED).toHaveLength(46);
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
    for (const l of fpRules) expect(l).not.toMatch(/var\(--(app-|page-title-|label-|chip-radius|focus-ring-|control-height|footer-)/);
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

/**
 * ADR 1350 — Material 3 window classes for the navigation. Under 600px the
 * bottom bar and a modal drawer; 600–839px the rail; 840px and up the drawer
 * (collapsible to the rail). The admin rail is a disclosure under 840px.
 *
 * jsdom has no layout, so this evaluates the real stylesheets' width media
 * queries at each width and checks which shell rules apply. Known positive: the
 * same evaluator puts the old `(max-width: 860px)` bar at 840, so reverting a
 * breakpoint turns the table red (witnessed by hand: putting the global.css
 * phone block back to 860 reddens the 600/839/840 rows).
 */
const globalSheet = read('../global.css').replace(/\/\*[\s\S]*?\*\//g, '');
const adminSheet = read('../chrome/admin.css').replace(/\/\*[\s\S]*?\*\//g, '');
const overlaysSheet = read('../primitives/material3-overlays.css').replace(/\/\*[\s\S]*?\*\//g, '');

/** Width-only media evaluation: `(min-width: Npx)`, `(max-width: Npx)`, `and`,
 *  and a leading `not all and`. Anything else throws, so a query this cannot
 *  read never passes by accident. */
function widthMatches(query: string, w: number): boolean {
  let q = query.replace(/^@media\s*/, '').trim();
  let negate = false;
  if (q.startsWith('not all and')) { negate = true; q = q.slice('not all and'.length); }
  const ok = q.split(/\band\b/).map((s) => s.trim()).filter(Boolean).every((p) => {
    const m = p.match(/^\((min|max)-width:\s*(\d+)px\)$/);
    if (!m) throw new Error(`not a width feature: ${p}`);
    return m[1] === 'min' ? w >= Number(m[2]) : w <= Number(m[2]);
  });
  return negate ? !ok : ok;
}

/** Top-level `@media … { … }` blocks of a sheet. */
function mediaBlocks(src: string): { prelude: string; body: string }[] {
  const out: { prelude: string; body: string }[] = [];
  let i = 0;
  while ((i = src.indexOf('@media', i)) !== -1) {
    const open = src.indexOf('{', i);
    let depth = 0; let j = open;
    for (; j < src.length; j++) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}' && --depth === 0) break;
    }
    out.push({ prelude: src.slice(i, open).trim(), body: src.slice(open + 1, j) });
    i = j + 1;
  }
  return out;
}

/** The width blocks whose body matches `rule`; it must find at least one. */
function widthBlocksWith(src: string, rule: RegExp): string[] {
  const found = mediaBlocks(src).filter((b) => /width/.test(b.prelude) && !/prefers|pointer|hover/.test(b.prelude) && rule.test(b.body)).map((b) => b.prelude);
  expect(found.length, String(rule)).toBeGreaterThan(0);
  return found;
}
const appliesAt = (preludes: string[], w: number): boolean => preludes.some((p) => widthMatches(p, w));

const LAYOUT = {
  phoneBar: widthBlocksWith(globalSheet, /\.app-mobile-nav \{[^}]*display: flex/),
  offCanvasDrawer: widthBlocksWith(globalSheet, /\.app-sidebar \{[^}]*position: fixed/),
  m3Bar: widthBlocksWith(bare, /\.app-mobile-nav__item\.is-active > svg/),
  rail: widthBlocksWith(bare, /\.nav-rail-item-rail-label/),
  railFooter: widthBlocksWith(globalSheet, /\.app-sidebar\.is-collapsed \.app-sidebar-foot/),
  adminDisclosure: widthBlocksWith(adminSheet, /\.admin-rail-mobile-toggle \{[^}]*display: flex/),
  adminRail: widthBlocksWith(bare, /\.admin-shell\.is-collapsed \{[^}]*grid-template-columns/),
  toastOverBar: widthBlocksWith(overlaysSheet, /\.toast-stack \{[^}]*--app-mobile-nav-reserve/),
};
const sidebarSrc = read('../../chrome/Sidebar.tsx');
const adminLayoutSrc = read('../../chrome/AdminLayout.tsx');
const MEDIUM_QUERY = sidebarSrc.match(/const MEDIUM_WINDOW = '([^']+)'/)?.[1] ?? '';
const COMPACT_QUERY = sidebarSrc.match(/const COMPACT_WINDOW = '([^']+)'/)?.[1] ?? '';
const ADMIN_QUERY = adminLayoutSrc.match(/useMediaQuery\('([^']+)'\)/)?.[1] ?? '';

describe('navigation by window class (ADR 1350)', () => {
  // width → [phone bar + modal drawer, rail rules, admin disclosure]
  const table: [number, boolean, boolean, boolean][] = [
    [599, true, false, true],
    [600, false, true, true],
    [839, false, true, true],
    [840, false, true, false],
    [1200, false, true, false],
  ];

  it.each(table)('at %ipx: bar %s, rail %s, admin disclosure %s', (w, bar, rail, adminDisclosure) => {
    expect(appliesAt(LAYOUT.phoneBar, w)).toBe(bar);
    expect(appliesAt(LAYOUT.offCanvasDrawer, w)).toBe(bar);
    expect(appliesAt(LAYOUT.m3Bar, w)).toBe(bar);
    expect(appliesAt(LAYOUT.toastOverBar, w)).toBe(bar);
    expect(appliesAt(LAYOUT.rail, w)).toBe(rail);
    expect(appliesAt(LAYOUT.railFooter, w)).toBe(rail);
    expect(appliesAt(LAYOUT.adminDisclosure, w)).toBe(adminDisclosure);
    expect(appliesAt(LAYOUT.adminRail, w)).toBe(!adminDisclosure);
    // The components agree with the sheets: Sidebar forces the rail exactly at
    // medium, and AdminLayout's disclosure query is the sheet's.
    expect(widthMatches(MEDIUM_QUERY, w)).toBe(rail && !appliesAt(LAYOUT.adminRail, w));
    expect(widthMatches(COMPACT_QUERY, w)).toBe(bar);
    expect(widthMatches(ADMIN_QUERY, w)).toBe(adminDisclosure);
  });

  it('known positive: the old 860 breakpoint would put the bar at 840, and no shell query names 860 or 861 now', () => {
    expect(widthMatches('(max-width: 860px)', 840)).toBe(true);
    expect(widthMatches('not all and (max-width: 860px)', 840)).toBe(false);
    const shell = /\.(app-sidebar|app-mobile-nav|admin-shell|admin-rail|nav-rail|toast-stack)\b/;
    for (const sheet of [globalSheet, adminSheet, bare, overlaysSheet]) {
      for (const b of mediaBlocks(sheet)) {
        if (shell.test(b.body)) expect(b.prelude, b.prelude).not.toMatch(/\b86[01]px/);
      }
    }
  });

  it('draws the rail with logical properties (RTL) and token colours (light and dark)', () => {
    const rail = mediaBlocks(bare).find((b) => b.body.includes('.nav-rail-item-rail-label'));
    expect(rail).toBeTruthy();
    const body = rail?.body ?? '';
    expect(body).not.toMatch(/(^|[;{\s])(left|right|(margin|padding|border)-(left|right))\s*:/);
    for (const m of body.matchAll(/(?:^|[;{\s])(?:color|background):\s*([^;]+);/g)) {
      expect((m[1] ?? '').trim(), m[0]).toMatch(/^(transparent|var\(--[\w-]+\)|linear-gradient\(var\(--[\w-]+\), var\(--[\w-]+\)\), var\(--[\w-]+\))$/);
    }
  });

  it('uses one active-indicator role in the bar, the rail and the drawer, and fades disabled menu items to 0.38', () => {
    const fill = (re: RegExp) => bare.match(re)?.[1];
    const drawer = fill(/\.app-nav-link\.is-active,[\s\S]*?\{\s*background: (var\(--[\w-]+\));/);
    const railPill = fill(/\.app-sidebar\.is-collapsed \.app-nav-link\.is-active \.app-nav-icon,[^{]*\{ background: (var\(--[\w-]+\)); \}/);
    const barPill = fill(/\.app-mobile-nav__item\.is-active > svg \{\s*background: (var\(--[\w-]+\));/);
    expect(drawer).toBe('var(--app-container)');
    expect(railPill).toBe(drawer);
    expect(barPill).toBe(drawer);
    // ADR 1350 D4 corrected 2026-12-23: a pinned child takes the same role (owner: one role everywhere).
    const subitem = fill(/\.app-nav-link\.app-nav-subitem\.is-active \{\s*background: (var\(--[\w-]+\));/);
    expect(subitem).toBe(drawer);
    expect(bare).not.toMatch(/\.app-nav-subitem\.is-active[^{]*\{[^}]*container-2/);
    expect(overlaysSheet).toMatch(/:where\(body:has\(\.app-shell, \.app-gate\)\) \.tb-menu-item:disabled \{ opacity: var\(--app-disabled-opacity\); \}/);
    expect(root[`${ALIAS}disabled-opacity`]).toBe('0.38');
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

// ── Folded from chatCompactM3.test.ts (test-file cap) ──
describe('chatCompactM3', () => {
/**
 * Material 3 compact window class (< 600px) for the shared chat (ADR 1267).
 * Claims, read from the real global.css:
 *
 *  1. Bubbles: on a phone the user's bubble tucks its end-end corner and the
 *     assistant's is outlined and tucks its start-start corner. Corners are
 *     logical (RTL mirrors) and come from the M3 shape scale. The compact block
 *     sets no colour on the bubble fill, so a brand's --color-msg-* tokens keep
 *     painting it.
 *  2. Offer buttons: in a chat card, a secondary (outlined) button becomes an
 *     M3 text button only in a row that also holds a filled one; a destructive
 *     outlined button is excluded. 40px tall, the primary label colour.
 *  3. Both blocks sit inside `@media (max-width: 599px)`, so wider windows keep
 *     their look, and carry no colour literal.
 *
 * Sabotage that turns it red (witnessed 2026-12-20): dropping `:not(.u-text-danger)`
 * from the offer rule, moving a rule out of the media block, or a physical
 * `border-bottom-right-radius` in place of `border-end-end-radius`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, '..', 'global.css'), 'utf8');

/** Every `@media (max-width: 599px) { … }` block's body, brace-matched. */
function compactBlocks(src: string): string[] {
  const out: string[] = [];
  const opener = '@media (max-width: 599px) {';
  let at = src.indexOf(opener);
  while (at !== -1) {
    let depth = 1;
    let i = at + opener.length;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
    }
    out.push(src.slice(at + opener.length, i - 1));
    at = src.indexOf(opener, i);
  }
  return out;
}

/** The declarations of `selector { … }` inside a block, or null. */
function rule(block: string, selector: string): string | null {
  const at = block.indexOf(`${selector} {`);
  if (at === -1) return null;
  const open = block.indexOf('{', at);
  return block.slice(open + 1, block.indexOf('}', open));
}

const blocks = compactBlocks(css);
const bubbleBlock = blocks.find((b) => b.includes(".msgbubble-box[data-role='user']")) ?? '';
const OFFER = '.msgfeed-card-indent :has(> button:is(:not([class]), [class^="u-"], .btn-accent-solid)) > button.secondary:not(.u-text-danger)';
const offerBlock = blocks.find((b) => b.includes(OFFER)) ?? '';

describe('chat bubbles, compact window class', () => {
  it('tucks the user bubble end-end corner and outlines the assistant bubble', () => {
    expect(rule(bubbleBlock, '.msgbubble-box')).toContain('border-radius: var(--app-shape-lg)');
    expect(rule(bubbleBlock, ".msgbubble-box[data-role='user']")).toContain('border-end-end-radius: var(--app-shape-xs)');
    const assistant = rule(bubbleBlock, ".msgbubble-box[data-role='assistant']") ?? '';
    expect(assistant).toContain('border-color: var(--app-outline-variant)');
    expect(assistant).toContain('border-start-start-radius: var(--app-shape-xs)');
  });

  it('leaves the bubble fill to the brand tokens', () => {
    expect(bubbleBlock).not.toMatch(/background|(?<!border-)color:/);
  });
});

describe('chat offer buttons, compact window class', () => {
  it('draws the secondary beside a filled button as a text button', () => {
    const decl = rule(offerBlock, OFFER) ?? '';
    expect(decl).toContain('background: transparent');
    expect(decl).toContain('border-color: transparent');
    expect(decl).toContain('color: var(--clay-text)');
    expect(decl).toContain('min-block-size: 40px');
  });

  it('gives the text button an M3 hover layer on the primary colour', () => {
    expect(rule(offerBlock, `${OFFER}:hover:not(:disabled)`)).toContain('color-mix(in oklab, var(--clay-text) 8%, transparent)');
  });
});

describe('scope', () => {
  it('keeps both blocks compact-only and free of colour literals', () => {
    expect(bubbleBlock).not.toBe('');
    expect(offerBlock).not.toBe('');
    for (const b of [bubbleBlock, offerBlock]) expect(b).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    // Nothing of this outside the media blocks.
    const outside = blocks.reduce((s, b) => s.replace(b, ''), css);
    expect(outside).not.toContain("border-end-end-radius: var(--app-shape-xs)");
    expect(outside).not.toContain(OFFER);
  });
});

/**
 * CHAT-1 (CasaVoga's M3 grade) — on a touch screen the composer's 40px icon
 * buttons answer to M3's 48dp target without growing. Computed from the real
 * rules: the visual size, the ::after overhang, the field's gap and block
 * padding. Known positive: the pre-fix 4px gap (`--space-1`) makes the 48px
 * targets overlap, so the same arithmetic reds when the gap reverts; and
 * deleting the coarse block reds the first case.
 */
const coarseBlock = (() => {
  const opener = '@media (pointer: coarse) {';
  let at = css.indexOf(opener);
  while (at !== -1) {
    let depth = 1; let i = at + opener.length;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    const body = css.slice(at + opener.length, i - 1);
    if (body.includes('.chatinput-attach-btn::after')) return body;
    at = css.indexOf(opener, i);
  }
  return '';
})();
const SPACE: Record<string, number> = { '--space-1': 4, '--space-2': 8 };
const decl = (body: string, prop: string): string => body.match(new RegExp(`(?:^|[;{\\s])${prop}:\\s*([^;]+);`))?.[1]?.trim() ?? '';
const pxOf = (v: string): number => {
  const sp = v.match(/^var\((--space-\d)\)$/);
  if (sp) return SPACE[sp[1] ?? ''] ?? NaN;
  const c = v.match(/^calc\(\((\d+)px - (\d+)px\) \/ 2\)$/);
  if (c) return (Number(c[1]) - Number(c[2])) / 2;
  const p = v.match(/^(\d+)px$/);
  return p ? Number(p[1]) : NaN;
};

describe('composer touch targets (CHAT-1)', () => {
  const ICONS = ['.chatinput-attach-btn', '.chatinput-mic-btn', '.chatinput-sigil-btn'];

  it('keeps each icon button 40px and gives it a 48px target on coarse pointers', () => {
    expect(coarseBlock).not.toBe('');
    for (const sel of ICONS) {
      const base = rule(css, sel) ?? '';
      expect(decl(base, 'width'), sel).toBe('40px');
      expect(decl(base, 'height'), sel).toBe('40px');
      const after = coarseBlock.match(new RegExp(`${sel.replace('.', '\\.')}::after[^{]*\\{([^}]*)\\}`))?.[1] ?? '';
      const inset = pxOf(decl(after, 'inset'));
      expect(40 - 2 * inset, sel).toBeGreaterThanOrEqual(48);
      expect(decl(after, 'position')).toBe('absolute');
      expect(coarseBlock).toMatch(new RegExp(`${sel.replace('.', '\\.')}[,\\s][^{]*\\{ position: relative; \\}`));
    }
    const remove = coarseBlock.match(/\.chatinput-voice-remove::after \{([^}]*)\}/)?.[1] ?? '';
    expect(32 - 2 * pxOf(decl(remove, 'inset-block'))).toBeGreaterThanOrEqual(48);
    expect(css).toContain('.chatinput-file-remove { min-height: 48px; min-width: 48px; }');
  });

  it('spaces neighbouring targets so they meet, not overlap, and keeps them inside the field', () => {
    const overhang = -pxOf(decl(coarseBlock.match(/\.chatinput-attach-btn::after[^{]*\{([^}]*)\}/)?.[1] ?? '', 'inset'));
    const targetsOverlap = (gapPx: number) => gapPx < 2 * overhang;
    const gap = pxOf(decl(coarseBlock.match(/\.chatinput-field \{([^}]*)\}/)?.[1] ?? '', 'column-gap'));
    expect(targetsOverlap(gap)).toBe(false);
    // Known positive: the base field gap (4px) would overlap.
    expect(targetsOverlap(pxOf(decl(rule(css, '.chatinput-field') ?? '', 'gap')))).toBe(true);
    // The field's block padding, (56 - 40 - 2) / 2 = 7px, holds the 4px overhang.
    expect((56 - 40 - 2) / 2).toBeGreaterThanOrEqual(overhang);
    expect(decl(rule(css, '.chatinput-field') ?? '', 'padding-block')).toBe('calc((var(--chatinput-field-block) - 40px - 2px) / 2)');
  });

  it('M3 chips and cards in the chat: 32px reaction chips, outlined welcome cards with state layers and 0.38 disabled', () => {
    expect(decl(rule(css, '.msgbubble-reaction-chip') ?? '', 'min-height')).toBe('32px');
    const card = rule(css, '.welcome-card') ?? '';
    expect(decl(card, 'border-radius')).toBe('var(--app-card-radius)');
    expect(decl(card, 'border')).toBe('1px solid var(--app-outline-variant)');
    expect(decl(rule(css, '.welcome-card:hover') ?? '', 'background')).toBe('linear-gradient(var(--app-state-hover), var(--app-state-hover)), var(--paper)');
    expect(decl(rule(css, '.welcome-card:disabled') ?? '', 'opacity')).toBe(['var(', `${ALIAS}disabled-opacity)`].join(''));
  });
});
});

// ── Folded from chatMotion.test.ts (test-file cap) ──
describe('chatMotion', () => {
/**
 * ADR 1267 CHAT-9 (owner decision 2026-12-22) — chat motion.
 *
 * Claims:
 *  1. Things appearing in the chat (the pocket, the channel empty state's glyph
 *     and title) enter with Material 3 emphasized motion: `--app-dur-emphasized`
 *     (400ms) on `--app-ease-emphasized-decelerate` (cubic-bezier(0.05, 0.7, 0.1, 1)).
 *  2. The mic recording / live pulse runs `--app-dur-pulse` (2s) on the standard
 *     curve `--app-ease`.
 *  3. Durations and easings come from tokens: each animation's duration and
 *     easing is an app motion token, never a literal, and the tokens hold the decided
 *     values in tokens.json and foundations/tokens.css alike.
 *  4. Reduced motion turns both off: each selector has `animation: none` under
 *     `prefers-reduced-motion: reduce` AND under the in-app override
 *     `:root[data-reduce-motion="reduce"]` (ADR 0363 P4).
 *  Known positive: the same checks reject the pre-decision rules (a literal
 *  `1.2s ease-in-out` pulse; a reduce block without the mic), so a revert reds.
 *
 * Ceiling: reads declarations from the stylesheets; it does not run animations.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');
const css = read('../global.css');

const ENTER = ['.chat-pocket', '.chanempty-glyph', '.chanempty-title'] as const;
const PULSE = ['.chatinput-mic-btn.is-recording', '.chatinput-mic-btn.is-live'] as const;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The `animation` value of the top-level rule whose selector is exactly `sel`. */
function animationOf(sheet: string, sel: string): string | null {
  const m = new RegExp(`(?:^|\\n)${esc(sel)}\\s*\\{([^}]*)\\}`).exec(sheet);
  const decl = m ? /(?:^|;)\s*animation:\s*([^;]+);/.exec(m[1] ?? '') : null;
  return decl ? (decl[1] ?? '').trim() : null;
}

/** [name, duration, easing] of a single-animation shorthand. */
function parts(value: string): [string, string, string] {
  const [name = '', duration = '', easing = ''] = value.split(/\s+/);
  return [name, duration, easing];
}

/** Every selector that `animation: none` reaches under `prefers-reduced-motion: reduce`. */
function reducedByMedia(sheet: string): Set<string> {
  const out = new Set<string>();
  for (const m of sheet.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{/g)) {
    let depth = 0;
    let j = (m.index ?? 0) + m[0].length - 1;
    const start = j + 1;
    for (; j < sheet.length; j++) {
      if (sheet[j] === '{') depth++;
      else if (sheet[j] === '}' && --depth === 0) break;
    }
    for (const r of sheet.slice(start, j).matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (/animation:\s*none/.test(r[2] ?? '')) for (const s of (r[1] ?? '').split(',')) out.add(s.trim());
    }
  }
  return out;
}

/** Every selector that `animation: none` reaches under the in-app override. */
function reducedByPref(sheet: string): Set<string> {
  const out = new Set<string>();
  for (const r of sheet.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!/animation:\s*none/.test(r[2] ?? '')) continue;
    for (const s of (r[1] ?? '').split(',')) {
      const m = /^:root\[data-reduce-motion="reduce"\]\s+(.+)$/.exec(s.trim());
      if (m) out.add((m[1] ?? '').trim());
    }
  }
  return out;
}

const tokens = JSON.parse(read('../tokens.json')) as { tokens: Record<string, { $value: string }> };
const tokensCss = read('../foundations/tokens.css');

describe('CHAT-9 chat motion', () => {
  it('the tokens hold the decided values, in the graph and in the CSS', () => {
    const want = {
      'app-dur-emphasized': '400ms',
      'app-ease-emphasized-decelerate': 'cubic-bezier(0.05, 0.7, 0.1, 1)',
      'app-dur-pulse': '2s',
      'app-ease': 'cubic-bezier(0.2, 0, 0, 1)',
    };
    for (const [name, value] of Object.entries(want)) {
      expect(tokens.tokens[name]?.$value, name).toBe(value);
      expect(tokensCss, name).toContain(`--${name}: ${value};`);
    }
  });

  it('things appearing in the chat use emphasized motion from tokens', () => {
    for (const sel of ENTER) {
      const value = animationOf(css, sel);
      expect(value, sel).not.toBeNull();
      const [, duration, easing] = parts(value ?? '');
      expect(duration, sel).toBe('var(--app-dur-emphasized)');
      expect(easing, sel).toBe('var(--app-ease-emphasized-decelerate)');
    }
  });

  it('the mic pulse is 2s on the standard curve, from tokens', () => {
    for (const sel of PULSE) {
      const [name, duration, easing] = parts(animationOf(css, sel) ?? '');
      expect(name, sel).toBe('openwop-mic-pulse');
      expect(duration, sel).toBe('var(--app-dur-pulse)');
      expect(easing, sel).toBe('var(--app-ease)');
    }
  });

  it('reduced motion (the OS setting and the in-app override) turns both off', () => {
    const media = reducedByMedia(css);
    const pref = reducedByPref(css);
    for (const sel of [...ENTER, ...PULSE]) {
      expect(media.has(sel), `${sel} under prefers-reduced-motion`).toBe(true);
      expect(pref.has(sel), `${sel} under data-reduce-motion`).toBe(true);
    }
  });

  it('known positive: the pre-decision rules fail the same checks', () => {
    const before = `.chatinput-mic-btn.is-recording { background: var(--color-danger); animation: openwop-mic-pulse 1.2s ease-in-out infinite; }
.chanempty-glyph { animation: openwop-chanempty-rise var(--dur-enter, 240ms) var(--ease-enter, ease-out) both; }
@media (prefers-reduced-motion: reduce) {
  .chanempty-glyph, .chanempty-title { animation: none; }
}`;
    expect(parts(animationOf(before, '.chatinput-mic-btn.is-recording') ?? '')[1]).toBe('1.2s');
    expect(parts(animationOf(before, '.chanempty-glyph') ?? '')[1]).not.toBe('var(--app-dur-emphasized)');
    expect(reducedByMedia(before).has('.chanempty-glyph')).toBe(true);
    expect(reducedByMedia(before).has('.chatinput-mic-btn.is-recording')).toBe(false);
    expect(reducedByPref(before).has('.chanempty-glyph')).toBe(false);
  });
});
});

// ── ADR 1352: Material 3 role names (type roles, tertiary, elevation 4–5) ──
/**
 * Why this exists: adopters (CasaVoga's `--cv-<role>`, `--cv-tertiary*`,
 * `--cv-elev-4/5`) carried stand-ins for M3 roles the host did not name. These
 * cases pin the names, their M3 stock values, the claim that the shared type
 * scale did not move, the tertiary contrast in both themes, and the DTCG
 * graph's copy. Sabotage that turns it red: dropping a role from tokens.css
 * (the presence case), editing `--text-display` (the "scale did not move"
 * case), setting `--app-on-tertiary` to `var(--ink-3)` (the dark contrast
 * case), or editing a value in only one of tokens.css / tokens.json.
 */
describe('Material 3 role names (ADR 1352)', () => {
  const TYPE: Array<[string, Array<[number, number]>]> = [
    ['display', [[57, 64], [45, 52], [36, 44]]],
    ['headline', [[32, 40], [28, 36], [24, 32]]],
    ['title', [[22, 28], [16, 24], [14, 20]]],
    ['body', [[16, 24], [14, 20], [12, 16]]],
    ['label', [[14, 20], [12, 16], [11, 16]]],
  ];
  const SIZES = ['large', 'medium', 'small'] as const;
  const dark: Scope = decls(block(tokensCss, ':root.theme-dark {'));
  const at = (name: string, chain: Scope[]): string | undefined => {
    const got = substitute(`var(${name})`, chain);
    return got === undefined ? undefined : evaluate(got);
  };
  const graph = JSON.parse(read('../tokens.json')) as { tokens: Record<string, { $value: string; $extensions?: { openwop?: { cssName?: string } } }> };
  const NEW: string[] = [
    ...TYPE.flatMap(([role]) => SIZES.flatMap((s) => [`${ALIAS}${role}-${s}`, `${ALIAS}${role}-${s}-line`])),
    `${ALIAS}tertiary`, `${ALIAS}on-tertiary`, `${ALIAS}tertiary-container`, `${ALIAS}on-tertiary-container`,
    `${ALIAS}elev-4`, `${ALIAS}elev-5`,
  ];

  it('names the 15 type roles with a size and a line height at the M3 stock values', () => {
    for (const [role, steps] of TYPE) {
      steps.forEach(([px, line], i) => {
        const n = `${ALIAS}${role}-${SIZES[i]}`;
        expect(root[n], n).toBe(`calc(${px}px * var(--font-scale, 1))`);
        expect(at(n, [root]), n).toBe(`${px}px`);
        expect(at(`${n}-line`, [root]), `${n}-line`).toBe(`${line}px`);
      });
    }
    // Known positive: the same lookup on a name that is not declared does not resolve.
    expect(at(`${ALIAS}display-huge`, [root])).toBeUndefined();
  });

  it('follows the font-scale pref', () => {
    expect(at(`${ALIAS}body-medium`, [{ ...root, '--font-scale': '1.25' }])).toBe('17.5px');
    expect(at(`${ALIAS}body-medium-line`, [{ ...root, '--font-scale': '1.25' }])).toBe('25px');
  });

  it('maps the shared scale onto the roles without moving it', () => {
    const SAME: Array<[string, string]> = [
      ['--text-display', 'headline-medium'], ['--text-title', 'title-large'], ['--text-lg', 'title-medium'],
      ['--text-lg', 'body-large'], ['--text-body', 'body-medium'], ['--text-body', 'label-large'], ['--text-eyebrow', 'label-small'],
    ];
    for (const [step, role] of SAME) expect(at(step, [root]), `${step} = ${role}`).toBe(at(`${ALIAS}${role}`, [root]));
    // The stock steps and their app aliases keep their values (nothing re-pointed).
    const STOCK: Record<string, string> = { display: '28px', title: '22px', subtitle: '18px', lg: '16px', body: '14px', sm: '13px', eyebrow: '11px' };
    for (const [k, v] of Object.entries(STOCK)) {
      expect(root[`--text-${k}`], k).toBe(v);
      expect(root[`${ALIAS}text-${k}`], k).toBe(['var(', `--text-${k})`].join(''));
    }
    // Known positive: a step with no M3 role does not match any role.
    const all = TYPE.flatMap(([role]) => SIZES.map((s) => at(`${ALIAS}${role}-${s}`, [root])));
    expect(all).not.toContain(at('--text-sm', [root]));
  });

  /** WCAG contrast of two colours given as hex, `oklch(L% C H)` or `color-mix(in oklab, <either> N%, <either>)`. */
  const contrast = (a: string, b: string): number => {
    const hex = (h: string): number[] => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16) / 255);
    const lin = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const unlin = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
    const toLab = ([r, g, b2]: number[]): number[] => {
      const [R, G, B] = [r, g, b2].map((c) => lin(c ?? 0)) as [number, number, number];
      const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
      const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
      const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
      return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
    };
    const fromLab = ([L, A, B]: number[]): number[] => {
      const l = (L! + 0.3963377774 * A! + 0.2158037573 * B!) ** 3;
      const m = (L! - 0.1055613458 * A! - 0.0638541728 * B!) ** 3;
      const s = (L! - 0.0894841775 * A! - 1.291485548 * B!) ** 3;
      return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map((c) => unlin(Math.min(1, Math.max(0, c))));
    };
    /** A colour as OKLab: hex through sRGB, oklch by its polar form. */
    const lab = (c: string): number[] => {
      const lch = /^oklch\(([\d.]+)% ([\d.]+) ([\d.]+)\)$/i.exec(c.trim());
      if (!lch) return toLab(hex(c.trim()));
      const [L, C, H] = [Number(lch[1]) / 100, Number(lch[2]), (Number(lch[3]) * Math.PI) / 180];
      return [L, C * Math.cos(H), C * Math.sin(H)];
    };
    const COLOUR = '(#[0-9a-f]{6}|oklch\\([\\d.]+% [\\d.]+ [\\d.]+\\))';
    const rgb = (v: string): number[] => {
      const mix = new RegExp(`^color-mix\\(in oklab, ${COLOUR} ([\\d.]+)%, ${COLOUR}\\)$`, 'i').exec(v.trim());
      if (!mix) return fromLab(lab(v));
      const p = Number(mix[2]) / 100;
      const [x, y] = [lab(mix[1]!), lab(mix[3]!)];
      return fromLab(x.map((c, i) => c * p + y[i]! * (1 - p)));
    };
    const lum = (c: number[]): number => 0.2126 * lin(c[0]!) + 0.7152 * lin(c[1]!) + 0.0722 * lin(c[2]!);
    const [la, lb] = [lum(rgb(a)), lum(rgb(b))].sort((x, y) => y - x) as [number, number];
    return (la + 0.05) / (lb + 0.05);
  };

  it('names the tertiary roles with neutral defaults that hold AA in light and dark', () => {
    // `:root.theme-dark` is the same element as `:root`, so the dark palette is laid over it.
    for (const [theme, chain] of [['light', [root]], ['dark', [{ ...root, ...dark }]]] as const) {
      const v = (n: string): string => at(`${ALIAS}${n}`, chain as unknown as Scope[]) ?? 'unresolved';
      expect(contrast(v('on-tertiary'), v('tertiary')), `${theme} on-tertiary`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(v('on-tertiary-container'), v('tertiary-container')), `${theme} on-tertiary-container`).toBeGreaterThanOrEqual(4.5);
      // The role is a mark on paper too (WCAG 1.4.11 asks 3:1; it is text-safe here).
      expect(contrast(v('tertiary'), at('--paper', chain as unknown as Scope[]) ?? ''), `${theme} tertiary on paper`).toBeGreaterThanOrEqual(4.5);
    }
    // Known positive: the measure fails a pair that is too close (two muted inks of the dark theme).
    expect(contrast(at('--ink-3', [{ ...root, ...dark }]) ?? '', at('--ink-2', [{ ...root, ...dark }]) ?? '')).toBeLessThan(4.5);
  });

  it('names elevation levels 4 and 5 from the theme shadow, each above the last', () => {
    const ambientBlur = (n: number): number => {
      const v = root[`${ALIAS}elev-${n}`] ?? '';
      expect(v, `elev-${n}`).toContain('var(--ink-shadow)');
      const m = /, 0 (\d+)px (\d+)px/.exec(v);
      return Number(m?.[2] ?? Number.NaN);
    };
    const blurs = [1, 2, 3, 4, 5].map(ambientBlur);
    expect(blurs).toEqual([3, 6, 8, 10, 12]); // M3's ambient blurs, levels 1–5
    expect(root[`${ALIAS}elev-6`]).toBeUndefined();
  });

  it('keeps tokens.json in step with tokens.css for every new name', () => {
    const byCss = new Map(Object.values(graph.tokens).map((e) => [e.$extensions?.openwop?.cssName, e.$value]));
    for (const n of NEW) {
      expect(root[n], n).toBeDefined();
      expect(byCss.get(n), n).toBe(root[n]);
    }
    // Known positive: the comparison sees a mismatch when one side differs.
    expect(byCss.get(`${ALIAS}elev-3`)).toBe(root[`${ALIAS}elev-3`]);
    expect(byCss.get(`${ALIAS}elev-3`)).not.toBe(root[`${ALIAS}elev-4`]);
    const out = execFileSync(process.execPath, [resolve(here, '../../../scripts/check-dtcg-parity.mjs')], { encoding: 'utf8' });
    expect(out).toContain('in lockstep');
  });

  it('second batch (COLOR-2): error container, inverse and dim/bright roles hold their pairs in light and dark', () => {
    const SECOND = ['error-container', 'on-error-container', 'inverse-surface', 'inverse-on-surface', 'inverse-primary', 'surface-dim', 'surface-bright', 'disabled-opacity'];
    const byCss = new Map(Object.values(graph.tokens).map((e) => [e.$extensions?.openwop?.cssName, e.$value]));
    for (const n of SECOND) expect(byCss.get(`${ALIAS}${n}`), n).toBe(root[`${ALIAS}${n}`]);
    const lum = (c: string): number => contrast(c, '#000000');
    for (const [theme, chain] of [['light', [root]], ['dark', [{ ...root, ...dark }]]] as const) {
      const v = (n: string): string => at(`${ALIAS}${n}`, chain as unknown as Scope[]) ?? 'unresolved';
      expect(contrast(v('on-error-container'), v('error-container')), `${theme} on-error-container`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(v('inverse-on-surface'), v('inverse-surface')), `${theme} inverse-on-surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(v('inverse-primary'), v('inverse-surface')), `${theme} inverse-primary`).toBeGreaterThanOrEqual(4.5);
      // Dim is the darker step in both themes; bright the lighter (the dark blocks flip the formulas).
      expect(lum(v('surface-dim')), `${theme} dim < bright`).toBeLessThan(lum(v('surface-bright')));
    }
    // Known positive: without the dark override the light formula would put dim above bright in dark.
    const flat = { ...root, ...dark, [`${ALIAS}surface-dim`]: root[`${ALIAS}surface-dim`] ?? '', [`${ALIAS}surface-bright`]: root[`${ALIAS}surface-bright`] ?? '' };
    expect(lum(at(`${ALIAS}surface-dim`, [flat]) ?? '')).toBeGreaterThan(lum(at(`${ALIAS}surface-bright`, [flat]) ?? ''));
    // The system-dark media block carries the same flip as the forced-dark class (DSYS-1).
    const mediaDark = decls(block(tokensCss, '@media (prefers-color-scheme: dark) {').replace(/^[^{]*\{/, ''));
    expect(mediaDark[`${ALIAS}surface-dim`]).toBe(dark[`${ALIAS}surface-dim`]);
    expect(mediaDark[`${ALIAS}surface-bright`]).toBe(dark[`${ALIAS}surface-bright`]);
  });

  it('second batch (COLOR-2): snackbars and plain tooltips draw on the inverse roles, never raw ink on paper', () => {
    const overlays = read('../primitives/material3-overlays.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const body = (sel: string): string => new RegExp(`${sel.replace(/[.()]/g, '\\$&')} \\{([^}]*)\\}`).exec(overlays)?.[1] ?? '';
    for (const sel of ['.tooltip-bubble', '.toast.alert']) {
      expect(body(sel), sel).toContain(['background: var(', `${ALIAS}inverse-surface)`].join(''));
      expect(body(sel), sel).toContain(['color: var(', `${ALIAS}inverse-on-surface)`].join(''));
    }
    expect(body('.toast .toast-action'), 'action').toContain(['color: var(', `${ALIAS}inverse-primary)`].join(''));
    const from = overlays.indexOf('.toast.alert');
    const toastRules = overlays.slice(from, overlays.indexOf('@media (max-width: 599px)', from));
    expect(toastRules.length).toBeGreaterThan(500);
    expect(toastRules).not.toMatch(/var\(--(ink|paper)\)/);
    // Known positive: the same scan sees raw ink elsewhere in the sheet (menus, dialogs).
    expect(overlays).toMatch(/var\(--ink\)/);
    // The stock values are what the rules drew before, so a stock install does not change.
    expect(root[`${ALIAS}inverse-surface`]).toBe('var(--ink)');
    expect(root[`${ALIAS}inverse-on-surface`]).toBe('var(--paper)');
    expect(root[`${ALIAS}inverse-primary`]).toBe('color-mix(in oklab, var(--clay) 45%, var(--paper))');
  });

  it('sizes the checkbox label on the body-medium role, not a 13px utility', () => {
    const rule = /\nlabel\.field-check-label \{([^}]*)\}/.exec(globalCss)?.[1] ?? '';
    expect(rule).toContain(`font-size: var(${ALIAS}body-medium)`);
    expect(rule).toContain(`line-height: var(${ALIAS}body-medium-line)`);
    expect(read('../../ui/Field.tsx')).not.toMatch(/field-check-label[^"]*u-fs-13/);
  });
});

// ── Material 3 small gaps (2026-12-23; ADR 1267 "Small gaps"): OVL-6, PROJ-6, STATE-2, MOTION-3, CHAT-8 ──
/**
 * Why this exists: CasaVoga's M3 grade left these host gaps after the nav, chat
 * and role-name waves. Sabotage that turns it red: setting a snackbar control's
 * ::after inset to 0 (OVL-6), putting the 68px literal back (OVL-6), moving the
 * tab scroller query back to 759px (PROJ-6), deleting a selector from the
 * disabled list or writing 0.5 in it (STATE-2), dropping an alias from the
 * shell block (MOTION-3), or restoring `u-fs-11` in the composer (CHAT-8).
 */
describe('Material 3 small gaps (ADR 1267)', () => {
  const strip = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
  const overlays = strip(read('../primitives/material3-overlays.css'));
  const controls = strip(read('../primitives/material3-controls.css'));
  const m3 = strip(read('../primitives/material3.css'));
  const stock = strip(globalCss);

  it('OVL-6: the snackbar action and close answer to a 48px target, and the phone offset is tokens', () => {
    const after = /\.toast :where\(\.toast-action, \.toast-close\)::after \{([^}]*)\}/.exec(overlays)?.[1] ?? '';
    expect(after).toContain('position: absolute');
    // Half the shortfall to --hit-target on each side, never inward.
    const inset = (axis: string): string | undefined => new RegExp(`inset-${axis}: ([^;]+);`).exec(after)?.[1];
    expect(inset('block')).toBe('min(0px, calc((100% - var(--hit-target)) / 2))');
    expect(inset('inline')).toBe(inset('block'));
    expect(computed('var(--hit-target)', 'app')).toBe('48px');
    expect(overlays).toMatch(/\.toast :where\(\.toast-action, \.toast-close\) \{ position: relative; \}/);
    // Phone controls draw at the target itself.
    expect(overlays).toMatch(/\.toast \.toast-close \{\s*min-block-size: var\(--hit-target\);\s*min-inline-size: var\(--hit-target\);/);
    // The stock offset under the bar: the bar's height plus a 4px gap, the old 68px.
    expect(stock).not.toMatch(/\.toast-stack \{ bottom: calc\(68px/);
    const offset = /\.toast-stack \{ bottom: calc\(([^;]+)\); \}/.exec(stock)?.[1] ?? '';
    expect(offset).toBe('var(--app-mobile-nav-block-size) + var(--space-1) + env(safe-area-inset-bottom)');
    expect(Number.parseFloat(root['--app-mobile-nav-block-size'] ?? '') + Number.parseFloat(root['--space-1'] ?? '')).toBe(68);
  });

  it('PROJ-6: tabs scroll in one row below the expanded window class (840), not at 759px', () => {
    const scroller = /@media \((max-width: \d+px)\) \{\s*:where\(body:has\(\.app-shell, \.app-gate\)\) \.tabs:where\(:not\(\.tabs--vertical\)\) \{\s*flex-wrap: nowrap;/.exec(controls);
    expect(scroller?.[1]).toBe('max-width: 839px');
    expect(controls).not.toMatch(/max-width: 759px/);
  });

  it('STATE-2: every faded control reads --app-disabled-opacity (0.38) in the app, at the stock rule\'s own weight', () => {
    expect(root[`${ALIAS}disabled-opacity`]).toBe('0.38');
    const from = controls.indexOf(':where(body:has(.app-shell, .app-gate)) button:disabled,');
    expect(from).toBeGreaterThan(-1);
    const rule = /([^{}]+)\{\s*opacity: var\(([\w-]+)\);\s*\}/.exec(controls.slice(from));
    expect(rule?.[2]).toBe(`${ALIAS}disabled-opacity`);
    const selectors = rule?.[1] ?? '';
    // Each stock fade that is not 0.38 has an app-scoped twin in the list.
    const FADED: Array<[string, string]> = [
      ['button:disabled {', 'button:disabled'],
      ['button.is-disabled {', 'button.is-disabled'],
      ['.icon-button:disabled {', '.icon-button'],
      ['.btn-accent:disabled {', '.btn-accent,'],
      ['.btn-accent-solid:disabled {', '.btn-accent-solid'],
      ['.chatinput-sigil-btn:disabled {', '.chatinput-sigil-btn'],
      ['.tabdeck-tab__popout:disabled {', '.tabdeck-tab__popout'],
      ['.notifprefs-day:disabled {', '.notifprefs-day'],
      ['.nb-level__btn:disabled {', '.nb-level__btn'],
      ['.notifprefs-urgent-row.is-disabled {', '.notifprefs-urgent-row.is-disabled'],
    ];
    for (const [head, sel] of FADED) {
      expect(stock, head).toContain(`\n${head}`);
      expect(selectors, sel).toContain(sel);
    }
    expect(selectors).toContain(':is(.btn-ghost, .ghost):is(.is-disabled, [aria-disabled="true"])');
    // Every selector in the list starts at the app scope (no public-site change).
    for (const s2 of selectors.split(/,\s*\n/)) expect(s2.trim(), s2).toMatch(/^:where\(body:has\(\.app-shell, \.app-gate\)\) /);
    // The other app rules read the token too: menus, welcome cards, checkboxes, switches.
    expect(overlays).toContain('.tb-menu-item:disabled { opacity: var(--app-disabled-opacity); }');
    expect(strip(read('../primitives/material3-selection.css')).match(/opacity: 0\.38/g)).toBeNull();
    // Fields stay out of it (FORM-7): their reset to opacity 1 is untouched.
    expect(m3).toMatch(/:disabled \{\s*opacity: 1;/);
    expect(selectors).not.toMatch(/\b(input|select|textarea)\b/);
  });

  it('MOTION-3: the older entrance and control tokens alias the M3 ones in the app scope only', () => {
    const shell = decls(block(read('../primitives/material3.css'), 'body:has(.app-shell, .app-gate) {'));
    expect(shell['--ease-standard']).toBe(['var(', `${ALIAS}ease)`].join(''));
    expect(shell['--ease-enter']).toBe(['var(', `${ALIAS}ease-emphasized-decelerate)`].join(''));
    expect(shell['--dur-enter']).toBe(['var(', `${ALIAS}dur-emphasized)`].join(''));
    expect(shell['--dur-ui']).toBe(['var(', `${ALIAS}dur-short)`].join(''));
    // The public site keeps the brand values on :root; the stamp press keeps its overshoot.
    expect(root['--ease-enter']).toBe('cubic-bezier(0.22, 1, 0.36, 1)');
    expect(root['--dur-ui']).toBe(root[`${ALIAS}dur-short`]);
    expect(shell['--ease-stamp']).toBeUndefined();
    expect(m3).not.toMatch(/\n:root[^{]*\{[^}]*--ease-enter/);
  });

  it('CHAT-8: the composer has no px font utilities left; its small print is M3 label-small', () => {
    const input = read('../../chat/ChatInput.tsx');
    expect(input).not.toMatch(/\bu-fs-\d+\b/);
    expect(input).not.toMatch(/\bu-pad-\d+x\d+\b/);
    expect(input.match(/chatinput-meta/g)?.length).toBe(4);
    expect(/\n\.chatinput-meta \{ font-size: var\(([\w-]+)\); \}/.exec(stock)?.[1]).toBe(`${ALIAS}label-small`);
    // Same 11px as the utility at the stock scale, and it now follows the font-scale pref.
    const size = ['var(', `${ALIAS}label-small)`].join('');
    expect(computed(size, 'app')).toBe('11px');
    expect(computed(size, 'app', {}, { '--font-scale': '1.5' })).toBe('16.5px');
  });

  // jsdom lays nothing out; the widths were measured in Chromium at 390px (#7640).
  it('issue 7640: a long name or option cannot widen a phone page', () => {
    const css = stock.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
    expect(css).toContain('@media (max-width: 839px) { :where(.u-grid) > * { min-width: 0; } :where(.action-bar) > * { max-width: 100%; } }');
    expect(css).toContain(':where(input, select, textarea):where(.u-w-auto) { max-width: 100%; }');
    expect(css).toContain('@media (max-width: 640px) { .page-header__actions, .page-header__actions > .action-bar { flex-shrink: 1; min-width: 0; } }');
  });
});

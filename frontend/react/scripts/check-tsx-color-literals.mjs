#!/usr/bin/env node
/**
 * No-raw-color-literal lint for TSX/TS (white-label PRD §6).
 *
 * Colors live in the governed token system (`global.css` custom properties +
 * `brand.css` overrides) so a white-label fork re-themes by editing tokens,
 * never component code. A hex/oklch/rgb literal inside TSX silently escapes
 * that system — it won't follow dark mode, brand overrides, or a fork's
 * palette. This gate fails the build on any new literal.
 *
 * Sanctioned exceptions (the allowlist below):
 *   - `brand/OpenwopLogo.tsx` — the committed brand SVG markup (its clay
 *     accent is intentionally literal; geometry is guarded by
 *     check-brand-resolver.mjs),
 *   - `brand/defaults.ts` — brand DEFAULT values are the token source
 *     (`themeColor` etc.), overridden per fork via VITE_BRAND_*,
 *   - `ui/icons/` — icon components own their stroke conventions.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = join(__dirname, '..', 'src');

const ALLOWLIST = [
  'brand/OpenwopLogo.tsx',
  'brand/defaults.ts',
  // The theme generator + its STOCK constants are the SSoT for generated colors
  // (ADR 0171) — color literals here are data/output, like brand/defaults.ts.
  'brand/theme/',
  // Vendor brand marks (Google "G", GitHub Octocat) carry their trademark fills
  // and are never re-colored (DESIGN.md §8) — sanctioned literal colors.
  'brand/vendor/',
  'ui/icons/',
  // The CAD material library (ADR 0388 P5) — catalog PAINT DATA for the
  // canvas.cad artifact model (the doc schema already accepts user hex
  // colors); these are artifact data like the brand defaults, not UI styling.
  // FE↔BE twin — the backend copy carries the same literals.
  'features/cad/cadMaterials.ts',
  // ADR 0401 — the inpaint mask painter's canvas PIXEL values are the mask
  // WIRE ENCODING (white = repaint, black = keep — the provider contract),
  // not theme colors; they must never follow tokens/dark mode.
  'features/media/EditImageDialog.tsx',
  // The exported PDF's paper and ink (issue 5924): pixels of a file, white paper in every theme.
  'canvas/exportUtils.ts',
];
// ADR 1208 D3a: an adopter's film scene modules (`adopter/features/<id>/film-scenes/`) paint a canvas
// with the film's own palette. Those colours are pinned film pixel data (sourceSha256), and a theme
// change must not recolour a rendered film, so they are artifact data like the CAD materials above.
const FILM_MODULE_RE = /^adopter\/features\/[^/]+\/film-scenes\//;

// Hex colors (#abc / #aabbcc / #aabbccdd) and functional color literals.
// `var(--token)` references and CSS files are out of scope (the css-token
// gate owns those); this scans only .ts/.tsx component code.
//
// Named CSS colors are caught too — but ONLY as a fully-quoted standalone value
// (`'white'`, `"black"`), so prose/identifiers like `'white-label'` or `whitelist`
// don't false-positive. The theme-neutral keywords (`transparent`, `currentColor`,
// `inherit`, `none`, …) are deliberately NOT colors, so they stay allowed.
const NAMED_COLORS = [
  'white', 'black', 'red', 'green', 'blue', 'gray', 'grey', 'silver', 'orange',
  'yellow', 'purple', 'pink', 'cyan', 'magenta', 'gold', 'navy', 'teal', 'lime',
  'maroon', 'olive', 'aqua', 'fuchsia', 'crimson', 'coral', 'salmon', 'indigo',
  'violet', 'turquoise', 'beige', 'ivory', 'khaki',
].join('|');
const COLOR_RE = new RegExp(
  `#[0-9a-fA-F]{3,8}\\b|\\boklch\\(|\\brgba?\\(|\\bhsla?\\(|(['"])(?:${NAMED_COLORS})\\1`,
  'g',
);

const offenders = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    // Component code only (per this gate's scope). `.d.ts` declarations and test
    // files never ship colors to users — a `.test.ts` legitimately carries sample
    // color inputs as fixtures (e.g. brand/applyBrand.test.ts), so skip them.
    if (!/\.(ts|tsx)$/.test(name) || /\.(d|test|spec)\.tsx?$/.test(name)) continue;
    const rel = relative(SRC, p).replaceAll('\\', '/');
    if (ALLOWLIST.some((a) => rel === a || rel.startsWith(a)) || FILM_MODULE_RE.test(rel)) continue;
    const source = readFileSync(p, 'utf8');
    const lines = source.split('\n');
    lines.forEach((line, i) => {
      // Skip comments — prose may legitimately name a color.
      const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
      const hits = code.match(COLOR_RE);
      if (hits) offenders.push(`${rel}:${i + 1} → ${hits.join(', ')}`);
    });
  }
}
walk(SRC);

if (offenders.length > 0) {
  console.error(`check-tsx-color-literals FAIL — ${offenders.length} raw color literal(s) in component code.`);
  console.error('Move the color into a token (global.css :root / brand.css) and reference var(--token):');
  for (const o of offenders) console.error(`  ✗ ${o}`);
  process.exit(1);
}
console.log('check-tsx-color-literals OK — no raw color literals outside the sanctioned brand/icon files.');

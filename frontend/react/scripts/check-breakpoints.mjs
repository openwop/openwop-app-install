#!/usr/bin/env node
/**
 * Breakpoint vocabulary gate (ADR 0510 Phase 3, DSA-024).
 *
 * Responsive thresholds express layout INTENT, not device brands. The governed
 * vocabulary below is the named set (plus each value's max-width complement,
 * `B - 1`); a new media OR CONTAINER query must use one of these, in the
 * `min-/max-width` form or the range form (`width >= 760px`, `width < 760px`).
 * Container queries joined the gate with the Access Hub's `.hub-split`
 * (ADR 0144 addendum): a component inside the shell is laid out by its own
 * width, and the same intent vocabulary names that width. The stragglers that
 * predate the vocabulary are held in a shrink-only EXCEPTIONS ledger — they
 * are Phase 7 migration targets, not license for new ad-hoc widths.
 *
 *   content  480 · 600 · 640   — text/measure and small-panel adaptations
 *   shell    720 · 760 · 860   — app-shell drawer/column collapses (legacy)
 *   rail     900               — side-rail visibility
 *   canvas   1024              — editor chassis minimums
 *   window   600 · 840 · 1200  — Material 3 window size classes (ADR 1350 D6):
 *                                compact < 600 ≤ medium < 840 ≤ expanded < 1200 ≤ large.
 *                                New shell and layout queries use these.
 */
import { readFileSync } from 'node:fs';
import { firstPartyFiles } from './lib/firstPartyFiles.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = join(__dirname, '..', 'src');

const VOCABULARY = [480, 600, 640, 720, 760, 840, 860, 900, 1024, 1200];
const ALLOWED = new Set(VOCABULARY.flatMap((b) => [`${b}px`, `${b - 1}px`]));

/** Pre-vocabulary stragglers (file-scoped, shrink-only — migrate in Phase 7,
 *  never add). Each entry is `[threshold, maxOccurrences]`. */
const EXCEPTIONS = new Map([
  ['620px', 1],
  // Found 2026-10-07 when the scan learned to read EVERY width on a line: the
  // old pattern kept only the last one, so `(min-width: 621px) and (max-width:
  // 860px)` was counted as 860 and this half was never checked.
  ['621px', 1],
  ['700px', 3],
  ['761px', 2],
  ['920px', 1],
  ['1020px', 1],
]);

// ADR 1031 P3: firstPartyFiles skips a fork's top-level src/adopter/ (upstream's ratchet, upstream's code).
const walkCss = (dir) => firstPartyFiles(dir, { src: SRC, file: (_, name) => name.endsWith('.css') });

const counts = new Map();
const sites = [];
for (const file of walkCss(SRC)) {
  const src = readFileSync(file, 'utf8');
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    if (!/@(?:media|container)\b/.test(line)) return;
    const found = [
      ...line.matchAll(/\((?:min|max)-width:\s*([0-9.]+(?:px|rem|em))/g),
      ...line.matchAll(/\(\s*width\s*[<>]=?\s*([0-9.]+(?:px|rem|em))\s*\)/g),
    ];
    for (const m of found) {
      const t = m[1];
      counts.set(t, (counts.get(t) ?? 0) + 1);
      sites.push({ t, at: `${relative(SRC, file)}:${i + 1}` });
    }
  });
}

const problems = [];
for (const [t, n] of counts) {
  if (ALLOWED.has(t)) continue;
  const cap = EXCEPTIONS.get(t);
  if (cap === undefined) {
    problems.push(`${t} (${n}×) is not in the governed vocabulary — use ${VOCABULARY.join('/')}px (or B−1 for max-width). At: ${sites.filter((s) => s.t === t).map((s) => s.at).join(', ')}`);
  } else if (n > cap) {
    problems.push(`${t}: ${n} occurrences exceed the shrink-only exception cap (${cap}) — new uses of a straggler threshold are banned.`);
  }
}

if (problems.length) {
  console.error(`✗ check-breakpoints: ${problems.length} vocabulary violation(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`✓ check-breakpoints: ${counts.size} distinct thresholds, all in the governed vocabulary or the shrink-only exception ledger.`);

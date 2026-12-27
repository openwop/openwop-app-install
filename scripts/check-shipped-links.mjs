#!/usr/bin/env node
/**
 * ADR 1217 D7 (P4, plan WL-13) — nothing an operator is told to read may sit
 * under a path the white-label bundle strips.
 *
 *   node scripts/check-shipped-links.mjs <unpacked bundle dir>
 *
 * For each operator-facing Markdown file the bundle ships (README, RELEASES,
 * ARCHITECTURE, DEPLOY, CHANGELOG, deploy/RESTORE.md, each deploy pack README):
 * every relative Markdown link, and every backticked path that starts with
 * `docs/`, `deploy/` or `scripts/`, must resolve inside the bundle. The Data
 * Health `action` strings are instructions too, so a path they name must ship.
 *
 * A Markdown path marked `(upstream only)` on the same line is a deliberate
 * pointer to the upstream repository and is not checked. A file the operator
 * creates from a shipped `<path>.example` (scripts/deploy.env) resolves.
 *
 * Exit 0 when every path resolves, 1 with the list otherwise, 2 on bad usage.
 * Run by scripts/check-whitelabel-build.sh on the unpacked zip.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';

export const OPERATOR_DOCS = ['README.md', 'RELEASES.md', 'ARCHITECTURE.md', 'DEPLOY.md', 'CHANGELOG.md', 'deploy/RESTORE.md'];
export const ACTION_SOURCES = ['backend/typescript/src/features/data-health/service.ts'];
const UPSTREAM_ONLY = /\(upstream only\b/i;
const PATH_RE = /`((?:docs|deploy|scripts)\/[A-Za-z0-9_.\/-]+)`/g;
const LINK_RE = /\]\(([^)\s]+)\)/g;
const BARE_PATH_RE = /(?<![A-Za-z0-9_\/.-])((?:docs|deploy|scripts)\/[A-Za-z0-9_.\/-]*[A-Za-z0-9_])/g;

/** The Markdown files this check reads in `root`. */
export function operatorDocs(root) {
  const out = OPERATOR_DOCS.filter((f) => existsSync(join(root, f)));
  const deploy = join(root, 'deploy');
  if (existsSync(deploy)) {
    for (const d of readdirSync(deploy).sort()) {
      const readme = join('deploy', d, 'README.md');
      if (statSync(join(deploy, d)).isDirectory() && existsSync(join(root, readme))) out.push(readme);
    }
  }
  return out;
}

const exists = (root, p, stripped = []) => {
  const abs = normalize(join(root, p));
  const rel = relative(root, abs);
  if (rel.startsWith('..')) return false;
  if (stripped.some((prefix) => rel === prefix.replace(/\/$/, '') || rel.startsWith(prefix))) return false;
  // A file the operator creates from a shipped `.example` (scripts/deploy.env).
  return existsSync(abs) || existsSync(`${abs}.example`);
};
// A trailing `:12`, `§3` or `#anchor` is a location inside the file.
const clean = (p) => p.replace(/[#§].*$/, '').replace(/:\d+(-\d+)?$/, '').replace(/[.,;:]+$/, '');

/**
 * Every unresolved path, as `file:line: path`. `stripped` (repo-relative
 * prefixes) treats those paths as absent, so a test can check the repo itself
 * as the bundle would see it, without building the zip.
 */
export function checkShippedLinks(root, { stripped = [] } = {}) {
  const problems = [];
  for (const file of operatorDocs(root)) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    let fenced = false;
    lines.forEach((line, i) => {
      if (/^\s*```/.test(line)) { fenced = !fenced; return; }
      if (UPSTREAM_ONLY.test(line)) return;
      const where = `${file}:${i + 1}`;
      for (const m of line.matchAll(LINK_RE)) {
        const target = m[1];
        if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) continue; // URL, anchor, absolute
        const p = clean(decodeURIComponent(target));
        if (p && !exists(root, join(dirname(file), p), stripped)) problems.push(`${where}: ${target}`);
      }
      if (fenced) return;
      for (const m of line.matchAll(PATH_RE)) {
        const p = clean(m[1]);
        if (/[*<>{}]/.test(p)) continue;
        if (!exists(root, p, stripped)) problems.push(`${where}: \`${m[1]}\``);
      }
    });
  }
  for (const file of ACTION_SOURCES) {
    if (!existsSync(join(root, file))) continue;
    readFileSync(join(root, file), 'utf8').split('\n').forEach((line, i) => {
      if (!/\baction\b/.test(line)) return;
      for (const m of line.matchAll(BARE_PATH_RE)) {
        const p = clean(m[1]);
        if (!exists(root, p, stripped)) problems.push(`${file}:${i + 1}: ${m[1]}`);
      }
    });
  }
  return problems;
}

if (isEntryModule(import.meta.url)) {
  const root = process.argv[2];
  if (!root || !existsSync(root)) { console.error('usage: node scripts/check-shipped-links.mjs <unpacked bundle dir>'); process.exit(2); }
  const problems = checkShippedLinks(root);
  if (problems.length === 0) { console.log(`[shipped-links] ✓ every operator path resolves in the bundle (${operatorDocs(root).length} docs)`); process.exit(0); }
  console.error(`[shipped-links] ✗ ${problems.length} operator path(s) do not resolve in the bundle (ADR 1217 D7):`);
  for (const p of problems) console.error(`  ${p}`);
  console.error('Move the target to a shipped path, link the shipped equivalent, or mark an intentional upstream pointer "(upstream only)".');
  process.exit(1);
}

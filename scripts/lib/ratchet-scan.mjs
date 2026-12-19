// ADR 1216 D4: the three scans that seed the break-it inventory.
//
// The inventory (docs/qualification/ratchets.json) is a committed list,
// reviewed by hand. These scans only SEED it: every file they find must be
// either an inventory row or an `excluded` entry with a reason. The steward
// test `test/steward/adr1216-ratchet-inventory.test.ts` runs them and fails on
// a file that is neither, so a new ratchet test for a Data A+ ADR cannot land
// without someone deciding what it is.
//
// The scans are keyword matches, deliberately broad:
//   keyword   a test file associated with an in-scope ADR (by file name, or an
//             `ADR NNNN` in its first 60 lines) whose text names a ratchet
//             (ratchet, ceiling, allowlist, shrink-only, "only goes down",
//             no-growth, closed set);
//   header    the same association, and its first 60 lines record a sabotage;
//   prose     a test file named on a line that says "sabotage" in an
//             in-scope ADR document (docs/adr/NNNN-*.md).
// In scope: ADRs 1163–1203 and 1215–1227 (ADR 1216 D4). Files searched:
// backend/typescript/test/** (except test/steward/, which the bundle strips,
// so the shipped ledger test could not find its files) and the frontend's
// *.test.ts(x).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { isEntryModule } from './entry-module.mjs';

export const IN_SCOPE = (n) => (n >= 1163 && n <= 1203) || (n >= 1215 && n <= 1227);
export const KEYWORDS = /ratchet|ceiling|allow-?list|shrink-only|only shrinks?|may only shrink|only goes down|no-growth|no growth|cannot grow|must not grow|closed[- ]set|census/i;
const HEADER_LINES = 60;
const TEST_DIRS = ['backend/typescript/test', 'frontend/react/src'];
const SKIP_DIRS = new Set(['node_modules', 'steward', 'fixtures', 'dist', 'lib']);
const TEST_FILE = /\.test\.(m?[jt]sx?)$/;

function walk(dir, out) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(p, out);
    } else if (TEST_FILE.test(e.name)) out.push(p);
  }
}

function adrsOf(file, text) {
  const head = text.split('\n').slice(0, HEADER_LINES).join('\n');
  const fromName = [...basename(file).matchAll(/adr-?(\d{4})/gi)].map((m) => Number(m[1]));
  const fromHead = [...head.matchAll(/ADR[ -]?(\d{4})/g)].map((m) => Number(m[1]));
  return { adrs: [...new Set([...fromName, ...fromHead])].filter(IN_SCOPE), head };
}

/** Returns { keyword, header, prose, all } as sorted repo-relative paths. */
export function scanRatchets(repoRoot) {
  const files = [];
  for (const d of TEST_DIRS) walk(join(repoRoot, d), files);
  const keyword = new Set();
  const header = new Set();
  const byBase = new Map();
  for (const f of files) {
    const rel = relative(repoRoot, f).split('\\').join('/');
    byBase.set(basename(f), [...(byBase.get(basename(f)) ?? []), rel]);
    const text = readFileSync(f, 'utf8');
    const { adrs, head } = adrsOf(f, text);
    if (adrs.length === 0) continue;
    if (KEYWORDS.test(text)) keyword.add(rel);
    if (/sabotage/i.test(head)) header.add(rel);
  }
  const prose = new Set();
  const adrDir = join(repoRoot, 'docs', 'adr');
  for (const name of existsSync(adrDir) ? readdirSync(adrDir) : []) {
    const m = /^(\d{4})-.*\.md$/.exec(name);
    if (!m || !IN_SCOPE(Number(m[1]))) continue;
    for (const line of readFileSync(join(adrDir, name), 'utf8').split('\n')) {
      if (!/sabotage/i.test(line)) continue;
      for (const t of line.matchAll(/([A-Za-z0-9_.-]+\.test\.m?[jt]sx?)/g)) {
        for (const rel of byBase.get(t[1]) ?? []) prose.add(rel);
      }
    }
  }
  const sort = (s) => [...s].sort();
  return {
    keyword: sort(keyword),
    header: sort(header),
    prose: sort(prose),
    all: sort(new Set([...keyword, ...header, ...prose])),
  };
}

if (isEntryModule(import.meta.url)) {
  const r = scanRatchets(process.argv[2] ?? process.cwd());
  process.stdout.write(JSON.stringify({ counts: { keyword: r.keyword.length, header: r.header.length, prose: r.prose.length, all: r.all.length }, ...r }, null, 2) + '\n');
}

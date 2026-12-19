/**
 * Version floors for advisories fixed by a lockfile change that `check-audit.mjs`
 * does not gate.
 *
 * check-audit blocks only high/critical advisories in shipped dependencies. A
 * dev-only fix (cross-spawn) or a medium one (fast-xml-parser) is invisible to it,
 * so a later lockfile rewrite (npm 11's optional-dep prune, a merge resolution,
 * an `npm install` that re-resolves) could put the vulnerable version back with
 * every gate green. This reads the committed lockfiles and fails on that.
 *
 * Add a row when a Dependabot fix lands as a lockfile-only change. Remove a row
 * when the package leaves the tree (the test fails on a missing package, so a
 * row cannot outlive its reason silently).
 *
 * Sabotage: reverting #6696's lockfile hunks (cross-spawn 7.0.6, fast-xml-parser
 * 5.12.0) reds both cases.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(__dirname, '..', '..', '..');

interface Floor {
  advisory: string;
  lockfile: string;
  pkg: string;
  min: string;
}

const FLOORS: Floor[] = [
  // cross-spawn: GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f (high).
  { advisory: 'GHSA-w3gc-668g-rf8f', lockfile: 'frontend/react/package-lock.json', pkg: 'cross-spawn', min: '7.1.1' },
  // fast-xml-parser: GHSA-7cfw-w2rf-f3jc (medium, runtime via @aws-sdk/xml-builder).
  { advisory: 'GHSA-7cfw-w2rf-f3jc', lockfile: 'backend/typescript/package-lock.json', pkg: 'fast-xml-parser', min: '5.12.1' },
];

function cmp(a: string, b: string): number {
  const pa = a.split('-')[0]!.split('.').map(Number);
  const pb = b.split('-')[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

describe('dependency advisory floors', () => {
  for (const f of FLOORS) {
    it(`${f.lockfile}: every ${f.pkg} is >= ${f.min} (${f.advisory})`, () => {
      const lock = JSON.parse(readFileSync(join(REPO, f.lockfile), 'utf8')) as {
        packages: Record<string, { version?: string }>;
      };
      const copies = Object.entries(lock.packages)
        .filter(([path]) => path === `node_modules/${f.pkg}` || path.endsWith(`/node_modules/${f.pkg}`))
        .map(([path, v]) => ({ path, version: v.version ?? '' }));
      expect(copies.length, `${f.pkg} is no longer in ${f.lockfile}; remove its row`).toBeGreaterThan(0);
      const low = copies.filter((c) => cmp(c.version, f.min) < 0);
      expect(low).toEqual([]);
    });
  }
});

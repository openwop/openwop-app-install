/**
 * ADR 1237 — the real host manifest for the kit tests, emitted once per file.
 *
 * `OPENWOP_PROOFLINE_MANIFEST=<file>` reuses a manifest a caller already
 * emitted (the warm path); otherwise this emits one in a child process, with
 * the same scrubbed shell the kit lane uses (emit.ts drops inherited OPENWOP_*).
 * Shared by `test/proofline/kit.test.ts` (adopter-safe cases, shipped) and
 * `test/steward/proofline-kit-upstream.test.ts` (upstream-only, stripped from
 * the white-label zip, ADR 1217 D3/D4).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertManifestShape, type HostManifest, type ManifestCatalog } from '../../src/proofline/manifest.js';

export const BACKEND = join(import.meta.dirname, '..', '..');

export function loadRealManifest(): HostManifest {
  let path = process.env.OPENWOP_PROOFLINE_MANIFEST;
  if (!path) {
    path = join(mkdtempSync(join(tmpdir(), 'proofline-')), 'manifest.json');
    execFileSync(process.execPath, [join(BACKEND, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(BACKEND, 'src', 'proofline', 'emit.ts'), '--out', path], {
      cwd: BACKEND, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, OPENWOP_PACK_DIR: '' }, timeout: 240_000,
    });
  }
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  assertManifestShape(parsed);
  return parsed;
}

/** docs/data-catalog.json — the committed catalog (it ships; an adopter regenerates it). */
export function loadCommittedCatalog(): ManifestCatalog {
  return JSON.parse(readFileSync(join(BACKEND, '..', '..', 'docs', 'data-catalog.json'), 'utf8')) as ManifestCatalog;
}

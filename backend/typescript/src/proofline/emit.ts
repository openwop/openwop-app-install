/**
 * ADR 1237 E3 — emit the host manifest.
 *
 *   node node_modules/tsx/dist/cli.mjs src/proofline/emit.ts [--out <file>]
 *
 * Boots the app the way the whole-app tests do (`createApp`, `memory://`
 * storage, a private empty pack dir), then writes the canonical manifest JSON
 * to `--out` (or stdout) and one timing line to stderr. Exits 1 when the
 * manifest is malformed: a missing or empty section is a failure, never a
 * thinner manifest.
 *
 * The OPENWOP_* settings section is observed, not declared: `process.env` is
 * wrapped in a recording proxy BEFORE the app's modules load, so top-level
 * reads count too. Only names are kept. Inherited OPENWOP_* values are dropped
 * first (see scrubEnv.ts), so the shell cannot vary the manifest.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { assertManifestShape, canonicalJson, MANIFEST_SECTIONS, sectionSize } from './manifest.js';
import { scrubInheritedSettings } from './scrubEnv.js';

// Before the app loads: see scrubEnv.ts.
const droppedSettings = scrubInheritedSettings();

const settingsRead = new Set<string>();
const realEnv = process.env;
process.env = new Proxy(realEnv, {
  get(target, key, recv) { if (typeof key === 'string') settingsRead.add(key); return Reflect.get(target, key, recv); },
  has(target, key) { if (typeof key === 'string') settingsRead.add(key); return Reflect.has(target, key); },
});

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const t0 = performance.now();
  realEnv.OPENWOP_STORAGE_DSN = 'memory://';
  // Like test/setup/isolatePackDir.ts: never read or re-point the shared ~/.openwop-packs.
  // Always a fresh dir: an inherited OPENWOP_PACK_DIR was dropped above.
  realEnv.OPENWOP_PACK_DIR = mkdtempSync(join(tmpdir(), 'proofline-packs-'));
  const { createApp } = await import('../index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'proofline', serviceVersion: '0.0.0', enableConsoleTracer: false });
  // createApp starts the system-site seeds without waiting for them, and they read settings
  // too (the media caps, the default locale). Wait, or the list depends on the machine's load.
  // Each ensure joins the run already in flight; the SEO one waits for the page seeds itself.
  await Promise.allSettled([
    (await import('../host/systemSiteSeo.js')).ensureSystemSiteSeo(),
    (await import('../host/systemBrand.js')).ensureSystemBrand(),
    (await import('../host/systemSiteDocs.js')).ensureSystemSiteDocs(),
    (await import('../host/systemSiteBlog.js')).ensureSystemSiteBlog(),
  ]);
  const t1 = performance.now();
  const { collectHostManifest } = await import('./collect.js');
  const manifest = await collectHostManifest({ app, settingsRead });
  process.env = realEnv;
  assertManifestShape(manifest);
  const json = canonicalJson(manifest);
  const t2 = performance.now();
  const out = arg('--out');
  if (out) writeFileSync(out, json); else process.stdout.write(json);
  const sizes = MANIFEST_SECTIONS.map((s) => `${s}=${sectionSize(manifest, s)}`).join(' ');
  process.stderr.write(`proofline-manifest boot_ms=${Math.round(t1 - t0)} collect_ms=${Math.round(t2 - t1)} bytes=${json.length} inherited_dropped=${droppedSettings.length} ${sizes}\n`);
}

main().then(() => process.exit(0), (err: unknown) => {
  process.stderr.write(`proofline-manifest FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

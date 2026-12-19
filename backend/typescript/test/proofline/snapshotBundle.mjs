#!/usr/bin/env node
/**
 * ADR 1237 E2, candidate A — bundle the backend (and its npm dependencies) into
 * ONE CommonJS file, the only entry `node --build-snapshot` accepts.
 *   node test/proofline/snapshotBundle.mjs <entry.ts> <out.cjs>
 * Native addons stay external: a snapshot cannot hold them. See
 * snapshotAttempt.sh for the whole reproduction and the ADR for what blocked it.
 */
import { build } from 'esbuild';
const r = await build({
  entryPoints: [process.argv[2]], bundle: true, platform: 'node', target: 'node22', format: 'cjs',
  outfile: process.argv[3], logLevel: 'error', metafile: true,
  external: ['better-sqlite3', '@resvg/resvg-js', 'pg-native', '*.node'],
  define: { 'import.meta.url': '__importMetaUrl' },
  banner: { js: "var __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
});
console.log('bundled inputs', Object.keys(r.metafile.inputs).length);

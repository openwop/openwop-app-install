/** Explicit external unsigned overlay; diagnostic only, never production pins. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, readdirSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
export function candidateOverlay() {
  const manifestPath = process.env.OPENWOP_CORE_AI_SCALAR_OVERLAY;
  const expected = process.env.OPENWOP_CORE_AI_SCALAR_OVERLAY_SHA256;
  assert.ok(manifestPath && expected, 'explicit frozen overlay manifest + hash required');
  const raw = readFileSync(manifestPath);
  assert.equal(createHash('sha256').update(raw).digest('hex'), expected);
  const manifest: { packRoot: string; files: Array<{ path: string; bytes: number; sha256: string }> } = JSON.parse(raw.toString('utf8'));
  const root = resolve(manifest.packRoot);
  const found: string[] = [];
  function walk(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name); const stat = lstatSync(full);
      assert.equal(stat.isSymbolicLink(), false, 'overlay symlinks forbidden');
      if (stat.isDirectory()) walk(full);
      else { assert.equal(stat.isFile(), true); found.push(relative(root, full)); }
    }
  }
  walk(root);
  assert.ok(manifest.files.length > 2, 'complete pack closure, not only runtime');
  assert.equal(new Set(manifest.files.map((f) => f.path)).size, manifest.files.length);
  assert.deepEqual(found.sort(), manifest.files.map((f) => f.path).sort());
  for (const f of manifest.files) {
    assert.equal(isAbsolute(f.path), false); assert.equal(f.path.split(/[\\/]/).includes('..'), false);
    const bytes = readFileSync(join(root, f.path));
    assert.equal(bytes.length, f.bytes, f.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), f.sha256, f.path);
  }
  const pack: { name: string; version: string; nodes: Array<{ typeId: string; version: string }> } = JSON.parse(readFileSync(join(root, 'pack.json'), 'utf8'));
  assert.equal(pack.name, 'core.openwop.ai'); assert.equal(pack.version, '1.6.1');
  assert.equal(pack.nodes.find((n) => n.typeId === 'core.ai.chatCompletion')?.version, '1.0.0');
  return { root, files: manifest.files, pack };
}

/**
 * ADR 1237 P2 — undo a test-only registry wipe before the next test file of a
 * WARM vitest worker (test/setup/warmReset.ts calls `__restoreTestWipes`).
 *
 * A warm worker keeps its module graph between files, so a registration made at
 * import time, or behind a module-level `registered` latch, happens once per
 * worker. A test that empties a process-global registry with a `__reset*` helper
 * therefore removed it for every later file in that worker: the module is not
 * evaluated again and the latch still says "done" (`registerSlidesArtifactType`,
 * `registerCampaignAutonomyStamp`, `wireRunAiDefaultStamping`). Cold, each file
 * is a fresh process and never saw it. Which later file broke depended on file
 * order alone, so a fork that added test files reddened unrelated ones.
 *
 * So each `__reset*` helper calls {@link noteTestWipe} BEFORE it clears, with a
 * function that puts back what it is about to clear. The first wipe of each
 * registry in a file is the one kept (it holds the real registrations; a later
 * wipe in the same file holds that file's own probes). Before the next file,
 * warmReset runs them: the registry becomes what it held before the wipe, plus
 * whatever was registered after it, keyed so a re-registration does not double.
 *
 * A registry of an adopter's own gets the same treatment by calling
 * `noteTestWipe` from its `__reset*` helper; no hand list needs editing.
 *
 * Production never calls a `__reset*` helper, so nothing is ever pending there.
 */

const pending = new Map<string, () => void>();

/** Called by a test-only `__reset*` helper before it clears registry `key`. */
export function noteTestWipe(key: string, restore: () => void): void {
  if (!pending.has(key)) pending.set(key, restore);
}

/** warmReset.ts: put back every registry wiped since the last call. Returns the keys restored. */
export function __restoreTestWipes(): string[] {
  const keys = [...pending.keys()];
  const fns = [...pending.values()];
  pending.clear();
  for (const fn of fns) fn();
  return keys;
}

/** The identity of a registered function: its name and source. A feature that
 *  registers an inline closure makes a new object on every boot; the same name
 *  and source is the same registration. */
export function fnKey(fn: unknown): unknown {
  return typeof fn === 'function' ? `${fn.name}\u0000${fn.toString()}` : fn;
}

/** Make `target` = `saved` ∪ `target`, in `saved`'s order then the rest. On a key
 *  both hold, the CURRENT item wins (a re-registration after the wipe is newer). */
export function restoreArrayUnion<T>(target: T[], saved: readonly T[], key: (x: T) => unknown = fnKey): void {
  const current = new Map(target.map((x) => [key(x), x] as const));
  const savedKeys = new Set(saved.map(key));
  const out = saved.map((s) => current.get(key(s)) ?? s);
  for (const x of target) if (!savedKeys.has(key(x))) out.push(x);
  target.splice(0, target.length, ...out);
}

/** The Map form of {@link restoreArrayUnion}: keys `saved` held come back; current values win. */
export function restoreMapUnion<K, V>(target: Map<K, V>, saved: ReadonlyMap<K, V>): void {
  const current = new Map(target);
  target.clear();
  for (const [k, v] of saved) target.set(k, current.has(k) ? (current.get(k) as V) : v);
  for (const [k, v] of current) if (!saved.has(k)) target.set(k, v);
}

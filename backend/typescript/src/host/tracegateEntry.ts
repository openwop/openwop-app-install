/**
 * ADR 1237 P1 / E3 — record that code read one manifest entry, for Tracegate.
 *
 * `globalThis.__tracegateEntry` is defined ONLY when the Tracegate recorder is
 * installed (test/setup/tracegateRecorder.ts); everywhere else this is one
 * property read, like `__tracegateBoot`. `source` is `manifest:<section>` or a
 * repo-relative data file; `key` is the entry id (see `manifestEntries`) or
 * `'*'` for an enumeration, which depends on every entry, present or future.
 * The recorder keeps only test-phase reads: start-up's own reads are what the
 * manifest captures.
 */
type EntryHook = (source: string, key: string) => void;

export function recordEntry(source: string, key: string): void {
  const hook: unknown = Reflect.get(globalThis, '__tracegateEntry');
  if (typeof hook === 'function') (hook as EntryHook)(source, key);
}

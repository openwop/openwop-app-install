/**
 * ADR 1180 P1 — one fixture for the feature-store measurement, shared by the
 * sqlite/memory test and the Postgres-live test so the two adapters are held to
 * the SAME expected groups. Every namespace carries the `adr1180` marker, so the
 * live test can assert its own groups on a database other tests also write to.
 */
import { expect, vi } from 'vitest';
import type { KvNamespaceStats, KvPrefixStats, Storage } from '../../src/storage/storage.js';

export const ADR1180_PREFIXES = [
  'hostext:adr1180:',                 // a one-segment name …
  'hostext:adr1180:ownership:',       // … with a colon-named child (workflow:ownership shape)
  'hostext:adr1180:ownership:deep:',  // … and a grandchild, the longest match
  'hostext:adr1180kanban:',
] as const;

/** `[key, value, updatedAt]`. Values use a 2-byte character so bytes ≠ chars. */
export const ADR1180_ROWS: ReadonlyArray<readonly [string, string, string]> = [
  ['hostext:adr1180:a1', 'xx', '2026-01-03T00:00:00.000Z'],
  ['hostext:adr1180:a2', 'xxxx', '2026-01-02T00:00:00.000Z'],
  ['hostext:adr1180:ownership:t1:w1', 'ééé', '2026-02-01T00:00:00.000Z'],    // 6 bytes
  ['hostext:adr1180:ownership:t2:w2', 'y', '2026-01-15T00:00:00.000Z'],
  ['hostext:adr1180:ownership:deep:z', '0123456789', '2026-03-01T00:00:00.000Z'],
  // Equals the registered prefix minus its colon: no id, so NOT attributed to it.
  ['hostext:adr1180:ownership', 'q', '2026-03-02T00:00:00.000Z'],
  ['hostext:adr1180kanban:b1', 'kk', '2026-01-01T00:00:00.000Z'],
  ['hostext:adr1180ghost:x:1', 'gggg', '2026-01-05T00:00:00.000Z'],      // unregistered
  ['hostext:adr1180ghost:y', 'g', '2026-01-04T00:00:00.000Z'],            // unregistered
  ['adr1180vars:run1:a', 'vvv', '2026-01-06T00:00:00.000Z'],              // other
  ['adr1180vars:run2:b', 'v', '2026-01-07T00:00:00.000Z'],
];

/** Write the fixture through `kvSet`, pinning `Date` so each row's `updated_at`
 *  is the fixture's (only `Date` is faked, so a pg socket still runs). */
export async function seedAdr1180(storage: Storage): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const [k, v, at] of ADR1180_ROWS) {
      vi.setSystemTime(new Date(at));
      await storage.kvSet(k, v);
    }
  } finally {
    vi.useRealTimers();
  }
}

const g = (keyPrefix: string, kind: KvPrefixStats['kind'], rows: number, bytes: number, maxBytes: number, oldestUpdatedAt: string): KvPrefixStats =>
  ({ keyPrefix, kind, rows, bytes, maxBytes, oldestUpdatedAt });

/** The groups the fixture must produce, keyed by prefix. */
export const ADR1180_EXPECTED: Record<string, KvPrefixStats> = {
  // a1 + a2 + the id-less `hostext:adr1180:ownership` row (it has an id, `ownership`, under the parent)
  'hostext:adr1180:': g('hostext:adr1180:', 'registered', 3, 2 + 4 + 1, 4, '2026-01-02T00:00:00.000Z'),
  'hostext:adr1180:ownership:': g('hostext:adr1180:ownership:', 'registered', 2, 6 + 1, 6, '2026-01-15T00:00:00.000Z'),
  'hostext:adr1180:ownership:deep:': g('hostext:adr1180:ownership:deep:', 'registered', 1, 10, 10, '2026-03-01T00:00:00.000Z'),
  'hostext:adr1180kanban:': g('hostext:adr1180kanban:', 'registered', 1, 2, 2, '2026-01-01T00:00:00.000Z'),
  'hostext:adr1180ghost:': g('hostext:adr1180ghost:', 'unregistered', 2, 5, 4, '2026-01-04T00:00:00.000Z'),
  'adr1180vars:': g('adr1180vars:', 'other', 2, 4, 3, '2026-01-06T00:00:00.000Z'),
};

/** Assert every fixture group exactly, and that groups are ordered by bytes. */
export function expectAdr1180Shape(stats: KvNamespaceStats): void {
  const mine = stats.groups.filter((x) => x.keyPrefix.includes('adr1180'));
  expect(Object.fromEntries(mine.map((x) => [x.keyPrefix, x]))).toEqual(ADR1180_EXPECTED);
  for (let i = 1; i < stats.groups.length; i++) expect(stats.groups[i - 1]!.bytes).toBeGreaterThanOrEqual(stats.groups[i]!.bytes);
  // No group key may carry an id: every fixture prefix ends with ':'.
  for (const x of mine) expect(x.keyPrefix.endsWith(':')).toBe(true);
}

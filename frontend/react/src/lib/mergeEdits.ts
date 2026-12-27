/**
 * Put one person's edits on top of a newer record, field by field. Only the fields
 * they changed from `base` (the record they started from) are taken, so a field
 * somebody else changed meanwhile keeps its newer value.
 */

const differ = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? '') !== JSON.stringify(b ?? '');

export interface Merged<T, K> {
  value: T;
  /** Fields changed on both sides, to different values; `value` holds the edit. */
  both: K[];
}

/** `base` null = unknown: every field that differs from `current` counts as changed on both sides. */
export function mergeEdits<T extends object, K extends keyof T>(mine: T, base: T | null, current: T, keys: readonly K[]): Merged<T, K> {
  const value = { ...current };
  const both: K[] = [];
  for (const k of keys) {
    if (!differ(mine[k], (base ?? current)[k])) continue;
    if (differ(mine[k], current[k]) && (base === null || differ(current[k], base[k]))) both.push(k);
    value[k] = mine[k];
  }
  return { value, both };
}

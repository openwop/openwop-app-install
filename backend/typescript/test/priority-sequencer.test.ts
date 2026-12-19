// ADR 1252 D2 — the gate starts the test files this change touched first. Order only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { priorityFirst, readPriority } from './setup/prioritySequencer.js';

const dir = mkdtempSync(join(tmpdir(), 'priority-sequencer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('priority sequencer (ADR 1252 D2)', () => {
  it('moves the listed files to the front and keeps both groups in their own order', () => {
    const items = ['/r/a.test.ts', '/r/b.test.ts', '/r/c.test.ts', '/r/d.test.ts'];
    const out = priorityFirst(items, (x) => x, new Set(['/r/d.test.ts', '/r/b.test.ts']));
    expect(out).toEqual(['/r/b.test.ts', '/r/d.test.ts', '/r/a.test.ts', '/r/c.test.ts']);
  });

  it('changes nothing with an empty list, and never drops or adds a file', () => {
    const items = ['/r/a.test.ts', '/r/b.test.ts'];
    expect(priorityFirst(items, (x) => x, new Set())).toEqual(items);
    const out = priorityFirst(items, (x) => x, new Set(['/r/zzz.test.ts']));
    expect(out).toEqual(items);
  });

  it("reads Tracegate's priority.txt, and is empty without a run dir or a list", () => {
    const real = join(dir, 'x.test.ts');
    writeFileSync(real, '');
    writeFileSync(join(dir, 'priority.txt'), `${real}\n\n`);
    const got = readPriority(dir);
    expect(got.size).toBe(1);
    expect(priorityFirst([join(dir, 'other.test.ts'), real], (x) => x, got)).toEqual([real, join(dir, 'other.test.ts')]);
    expect(readPriority(undefined).size).toBe(0);
    expect(readPriority(join(dir, 'no-such-run')).size).toBe(0);
  });

  it('is byte-identical in the frontend workspace', () => {
    const be = readFileSync(join(import.meta.dirname, 'setup/prioritySequencer.ts'), 'utf8');
    const fe = readFileSync(join(import.meta.dirname, '../../../frontend/react/src/test/prioritySequencer.ts'), 'utf8');
    expect(fe).toBe(be);
  });
});

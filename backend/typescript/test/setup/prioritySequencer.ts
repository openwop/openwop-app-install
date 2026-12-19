// ADR 1252 D2 — start the test files this change touched first.
//
// Tracegate's selection writes `priority.txt` into the gate's run dir: the selected files
// whose OWN footprint this change touched (a function they ran, a module they loaded, a
// file they read, the test itself). Those are the likeliest to fail. MEASURED 2026-12-18:
// 10 of a 35-PR batch's 13 real failures showed in the first ~10 minutes of a ~75-minute
// backend lane, and the gate still ran the rest before saying so. Starting them first puts
// a red in the log early, where whoever is watching can act on it.
//
// Order only. Which files run and what counts as green are unchanged, and with no run dir
// or no list the order is vitest's own. This file is byte-identical in both workspaces
// (backend/typescript/test/setup/, frontend/react/src/test/); a backend test pins that.
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const real = (p: string): string => {
  try { return realpathSync(p); } catch { return p; }
};

/** The run-first files a Tracegate run dir names, as real paths; empty when there are none. */
export function readPriority(runDir: string | undefined): Set<string> {
  if (!runDir) return new Set();
  let text: string;
  try { text = readFileSync(join(runDir, 'priority.txt'), 'utf8'); } catch { return new Set(); }
  return new Set(text.split('\n').map((l) => l.trim()).filter(Boolean).map(real));
}

/** `items` with the ones in `first` moved to the front; each group keeps its order. */
export function priorityFirst<T>(items: readonly T[], idOf: (item: T) => string, first: ReadonlySet<string>): T[] {
  if (first.size === 0) return [...items];
  const front: T[] = [];
  const rest: T[] = [];
  for (const item of items) (first.has(real(idOf(item))) ? front : rest).push(item);
  return [...front, ...rest];
}

export class PrioritySequencer extends BaseSequencer {
  private readonly first = readPriority(process.env.OPENWOP_TRACEGATE_RECORD);

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return priorityFirst(await super.sort(files), (f) => f.moduleId, this.first);
  }
}

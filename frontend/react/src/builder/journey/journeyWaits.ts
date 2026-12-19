/**
 * ADR 1254 §3.4 — the longest total wait along any path of a journey, for the
 * duration footer. Static: it reads the wait nodes' configured lengths, never a
 * run. A `duration` wait (the journey `wait` node or `core.flow.wait`) adds its
 * `seconds`; an `until` wait cannot be summed, so the path is flagged instead.
 * Pure; the graph is a DAG (the serializer rejects cycles), and a cycle here
 * returns null rather than looping.
 */
import { baseTypeId } from './isJourneyDefinition.js';

export const WAIT_TYPE_IDS: ReadonlySet<string> = new Set([
  'feature.campaign-journeys.nodes.wait',
  'core.flow.wait',
]);

interface WaitNode { id: string; kind: string; config: Record<string, unknown>; inputs?: Record<string, unknown> | undefined }

/** One node's own wait: `{ seconds, until }`, or null for a node that does not wait. */
export function nodeWait(n: WaitNode): { seconds: number; until: boolean } | null {
  if (!WAIT_TYPE_IDS.has(baseTypeId(n.kind))) return null;
  const mode = n.config.mode ?? (n.inputs?.until !== undefined ? 'until' : 'duration');
  if (mode === 'until') return { seconds: 0, until: true };
  if (mode !== 'duration') return null; // a webhook wait has no length
  const s = n.config.seconds;
  return typeof s === 'number' && Number.isFinite(s) && s > 0 ? { seconds: s, until: false } : null;
}

/** The path with the most waiting: total seconds, and whether it also waits for a fixed date.
 *  Null when the journey has no wait at all (or the graph is not a DAG). */
export function longestWait(
  nodes: ReadonlyArray<WaitNode>,
  edges: ReadonlyArray<{ source: string; target: string }>,
): { seconds: number; until: boolean } | null {
  const own = new Map(nodes.map((n) => [n.id, nodeWait(n)] as const));
  if (![...own.values()].some((w) => w !== null)) return null;
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (!own.has(e.source) || !own.has(e.target)) continue;
    out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  }
  const best = new Map<string, { seconds: number; until: boolean }>();
  const visiting = new Set<string>();
  let cyclic = false;
  const visit = (id: string): { seconds: number; until: boolean } => {
    const done = best.get(id);
    if (done) return done;
    if (visiting.has(id)) { cyclic = true; return { seconds: 0, until: false }; }
    visiting.add(id);
    let tail = { seconds: 0, until: false };
    for (const next of out.get(id) ?? []) {
      const r = visit(next);
      if (r.seconds > tail.seconds || (r.seconds === tail.seconds && r.until && !tail.until)) tail = r;
    }
    visiting.delete(id);
    const w = own.get(id) ?? null;
    const total = { seconds: tail.seconds + (w?.seconds ?? 0), until: tail.until || Boolean(w?.until) };
    best.set(id, total);
    return total;
  };
  let top = { seconds: 0, until: false };
  for (const n of nodes) {
    const r = visit(n.id);
    if (r.seconds > top.seconds || (r.seconds === top.seconds && r.until && !top.until)) top = r;
  }
  if (cyclic) return null;
  return top.seconds > 0 || top.until ? top : null;
}

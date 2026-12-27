/** ADR 1368 D4/D5 — the marks on an open page while it is edited, and one run's undo.
 *  The server recomputes the marks at every save; these keep the screen true until then. */
import type { AgentRunChange, Section } from './cmsClient.js';

/** Take the mark off every field whose value differs from `before`. */
export function withoutStaleMarks(before: Section, after: Section): Section {
  if (!before.agentEdits) return after;
  const at = (s: Section, path: string): unknown => {
    const m = /^@([^/]+)\/(.+)$/s.exec(path);
    return m ? s.localizations?.[m[1] ?? '']?.[m[2] ?? ''] : s.data[path];
  };
  const left = before.agentEdits
    .map((e) => ({ ...e, paths: e.paths.filter((p) => JSON.stringify(at(before, p)) === JSON.stringify(at(after, p))) }))
    .filter((e) => e.paths.length > 0);
  const { agentEdits: _old, ...rest } = after;
  return left.length > 0 ? { ...rest, agentEdits: left } : rest;
}

function putBack(layer: Record<string, unknown>, c: AgentRunChange): Record<string, unknown> {
  const { [c.field]: _gone, ...rest } = layer;
  return c.before === undefined ? rest : { ...rest, [c.field]: c.before };
}

/** The page's sections with the picked fields as they were before the run. */
export function applyAgentUndo(sections: readonly Section[], changes: readonly AgentRunChange[]): Section[] {
  return sections.map((s) => {
    const next = changes.filter((c) => c.sectionId === s.sectionId).reduce<Section>((cur, c) => {
      if (!c.locale) return { ...cur, data: putBack(cur.data, c) };
      const { [c.locale]: overlay = {}, ...others } = cur.localizations ?? {};
      const back = putBack(overlay, c);
      const localizations = Object.keys(back).length > 0 ? { ...others, [c.locale]: back } : others;
      const { localizations: _old, ...rest } = cur;
      return Object.keys(localizations).length > 0 ? { ...rest, localizations } : rest;
    }, s);
    return next === s ? s : withoutStaleMarks(s, next);
  });
}

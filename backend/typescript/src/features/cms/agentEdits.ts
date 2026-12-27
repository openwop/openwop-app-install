/**
 * ADR 1368 D4/D5 — which fields of a page an agent or a workflow last wrote, and what
 * undoing one run's work would change.
 *
 * The marks are SERVER-OWNED, like `sourceDigest`: a client's value is ignored and they
 * are recomputed from the stored page on every write. When anyone else changes a field,
 * its mark goes. They describe who wrote the words; they grant and refuse nothing, and
 * no public read carries them.
 *
 * A path names one top-level field: `heading` in the base text, `@fr/heading` in the
 * French text.
 */
export interface AgentEdit {
  at: string;
  /** `accepted`: an assistant suggested it and a person took it (ADR 1368 D3). */
  source: 'run' | 'accepted';
  runId?: string;
  agentId?: string;
  acceptedBy?: string;
  paths: string[];
}
/** Who is writing: a run, or a person taking a suggestion. */
export type AgentWriter = Pick<AgentEdit, 'runId' | 'agentId' | 'acceptedBy'> & { source?: AgentEdit['source'] };

/** The part of a section these functions read. */
export interface EditableSection {
  sectionId: string;
  data: Record<string, unknown>;
  localizations?: Record<string, Record<string, unknown>>;
  agentEdits?: AgentEdit[];
}

/** The same sections with `sentinel` where a mark names an erased person as the one who
 *  accepted it, or null when no mark does. */
export function eraseAcceptedBy<S extends { agentEdits?: AgentEdit[] }>(sections: readonly S[], hit: (v: unknown) => boolean, sentinel: string): S[] | null {
  if (!acceptedAnyOf(sections, hit)) return null;
  return sections.map((s) => (s.agentEdits ? { ...s, agentEdits: s.agentEdits.map((e) => (hit(e.acceptedBy) ? { ...e, acceptedBy: sentinel } : e)) } : s));
}
export const acceptedAnyOf = (sections: ReadonlyArray<{ agentEdits?: AgentEdit[] }>, hit: (v: unknown) => boolean): boolean =>
  sections.some((s) => s.agentEdits?.some((e) => hit(e.acceptedBy)));

const MAX_EDITS = 10;

/** Stored marks with a valid shape. An invalid one is dropped, never fatal. */
export function cleanAgentEdits(raw: unknown): AgentEdit[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.flatMap((r: unknown): AgentEdit[] => {
    if (!r || typeof r !== 'object') return [];
    const e = r as Record<string, unknown>;
    const paths = Array.isArray(e.paths) ? e.paths.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
    if (typeof e.at !== 'string' || paths.length === 0) return [];
    return [{
      at: e.at, source: e.source === 'accepted' ? 'accepted' : 'run',
      ...(typeof e.runId === 'string' ? { runId: e.runId } : {}),
      ...(typeof e.agentId === 'string' ? { agentId: e.agentId } : {}),
      ...(typeof e.acceptedBy === 'string' ? { acceptedBy: e.acceptedBy } : {}),
      paths,
    }];
  });
  return out.length > 0 ? out.slice(-MAX_EDITS) : undefined;
}

function fieldsOf(s: EditableSection | undefined): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!s) return out;
  for (const [k, v] of Object.entries(s.data)) out.set(k, v);
  for (const [locale, overlay] of Object.entries(s.localizations ?? {})) {
    for (const [k, v] of Object.entries(overlay)) out.set(`@${locale}/${k}`, v);
  }
  return out;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The fields of a section whose value differs from the stored one. */
export function changedPaths(prev: EditableSection | undefined, next: EditableSection): string[] {
  const before = fieldsOf(prev);
  const after = fieldsOf(next);
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => !same(before.get(p), after.get(p)));
}

/** The next sections with their marks: carried from the stored page, minus every field
 *  this write changed, plus one mark for `writer` when a run made the change. */
export function stampAgentEdits<S extends EditableSection>(prev: readonly EditableSection[] | undefined, next: readonly S[], writer?: AgentWriter, at = new Date().toISOString()): S[] {
  const stored = new Map((prev ?? []).map((s) => [s.sectionId, s] as const));
  return next.map((s) => {
    const old = stored.get(s.sectionId);
    const changed = changedPaths(old, s);
    const kept = (old?.agentEdits ?? [])
      .map((e) => ({ ...e, paths: e.paths.filter((p) => !changed.includes(p)) }))
      .filter((e) => e.paths.length > 0);
    const out: S = { ...s };
    delete out.agentEdits;
    if (writer && changed.length > 0) {
      // One mark per run: a run that writes twice says so once, with every field.
      const mine = writer.runId ? kept.find((e) => e.runId === writer.runId) : undefined;
      const rest = kept.filter((e) => e !== mine);
      const edit: AgentEdit = {
        at, source: writer.source ?? 'run',
        ...(writer.runId ? { runId: writer.runId } : {}),
        ...(writer.agentId ? { agentId: writer.agentId } : {}),
        ...(writer.acceptedBy ? { acceptedBy: writer.acceptedBy } : {}),
        paths: [...(mine?.paths ?? []), ...changed],
      };
      out.agentEdits = [...rest, edit].slice(-MAX_EDITS);
    } else if (kept.length > 0) {
      out.agentEdits = kept;
    }
    return out;
  });
}

/** One field a run wrote and that differs from what stood there before it. */
export interface AgentRunChange {
  sectionId: string;
  /** Set for a translation; absent for the base text. */
  locale?: string;
  field: string;
  /** What to put back. Absent when the field did not exist before the run. */
  before?: unknown;
  /** Somebody changed the field after the run, so undoing it would lose their work. */
  editedSince: boolean;
}

/** What undoing `runId` would change, from the page kept before its first write. */
export function agentRunChanges(runId: string, before: readonly EditableSection[], writes: readonly { sectionId: string; path: string }[], current: readonly EditableSection[]): AgentRunChange[] {
  const old = new Map(before.map((s) => [s.sectionId, s] as const));
  const now = new Map(current.map((s) => [s.sectionId, s] as const));
  return writes.flatMap(({ sectionId, path }) => {
    const section = now.get(sectionId);
    if (!section || !old.has(sectionId)) return [];
    const was = fieldsOf(old.get(sectionId));
    if (same(was.get(path), fieldsOf(section).get(path))) return [];
    const overlay = /^@([^/]+)\/(.+)$/s.exec(path);
    return [{
      sectionId,
      ...(overlay?.[1] ? { locale: overlay[1] } : {}),
      field: overlay?.[2] ?? path,
      ...(was.has(path) ? { before: was.get(path) } : {}),
      editedSince: !(section.agentEdits ?? []).some((e) => e.runId === runId && e.paths.includes(path)),
    }];
  });
}

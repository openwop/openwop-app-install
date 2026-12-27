/**
 * ADR 1284 — the display name of what a conversation is ABOUT, for the compact
 * chat header's second line ("Voga / Bellhaven Cottage").
 *
 * A conversation carries its subject as a reference (`ownerSubject`, ADR 0054
 * D6) and its client as a display snapshot (`client.name`, ADR 0944 D2). The
 * name of a `project` subject comes from the projects THIS reader can read
 * (`getProject`), the same rule as the inbox SubjectChip (ADR 1109 D4): a
 * project the reader cannot open shows no name, never its raw id. Any other
 * subject kind has no reader-scoped name lookup today, so it falls back to the
 * client snapshot, and otherwise to nothing.
 *
 * One read per project per page load: the names are cached by id for the life
 * of the module, so ten open tabs on one project make one request. Only read
 * when `enabled` (the compact header is showing), so the wide layout costs no
 * request.
 */
import { useEffect, useState } from 'react';
import { getProject } from '../../features/projects/projectsClient.js';

type Subject = { kind: string; id: string };

/** Project id → its name, or null when this reader could not read it. */
const projectNames = new Map<string, Promise<string | null>>();

async function readProjectName(id: string): Promise<string | null> {
  try {
    const p = await getProject(id);
    return typeof p.name === 'string' && p.name.trim() ? p.name : null;
  } catch {
    // No name rather than a wrong one: the header then shows the agent alone.
    // A failed read is not cached, so the next mount asks again.
    projectNames.delete(id);
    return null;
  }
}

export function projectNameOf(id: string): Promise<string | null> {
  let name = projectNames.get(id);
  if (!name) {
    name = readProjectName(id);
    projectNames.set(id, name);
  }
  return name;
}

/** Test seam — forget the cached names. */
export function resetConversationSubjectNames(): void {
  projectNames.clear();
}

export function useConversationSubjectName(
  ownerSubject: Subject | undefined,
  client: { name: string } | undefined,
  enabled: boolean,
): string | undefined {
  const projectId = ownerSubject?.kind === 'project' ? ownerSubject.id : undefined;
  const [name, setName] = useState<{ id: string; value: string | null } | null>(null);
  useEffect(() => {
    if (!enabled || !projectId) return undefined;
    let live = true;
    void projectNameOf(projectId).then((value) => { if (live) setName({ id: projectId, value }); });
    return () => { live = false; };
  }, [enabled, projectId]);
  const projectName = projectId && name?.id === projectId ? name.value : null;
  return projectName ?? (client?.name.trim() ? client.name : undefined);
}

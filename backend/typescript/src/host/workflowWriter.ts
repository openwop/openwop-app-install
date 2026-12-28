/**
 * Who last changed a workflow definition, and how that is recorded on it. The
 * other half, what a run does with it, is `host/runLimits.ts` (ADR 0787, note of
 * 2026-12-26). Kept apart so the registry imports nothing of the run side.
 */

import type { WorkflowDefinition } from '../executor/types.js';
import { isDelegatedSubject } from './delegatedSubject.js';
import { lifecycleOf, withLifecycle } from './workflowLifecycle.js';

/**
 * Who is writing a definition:
 *  - `{ by }` — a caller, by subject (a person, a key, an agent's acting user);
 *  - `'host'` — the host itself (a seed, a feature's own background workflow);
 *  - `'unchanged'` — the content was read from the store and only its lifecycle or
 *    ownership changes, so whoever wrote it still did.
 */
export type WorkflowWriter = { readonly by: string } | 'host' | 'unchanged';

/** The writer for an agent tool or workflow surface: its actor, else whoever caused it. */
export function writerOfScope(scope: { actingUserId?: string | undefined; orgScopeSubject?: string | undefined }): WorkflowWriter {
  const by = scope.actingUserId ?? scope.orgScopeSubject;
  return by ? { by } : 'host';
}

/** The key that last wrote `def`, or `undefined`. */
export function definitionWriterKey(def: WorkflowDefinition): string | undefined {
  return lifecycleOf(def).writtenByKey;
}

/**
 * `def` with its writer recorded. `head` is the stored definition it replaces and
 * `sameContent` says whether the two hold the same content: a person's save that
 * changes nothing (an autosave echo, a Run that re-registers) is not a change, so
 * the key that wrote the content still counts as its writer.
 */
export function stampWriter(def: WorkflowDefinition, writer: WorkflowWriter, head: WorkflowDefinition | null, sameContent: boolean): WorkflowDefinition {
  if (writer === 'unchanged') return def;
  const key = writer !== 'host' && isDelegatedSubject(writer.by) ? writer.by
    : head && sameContent ? definitionWriterKey(head) : undefined;
  // Nothing to record and nothing to discard: the same object, so its hash cannot move.
  return key === definitionWriterKey(def) ? def : withLifecycle(def, { writtenByKey: key });
}

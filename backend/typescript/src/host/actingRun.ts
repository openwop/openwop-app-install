/**
 * ADR 1256 D2 — whose run is this? A sub-workflow or canvas child carries its parent's
 * person as `orgScopeSubject` and has no actor of its own (ADR 0832 D3). This answers
 * with the person of the nearest run in its own parent chain that acts for one.
 *
 * A run a person started by hand from a board card acts for them too: the host stamped them
 * as its cause and recorded that they started it (`orgScopeSubjectStartedRun`).
 *
 * It returns THAT run's stamps, never a new grant: the same person, in the same tenant,
 * up an unbroken line. Nothing is copied onto the child.
 */
import { runFileReader } from './accessControlService.js';
import { hostExtStorage } from './hostExtPersistence.js';

export interface ActingRunScope {
  tenantId: string;
  runId?: string | undefined;
  actingUserId?: string | undefined;
  orgScopeSubject?: string | undefined;
  personalTenant?: string | undefined;
}

/** A person, and the personal workspace their run was stamped as owning (if any). */
export interface ActingPerson { subject: string; personalTenant?: string }

/** {@link actingPersonBehind} asked once per surface bundle, and only when a step needs it. */
export function actingPersonOnce(scope: ActingRunScope): () => Promise<ActingPerson | null> {
  let answer: Promise<ActingPerson | null> | undefined;
  return () => (answer ??= actingPersonBehind(scope).catch((err: unknown) => { answer = undefined; throw err; }));
}

/** A run tree is bounded where it is made (the sub-workflow and canvas-invoke caps). */
const MAX_HOPS = 32;

/** The host-written start blocks whose run acts for the person who started it. An approved
 *  proposal (`approval`) is not one: it keeps the rule of a run that acts for nobody. */
const STARTED_BY_HAND = ['kanbanWorkItem'] as const;

/** The block of a run `person` started by hand, or `undefined`. The flag is a reserved key,
 *  so a caller's own metadata never answers here. */
function startedByHand(metadata: Record<string, unknown> | undefined, person: string): { startedByOwner?: unknown } | undefined {
  if (metadata?.orgScopeSubjectStartedRun !== true || metadata.orgScopeSubject !== person) return undefined;
  for (const key of STARTED_BY_HAND) {
    const block = metadata[key];
    if (block && typeof block === 'object') return block as { startedByOwner?: unknown };
  }
  return undefined;
}

/**
 * The person this run acts for, or `null` when no run in its chain acts for anyone (a
 * webhook, a trigger, a schedule nobody is on, an approval: the caller keeps its own rule for those).
 *
 * Fail-closed: a run that names a person whose chain cannot be followed (a missing row,
 * another tenant, a different person, a fork) answers as that person with no stamp.
 */
export async function actingPersonBehind(scope: ActingRunScope): Promise<ActingPerson | null> {
  const as = (subject: string, personalTenant: unknown): ActingPerson =>
    ({ subject, ...(typeof personalTenant === 'string' && personalTenant ? { personalTenant } : {}) });
  if (scope.actingUserId) return as(scope.actingUserId, scope.personalTenant);
  const person = scope.orgScopeSubject;
  if (!person || !scope.runId) return null;
  const storage = hostExtStorage();
  let run = await storage.getRun(scope.runId);
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (!run || run.tenantId !== scope.tenantId || run.forkMode) return as(person, undefined);
    const hand = startedByHand(run.metadata, person);
    if (hand) return as(person, hand.startedByOwner === true ? run.tenantId : undefined);
    if (!run.parentRunId) return null;
    run = await storage.getRun(run.parentRunId);
    if (!run || run.tenantId !== scope.tenantId) return as(person, undefined);
    const meta = (run.metadata ?? {}) as { actingUserId?: unknown; orgScopeSubject?: unknown; personalTenant?: unknown };
    if (meta.actingUserId) return as(person, meta.actingUserId === person ? meta.personalTenant : undefined);
    if (meta.orgScopeSubject !== person) return as(person, undefined);
  }
  return as(person, undefined);
}

/**
 * ADR 1211 D5.1 — `runFileReader` for a step that MAKES a file from project files. A
 * sub-workflow, or a run started from a board card, is write-checked for the person it acts
 * for, as that person's own run is. Someone who only approved a proposal did not write, so
 * their run reads the files they can open and no write check runs on them.
 */
export async function runFileMaker(scope: ActingRunScope & { orgScopeSubjectStartedRun?: boolean | undefined }): Promise<{ subject?: string; causedOnly?: true }> {
  const reader = runFileReader(scope);
  if (!reader.causedOnly) return reader;
  const who = await actingPersonBehind(scope);
  return who ? { subject: who.subject } : reader;
}

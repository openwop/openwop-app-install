/**
 * Whether a run's actor counts as the OWNER of something private to one person.
 *
 * A schedule runs as the person who made it (`metadata.actingUserId`), and "Run
 * now" fires that same recipe for anyone who may write in the workspace (ADR 0787
 * D5: the clicker is attributed, not made the actor). So a run's actor says whose
 * connections and access it uses, not that this person started it. An item private
 * to one person needs both: a colleague must not reach it by pressing a button.
 *
 * ONE writer decides: `fireJob`, where a manual fire creates the run, records
 * {@link STARTED_BY_OTHER_KEY} unless its starter is the actor. ONE reader decides:
 * {@link runActorOwns}. In between the mark only travels, and only ever narrows:
 *   - a fork copies its source's metadata, and a redrive, a sub-workflow child and
 *     an `inheritFromRunId` start take the registered key below;
 *   - a run or a schedule created from INSIDE such a run gets it from the ambient
 *     node context ({@link carryStartedByOther}), so an agent tool that starts work
 *     as the same actor cannot shed it.
 *
 * A CONVERSATION TURN is the other place an agent acts as the run's actor, and it
 * runs from the HTTP route, outside any node: the run waits at its gate while
 * several people may post into it. There the question is asked per message
 * ({@link withTurnStarter}): the turn is the owner's own only when the person who
 * posted it IS the run's actor and the run itself is not marked.
 *
 * Whoever CLOSES that gate picks the value the next nodes read as its output, and a
 * dispatched child hands that value up to its parent. So a close that is not the owner's
 * marks the run and every run waiting on it, before it resumes
 * ({@link markClosedByOther}); every step reads the mark from the run's row when it starts
 * ({@link startedByOtherAtStep}). Known limit (ADR 0787 D5): an approval and an answer to
 * any other waiting step do not mark it.
 *
 * Nothing else reads it: connections, shared documents, project and organization
 * items and agents behave in a colleague's run exactly as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentEffectContext } from './runEffectContext.js';
import { registerInheritedRunMetadataKey } from './inheritedRunMetadata.js';
import { runLimitsOf } from './runLimits.js';
import type { Storage } from '../storage/storage.js';
import { OpenwopError, type RunRecord } from '../types.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.runOwnerActor');

/** `run.metadata` (and a job's metadata, for a schedule made inside such a run). */
export const STARTED_BY_OTHER_KEY = 'openwop-app.startedByOther';

registerInheritedRunMetadataKey(STARTED_BY_OTHER_KEY);

type Metadata = Readonly<Record<string, unknown>>;

/** The mark for a run a person started by hand: empty when `starter` (every
 *  spelling of one person) includes the person the run acts as. An unknown
 *  starter or actor is not the owner. */
export function startedByOtherStamp(actor: string | undefined, starter: readonly string[] | undefined): Record<string, true> {
  return actor !== undefined && starter?.includes(actor) ? {} : { [STARTED_BY_OTHER_KEY]: true };
}

/** The mark as the ambient node context carries it (`runEffectContext.ts`). */
export function startedByOtherContext(metadata: Metadata | undefined): { startedByOther?: true } {
  return metadata?.[STARTED_BY_OTHER_KEY] === true ? { startedByOther: true } : {};
}

/** Pauses before the second and the third read of the mark. */
const MARK_READ_RETRY_MS = [50, 250] as const;

const STEP_NOT_STARTED = 'Could not check who started this run, so this step did not start and changed nothing. Try again.';
const RECOVERED_STEP_STOPPED = 'This step was interrupted and could not continue, because who started this run could not be checked. It may already have changed something before it was interrupted. Check that before you run it again.';

/** The mark for a step that is about to run, read from the run's ROW. An execution holds
 *  the run as it was loaded, and a gate can be closed by somebody else while it is still
 *  going, so its copy may be older than the mark. Asked after the step's own inputs are
 *  resolved: the mark is written before the resume that could change them. A mark the
 *  execution already holds stays.
 *
 *  A read that keeps failing throws, so the step does not start. There is no third answer
 *  inside a step: it could not be stored with a run or a schedule the step creates, and
 *  every reader would have to handle it.
 *
 *  `recovering`: an earlier execution of this step was cut off and may have changed
 *  something, so the error says that instead of "changed nothing". */
export async function startedByOtherAtStep(
  storage: Pick<Storage, 'isRunMetadataFlagSet'>,
  run: Pick<RunRecord, 'runId' | 'metadata'>,
  recovering = false,
): Promise<{ startedByOther?: true }> {
  const held = startedByOtherContext(run.metadata);
  if (held.startedByOther) return held;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (await storage.isRunMetadataFlagSet(run.runId, STARTED_BY_OTHER_KEY)) ? { startedByOther: true } : {};
    } catch (err) {
      const pause = MARK_READ_RETRY_MS[attempt];
      if (pause === undefined) {
        log.error('run_owner_mark_unreadable', { runId: run.runId, attempts: attempt + 1, recovering, detail: 'the step did not start', error: err instanceof Error ? err.message : String(err) });
        throw new OpenwopError('service_unavailable', recovering ? RECOVERED_STEP_STOPPED : STEP_NOT_STARTED, 503, { reason: 'run_starter_unreadable' });
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

/** Set for one conversation turn: true when somebody other than the run's actor
 *  is behind it. Async work the turn detaches (the background reply) keeps it. */
const turnStarter = new AsyncLocalStorage<boolean>();

/** Run one conversation turn; the caller decides `startedByOther` from the person
 *  who posted it and the run's own mark (`conversationExchange.ts`). */
export function withTurnStarter<T>(startedByOther: boolean, fn: () => T): T {
  return turnStarter.run(startedByOther, fn);
}

/** True inside a node of a run somebody other than its actor started, and inside a
 *  conversation turn that is not the actor's own. A node answers for its OWN run:
 *  a run that a turn started or resumed carries its own mark. */
export function inRunStartedByOther(): boolean {
  const node = currentEffectContext();
  return node ? node.startedByOther === true : turnStarter.getStore() === true;
}

/** The person a run is for: its actor, else (a dispatched child has none) the person who
 *  caused it. A run limited by an API key acts as the key (`runLimits.ts`), so its person
 *  is the first one behind it. Read only to ask "did that person close this gate?"; it grants nothing. */
export function runPerson(metadata: Metadata | undefined): string | undefined {
  const behindKey = runLimitsOf(metadata)?.people[0];
  if (behindKey !== undefined) return behindKey;
  for (const key of ['actingUserId', 'orgScopeSubject']) {
    const id = metadata?.[key];
    if (typeof id === 'string' && id !== '') return id;
  }
  return undefined;
}

/** Bound on the walk below; a dispatch chain is refused past 32 by default. */
const MAX_WAITING_ANCESTORS = 256;

/** Mark a run whose conversation gate somebody other than its person closed, and every run
 *  up its `parentRunId` chain: a child's output becomes its parent's variables. Awaited
 *  before the resume, which reads each run again. A run for nobody has no owner to be. The
 *  walk stops at a FORK, whose `parentRunId` is the run it was copied from, not one that
 *  waits for it; at another tenant's run; and at a run it has already seen. */
export async function markClosedByOther(
  storage: Pick<Storage, 'getRun' | 'mergeRunMetadata'>,
  run: Pick<RunRecord, 'runId' | 'tenantId' | 'metadata' | 'parentRunId' | 'forkMode'>,
): Promise<void> {
  const seen = new Set<string>();
  let cursor: typeof run | null = run;
  for (let depth = 0; depth < MAX_WAITING_ANCESTORS && cursor && cursor.tenantId === run.tenantId && !seen.has(cursor.runId); depth += 1) {
    seen.add(cursor.runId);
    if (runPerson(cursor.metadata) !== undefined) await storage.mergeRunMetadata(cursor.runId, { [STARTED_BY_OTHER_KEY]: true });
    cursor = cursor.forkMode === undefined && cursor.parentRunId ? await storage.getRun(cursor.parentRunId) : null;
  }
}

/** Metadata for a run or schedule being created now: marked when it is created
 *  from inside a marked run, else unchanged. */
export function carryStartedByOther<T extends Record<string, unknown> | undefined>(metadata: T): T | Record<string, unknown> {
  return inRunStartedByOther() ? { ...(metadata ?? {}), [STARTED_BY_OTHER_KEY]: true } : metadata;
}

/** One agent tool call: did {@link runActorOwns} refuse it something of its own actor's? */
const toolCall = new AsyncLocalStorage<{ ownerRefused?: true }>();

/** THE rule: `actor` may use what is private to `ownerId`. Outside a run (an HTTP
 *  route) the actor is the caller, so this is plain identity. */
export function runActorOwns(actor: string | undefined, ownerId: string): boolean {
  if (actor !== ownerId) return false;
  if (!inRunStartedByOther()) return true;
  const call = toolCall.getStore();
  if (call) call.ownerRefused = true;
  return false;
}

/** Said on an agent tool's `not_found` in such a run or turn. The tool cannot tell
 *  "missing" from "private to the person you act for", and must not say which. */
export const NOT_OWNER_HINT = 'If it is private to the person this agent acts for, it opens only when that person starts the run or posts the message themselves. Tell the user that.';

/** The same for a workflow step. Added to EVERY not-found such a run gets for a document
 *  or canvas, so an item private to that person reads exactly like one that is missing. */
const NOT_OWNER_RUN_HINT = 'If it is private to the person this run acts for, it opens only in a run that person started, and whose conversation steps they closed, themselves.';

/** A step's not-found message, with {@link NOT_OWNER_RUN_HINT} in such a run or turn. */
export function notFoundInRun(message: string): string {
  return inRunStartedByOther() ? `${message.replace(/\.$/, '')}. ${NOT_OWNER_RUN_HINT}` : message;
}

/** Run one agent tool call, and add {@link NOT_OWNER_HINT} to its host-written
 *  `not_found`. Every other result, and every result outside such a run or turn, is
 *  returned unchanged.
 *
 *  It is also flagged `notOwner`, so that an approval spent on the call can go back to the
 *  owner, but only when the owner check itself refused the call AND the tool can have done
 *  nothing yet (`changesNothingFirst`). A tool may change something and then answer
 *  `not_found`; handing that approval back would do it twice. */
export async function explainNotOwner<R extends { content: string; isError?: boolean; hostMessage?: true; notOwner?: true }>(changesNothingFirst: boolean, run: () => Promise<R>): Promise<R> {
  const call: { ownerRefused?: true } = {};
  const result = await toolCall.run(call, run);
  if (!result.isError || !result.hostMessage || !inRunStartedByOther()) return result;
  let body: unknown;
  try {
    body = JSON.parse(result.content);
  } catch {
    return result;
  }
  if (typeof body !== 'object' || body === null || !('error' in body) || body.error !== 'not_found' || !('message' in body) || typeof body.message !== 'string') return result;
  return { ...result, ...(call.ownerRefused && changesNothingFirst ? { notOwner: true as const } : {}), content: JSON.stringify({ ...body, message: `${body.message} ${NOT_OWNER_HINT}` }) };
}

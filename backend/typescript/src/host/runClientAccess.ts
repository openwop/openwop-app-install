/**
 * Issue #5929 item 1 (ADR 1121) — a run FOR a client is read only by people who
 * may read that client.
 *
 * `runs:read` is protocol authority: the union of a subject's scopes across
 * every org membership in the tenant (`resolveSubjectScopesUnion`). So a member
 * of client org A held it tenant-wide, and the run reads (`runAccess.ts`) and
 * `GET /runs` checked only the scope and the tenant. Client org B's runs (their
 * events, inputs and source text) were readable by A's members.
 *
 * The rule, decided once per request:
 *   - a run that names no client (`runClientStamp` is undefined) is unchanged;
 *   - the tenant-level grants of the #4543 payload rule read every run: a
 *     wildcard principal, the caller's own personal workspace, a tenant where
 *     membership does not define presence, and an admin of the tenant
 *     (`host:members:manage`). That is {@link runPayloadAccess}, reused so the
 *     two rules cannot drift;
 *   - anyone else needs `runs:read` IN the run's client org (a mutation: its
 *     own scope there), resolved live
 *     (`assertOrgScope`). A member removed from the client loses its runs,
 *     including the ones they started;
 *   - a stamp that cannot be read, or two stamps naming different orgs, is
 *     readable by the tenant-level grants only. It fails closed.
 *
 * ADR 1133 adds one more question, after the client one and behind the same
 * tenant-level grants: a run a PRIVATE project is working on is read only by that
 * project's people (`runProjectAccess.ts`, derived from the run's attribution,
 * never stamped).
 *
 * A refused run is reported as absent (`run_not_found`, 404), the same
 * no-existence-leak posture as the tenant check, and is dropped from lists.
 */
import type { Request } from 'express';
import type { RunRecord } from '../types.js';
import { OpenwopError } from '../types.js';
import { assertOrgScope, membershipDefinesPresence, type Scope } from './accessControlService.js';
import { decideProtocolAuthorization } from './protocolAuthorization.js';
import { callerSubject, isPersonalTenantId, tenantOf } from './requestSubject.js';
import { runClientStamp, RUN_CLIENT_STAMP_KEYS } from './runClientOrg.js';
import { clientOrgGate, hasTenantWideClientAccess } from './clientOrgGate.js';
import { runProjectReader } from './runProjectAccess.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.runClientAccess');

/**
 * ADR 1254 §4.1 — EVERY top-level run-metadata key the run-read decision below
 * reads: the client stamps (`RUN_CLIENT_STAMP_KEYS`) and the keys the ADR 1133
 * project check reads (`runProject`: `kanban`, `schedule`, then the registered
 * resolvers — the campaign one reads `campaignOrchestration` / `campaignChannel`).
 *
 * An aggregate read (the builder's "here now" population counts) projects ONLY
 * these keys out of each run and applies the SAME decision to the projection,
 * so it can drop a group the caller may not read without loading a run. A key
 * the decision reads but this list lacks would let such a read count runs the
 * caller cannot open: `test/adr1254-run-read-metadata-keys.test.ts` records what
 * the decision actually reads and fails on a key missing here.
 */
export const RUN_READ_METADATA_KEYS: readonly string[] = Object.freeze([
  ...RUN_CLIENT_STAMP_KEYS,
  'kanban',
  'schedule',
  'campaignChannel',
].filter((k, i, all) => all.indexOf(k) === i));

/** What the client half of the decision asks. `mayActIn` must include the
 *  tenant-level grants itself. */
interface ClientGrants { tenantWide: () => Promise<boolean>; mayActIn: (orgId: string) => Promise<boolean> }

/** The client half alone: a run that names no client passes; an unreadable stamp,
 *  or two naming different orgs, needs a tenant-level grant. */
async function decideRunClient(metadata: Record<string, unknown> | undefined, grants: ClientGrants): Promise<boolean> {
  const stamp = runClientStamp(metadata);
  if (stamp === undefined) return true;
  return 'refused' in stamp ? grants.tenantWide() : grants.mayActIn(stamp.orgId);
}

/** The ONE run-read decision, shared by the request reader and the person reader
 *  (ADR 1140) so the two cannot drift: the client stamp first (an unreadable
 *  stamp needs a tenant-level grant), then the ADR 1133 project check behind the
 *  same grants. `mayActIn` must include the tenant-level grants itself. */
async function decideRunRead(
  metadata: Record<string, unknown> | undefined,
  deps: ClientGrants & { projectOk: (metadata: Record<string, unknown> | undefined) => Promise<boolean> },
): Promise<boolean> {
  if (!(await decideRunClient(metadata, deps))) return false;
  // ADR 1133 — and the project the run is working on, after the client check and
  // behind the same tenant-wide grants. Derived, never stamped (runProjectAccess.ts).
  if (!(await deps.projectOk(metadata))) return deps.tenantWide();
  return true;
}

/** May this caller act, with the scope it was built for, on the client a run is
 *  for? True for a run that names no client. */
export type RunClientFloor = (run: Pick<RunRecord, 'metadata'>) => Promise<boolean>;

/** The client half of {@link runClientReader} at any scope, for a decision about a
 *  run the caller can already reach (`routes/interrupts.ts` `holdsDecideFloor`). */
export function runClientFloor(req: Request, tenantId: string, scope: Scope): RunClientFloor {
  let tenantWide: Promise<boolean> | undefined;
  const grants: ClientGrants = {
    tenantWide: () => (tenantWide ??= hasTenantWideClientAccess(req, tenantId)),
    mayActIn: clientOrgGate(req, tenantId, scope),
  };
  return (run) => decideRunClient(run.metadata as Record<string, unknown> | undefined, grants);
}

/** What one caller may do with the runs behind a list of reviews. Lazy and cached
 *  for as long as it lives, so build one per request. */
export interface RunReviewAccess {
  /** The run-read decision itself: the client, then the private project. */
  mayRead: (run: Pick<RunRecord, 'metadata'>) => Promise<boolean>;
  /** `approvals:respond` in the run's client. */
  mayRespond: RunClientFloor;
}

export function requestRunReviewAccess(req: Request, tenantId: string): RunReviewAccess {
  let reader: ReturnType<typeof runClientReader> | undefined;
  return {
    mayRead: async (run) => (await (reader ??= runClientReader(req, tenantId)))(run),
    mayRespond: runClientFloor(req, tenantId, 'approvals:respond'),
  };
}

/** {@link requestRunReviewAccess} for a PERSON with no request (an agent tool's
 *  acting user, the target of a handoff). No person reads no client's run. */
export function personRunReviewAccess(tenantId: string, userId: string | undefined): RunReviewAccess {
  if (hasNoClientsToSeparate(tenantId)) return { mayRead: async () => true, mayRespond: async () => true };
  const read = { ...personClientGrants(tenantId, userId, 'runs:read'), projectOk: runProjectReader(tenantId, userId) };
  const respond = personClientGrants(tenantId, userId, 'approvals:respond');
  return {
    mayRead: (run) => decideRunRead(run.metadata as Record<string, unknown> | undefined, read),
    mayRespond: (run) => decideRunClient(run.metadata as Record<string, unknown> | undefined, respond),
  };
}

/** Decide, once per request, which client runs in `tenantId` the caller may
 *  read. One membership resolve per distinct client org, cached for the request. */
export async function runClientReader(req: Request, tenantId: string = tenantOf(req), scope: Scope = 'runs:read'): Promise<(run: Pick<RunRecord, 'metadata'>) => Promise<boolean>> {
  // ADR 1132 — the floor itself is `clientOrgGate`, shared with workflow definitions.
  const mayActIn = clientOrgGate(req, tenantId, scope);
  let tenantWide: Promise<boolean> | undefined;
  const deps = {
    tenantWide: () => (tenantWide ??= hasTenantWideClientAccess(req, tenantId)),
    mayActIn,
    projectOk: runProjectReader(tenantId, callerSubject(req)),
  };
  return (run) => decideRunRead(run.metadata as Record<string, unknown> | undefined, deps);
}

/** {@link runClientReader} for ONE run: throws `run_not_found` (404) when the
 *  caller may not read the client the run is for. A mutation passes its own
 *  scope (`runs:cancel`, `runs:create`), which the caller must then hold in the
 *  client org, not just somewhere in the tenant. */
export async function assertRunClientReadable(req: Request, run: Pick<RunRecord, 'runId' | 'tenantId' | 'metadata'>, scope: Scope = 'runs:read'): Promise<void> {
  if (!(await (await runClientReader(req, run.tenantId, scope))(run))) {
    throw new OpenwopError('run_not_found', `run ${run.runId} not found`, 404);
  }
}

/** Drop the runs the caller may not read the client of, keeping order. */
export async function filterClientReadableRuns<T extends Pick<RunRecord, 'tenantId' | 'metadata'>>(req: Request, runs: readonly T[]): Promise<T[]> {
  const readers = new Map<string, (run: Pick<RunRecord, 'metadata'>) => Promise<boolean>>();
  const out: T[] = [];
  for (const r of runs) {
    let read = readers.get(r.tenantId);
    if (!read) {
      read = await runClientReader(req, r.tenantId);
      readers.set(r.tenantId, read);
    }
    if (await read(r)) out.push(r);
  }
  return out;
}

/** A tenant where every person passes: a personal workspace, or one where
 *  membership does not define presence. */
function hasNoClientsToSeparate(tenantId: string): boolean {
  return isPersonalTenantId(tenantId) || !membershipDefinesPresence(tenantId);
}

/** A person's client grants, with no request: an admin of the tenant, else `scope`
 *  in the client org. One resolve per org for the life of the object. */
function personClientGrants(tenantId: string, userId: string | undefined, scope: Scope): ClientGrants {
  let admin: Promise<boolean> | undefined;
  const decided = new Map<string, Promise<boolean>>();
  const tenantWide = (): Promise<boolean> =>
    (admin ??= userId === undefined
      ? Promise.resolve(false)
      : decideProtocolAuthorization(tenantId, userId, 'host:members:manage').then((d) => d.allowed, () => false));
  const mayActIn = async (orgId: string): Promise<boolean> => {
    if (userId === undefined) return false;
    if (await tenantWide()) return true;
    let p = decided.get(orgId);
    if (!p) {
      p = assertOrgScope(tenantId, userId, orgId, scope).then(
        () => true,
        (err: unknown) => {
          if (err instanceof OpenwopError && (err.code === 'not_found' || err.code === 'forbidden_scope')) return false;
          throw err; // a storage error is not "you may not": surface it
        },
      );
      decided.set(orgId, p);
    }
    return p;
  };
  return { tenantWide, mayActIn };
}

/**
 * ADR 1140 (#5951) — {@link runClientReader}'s rule for a PERSON with no request:
 * may `userId` open this run? Used when a run's request is addressed (the
 * interrupt notification and its SLA reminders), so nobody is asked about a run
 * whose page answers them `run_not_found`. Keyed on the same id the run doors
 * key on (`callerSubject(req)`, the userId). The tenant-level grants are the
 * request rule's, less the two a person cannot carry without a request (a
 * wildcard principal, and "this is my own personal workspace", which a personal
 * tenant answers by construction, so a personal tenant is never filtered).
 * `scope` is what the person must hold in the run's client: a door that acts on the
 * run (answering its review) asks for its own.
 */
export function runUserReader(run: Pick<RunRecord, 'tenantId' | 'metadata'>, scope: Scope = 'runs:read'): (userId: string) => Promise<boolean> {
  const tenantId = run.tenantId;
  if (hasNoClientsToSeparate(tenantId)) return async () => true;
  const metadata = run.metadata as Record<string, unknown> | undefined;
  return (userId) => decideRunRead(metadata, { ...personClientGrants(tenantId, userId, scope), projectOk: runProjectReader(tenantId, userId) });
}

let userReaderFor: typeof runUserReader = runUserReader;
/** Test seam: replace the person reader (undefined restores it). */
export function __setRunUserReaderForTest(f: typeof runUserReader | undefined): void {
  userReaderFor = f ?? runUserReader;
}

/** Split addressed recipients into those who may open the run and those who may
 *  not. Fails closed PER RECIPIENT: a read that throws (a storage error) counts
 *  that one person as unreadable and is logged, so one failed check never
 *  silences the request for everyone else or skips the operators' notice. */
export async function splitRunReaders(run: Pick<RunRecord, 'tenantId' | 'metadata'>, userIds: readonly string[]): Promise<{ readers: string[]; unreadable: string[] }> {
  const may = userReaderFor(run);
  const readers: string[] = [];
  const unreadable: string[] = [];
  for (const u of userIds) {
    let ok = false;
    try {
      ok = await may(u);
    } catch (err) {
      log.warn('run_recipient_read_check_failed', { tenantId: run.tenantId, code: err instanceof OpenwopError ? err.code : 'error' });
    }
    (ok ? readers : unreadable).push(u);
  }
  return { readers, unreadable };
}

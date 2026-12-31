/**
 * Issue #4543 (DSHCD-9) — who may read a run's PAYLOAD on the snapshot reads.
 *
 * `runs:read` lets every workspace member list and open runs, and Viewer holds
 * it. Before this, the list and the snapshot carried what the run was STARTED
 * WITH and what it holds (inputs, variables, channels) for every one of them,
 * so a fired scheduled chat's prompt reached any member of the workspace.
 *
 * The rule, decided once per request:
 *   - a wildcard principal (operator / conformance), the caller's own personal
 *     workspace, and a tenant where membership does not define presence (a
 *     deployment-named tenant with RFC 0049 enforcement off: nobody to isolate
 *     from) read every payload;
 *   - otherwise an ADMIN of the tenant (`host:members:manage`, the scope that
 *     separates Admin from Editor) reads every payload;
 *   - anyone else reads the payload only of a run THEY started (the RFC 0165
 *     owner stamp, compared through the same opaque projection `ownRuns.ts`
 *     uses). A run with no owner stamp (host-fired) is nobody's: admins only.
 *
 * The status, timing, error and owner fields stay: they are what a member
 * needs to see that a run exists and how it went. All four withheld fields are
 * optional in both snapshot schemas, so the projection stays valid on the wire.
 */
import type { Request } from 'express';
import type { RunRecord } from '../types.js';
import { opaquePrincipal, runOwner } from './runOwner.js';
import { callerSubject, isOwnPersonalWorkspace, isPersonalTenantId, tenantOf } from './requestSubject.js';
import { membershipDefinesPresence } from './accessControlService.js';
import { decideProtocolAuthorization } from './protocolAuthorization.js';
import { runStreamTokenGrant } from './runStreamToken.js';

/** The snapshot fields that carry a run's payload. */
export const RUN_PAYLOAD_FIELDS = ['inputs', 'variables', 'channels', 'configurable'] as const;

/**
 * ADR 0979 D1 — the rule itself, so a second store holding a copy of run output
 * (the tenant memory ledger) decides with THIS function rather than a lookalike.
 *
 *   - `all` with the grant that decided it. `wildcard`, `personal` and
 *     `no-presence` are the tenant-level grants; `admin` is `host:members:manage`.
 *   - otherwise the caller's opaque principal: the same spelling
 *     `ownerStampFromRequest` stamps (`callerSubject`), so a run's creator always
 *     matches on the lane that created it.
 *
 * ADR 0979 H2, measured and DROPPED: the pre-code review proposed matching every
 * spelling (`callerSubjectSpellings`). The state that would need it does not
 * exist: an OIDC bind re-keys EVERY lane of that subject to the canonical
 * `user:<id>` (`middleware/auth.ts`, the bearer lane resolves `boundUserId`), so
 * no request presents `oidc:<sub>` once a canonical-stamped run can exist. The
 * arm would only have added a `resolveCallerUser` (which can create a User row)
 * to every read. The real gap runs the other way and stays open (AKM2-R1): a run
 * stamped `oidc:<sub>` BEFORE the bind is not matched afterwards, and that legacy
 * spelling is deliberately not aliased in shared workspaces (principal ids are
 * not issuer-qualified). Pinned by `test/adr0979-oidc-spelling.test.ts`.
 */
export type RunPayloadAccess =
  | { all: true; grant: 'wildcard' | 'personal' | 'no-presence' | 'admin' }
  | { all: false; principals: ReadonlySet<string> };

export async function runPayloadAccess(req: Request, tenantId: string = tenantOf(req)): Promise<RunPayloadAccess> {
  if (req.principal?.tenants?.includes('*')) return { all: true, grant: 'wildcard' };
  return accessOf(tenantId, callerSubject(req), isOwnPersonalWorkspace(req) && tenantId === tenantOf(req));
}

/** The grants below `wildcard`, for a caller already resolved to its subject: the ONE
 *  body behind the request lane above and the agent-tool lane below. */
async function accessOf(tenantId: string, subject: string | undefined, ownPersonal: boolean): Promise<RunPayloadAccess> {
  if (ownPersonal) return { all: true, grant: 'personal' };
  if (!membershipDefinesPresence(tenantId)) return { all: true, grant: 'no-presence' };
  if ((await decideProtocolAuthorization(tenantId, subject, 'host:members:manage')).allowed) return { all: true, grant: 'admin' };
  return { all: false, principals: new Set(subject !== undefined ? [opaquePrincipal(subject)] : []) };
}

/** Decide, once per request, which runs in `tenantId` the caller may read the
 *  payload of. Defaults to the caller's active tenant. */
export async function runPayloadReader(req: Request, tenantId: string = tenantOf(req)): Promise<(run: Pick<RunRecord, 'tenantId' | 'metadata'>) => boolean> {
  return readerOf(await runPayloadAccess(req, tenantId));
}

function readerOf(access: RunPayloadAccess): (run: Pick<RunRecord, 'tenantId' | 'metadata'>) => boolean {
  if (access.all) return () => true;
  return (run) => {
    const owner = runOwner(run)?.principal;
    return owner !== undefined && access.principals.has(owner);
  };
}

/**
 * The same rule for ONE run on a lane with no request: an agent tool, deciding for the
 * person the turn acts for. `actingUserId` is stamped from the same spelling as the
 * owner stamp (`callerSubject`), and `personalTenant` is the host-stamped personal
 * tenant of that person (ADR 0627 D3), so both lanes answer alike. A wildcard
 * principal has no grant here: a tool acts for a person, never for an operator key.
 */
export async function mayActingUserReadRunPayload(
  scope: { actingUserId?: string | undefined; personalTenant?: string | undefined },
  run: Pick<RunRecord, 'tenantId' | 'metadata'>,
): Promise<boolean> {
  const ownPersonal = isPersonalTenantId(scope.personalTenant) && scope.personalTenant === run.tenantId;
  return readerOf(await accessOf(run.tenantId, scope.actingUserId, ownPersonal))(run);
}

/** A copy of `snapshot` without the payload fields. */
export function withoutRunPayload<T extends object>(snapshot: T): T {
  const out = { ...snapshot } as Record<string, unknown>;
  for (const k of RUN_PAYLOAD_FIELDS) delete out[k];
  return out as T;
}

/**
 * The same rule for ONE run, as the run-event reads decide it (the SSE stream,
 * its JSON sibling, the poll and the debug bundle). A request authorized by a
 * `?streamToken` is decided by the GRANT the token carries: the cross-origin
 * stream arrives on a fresh anonymous session, so the minting caller's identity
 * is not there to re-check, and the mint endpoint already decided it with this
 * same function. The order matches `runAccess.loadReadableRun`, which admits a
 * verifying token before it looks at the session.
 */
export async function mayReadRunPayload(req: Request, run: Pick<RunRecord, 'runId' | 'tenantId' | 'metadata'>): Promise<boolean> {
  const token = typeof req.query?.streamToken === 'string' ? req.query.streamToken : undefined;
  const grant = token !== undefined ? runStreamTokenGrant(run.runId, token) : null;
  if (grant !== null) return grant === 'full';
  return (await runPayloadReader(req, run.tenantId))(run);
}

/**
 * The payload keys an event keeps for a member who may not read the run's
 * payload: what says WHICH step moved and HOW it went, never what it was given or
 * produced. An allowlist, so an event type added later is withheld by default.
 * `error` keeps only `code` and `message`, the same fields the snapshot shows
 * that member.
 */
const EVENT_PAYLOAD_KEEP = ['workflowId', 'nodeId', 'nodeType', 'status', 'attempt', 'durationMs'] as const;

/** A copy of `event` whose payload holds only {@link EVENT_PAYLOAD_KEEP} (and the
 *  error's code and message). A non-object payload becomes `{}`. The v2 envelope
 *  types `payload` as any JSON value, so the event stays valid on the wire. */
export function withoutEventPayload<T extends { payload: unknown }>(event: T): T {
  const p = event.payload;
  const kept: Record<string, unknown> = {};
  if (p !== null && typeof p === 'object' && !Array.isArray(p)) {
    const src = p as Record<string, unknown>;
    for (const k of EVENT_PAYLOAD_KEEP) if (k in src) kept[k] = src[k];
    const err = src.error;
    if (err !== null && typeof err === 'object' && !Array.isArray(err)) {
      const e = err as Record<string, unknown>;
      kept.error = {
        ...(typeof e.code === 'string' ? { code: e.code } : {}),
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
      };
    }
  }
  return { ...event, payload: kept };
}

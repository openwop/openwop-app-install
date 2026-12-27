/**
 * agentToolKit — the shared primitives every `features/*​/agentTools.ts` file
 * re-declared (CFPT-1 / CFPT-1b / CFPT-1c / CFPT-6). Extracting them into one
 * module removes ~40 hand-copied `toolError` / `str` / toggle-resolution /
 * org-scope-gate declarations and, critically, converges their DRIFT:
 *
 *  - CFPT-1b — the toggle subject is now ALWAYS the routes' subject shape
 *    `{ tenantId, userId? }` (via {@link resolveFeatureToggle}). Several files
 *    resolved TENANT-ONLY, so a `user`-bucketed / beta-cohort toggle read the
 *    wrong assignment for the acting user (forms + kicktodo-community among
 *    others). One helper, one subject shape.
 *  - CFPT-1c — the DISABLED-READ posture is unified on TYPED `feature_disabled`
 *    (the MAJORITY: dealers / cad / drawings / accessibility / priority-matrix
 *    and ~20 pinned test suites; forms / analytics / comments were the
 *    empty-note minority, now converged). A read tool with no acting user still
 *    fails EMPTY (the universal "no probe without a human" rule), but a read
 *    whose feature is OFF returns the typed `feature_disabled` error. See
 *    {@link resolveReadOrgScope}.
 *  - CFPT-6 — failures now emit ONE structured warn line via
 *    {@link toolFailLog} before returning the typed `tool_failed` result, so a
 *    tool that throws is observable instead of silently generic.
 *
 * These are the ONE canonical shapes; do not re-declare them in a feature file.
 */

import { resolveOne } from './featureToggles/service.js';
import type { ResolvedAssignment } from './featureToggles/types.js';
import { scopeToggleSubject, type PlanExemptScope } from './operatorPlanExemption.js';
import type { BundleScope } from './inMemorySurfaces.js';
import { listOrgs, resolveEffectiveAccess, type Scope } from './accessControlService.js';
import type { Logger } from '../observability/logger.js';
import { OpenwopError } from '../types.js';

/** The shape a `BuiltinTool.run` returns: a JSON string + an error flag the
 *  conversation loop surfaces verbatim to the model. */
export type ToolResult = { content: string; isError?: boolean; hostMessage?: true };

/** Success — JSON-stringify the payload the tool read/produced. */
export const toolOk = (payload: unknown): ToolResult => ({ content: JSON.stringify(payload) });

/** Fail-EMPTY — the read-tool posture. Same wire shape as {@link toolOk}; the
 *  name marks intent (no acting user / feature off / no accessible scope ⇒ an
 *  annotated empty payload, never an error or a probe). */
export const toolEmpty = (payload: unknown): ToolResult => ({ content: JSON.stringify(payload) });

/** Typed failure — the action-tool posture. `code` is a stable machine token,
 *  `message` is the actionable line the model reads; `details` merges extra
 *  fields onto the payload. NEVER success-with-empty for invalid model input. */
export const toolError = (code: string, message: string, details?: Record<string, unknown>): ToolResult => ({
  // Spread FIRST (review L1): `details` must never overwrite the ratcheted message.
  content: JSON.stringify({ ...(details ?? {}), error: code, message }),
  isError: true, hostMessage: true,
});

/** TOC2CD-11 — a typed failure whose host sentence comes with text the host did NOT
 *  write: a caught error's message, a model- or user-supplied id or name, an upstream
 *  reason. `message` stays a HOST sentence (the AST ratchet holds it like
 *  `toolError`'s), so recovery instructions keep reading as host text; `detail` is
 *  rendered INSIDE the untrusted fence (`toModelToolResult`). Any `extra` key makes
 *  the whole payload fenced. Never put the untrusted text in `message`. */
export const untrustedToolError = (code: string, message: string, detail?: string, extra?: Record<string, unknown>): ToolResult => ({
  content: JSON.stringify({ ...(extra ?? {}), error: code, message, ...(detail !== undefined && detail !== '' ? { detail } : {}) }),
  isError: true, hostMessage: true,
});

/** Coerce a model-supplied value to a trimmed non-empty string, else undefined.
 *  The canonical input-arg reader (25+ files used this exact shape). */
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Resolve a feature toggle for the ACTING SUBJECT (CFPT-1b). ALWAYS builds the
 *  routes' subject shape `{ tenantId, userId? }` so a `user`-bucketed / beta
 *  toggle resolves for the same principal the HTTP route would. Fail-closed:
 *  a resolver throw ⇒ `false` (feature treated as off). */
export async function resolveFeatureToggle(featureId: string, scope: ToolAccessScope): Promise<boolean> {
  return Boolean((await resolveFeatureAccess(featureId, scope))?.enabled);
}

/** The full resolution behind {@link resolveFeatureToggle}: the toggle AND the
 *  ADR 0419 plan (ADR 0819 §1 — `resolveOne` is the access resolver), so a
 *  caller can tell the model WHY a feature is unavailable. Fail-closed: a
 *  resolver throw ⇒ null. */
export async function resolveFeatureAccess(featureId: string, scope: ToolAccessScope): Promise<ResolvedAssignment | null> {
  // ADR 1108 — the route's subject shape PLUS the listed operator's plan
  // exemption the run was created under (re-checked against the allowlist), so
  // a tool does not paywall the person the HTTP route serves.
  return resolveOne(featureId, scopeToggleSubject(scope)).catch(() => null);
}

/** The scope fields feature access reads — a `BundleScope` satisfies it, and so
 *  does every feature file's local `ToolScope` (the runtime object is always the
 *  composer's full scope). */
export type ToolAccessScope = PlanExemptScope;

/** The typed refusal for an unavailable feature: `not_entitled` when the toggle
 *  is on but the plan excludes it (ADR 0819 §1), `feature_unavailable` when the
 *  plan could not be read (a fault, retryable), else `feature_disabled`. */
export function featureUnavailable(assignment: ResolvedAssignment | null, featureLabel: string): ToolResult {
  if (assignment?.blockedBy === 'plan') return toolError('not_entitled', `${featureLabel} is not included in this workspace's plan.`);
  if (assignment?.blockedBy === 'unresolved') {
    return toolError('feature_unavailable', `${featureLabel} could not be checked right now — tell the user to try again shortly.`);
  }
  return toolError('feature_disabled', `The ${featureLabel} feature is not enabled for this workspace.`);
}

/** Org-scope READ gate — the read-tool sibling of the routes' `authorizeOrgScope`
 *  / `resolveEffectiveAccess(requiredScope)`, in the MAJORITY three-way shape
 *  (the dealers precedent). Branches:
 *   - no acting user ⇒ `{ kind: 'empty' }` — the caller returns its own empty
 *     payload (no probe from a system/scheduled turn);
 *   - feature OFF ⇒ `{ kind: 'error' }` carrying the TYPED `feature_disabled`
 *     result (CFPT-1c majority posture);
 *   - ambiguous org (>1, none passed) ⇒ TYPED `org_required`;
 *   - unknown org / missing scope ⇒ `{ kind: 'empty' }` (fail-closed, silent);
 *   - else ⇒ `{ kind: 'ok', orgId }`.
 *  `requiredScope` defaults to `workspace:read`. */
export type OrgReadResolve =
  | { kind: 'ok'; orgId: string }
  | { kind: 'empty'; note: string }
  | { kind: 'error'; result: ToolResult };
export async function resolveReadOrgScope(
  scope: BundleScope,
  opts: { featureId: string; featureLabel: string; requiredScope?: Scope },
  orgIdInput?: string,
): Promise<OrgReadResolve> {
  const requiredScope: Scope = opts.requiredScope ?? 'workspace:read';
  if (!scope.actingUserId) return { kind: 'empty', note: 'This tool only reads from a human-initiated turn.' };
  const feature = await resolveFeatureAccess(opts.featureId, scope);
  if (!feature?.enabled) return { kind: 'error', result: featureUnavailable(feature, opts.featureLabel) };
  const orgs = await listOrgs(scope.tenantId);
  const orgId = orgIdInput ?? (orgs.length === 1 ? orgs[0]!.orgId : undefined);
  if (!orgId) return { kind: 'error', result: toolError('org_required', `This workspace has ${orgs.length} organizations — pass \`orgId\`.`) };
  if (!orgs.some((o) => o.orgId === orgId)) return { kind: 'empty', note: 'Organization not found in this workspace.' };
  const access = await resolveEffectiveAccess(scope.tenantId, { subject: scope.actingUserId, orgId });
  if (!access.scopes.includes(requiredScope)) return { kind: 'empty', note: 'You do not have read access to that organization.' };
  return { kind: 'ok', orgId };
}

/** Org-scope ACTION gate — the write-tool sibling. Same resolution as
 *  {@link resolveReadOrgScope} but FAILS TYPED (returns a `toolError` result the
 *  caller returns directly) so an action never silently no-ops. `requiredScope`
 *  defaults to `workspace:write`. */
export type OrgActionResolve = { orgId: string; actingUserId: string } | { error: ToolResult };
export async function resolveActionOrgScope(
  scope: BundleScope,
  opts: { featureId: string; featureLabel: string; requiredScope?: Scope },
  orgIdInput?: string,
): Promise<OrgActionResolve> {
  const requiredScope: Scope = opts.requiredScope ?? 'workspace:write';
  const actingUserId = scope.actingUserId;
  if (!actingUserId) return { error: toolError('acting_user_required', 'This tool needs a human-initiated turn.') };
  const feature = await resolveFeatureAccess(opts.featureId, scope);
  if (!feature?.enabled) return { error: featureUnavailable(feature, opts.featureLabel) };
  const orgs = await listOrgs(scope.tenantId);
  const orgId = orgIdInput ?? (orgs.length === 1 ? orgs[0]!.orgId : undefined);
  if (!orgId) return { error: toolError('org_required', `This workspace has ${orgs.length} organizations — pass \`orgId\`.`) };
  if (!orgs.some((o) => o.orgId === orgId)) return { error: toolError('org_not_found', 'Organization not found in this workspace.') };
  const access = await resolveEffectiveAccess(scope.tenantId, { subject: actingUserId, orgId });
  if (!access.scopes.includes(requiredScope)) {
    return { error: toolError('forbidden', 'You do not have write access to that organization.') };
  }
  return { orgId, actingUserId };
}

/** CFPT-6 — emit ONE structured warn line for a tool failure, then return the
 *  typed `tool_failed` result. Makes a thrown tool observable (which tool, what
 *  error) instead of a bare generic message. Pass `message` to override the
 *  model-facing line. */
export function toolFailLog(logger: Logger, toolId: string, err: unknown, message?: string): ToolResult {
  logger.warn('agent_tool_failed', {
    toolId,
    error: err instanceof Error ? err.message : String(err),
  });
  return toolError('tool_failed', message ?? 'The tool failed to complete. Try again or narrow the request.');
}

/** ADR 1020 D5 — a `startWorkflowRun` throw a launcher tool reports as itself: the
 *  feature gate (`workflowFeatureGate.ts`), the hard-cap budget (`runStarter.ts`)
 *  and the plan run limit (`planRunLimit.ts`), keyed on `details.reason`. Returns
 *  `null` for anything else, which the caller keeps as its generic failure, so an
 *  unrelated error never reaches the model. Three campaign launchers used to turn
 *  all of these into `dispatch_failed`, so the model could not tell the user that
 *  their plan or budget was the reason. Every sentence is host-written (TOC2CD-11). */
export function launchRefusalResult(err: unknown): ToolResult | null {
  if (!(err instanceof OpenwopError)) return null;
  const reason = typeof err.details?.reason === 'string' ? err.details.reason : '';
  const feature = typeof err.details?.feature === 'string' ? { feature: err.details.feature } : {};
  switch (reason) {
    case 'not_entitled':
      return toolError('forbidden', 'This workflow belongs to a feature this workspace\'s plan does not include, so it was not started.', { reason, ...feature });
    case 'feature_disabled':
      return toolError('forbidden', 'This workflow belongs to a feature that is turned off for this workspace, so it was not started.', { reason, ...feature });
    case 'feature_unavailable':
      return toolError('forbidden', 'This workflow\'s feature could not be checked right now, so it was not started. Try again shortly.', { reason, ...feature });
    case 'workflow_budget_exhausted':
      return toolError('rate_limited', 'This workflow\'s daily budget is spent and its hard cap is on, so new runs are paused until tomorrow (UTC).', { reason });
    case 'plan_run_limit_reached':
      return toolError('rate_limited', 'This workspace has used all the runs its plan includes this month, so the workflow was not started.', { reason });
    case 'plan_limit_reached': // ADR-1346
      return toolError('forbidden', 'This workspace already has as many of these as its plan includes, so nothing was created. The person can archive one, or an admin can change the plan on the Billing page.', { reason, limitKey: err.details?.limitKey, limit: err.details?.limit, count: err.details?.count });
    case 'plan_run_limit_contention':
      return toolError('rate_limited', 'Too many runs were starting at once, so this one was not started. Try again in a few seconds.', { reason });
    case 'plan_run_limit_unavailable':
      return toolError('service_unavailable', 'The plan\'s run limit could not be checked right now, so the workflow was not started. Try again shortly.', { reason });
    default:
      return null;
  }
}

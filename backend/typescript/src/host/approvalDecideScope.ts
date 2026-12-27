/**
 * ADR 0068 correction (2026-12-23) — the ROLE a decision on a PendingApproval
 * needs, stated once for every kind and read by both decide routes.
 *
 * Two questions, one file:
 *  - {@link assertDeciderScope} runs inside `castApprovalVote` on the member lane,
 *    always on. It asks whether the decider holds the kind's scope in the client
 *    the item belongs to, or in the workspace when it belongs to no client.
 *  - {@link requireApprovalRespond} is the routes' entry ask (`approvals:respond`),
 *    shared by `/approvals/:id/claim|reject` and `/reviews/:id/actions/:action`.
 *
 * A kind whose owner registered a check or a handler that states who decides is
 * `'owner'` here and is not asked twice. The table is a full Record, so a new host
 * kind does not compile until somebody writes down which of the two it is.
 */
import type { Request } from 'express';
import { OpenwopError } from '../types.js';
import type { DeciderIdentity } from './approvalIdentity.js';
import { listTenantMembers, resolveEffectiveAccess, resolveSubjectScopesUnion, type Scope } from './accessControlService.js';
import { featureApprovalKind } from './approvalKindRegistry.js';
import { approvalKindOwnsDecideAuthority, assertApprovalEligibility, getApproval, type HostApprovalKind, type PendingApproval } from './approvalService.js';
import { gateAclOf, isEligibleApprover, policyApproverRefs } from './approverResolution.js';
import { canonicalDecider, delegationOf, isConfiguredOperatorIssuerFor, isDelegatedSubject } from './delegatedSubject.js';
import { grantMayStandIn, isScopeRefusal, requireProtocolScope, tenantOwnerScopes, withdrawScopeChallenge } from './protocolAuthorization.js';
import { isOwnPersonalWorkspace, tenantOf } from './requestSubject.js';
import { runClientOrgOf } from './runClientOrg.js';
import { getOwned } from './workflowOwnership.js';

const RESPOND = 'approvals:respond';

/** What a decision needs: a scope checked here, or `'owner'` — the kind's own
 *  eligibility check or decision handler refuses everyone it should. */
const DECIDE_SCOPE = {
  'run-proposal': RESPOND,
  'campaign-spend': RESPOND,
  'commerce-spend': RESPOND,
  'compensation-action': RESPOND,
  // What proposing the merge needs (ADR 0627 D3).
  'contact-merge': 'workspace:write',
  'assistant-action': 'owner',
  'content-publish': 'owner',
  'strategy-activation': 'owner',
  'strategy-checkin': 'owner',
  'pm-scenario-select': 'owner',
  'warehouse-load': 'owner',
  'environment-promotion': 'owner',
  'dealer-registration': 'owner',
  'territory-model-transition': 'owner',
  'commission-statement': 'owner',
  'commerce-listing-publish': 'owner',
  'anon-surface-write': 'owner',
  'composed-workflow': 'owner',
  'claude-code-permission': 'owner',
  'campaign-change-set': 'owner',
  'email-campaign-send': 'owner',
  'playbook-rollout': 'owner',
  'creative-publish-review': 'owner',
  'funnel-publish': 'owner',
  'collab-proposal': 'owner',
} satisfies Record<HostApprovalKind, Scope | 'owner'>;

/** An unlisted kind reaches the run-proposal finalizer, so it needs that kind's scope. */
function decideScopeOf(kind: string | undefined): Scope | 'owner' {
  const k = kind ?? 'run-proposal';
  if (approvalKindOwnsDecideAuthority(k)) return 'owner'; // ADR 0910 D11 correction
  if (Object.prototype.hasOwnProperty.call(DECIDE_SCOPE, k)) return DECIDE_SCOPE[k as HostApprovalKind];
  return featureApprovalKind(k) ? 'owner' : RESPOND;
}

type ItemClient = { orgId: string } | { refused: string } | undefined;

/** The client an item belongs to: its own org, else the client its workflow or its
 *  run is for. `undefined` is a workspace item; `refused` is a run or a
 *  workflow whose client cannot be read, which only a workspace admin may decide. */
async function clientOf(approval: PendingApproval): Promise<ItemClient> {
  const { tenantId } = approval;
  let client: ItemClient;
  if (approval.orgId) client = { orgId: approval.orgId };
  else if (approval.compensationAction) client = await runClientOrgOf(tenantId, approval.compensationAction.runId);
  else if (approval.workflowId) {
    try {
      const orgId = (await getOwned(tenantId, approval.workflowId))?.clientOrgId;
      client = orgId ? { orgId } : undefined;
    } catch {
      client = { refused: 'workflow_unreadable' };
    }
  }
  // The root org of a workspace IS the workspace.
  return client && 'orgId' in client && client.orgId === tenantId ? undefined : client;
}

/** The scopes `subject` holds across the workspace — `credentialScopesIn`'s reading
 *  for a caller that has a subject but no request. */
async function workspaceScopes(tenantId: string, subject: string): Promise<readonly Scope[]> {
  if (subject.startsWith('bearer:')) return isConfiguredOperatorIssuerFor(subject, tenantId) ? tenantOwnerScopes(tenantId) : [];
  const union = await resolveSubjectScopesUnion(tenantId, subject);
  return union.basis === 'member' ? union.scopes : (await resolveEffectiveAccess(tenantId, { subject })).scopes;
}

/** Does `subject` hold `scope` for an item of `client`? A workspace admin passes
 *  every client, as on the client floor (`clientOrgGate`). A key is judged as an
 *  admin by its issuer and still needs `scope` in its own declaration. */
async function holdsForItem(tenantId: string, subject: string, scope: Scope, client: ItemClient): Promise<boolean> {
  const workspace = await workspaceScopes(tenantId, subject);
  if (client === undefined) return workspace.includes(scope);
  if (workspace.includes(scope)) {
    const person = await canonicalDecider(tenantId, subject);
    if (person && (await workspaceScopes(tenantId, person)).includes('host:members:manage')) return true;
  }
  if (!('orgId' in client)) return false;
  return (await resolveEffectiveAccess(tenantId, { subject, orgId: client.orgId })).scopes.includes(scope);
}

/** ADR 0755 D3 — where no member rows exist, membership is not the authority, and a
 *  key that EXPLICITLY declares `approvals:respond` is a responder by that. */
async function isDeclaredResponder(tenantId: string, subject: string): Promise<boolean> {
  const d = await delegationOf(subject);
  return d?.tenantId === tenantId && d.declaredScopes.includes(RESPOND) && (await listTenantMembers(tenantId)).length === 0;
}

async function anyOf(subjects: readonly string[], holds: (subject: string) => Promise<boolean>): Promise<boolean> {
  for (const s of subjects) if (await holds(s)) return true;
  return false;
}

/** Could `subject`, a member, decide this item by role? The question
 *  {@link assertDeciderScope} asks of a decider, for a kind that has to know whether
 *  someone ELSE could decide it. An `'owner'` kind answers that itself. */
export async function memberMayDecide(approval: PendingApproval, subject: string): Promise<boolean> {
  const scope = decideScopeOf(approval.kind);
  return scope !== 'owner' && holdsForItem(approval.tenantId, subject, scope, await clientOf(approval));
}

export interface DeciderFacts {
  tenantId: string;
  /** ADR 1355 — a role GRANTS, so only `ref` and `grantIds` are read here. */
  decider: DeciderIdentity | undefined;
  decidedByWildcardOperator?: boolean;
  decidedByPersonalOwner?: boolean;
}

/** Refuse (403 `forbidden_scope`) a member-lane decision whose decider does not hold
 *  the kind's scope. Runs after the kind's own eligibility check and never replaces it. */
export async function assertDeciderScope(ctx: DeciderFacts, approval: PendingApproval): Promise<void> {
  const scope = decideScopeOf(approval.kind);
  if (scope === 'owner' || ctx.decidedByWildcardOperator) return;
  // A key in its owner's personal workspace is still held to what it declares.
  if (ctx.decidedByPersonalOwner && !isDelegatedSubject(ctx.decider?.ref)) return;
  // A quorum vote is checked, vote by vote, in `evaluateQuorum`.
  if (scope === RESPOND && (approval.policy?.requiredApprovals ?? 1) > 1) return;
  // A spend row that names approver roles or groups: its eligibility check has decided.
  if (approval.kind === 'campaign-spend' && ((approval.policy?.approverRoleRefs?.length ?? 0) > 0 || (approval.policy?.approverGroupRefs?.length ?? 0) > 0)) return;

  const { tenantId } = ctx;
  const subjects = ctx.decider?.grantIds ?? [];
  const refs = policyApproverRefs(approval.policy);
  if (gateAclOf(refs).declared) {
    const org = approval.orgId ? { orgId: approval.orgId } : {};
    if (await anyOf(subjects, async (s) => (await isEligibleApprover(s, refs, { tenantId, ...org })).eligible)) return;
  }
  const client = await clientOf(approval);
  if (await anyOf(subjects, (s) => holdsForItem(tenantId, s, scope, client))) return;
  if (scope === RESPOND && (await anyOf(subjects, (s) => isDeclaredResponder(tenantId, s)))) return;
  throw new OpenwopError('forbidden_scope', `Missing required scope: ${scope}`, 403, { requiredScope: scope });
}

/**
 * The decide routes' entry ask: `approvals:respond`. When the membership half
 * refuses, it stands aside for whoever the item's own rule may let decide: an
 * approver the row names, anyone at all for an `'owner'` kind (its check or handler
 * refuses everyone it should, and a role that carries only that kind's right is a
 * real role), or a holder of the kind's scope as `assertDeciderScope` reads it.
 * `castApprovalVote` then makes the real decision. A key that did not declare
 * `approvals:respond` is refused either way, with the `'owner'` kind's own reason when
 * its check refuses that key too: declaring the scope would not help it.
 */
export async function requireApprovalRespond(req: Request, approvalId: string, decider: DeciderIdentity | undefined, outcome: 'approved' | 'rejected'): Promise<void> {
  try {
    await requireProtocolScope(req, RESPOND);
  } catch (err) {
    if (!isScopeRefusal(err)) throw err;
    const approval = await getApproval(approvalId);
    if (!approval || approval.tenantId !== tenantOf(req)) throw err;
    if (!grantMayStandIn(req, err, RESPOND)) {
      if (decideScopeOf(approval.kind) === 'owner') await assertKindAllows(req, approval, decider, outcome);
      throw err;
    }
    if (!(await mayPassEntry(approval, decider))) throw err;
    withdrawScopeChallenge(req);
  }
}

/** The kind's own check, asked as `castApprovalVote` asks it. */
async function assertKindAllows(req: Request, approval: PendingApproval, decider: DeciderIdentity | undefined, outcome: 'approved' | 'rejected'): Promise<void> {
  try {
    await assertApprovalEligibility(approval.tenantId, decider, approval, {
      isPersonalOwner: isOwnPersonalWorkspace(req), outcome,
    });
  } catch (reason) {
    withdrawScopeChallenge(req);
    throw reason;
  }
}

async function mayPassEntry(approval: PendingApproval, decider: DeciderIdentity | undefined): Promise<boolean> {
  if (gateAclOf(policyApproverRefs(approval.policy)).declared) return true;
  const scope = decideScopeOf(approval.kind);
  if (scope === 'owner') return true;
  const client = await clientOf(approval);
  return anyOf(decider?.grantIds ?? [], (s) => holdsForItem(approval.tenantId, s, scope, client));
}

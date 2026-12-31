/**
 * Campaign ops routes — host extension under `/v1/host/openwop-app/campaign-ops/*`
 * (ADR 0921 P0, ADR 0922 P0). No RFC, nothing advertised.
 *
 * Authority (ADR 0921 D2), fail-closed:
 *  - an AGENCY ADMIN holds `host:members:manage` on the workspace ROOT org row
 *    itself (or owns their personal workspace). This is an exact-row check, on
 *    purpose: the tenant-wide scope UNION (`callerHoldsTenantScope`) would make an
 *    admin of client A an agency admin. This also answers ADR 0921 Q1: a root
 *    admin's org-scoped access to a client with no row is NOT relied on.
 *  - ADDING a client also needs an OWNER in a shared tenant that has no
 *    membership-rooted workspace ({@link requireClientCreator}).
 *  - everyone else is judged on the exact CLIENT org row (`requireOrgScope`).
 *  - a client org with no `ClientAccount`, and a client the caller cannot read,
 *    are the same 404.
 */
import type { Request } from 'express';
import { liveSessionSidOf } from '../../middleware/auth.js';
import { requireSameSiteForSession } from '../../middleware/csrf.js';
import { OpenwopError } from '../../types.js';
import { requireOrgCreate } from '../../routes/accessControl.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { assertOrgScope, isMembershipRootedWorkspace, resolveEffectiveAccess, type Scope } from '../../host/accessControlService.js';
import { isDurableCaller, isPersonalTenantId } from '../../host/requestSubject.js';
import { isOrgScopeRefusal, publicBaseUrl, requireByokManage, requireFeatureEnabled, requireOrgScope, tenantOf } from '../featureRoute.js';
import { clientIp } from '../../host/clientIp.js';
import { suspendCollaboratorsForOrg } from '../../host/externalCollaborators.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { copyWorkspaceBrandKitToHouse, createClient, getClient, listClients, setUpHouseClient, updateClient } from './clientService.js';
import { addAsset, getAsset, listAssets, listPageCandidates, refreshAsset, removeAsset } from './assetService.js';
import { adapterFor } from './adapters/registry.js';
import { APPROVAL_POLICY_MODES, EXTERNAL_AGENTS_LEVELS, type ApprovalPolicyMode, type ClientAccount, type ClientMode, type ClientStatus, type ExternalAgentsAccess } from './types.js';
import { addApprover, countActiveApprovers, decideFromPortal, listApprovers, portalEnabled, revokeAllLinksForClient, revokeApprover, sendApprovalLinks } from './portal.js';
import { personalTenantOf } from '../../host/requestSubject.js';
import { answerQuestions, createRequest, editRequest, getRequest, listRequests } from './requestService.js';
import { diffOf, getChangeSet, listChangeSets, markStaleForRequest } from './changeSetService.js';
import { startChangeRequestRun } from './runLauncher.js';
import { auditOps, closeReviewsForPolicyChange, MAX_AGENCY_APPROVER_ROLES, namedRoleProblem, requestChangeSetApproval } from './approval.js';
import { shareCodeMailReady } from '../sharing/shareCodeMail.js';
import { getJob, listJobs, jobIdOf } from './execution.js';
import { AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL, applyPolicyChange, describePolicy, parsePolicyBody } from '../../host/autonomyPolicy/index.js';

import { deleteAgentBinding, listAgentBindings, pinsStoredKey, upsertAgentBinding } from './agentBindingService.js';
import {
  addClientNote, decideClientNoteProposal, listClientNoteProposals, listClientNotes, listClientRecall, purgeClientMemory, removeClientNote, updateClientNote,
  type ClientNoteProposalStatus,
} from './clientMemory.js';
import { getClientContextSources, setClientContextSources } from './clientContext.js';
import { getClientTeam } from './teamService.js';
import { listRunReadReceipts } from '../../host/memoryReadReceipts.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { runClientStamp } from '../../host/runClientOrg.js';
import { listCollections } from '../kb/kbService.js';
import { runClientSetup } from '../../host/clientSetup.js';
import { getToggleDefault } from '../../host/featureToggles/registry.js';

export const CAMPAIGN_OPS_TOGGLE = 'campaign-ops';
const LABEL = 'Campaign operations';
/** ADR 1278 — one live setup check per client per 30 s on this instance (it asks DNS
 *  and the providers; a double click must not do it twice). */
const SETUP_LIVE_COOLDOWN_MS = 30_000;
const setupLiveCheckedAt = new Map<string, number>();
export function __resetSetupCooldownForTest(): void { setupLiveCheckedAt.clear(); }

const BASE = '/host/openwop-app/campaign-ops';
const STATUSES: readonly ClientStatus[] = ['active', 'paused', 'archived'];
const MODES: readonly ClientMode[] = ['preview', 'live'];

async function callerUserId(req: Request): Promise<string> {
  return (await resolveCallerUser(req)).userId;
}

/** Who the client predicate judges, as plain facts, so a read with no request (ADR-1302)
 *  asks the same question the routes do. */
export interface ClientReader { userId?: string; personalTenant?: string; durable: boolean }

async function clientReaderOf(req: Request): Promise<ClientReader> {
  const personalTenant = personalTenantOf(req);
  const userId = await callerUserId(req).catch(() => undefined);
  return { ...(userId ? { userId } : {}), ...(personalTenant ? { personalTenant } : {}), durable: isDurableCaller(req) };
}

/** What an access read that FAILED (not one that refused) means: `refuse` reads as "no", as
 *  every client route answers; `throw` is for a read that must not show "no rows" instead. */
export type OnAccessFault = 'refuse' | 'throw';

async function holdsScope(tenantId: string, userId: string, orgId: string, scope: Scope, onFault: OnAccessFault): Promise<boolean> {
  try {
    await assertOrgScope(tenantId, userId, orgId, scope);
    return true;
  } catch (err) {
    if (onFault === 'throw' && !isOrgScopeRefusal(err)) throw err;
    return false;
  }
}

async function isAgencyAdminReader(tenantId: string, reader: ClientReader, onFault: OnAccessFault): Promise<boolean> {
  // An anon sandbox owns its personal tenant too, but it is not an agency admin.
  if (isPersonalTenantId(reader.personalTenant) && reader.personalTenant === tenantId) return reader.durable;
  if (!reader.userId) return false;
  return holdsScope(tenantId, reader.userId, tenantId, 'host:members:manage', onFault);
}

/** `host:members:manage` on the workspace ROOT row, exactly. */
export async function isAgencyAdmin(req: Request): Promise<boolean> {
  return isAgencyAdminReader(tenantOf(req), await clientReaderOf(req), 'refuse');
}

async function requireAgencyAdmin(req: Request): Promise<void> {
  if (!(await isAgencyAdmin(req))) {
    throw new OpenwopError('forbidden_scope', 'Only an agency admin can do this.', 403, { requiredScope: 'host:members:manage' });
  }
}

/**
 * Who may ADD a client: an agency admin and, in a shared tenant without a rooted
 * workspace (the SAML tenant), an owner. `createClient` makes the creator `owner`
 * of the new org. In a `ws:` workspace that is authority in that org only; in such
 * a tenant an owner row in ANY org counts tenant-wide, so an admin who added a
 * client became an owner of everything. Same rule as `POST /orgs`, not a copy.
 */
async function requireClientCreator(req: Request): Promise<void> {
  await requireAgencyAdmin(req);
  if (!isMembershipRootedWorkspace(tenantOf(req))) await requireOrgCreate(req, 'add a client here');
}

/**
 * The ONE client-access predicate (ADR 0921 D2): an agency admin, or `scope` on
 * the exact client org row. Every client route decides through it (via
 * `authorizeClient`), and so does the Campaign Studio home's client-request read
 * (`campaignAttention.ts`), so the home can never show a request its route would
 * refuse. Returns a checker so a read over many clients asks "agency admin?" once.
 */
export async function clientScopeChecker(req: Request): Promise<(orgId: string, scope: Scope) => Promise<boolean>> {
  return clientReaderScopeChecker(tenantOf(req), await clientReaderOf(req), 'refuse');
}

/** `clientScopeChecker` for a person already resolved. */
export async function clientReaderScopeChecker(tenantId: string, reader: ClientReader, onFault: OnAccessFault): Promise<(orgId: string, scope: Scope) => Promise<boolean>> {
  const admin = await isAgencyAdminReader(tenantId, reader, onFault);
  return async (orgId, scope) => {
    if (admin) return true;
    if (!reader.userId) return false;
    return holdsScope(tenantId, reader.userId, orgId, scope, onFault);
  };
}

/** The client of `req.params.orgId`, authorized for `scope`; 404 when it is not a client. */
export async function authorizeClient(req: Request, scope: Scope): Promise<{ client: ClientAccount; tenantId: string; userId: string }> {
  await requireFeatureEnabled(req, CAMPAIGN_OPS_TOGGLE, LABEL);
  const tenantId = tenantOf(req);
  const orgId = req.params.orgId;
  if (!(await (await clientScopeChecker(req))(orgId, scope))) {
    // Refused. The org-scope guard is asked again only to shape the refusal: a
    // missing scope on a client the caller CAN read is its 403; everything else
    // (no read, no such org, a guard that now passes) is the same fail-closed 404.
    try {
      await requireOrgScope(req, scope);
    } catch (err) {
      if (err instanceof OpenwopError && err.code === 'forbidden_scope' && scope !== 'workspace:read') {
        const canRead = (await resolveEffectiveAccess(tenantId, { subject: await callerUserId(req), orgId })).scopes.includes('workspace:read');
        if (canRead) throw err;
      }
    }
    throw new OpenwopError('not_found', 'Client not found.', 404, { orgId });
  }
  const userId = await callerUserId(req);
  const client = await getClient(tenantId, orgId);
  if (!client) throw new OpenwopError('not_found', 'Client not found.', 404, { orgId });
  return { client, tenantId, userId };
}

export function registerCampaignOpsRoutes(deps: RouteDeps): void {
  const { app } = deps;

  // ADR 0921 D5 — the switcher lists only the clients the caller can read.
  app.get(`${BASE}/clients`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, CAMPAIGN_OPS_TOGGLE, LABEL);
      const tenantId = tenantOf(req);
      const all = await listClients(tenantId);
      if (await isAgencyAdmin(req)) { res.json({ clients: all, agencyAdmin: true }); return; }
      const subject = await callerUserId(req);
      const visible: ClientAccount[] = [];
      for (const c of all) {
        const access = await resolveEffectiveAccess(tenantId, { subject, orgId: c.orgId });
        if (access.scopes.includes('workspace:read')) visible.push(c);
      }
      res.json({ clients: visible, agencyAdmin: false });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/clients`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, CAMPAIGN_OPS_TOGGLE, LABEL);
      await requireClientCreator(req);
      const body = (req.body ?? {}) as { name?: unknown; orgId?: unknown };
      const client = await createClient({
        tenantId: tenantOf(req),
        name: typeof body.name === 'string' ? body.name : '',
        ...(typeof body.orgId === 'string' && body.orgId ? { orgId: body.orgId } : {}),
        createdBy: await callerUserId(req),
      });
      res.status(201).json({ client });
    } catch (err) { next(err); }
  });

  // The house-client ADR — "Set up your own business". Gated like client creation.
  // Idempotent: a repeat returns the existing house client (200, created:false).
  // `copyBrandKit: true` also makes the one-time copy of the root org's brand.
  app.post(`${BASE}/house`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, CAMPAIGN_OPS_TOGGLE, LABEL);
      await requireClientCreator(req);
      const body = (req.body ?? {}) as { name?: unknown; copyBrandKit?: unknown };
      if (body.copyBrandKit !== undefined && typeof body.copyBrandKit !== 'boolean') {
        throw new OpenwopError('validation_error', 'copyBrandKit MUST be a boolean.', 400, { field: 'copyBrandKit' });
      }
      const tenantId = tenantOf(req);
      const createdBy = await callerUserId(req);
      const { client, created } = await setUpHouseClient({
        tenantId,
        createdBy,
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
      });
      const brandKit = body.copyBrandKit === true ? await copyWorkspaceBrandKitToHouse({ tenantId, createdBy }) : undefined;
      res.status(created ? 201 : 200).json({ client, created, ...(brandKit ? { brandKit } : {}) });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/clients/:orgId`, async (req, res, next) => {
    try {
      const { client } = await authorizeClient(req, 'workspace:read');
      res.json({ client });
    } catch (err) { next(err); }
  });

  // ADR 1278 (Campaign Studio PLT-01) — the client's guided setup: domain, brand,
  // tracking, sender and integrations, each checked by the feature that owns it
  // (host/clientSetup). The GET reads stored state only; the POST is "check now",
  // which may ask DNS and the providers, so it is a write and is spaced per client.
  const setupEnabled = (req: Request) => async (featureId: string): Promise<boolean> =>
    // A feature with no toggle is always on (the preflight's rule).
    getToggleDefault(featureId) ? requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false) : true;
  app.get(`${BASE}/clients/:orgId/setup`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ setup: await runClientSetup({ tenantId, orgId: req.params.orgId!, live: false }, setupEnabled(req)) });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/clients/:orgId/setup/check`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:write');
      const key = `${tenantId}\u0000${req.params.orgId!}`;
      const last = setupLiveCheckedAt.get(key) ?? 0;
      const wait = SETUP_LIVE_COOLDOWN_MS - (Date.now() - last);
      if (wait > 0) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        throw new OpenwopError('rate_limited', 'This client was just checked. Try again in a moment.', 429, { code: 'setup_check_cooldown', retryAfterSec: Math.ceil(wait / 1000) });
      }
      setupLiveCheckedAt.set(key, Date.now());
      res.json({ setup: await runClientSetup({ tenantId, orgId: req.params.orgId!, live: true, request: req }, setupEnabled(req)) });
    } catch (err) { next(err); }
  });

  // Status / mode / name. Switching to `live` is the client-level preview switch
  // (ADR 0926 D3), so it is an admin act on the client, never a run flag.
  app.patch(`${BASE}/clients/:orgId`, async (req, res, next) => {
    try {
      const { tenantId, userId, client: before } = await authorizeClient(req, 'host:members:manage');
      const body = (req.body ?? {}) as { status?: unknown; mode?: unknown; name?: unknown; approvalPolicy?: unknown; externalAgents?: unknown; agencyApproverRoles?: unknown };
      if (body.status !== undefined && !STATUSES.includes(body.status as ClientStatus)) {
        throw new OpenwopError('validation_error', `status MUST be one of ${STATUSES.join(', ')}.`, 400, { field: 'status' });
      }
      if (body.mode !== undefined && !MODES.includes(body.mode as ClientMode)) {
        throw new OpenwopError('validation_error', `mode MUST be one of ${MODES.join(', ')}.`, 400, { field: 'mode' });
      }
      if (body.approvalPolicy !== undefined && !APPROVAL_POLICY_MODES.includes(body.approvalPolicy as ApprovalPolicyMode)) {
        throw new OpenwopError('validation_error', `approvalPolicy MUST be one of ${APPROVAL_POLICY_MODES.join(', ')}.`, 400, { field: 'approvalPolicy' });
      }
      // ADR 0924 D4 — `client` needs the portal and someone at the client to decide.
      // P2b: `client_and_agency` also needs a working one-time-code lane, because
      // its links are always recipient-bound (review C3.1: no copy fallback).
      if (body.approvalPolicy === 'client' || body.approvalPolicy === 'client_and_agency') {
        if (!(await portalEnabled(tenantId))) {
          throw new OpenwopError('validation_error', 'Turn on the client approval portal first.', 409, { reason: 'portal_off' });
        }
        if ((await countActiveApprovers(tenantId, req.params.orgId)) === 0) {
          throw new OpenwopError('validation_error', 'Add a client approver first.', 409, { reason: 'no_client_approver' });
        }
        if (body.approvalPolicy === 'client_and_agency' && !(await shareCodeMailReady(tenantId, req.params.orgId))) {
          throw new OpenwopError('validation_error', 'Both-party approval sends each client a one-time code by email, and this workspace can’t send email yet. Set up email first.', 409, { reason: 'verification_unavailable' });
        }
      }
      // ADR 0962 D7 — what outside agents may do for this client (an admin act, like `mode`).
      if (body.externalAgents !== undefined && !EXTERNAL_AGENTS_LEVELS.includes(body.externalAgents as ExternalAgentsAccess)) {
        throw new OpenwopError('validation_error', `externalAgents MUST be one of ${EXTERNAL_AGENTS_LEVELS.join(', ')}.`, 400, { field: 'externalAgents' });
      }
      // GOV-01 (user decision 2026-12-18) — custom roles named to cast the agency's
      // vote for THIS client. Each must be a custom role of this client org that
      // can answer approvals and edit the client's work; anything else is refused
      // whole, so a list is never half-saved.
      let namedRoles: string[] | undefined;
      if (body.agencyApproverRoles !== undefined) {
        const raw = body.agencyApproverRoles;
        if (!Array.isArray(raw) || !raw.every((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200)) {
          throw new OpenwopError('validation_error', 'agencyApproverRoles MUST be a list of role ids.', 400, { field: 'agencyApproverRoles' });
        }
        namedRoles = [...new Set(raw)];
        if (namedRoles.length > MAX_AGENCY_APPROVER_ROLES) {
          throw new OpenwopError('validation_error', `A client can name at most ${MAX_AGENCY_APPROVER_ROLES} approver roles.`, 400, { field: 'agencyApproverRoles', reason: 'too_many' });
        }
        for (const roleId of namedRoles) {
          const problem = await namedRoleProblem(tenantId, req.params.orgId, roleId);
          if (problem) {
            const message = problem === 'built_in' ? 'Owner, admin and editor already vote for the agency. Name custom roles only.'
              : problem === 'missing_scope' ? 'That role cannot vote for the agency: it must be able to respond to approvals and to edit this client’s work.'
              : 'That role is not a custom role of this client.';
            throw new OpenwopError('validation_error', message, 400, { field: 'agencyApproverRoles', reason: `role_${problem}`, roleId });
          }
        }
      }
      const client = await updateClient(tenantId, req.params.orgId, {
        ...(namedRoles !== undefined ? { agencyApproverRoles: namedRoles } : {}),
        ...(body.externalAgents !== undefined ? { externalAgents: body.externalAgents as ExternalAgentsAccess } : {}),
        ...(body.status !== undefined ? { status: body.status as ClientStatus } : {}),
        ...(body.mode !== undefined ? { mode: body.mode as ClientMode } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(body.approvalPolicy !== undefined ? { approvalPolicy: body.approvalPolicy as ApprovalPolicyMode } : {}),
      });
      if (!client) throw new OpenwopError('not_found', 'Client not found.', 404, {});
      // ADR 0924 P2b (review § 3.1) — a review's policy is frozen when it opens, so
      // a policy change closes every open review of this client (`policy_changed`);
      // the agency regenerates the change to review it under the new rules.
      const rolesOf = (c: { agencyApproverRoles?: string[] }): string => [...(c.agencyApproverRoles ?? [])].sort().join('\n');
      const namedChanged = rolesOf(before) !== rolesOf(client);
      // GOV-01 — who votes for the agency is frozen into a review too, so a change
      // to the named roles closes open reviews the same way: a removed role must
      // not keep voting on a row opened under the old list.
      if (before.approvalPolicy !== client.approvalPolicy || namedChanged) {
        await closeReviewsForPolicyChange(tenantId, client.orgId, userId);
      }
      if (namedChanged) auditOps(tenantId, 'client.agency_approver_roles_changed', { orgId: client.orgId, by: userId, from: before.agencyApproverRoles ?? [], to: client.agencyApproverRoles ?? [] });
      // ADR 0921 Q2 — archiving a client ends every approval link it has out,
      // and (ADR 0958 D7) suspends its signed-in collaborators, so un-archiving
      // brings none back without an agency member reactivating them.
      if (client.status === 'archived') {
        await revokeAllLinksForClient(tenantId, client.orgId);
        await suspendCollaboratorsForOrg(tenantId, client.orgId, 'system:client-archived');
      }
      res.json({ client });
    } catch (err) { next(err); }
  });

  // ── ADR 0942 P0 — the client's default autonomy policy ──
  // The sub-toggle's parent is `campaign-orchestration` (ADR 0941 D5), so it is
  // AND-gated here in code as well.
  const requireAutonomyToggles = async (req: Request): Promise<void> => {
    await requireFeatureEnabled(req, 'campaign-orchestration', 'Campaign Studio');
    await requireFeatureEnabled(req, AUTONOMY_TOGGLE, AUTONOMY_TOGGLE_LABEL);
  };
  // AND-gated: campaign-ops (inside authorizeClient), then the
  // `campaign-orchestration.autonomy` sub-toggle. Reading needs workspace:read on
  // the client; setting it is an agency-admin act in either direction (D9), and
  // a loosen is audited and tells the client org's admins.

  app.get(`${BASE}/clients/:orgId/autonomy-default`, async (req, res, next) => {
    try {
      const { tenantId, client } = await authorizeClient(req, 'workspace:read');
      await requireAutonomyToggles(req);
      res.json(await describePolicy(tenantId, client.orgId));
    } catch (err) { next(err); }
  });

  app.put(`${BASE}/clients/:orgId/autonomy-default`, async (req, res, next) => {
    try {
      const { tenantId, client, userId } = await authorizeClient(req, 'workspace:read');
      await requireAutonomyToggles(req);
      await requireAgencyAdmin(req);
      const { input, ifMatch } = parsePolicyBody(req.body);
      const result = await applyPolicyChange({
        tenantId, orgId: client.orgId, input, ...(ifMatch !== undefined ? { ifMatch } : {}), actor: userId,
        authorize: async () => { /* agency admin, checked above, may move the default either way */ },
      });
      res.json({ ...(await describePolicy(tenantId, client.orgId)), direction: result.direction, loosened: result.loosened });
    } catch (err) { next(err); }
  });

  // ── Client memory (ADR 0944 D4) ──
  // Curated notes are the trusted lane into the client's shared agent memory:
  // read on `workspace:read`, written and removed on `workspace:write` of THAT
  // client. Agent proposals wait outside memory until a person decides them.

  app.get(`${BASE}/clients/:orgId/memory/notes`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ notes: await listClientNotes(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/clients/:orgId/memory/notes`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const { id } = await addClientNote(tenantId, req.params.orgId, (req.body as { content?: unknown } | undefined)?.content, userId);
      res.status(201).json({ noteId: id });
    } catch (err) { next(err); }
  });

  // AGT-15 — edit a note in place. `expectedContent` is the text the editor saw:
  // a note someone else changed meanwhile is a 409, never a silent overwrite.
  app.patch(`${BASE}/clients/:orgId/memory/notes/:noteId`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const body = (req.body ?? {}) as { content?: unknown; expectedContent?: unknown };
      const out = await updateClientNote(tenantId, req.params.orgId, req.params.noteId, body.content, userId,
        typeof body.expectedContent === 'string' ? body.expectedContent : undefined);
      if (!out) throw new OpenwopError('not_found', 'Note not found.', 404, { noteId: req.params.noteId });
      res.json({ note: out.note, recallUpdated: out.recallUpdated });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/clients/:orgId/memory/notes/:noteId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:write');
      const out = await removeClientNote(tenantId, req.params.orgId, req.params.noteId);
      if (!out.removed) throw new OpenwopError('not_found', 'Note not found.', 404, { noteId: req.params.noteId });
      // A durable delete whose recall index lagged is reported, never a bare 204.
      if (!out.recallCleared) { res.json({ recallCleared: false }); return; }
      res.status(204).end();
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/clients/:orgId/memory/proposals`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const status = typeof req.query.status === 'string' && ['pending', 'approved', 'rejected'].includes(req.query.status)
        ? req.query.status as ClientNoteProposalStatus : undefined;
      res.json({ proposals: await listClientNoteProposals(tenantId, req.params.orgId, status) });
    } catch (err) { next(err); }
  });

  // ADR 0944 D4 — what the agents wrote (turn summaries, untrusted), for review.
  app.get(`${BASE}/clients/:orgId/memory/recall`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ entries: await listClientRecall(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  // ADR 0944 D8 — client off-boarding: empty this client's memory everywhere.
  // An agency-admin act (it destroys a client's institutional memory).
  app.delete(`${BASE}/clients/:orgId/memory`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      await requireAgencyAdmin(req);
      res.json({ report: await purgeClientMemory(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  // ADR 0944 D5 — which of the client's knowledge collections its campaign
  // agents search (Q5: an explicit list, never "every collection in the org").
  app.get(`${BASE}/clients/:orgId/memory/sources`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:read');
      // Preserve the KB service's subject gate for project-bound collections.
      const available = (await listCollections(tenantId, req.params.orgId, { subject: userId })).map((c) => ({ collectionId: c.collectionId, name: c.name }));
      const readable = new Set(available.map((c) => c.collectionId));
      res.json({ collectionIds: (await getClientContextSources(tenantId, req.params.orgId)).filter((id) => readable.has(id)), available });
    } catch (err) { next(err); }
  });

  app.put(`${BASE}/clients/:orgId/memory/sources`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const ids = await setClientContextSources(tenantId, req.params.orgId, (req.body as { collectionIds?: unknown } | undefined)?.collectionIds, userId);
      res.json({ collectionIds: ids });
    } catch (err) { next(err); }
  });

  // ADR 0944 D6 — "what did the agent recall?": a client run's read receipts
  // (ids and a content hash, never content). Only this client's receipts.
  app.get(`${BASE}/clients/:orgId/runs/:runId/memory-receipts`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const run = await hostExtStorage().getRun(req.params.runId);
      const client = runClientStamp(run?.metadata);
      if (!run || run.tenantId !== tenantId || !client || 'refused' in client || client.orgId !== req.params.orgId) {
        throw new OpenwopError('not_found', 'Run not found.', 404, { runId: req.params.runId });
      }
      const rows = (await listRunReadReceipts(tenantId, req.params.runId)).filter((r) => r.orgId === req.params.orgId);
      res.json({ receipts: rows.map(({ key: _key, ...r }) => r) });
    } catch (err) { next(err); }
  });

  for (const decision of ['approve', 'reject'] as const) {
    app.post(`${BASE}/clients/:orgId/memory/proposals/:proposalId/${decision}`, async (req, res, next) => {
      try {
        const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
        res.json({ proposal: await decideClientNoteProposal(tenantId, req.params.orgId, req.params.proposalId, decision, userId) });
      } catch (err) { next(err); }
    });
  }

  // ── Change requests and change sets (ADR 0923) ──

  const launch = async (req: Request, tenantId: string, orgId: string, requestId: string, version: number, userId: string): Promise<string> =>
    startChangeRequestRun({ storage: deps.storage, hostSuite: deps.hostSuite }, {
      tenantId, orgId, requestId, version, causedBy: userId,
      ...(personalTenantOf(req) ? { personalTenant: personalTenantOf(req) } : {}),
    });

  app.get(`${BASE}/clients/:orgId/requests`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ requests: await listRequests(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  /** ADR 0923 D1/D3 — a new request. A duplicate is stored and NOT executed
   *  unless the body carries `overrideDuplicate: { reason }`. */
  app.post(`${BASE}/clients/:orgId/requests`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const override = body.overrideDuplicate && typeof body.overrideDuplicate === 'object'
        ? (body.overrideDuplicate as { reason?: unknown }).reason : undefined;
      if (body.overrideDuplicate !== undefined && (typeof override !== 'string' || !override.trim())) {
        throw new OpenwopError('validation_error', 'Overriding a duplicate needs a reason.', 400, { field: 'overrideDuplicate.reason' });
      }
      const request = await createRequest({
        tenantId, orgId: req.params.orgId, text: body.text, assetIds: body.assetIds,
        ...(typeof body.campaignId === 'string' && body.campaignId ? { campaignId: body.campaignId } : {}),
        createdBy: userId,
        ...(typeof override === 'string' ? { overrideDuplicate: { reason: override } } : {}),
      });
      if (request.status === 'duplicate') { res.status(200).json({ request, duplicate: true }); return; }
      const runId = await launch(req, tenantId, req.params.orgId, request.requestId, request.version, userId);
      res.status(202).json({ request: (await getRequest(tenantId, req.params.orgId, request.requestId)) ?? request, runId });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/clients/:orgId/requests/:requestId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const request = await getRequest(tenantId, req.params.orgId, req.params.requestId);
      if (!request) throw new OpenwopError('not_found', 'Request not found.', 404, { requestId: req.params.requestId });
      const changeSet = request.changeSetId ? await getChangeSet(tenantId, req.params.orgId, request.changeSetId) : null;
      res.json({ request, changeSet });
    } catch (err) { next(err); }
  });

  /** ADR 0923 D1 — an edit is a new version; the old change set goes stale. */
  app.patch(`${BASE}/clients/:orgId/requests/:requestId`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { before, after } = await editRequest(tenantId, req.params.orgId, req.params.requestId, { text: body.text, ...(body.assetIds !== undefined ? { assetIds: body.assetIds } : {}) }, userId);
      await markStaleForRequest(tenantId, req.params.orgId, before.changeSetId);
      const runId = await launch(req, tenantId, req.params.orgId, after.requestId, after.version, userId);
      res.status(202).json({ request: (await getRequest(tenantId, req.params.orgId, after.requestId)) ?? after, runId });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/clients/:orgId/requests/:requestId/answers`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const request = await answerQuestions(tenantId, req.params.orgId, req.params.requestId, (req.body ?? {}).answers, userId);
      const runId = await launch(req, tenantId, req.params.orgId, request.requestId, request.version, userId);
      res.status(202).json({ request: (await getRequest(tenantId, req.params.orgId, request.requestId)) ?? request, runId });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/clients/:orgId/change-sets`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ changeSets: await listChangeSets(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  /** ADR 0923 D7 — the change set with its per-asset field diff. */
  app.get(`${BASE}/clients/:orgId/change-sets/:changeSetId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const changeSet = await getChangeSet(tenantId, req.params.orgId, req.params.changeSetId);
      if (!changeSet) throw new OpenwopError('not_found', 'Change set not found.', 404, { changeSetId: req.params.changeSetId });
      res.json({ changeSet, diff: await diffOf(tenantId, changeSet) });
    } catch (err) { next(err); }
  });

  /** ADR 0924 — send a proposed change set to review (opens its one approval row). */
  app.post(`${BASE}/clients/:orgId/change-sets/:changeSetId/request-approval`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      // GOV-05 — an optional due time for this one review (`dueAt`, ISO 8601).
      const body = (req.body ?? {}) as Record<string, unknown>;
      const out = await requestChangeSetApproval(tenantId, req.params.orgId, req.params.changeSetId, userId, { dueAt: body.dueAt });
      res.status(201).json({ changeSet: out.changeSet, approvalId: out.approval.approvalId, approval: { status: out.approval.status, changeSetHash: out.approval.changeSetHash } });
    } catch (err) { next(err); }
  });

  // ── Client approvers and the portal (ADR 0924 D5, P1) ──

  app.get(`${BASE}/clients/:orgId/approvers`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ approvers: await listApprovers(tenantId, req.params.orgId), portalEnabled: await portalEnabled(tenantId) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/clients/:orgId/approvers`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'host:members:manage');
      if (!(await portalEnabled(tenantId))) {
        throw new OpenwopError('validation_error', 'Turn on the client approval portal first.', 409, { reason: 'portal_off' });
      }
      const body = (req.body ?? {}) as { email?: unknown; displayName?: unknown };
      const approver = await addApprover({ tenantId, orgId: req.params.orgId, email: body.email, displayName: body.displayName, createdBy: userId });
      res.status(201).json({ approver });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/clients/:orgId/approvers/:approverId`, async (req, res, next) => {
    try {
      const { tenantId, userId, client } = await authorizeClient(req, 'host:members:manage');
      const approver = await revokeApprover(tenantId, client, req.params.approverId, userId);
      if (!approver) throw new OpenwopError('not_found', 'Approver not found.', 404, {});
      res.json({ approver });
    } catch (err) { next(err); }
  });

  /** Mint one link per active approver for an in-review change set and email it
   *  (ADR 0924 P2c: recipient-bound with a one-time code when the workspace can
   *  send one; the copy fallback otherwise). Each link's delivery is returned. The
   *  sender is the agency authority the approved change is written under. */
  app.post(`${BASE}/clients/:orgId/change-sets/:changeSetId/approval-links`, async (req, res, next) => {
    try {
      const { tenantId, userId, client } = await authorizeClient(req, 'workspace:write');
      const links = await sendApprovalLinks({ tenantId, client, changeSetId: req.params.changeSetId, sentBy: userId, baseUrl: publicBaseUrl(req) });
      res.status(201).json({ links });
    } catch (err) { next(err); }
  });

  // The client approver's decision. Public (PUBLIC_PATH_PREFIXES); the token is
  // the authority and the source of tenant, org and change set. The package
  // itself is read through the sharing viewer (`/shared/:token`).
  app.post('/host/openwop-app/public-campaign-approval/:token/decision', requireSameSiteForSession(), async (req, res, next) => {
    try {
      // ADR 0924 P2c — the browser session a recipient-bound link was verified on
      // (ADR 1141 D2, the same `sid` the sharing viewer reads).
      const sid = await liveSessionSidOf(req);
      res.json(await decideFromPortal({ token: req.params.token, ip: clientIp(req), body: req.body, deps: { storage: deps.storage, hostSuite: deps.hostSuite }, ...(sid ? { viewer: { sid } } : {}) }));
    } catch (err) { next(err); }
  });

  // ── Jobs (ADR 0925) ──

  app.get(`${BASE}/clients/:orgId/jobs`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ jobs: await listJobs(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/clients/:orgId/jobs/:jobId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const job = await getJob(tenantId, req.params.orgId, req.params.jobId);
      if (!job) throw new OpenwopError('not_found', 'Job not found.', 404, { jobId: req.params.jobId });
      res.json({ job });
    } catch (err) { next(err); }
  });

  /** The job an approval produced (the inbox follows the approval to its job). */
  app.get(`${BASE}/clients/:orgId/approvals/:approvalId/job`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const job = await getJob(tenantId, req.params.orgId, jobIdOf(tenantId, req.params.approvalId));
      res.json({ job: job ?? null });
    } catch (err) { next(err); }
  });

  // ── Agent bindings (ADR 0943 D2) ──
  // A client's replacement for an agent a chain pins. Frozen into each run at
  // start; editing one never changes a run that already exists.

  app.get(`${BASE}/clients/:orgId/agent-bindings`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ bindings: await listAgentBindings(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  /** ADR 0943 P4 — the Team tab: each role, the agent it runs as for this client,
   *  and the last workspace eval. `canEdit` is decided HERE with the write
   *  predicate the PUT/DELETE routes use, never inferred by the browser. */
  app.get(`${BASE}/clients/:orgId/team`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:read');
      const canEdit = await authorizeClient(req, 'workspace:write').then(() => true, () => false);
      res.json({ ...(await getClientTeam(tenantId, req.params.orgId, { userId })), canEdit });
    } catch (err) { next(err); }
  });

  /** Create or replace the binding for one (pin, workflow?, node?) scope. A
   *  binding that pins a stored key spends the agency's key, so it also needs
   *  the ONE BYOK write predicate (`requireByokManage`, ADR 0943 D6). */
  app.put(`${BASE}/clients/:orgId/agent-bindings`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      if (pinsStoredKey(req.body)) await requireByokManage(req);
      const binding = await upsertAgentBinding({ tenantId, orgId: req.params.orgId, body: req.body, updatedBy: userId });
      res.json({ binding });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/clients/:orgId/agent-bindings/:bindingId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:write');
      if (!(await deleteAgentBinding(tenantId, req.params.orgId, req.params.bindingId))) {
        throw new OpenwopError('not_found', 'Binding not found.', 404, { bindingId: req.params.bindingId });
      }
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ── Assets (ADR 0922 D1) ──

  app.get(`${BASE}/clients/:orgId/assets`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const campaignId = typeof req.query.campaignId === 'string' && req.query.campaignId ? req.query.campaignId : undefined;
      res.json({ assets: await listAssets(tenantId, req.params.orgId, campaignId) });
    } catch (err) { next(err); }
  });

  /** CC-OPS-1 — the client org's CMS pages that can be registered, with their editable field paths. */
  app.get(`${BASE}/clients/:orgId/asset-candidates`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      res.json({ pages: await listPageCandidates(tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/clients/:orgId/assets`, async (req, res, next) => {
    try {
      const { tenantId, userId } = await authorizeClient(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const asset = await addAsset({
        tenantId,
        orgId: req.params.orgId,
        destination: body.destination,
        locator: body.locator,
        label: body.label,
        editableFields: body.editableFields,
        ...(typeof body.campaignId === 'string' && body.campaignId ? { campaignId: body.campaignId } : {}),
        createdBy: userId,
      });
      res.status(201).json({ asset });
    } catch (err) { next(err); }
  });

  /** The asset plus a CURRENT read of its target (fields, version, hash). */
  app.get(`${BASE}/clients/:orgId/assets/:assetId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:read');
      const asset = await getAsset(tenantId, req.params.orgId, req.params.assetId);
      if (!asset) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      const snapshot = await adapterFor(asset.destination)?.read(asset, { tenantId });
      res.json({ asset, current: snapshot ?? null });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/clients/:orgId/assets/:assetId/refresh`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:write');
      res.json({ asset: await refreshAsset(tenantId, req.params.orgId, req.params.assetId) });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/clients/:orgId/assets/:assetId`, async (req, res, next) => {
    try {
      const { tenantId } = await authorizeClient(req, 'workspace:write');
      if (!(await removeAsset(tenantId, req.params.orgId, req.params.assetId))) {
        throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      }
      res.status(204).end();
    } catch (err) { next(err); }
  });
}

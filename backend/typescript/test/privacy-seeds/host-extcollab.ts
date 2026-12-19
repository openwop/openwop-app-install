/** ADR 1227 P1 — the subject as an outside collaborator on a client project
 *  (ADR 0958, ADR 1099, ADR 1197): their collaborator record, its binding to
 *  their account, a grant they issued to someone else, their conversation with
 *  the project agent and a file they attached, with its read text.
 *
 *  The collaborator record, grants and invites go through the admin's routes;
 *  the binding, turn memory and attachment go through the services the
 *  collaborator's own doors call (`bindCollaborator` at accept,
 *  `appendTurnExchange` after an answered turn, `storeAttachment` and
 *  `readAttachmentText` on a checked grant use), because the seeds hold only the
 *  admin's session. */
import { saveConfig } from '../../src/host/featureToggles/service.js';
import { getToggleDefault } from '../../src/host/featureToggles/registry.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../../src/features/projects/clientPortal.js';
import { bindCollaborator, getCollaborator, getGrant, grantAccess, type GrantUse } from '../../src/host/externalCollaborators.js';
import { appendTurnExchange } from '../../src/host/collaboratorTurnMemory.js';
import { readAttachmentText, storeAttachment } from '../../src/host/collabAttachments.js';
import { canary, expectStatus, type Evidence, type PrivacySeed, type SeedContext } from './kit.js';

let portalOn = false;
async function portal(): Promise<void> {
  if (portalOn) return;
  for (const id of ['users', PROJECTS_CLIENT_PORTAL_TOGGLE]) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'prv5-seed');
  }
  portalOn = true;
}

interface Invited { collaborator: { collaboratorId: string } }
interface Granted { grant: { grantId: string } }

async function invite(ctx: SeedContext, orgId: string, email: string, displayName: string): Promise<string> {
  const r = await ctx.admin.post<Invited>(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators`, { kind: 'client-stakeholder', email, displayName });
  expectStatus('invite collaborator', r, 201);
  const id = r.body?.collaborator.collaboratorId;
  if (!id) throw new Error('invite: no collaborator id');
  return id;
}

/** Run `fn` with unscanned uploads allowed (no scanner in the test host). */
async function unscanned<T>(fn: () => Promise<T>): Promise<T> {
  const prior = process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
  process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = 'true';
  try { return await fn(); } finally {
    if (prior === undefined) delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL; else process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = prior;
  }
}

/** A client project in `orgId`, and the subject's collaborator record on it
 *  with an admin-issued grant to the project. The record is bound to their
 *  account only in the home workspace: a bound record in ANY agency is erased
 *  when the person is erased in their home tenant (ADR 0958 D2), so the other
 *  workspace's copy stays unbound, the agency's record for their email that only
 *  that agency's erasure reaches. */
async function subjectOnProject(ctx: SeedContext, orgId: string, displayName: string): Promise<{ projectId: string; collaboratorId: string; grantId: string }> {
  await portal();
  const { tenantId, userId, email } = ctx.subject;
  const p = await ctx.admin.post<{ id: string }>('/host/openwop-app/projects', { orgId, name: 'PRV-5 kitchen' });
  expectStatus('create project', p, 201);
  const projectId = p.body?.id;
  if (!projectId) throw new Error('project: no id');
  const collaboratorId = await invite(ctx, orgId, email, displayName);
  if (ctx.role === 'home') await bindCollaborator(tenantId, orgId, collaboratorId, userId);
  const g = await ctx.admin.post<Granted>(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators/${collaboratorId}/grants`, { resource: { kind: 'project', id: projectId }, actions: ['view', 'comment'], expiresInDays: 30 });
  expectStatus('grant the subject', g, 201);
  const grantId = g.body?.grant.grantId;
  if (!grantId) throw new Error('grant: no id');
  return { projectId, collaboratorId, grantId };
}

export const extCollabSeed: PrivacySeed = {
  id: 'host-extcollab',
  owner: 'host',
  covers: ['extcollab:c', 'extcollab:bound', 'extcollab:g'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const { projectId, collaboratorId } = await subjectOnProject(ctx, orgId, ctx.canary('extcollab:c'));
    // A grant the subject issued, as an agency member, to another collaborator.
    const vendor = await invite(ctx, orgId, `prv5-vendor-${ctx.probe('extcollab:c')}@outside.test`, 'Oak Builders');
    const issued = await grantAccess({ tenantId, orgId, collaboratorId: vendor, resource: { kind: 'project', id: projectId }, actions: ['view'], expiresInDays: 30, createdBy: userId });
    const out: Evidence[] = [canary(ctx, 'extcollab:c'), { namespace: 'extcollab:g', kind: 'subject', probe: issued.grantId }];
    // The bound index row is {key: userId::collaboratorId, boundUserId,
    // collaboratorId, tenantId}; the export returns the collaborator id.
    if (ctx.role === 'home') out.push({ namespace: 'extcollab:bound', kind: 'subject', probe: collaboratorId });
    return out;
  },
};

/** The subject's conversation with a project's agent and a file they attached
 *  to it, with its read text. Its own client org: one live collaborator record
 *  per email per org. */
export const collabPortalContentSeed: PrivacySeed = {
  id: 'host-collab-portal-content',
  owner: 'host',
  covers: ['collab:turn:memory', 'collab:attachment', 'collab:attachment-text'],
  async run(ctx) {
    const { tenantId } = ctx.subject;
    const org = await ctx.admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'PRV-5 client' });
    expectStatus('create client org', org, 201);
    const orgId = org.body?.orgId;
    if (!orgId) throw new Error('client org: no id');
    const { projectId, collaboratorId, grantId } = await subjectOnProject(ctx, orgId, 'The subject');
    await appendTurnExchange({ grantId, tenantId, orgId, collaboratorId, collaboratorText: `please pass this on ${ctx.canary('collab:turn:memory')}`, agentText: 'Sent to the firm.' });
    const grant = await getGrant(tenantId, orgId, grantId);
    const collaborator = await getCollaborator(tenantId, orgId, collaboratorId);
    if (!grant || !collaborator) throw new Error('grant or collaborator unreadable');
    const use: GrantUse = { tenantId, orgId, grant, collaborator };
    const csv = `item,note\ntile,${ctx.canary('collab:attachment-text')}\n`;
    const { attachment } = await unscanned(() => storeAttachment(use, { name: `${ctx.canary('collab:attachment')}.csv`, contentType: 'text/csv', contentBase64: Buffer.from(csv, 'utf8').toString('base64') }));
    await readAttachmentText({ tenantId, orgId, resourceKind: 'project', resourceId: projectId, grantId, collaboratorId }, attachment.attachmentId);
    return [canary(ctx, 'collab:turn:memory'), canary(ctx, 'collab:attachment'), canary(ctx, 'collab:attachment-text')];
  },
};

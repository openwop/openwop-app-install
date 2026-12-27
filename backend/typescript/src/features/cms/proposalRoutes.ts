/**
 * ADR 1368 D3 — reading the assistant's suggestions for a page, and deciding on them.
 * Each person sees and decides only what they asked for. Accepting is a save of the page
 * by that person: same right, same rules, same approval gate as typing the change.
 */
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { onOrgDeleted, resolveEffectiveAccess } from '../../host/accessControlService.js';
import { registerConversationFocusKind } from '../../host/conversationFocus.js';
import { ownConversationsOn } from '../../host/conversationStore.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { requireFeatureEnabled } from '../featureRoute.js';
import { requireCmsScope } from './cmsScope.js';
import { getContentLanguageSettings, getLocaleGrant, orgOfPage, updatePage } from './cmsService.js';
import { personSaveRules } from './pageSave.js';
import { decideProposal, listProposals } from './proposalService.js';
import { deleteProposalsWhere } from './proposalStore.js';

export const ASSISTANT_TOGGLE = 'cms-page-assistant';

const ids = (v: unknown, field: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 100 || v.some((x) => typeof x !== 'string')) throw new OpenwopError('validation_error', `\`${field}\` must be a list of change ids.`, 400, { field });
  return v as string[];
};

/** The page a conversation sits beside. Kept to the readers of the page and to the toggle;
 *  registered when this file loads, as `registerConversationFocusKind` asks. */
export const PAGE_FOCUS = 'cms.page';
registerConversationFocusKind({
  kind: PAGE_FOCUS, featureId: 'cms', label: 'page', parts: true,
  authorize: async ({ tenantId, actingUserId }, pageId) => {
    if (!(await resolveOne(ASSISTANT_TOGGLE, { tenantId, userId: actingUserId }))?.enabled) return false;
    const orgId = await orgOfPage(tenantId, pageId);
    return !!orgId && (await resolveEffectiveAccess(tenantId, { subject: actingUserId, orgId })).scopes.includes('workspace:read');
  },
});

export function registerProposalOrgDeletedHook(): void {
  onOrgDeleted('cms.proposals', (d) => deleteProposalsWhere(d.tenantId, (p) => p.orgId === d.orgId), { collections: ['cms:proposal'] });
}

export function registerProposalRoutes({ app, storage }: RouteDeps): void {
  const BASE = '/host/openwop-app/cms/orgs/:orgId/pages/:pageId/proposals';
  const on = async (req: Request): Promise<void> => void await requireFeatureEnabled(req, ASSISTANT_TOGGLE, 'The page assistant');

  app.get(BASE, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      await on(req);
      const found = await listProposals(tenantId, orgId, req.params.pageId, user.userId);
      // The conversation this person had about this page: only one that was really started.
      let conversationId: string | undefined;
      for (const m of await ownConversationsOn(tenantId, user.userId, { kind: PAGE_FOCUS, id: req.params.pageId })) {
        if (await storage.getChatSession(tenantId, m.conversationId)) { conversationId = m.conversationId; break; }
      }
      res.json({ proposals: found, ...(conversationId ? { conversationId } : {}) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/:proposalId/decide`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      await on(req);
      const body = (req.body ?? {}) as { accept?: unknown; reject?: unknown };
      const { baseLocale } = await getContentLanguageSettings(tenantId, orgId);
      const grant = await getLocaleGrant(tenantId, orgId, user.userId);
      res.json(await decideProposal(
        { tenantId, orgId, userId: user.userId }, req.params.pageId, req.params.proposalId,
        { accept: ids(body.accept, 'accept'), reject: ids(body.reject, 'reject') },
        (page, sections, p) => updatePage(tenantId, orgId, page.pageId, { sections, baseLocale }, user.userId, {
          expectedVersion: page.version,
          agent: { source: 'accepted', acceptedBy: user.userId, ...(p.agentId ? { agentId: p.agentId } : {}) },
          ...personSaveRules(req, { tenantId, orgId }, grant, sections, baseLocale),
        }),
      ));
    } catch (err) { next(err); }
  });
}

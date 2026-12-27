/**
 * ADR-1320 P1 — bring in a page by its address, in two calls:
 *   POST …/page-import         read it and propose a page (stores nothing)
 *   POST …/page-import/accept  create the draft from what the person kept (safe to repeat)
 * Both need `workspace:write` and `rightsConfirmed: true`. There is no agent tool or node:
 * confirming rights is a person's act.
 */
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { takeShared } from '../../host/sharedRateLimit.js';
import { OpenwopError } from '../../types.js';
import { requireCmsScope } from './cmsScope.js';
import { getLocaleGrant } from './cmsService.js';
import { acceptPageImport, confirmedAddress, proposePageImport, type ImportActor } from './pageImport.js';

export const PAGE_IMPORTS_PER_HOUR = 10;

async function importer(req: Request): Promise<ImportActor> {
  const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
  // ADR 0205 D1 — a translator edits overlays only, the rule every page create follows.
  const grant = await getLocaleGrant(tenantId, orgId, user.userId);
  if (grant) throw new OpenwopError('forbidden_scope', 'Your translator grant covers locale overlays only.', 403, { grantedLocales: grant.locales });
  return { tenantId, orgId, userId: user.userId };
}

async function spend(actor: ImportActor, scope: string): Promise<void> {
  const take = await takeShared({ scope, key: `${actor.tenantId}:${actor.userId}`, limit: PAGE_IMPORTS_PER_HOUR, windowS: 3600, failure: 'closed' });
  if (!take.allowed) throw new OpenwopError('rate_limited', `You can bring in ${PAGE_IMPORTS_PER_HOUR} pages an hour. Try again later.`, 429, { retryAfterS: take.retryAfterS });
}

const bodyOf = (req: Request): Record<string, unknown> => (req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {});

export function registerPageImportRoutes({ app }: RouteDeps): void {
  const BASE = '/host/openwop-app/cms/orgs/:orgId/page-import';

  app.post(BASE, async (req, res, next) => {
    try {
      const actor = await importer(req);
      const address = confirmedAddress(bodyOf(req));
      await spend(actor, 'cms.page-import.read');
      res.json(await proposePageImport(actor, address));
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/accept`, async (req, res, next) => {
    try {
      const actor = await importer(req);
      const address = confirmedAddress(bodyOf(req));
      await spend(actor, 'cms.page-import.accept');
      const accepted = await acceptPageImport(actor, address, bodyOf(req));
      res.status(accepted.repeated ? 200 : 201).json(accepted);
    } catch (err) { next(err); }
  });
}

/**
 * Memory auto-extraction consent routes (ADR 0120 Phase 1, ADR 0982 D2) — host-extension.
 * Self-service opt-in for the CALLER's own memory:
 *   GET    /v1/host/openwop-app/profiles/me/memory-extraction → { granted, updatedAt, available }
 *   PUT    …                                                   → grant (opt in)
 *   DELETE …                                                   → revoke (opt out)
 *
 * The caller is resolved through `resolveCallerUser`, the same door Personal Memory uses, so an
 * anonymous caller is refused 401 (they could never open what extraction writes), and the grant
 * is keyed on the person's HOME tenant and canonical `User.userId` from whichever workspace they
 * are in. That is the key the extraction lane reads (`extractionBinding.ts`).
 *
 * `available` is true only when the home tenant is a personal `user:` tenant, because only those
 * can ever extract (ADR 0982 D1). Opting in while unavailable is refused 409 rather than filing a
 * grant that can never act. `resolveCallerUser` can create the canonical row and fold an IdP email
 * (ADR 0982 A9); Personal Memory pays the same on the same page.
 *
 * @see docs/adr/0982-memory-extraction-closed-world-personal-lane.md
 * @see docs/adr/0120-chat-memory-auto-extraction.md
 */
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { extractionFeatureOn, MEMORY_AUTO_EXTRACT_LABEL, MEMORY_AUTO_EXTRACT_TOGGLE } from './toggle.js';
import { getExtractionGrant, setExtractionGrant } from './grantService.js';

const PATH = '/host/openwop-app/profiles/me/memory-extraction';

/** ADR 0982 D1 — only a personal `user:` home tenant can ever run the extraction lane. */
const extractionAvailable = (homeTenant: string): boolean => homeTenant.startsWith('user:');

/**
 * Core-shrink W2 (ADR 1241) — the toggle check for READING the grant and OPTING IN, made
 * on the person's HOME workspace (`user.tenantId`), the one the grant is filed under and
 * the one the extraction lane checks (`extractionFeatureOn`, both toggles). Checking the
 * ACTIVE workspace instead would hide the switch in a shared workspace that turned the
 * feature off while the person's own lane kept extracting (ADR 0982 D2: the grant is
 * managed "from whichever workspace the person is in"). Opting OUT is never checked.
 */
async function requireExtractionOnForHome(user: { tenantId: string; userId: string }): Promise<void> {
  if (!(await extractionFeatureOn(user.tenantId, user.userId))) {
    throw new OpenwopError('not_found', `${MEMORY_AUTO_EXTRACT_LABEL} is not enabled for this tenant.`, 404, { feature: MEMORY_AUTO_EXTRACT_TOGGLE });
  }
}

export function registerMemoryExtractRoutes(deps: RouteDeps): void {
  const { app } = deps;

  app.get(PATH, async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      await requireExtractionOnForHome(user); // core-shrink W2 — 404 while off on the HOME workspace
      const g = await getExtractionGrant(user.tenantId, user.userId);
      res.json({ granted: g?.granted === true, updatedAt: g?.updatedAt ?? null, available: extractionAvailable(user.tenantId) });
    } catch (err) { next(err); }
  });

  app.put(PATH, async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      await requireExtractionOnForHome(user); // core-shrink W2 — 404 while off on the HOME workspace
      if (!extractionAvailable(user.tenantId)) {
        throw new OpenwopError('conflict', 'Learning from chats needs a personal workspace, which this account does not have.', 409, { reason: 'memory_extraction_unavailable' });
      }
      const g = await setExtractionGrant(user.tenantId, user.userId, true, user.userId);
      res.json({ granted: g.granted, updatedAt: g.updatedAt, available: true });
    } catch (err) { next(err); }
  });

  app.delete(PATH, async (req, res, next) => {
    try {
      // Opting OUT is always allowed, available or not (ADR 0982), and whatever either
      // toggle says, in any workspace (core-shrink W2 review): withdrawal is never refused.
      const user = await resolveCallerUser(req);
      await setExtractionGrant(user.tenantId, user.userId, false, user.userId);
      res.status(204).end();
    } catch (err) { next(err); }
  });
}

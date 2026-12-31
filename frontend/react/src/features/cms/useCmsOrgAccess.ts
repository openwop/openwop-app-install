/**
 * ADR 0836 (row 22 grade-ux H1) — does the caller hold the CMS live tier in this
 * org? Since ADR 0942 D13 that is `host:content:publish` (admin and owner hold it,
 * and a custom "Publisher" role can); it was `host:members:manage`.
 *
 * The CMS used to offer every member the schedule controls, Restore, and the
 * search fields of a live or scheduled page, and each could only answer an
 * editor with a 403. This reads `GET /access/effective?orgId=` — the resolver
 * `requireOrgScope` decides with — once per org (the `kb/useKbOrgAccess`
 * precedent). The backend stays the authority.
 *
 * `canAdmin` is TRI-STATE on purpose: `null` while loading or after a failed
 * read. The page hides a control only when it KNOWS the answer is no; an
 * unknown leaves the control offered and the server decides, so a failed read
 * can never lock an admin out of their own launch.
 *
 * The reserved system-site org has no members; a superadmin is its admin
 * (`cmsScope.ts`), so the caller passes that answer in and no read is made.
 */
import { useEffect, useState } from 'react';
import { getEffectiveAccess } from '../../client/accessClient.js';
import { isAdminCaller, useEffectiveAccessState } from '../../client/useEffectiveAccess.js';
import { getMyLocaleGrant } from './cmsClient.js';

export interface CmsOrgAccess {
  canAdmin: boolean | null;
  /** ADR 1377 item 28 — the ⌘K actions are offered only on a known yes. */
  canWrite: boolean | null;
  /** The languages of the site, who translates, and page tests: an administrator's. */
  canManage: boolean | null;
  /** Start a workflow over many pages. */
  canRun: boolean | null;
  /** ADR 1377 item 8 — they translate this website. The server refuses a translator every other
   *  write, whatever their role holds (`denyIfTranslator`), so the two answers above are no. */
  translator: boolean;
}
const UNKNOWN: CmsOrgAccess = { canAdmin: null, canWrite: null, canManage: null, canRun: null, translator: false };

/** `askGrant`: false on the translator's own surface, which reads the grant itself. */
export function useCmsOrgAccess(orgId: string, systemSiteAdmin: boolean | null, askGrant = true): CmsOrgAccess {
  const [answer, setAnswer] = useState<CmsOrgAccess>(UNKNOWN);
  useEffect(() => {
    if (systemSiteAdmin !== null) { setAnswer({ canAdmin: systemSiteAdmin, canWrite: systemSiteAdmin, canManage: systemSiteAdmin, canRun: systemSiteAdmin, translator: false }); return; }
    setAnswer(UNKNOWN); // org A's answer must never stand in for org B's
    if (!orgId) return;
    let live = true;
    // Unread, it is not a "no": the controls stay and the server decides.
    const grant = askGrant ? Promise.resolve().then(() => getMyLocaleGrant(orgId)).catch((e: unknown) => {
      if (live) console.warn('[cms] translator read failed:', e instanceof Error ? e.message : e);
      return null;
    }) : null;
    void getEffectiveAccess({ orgId }).then(async ({ scopes }) => {
      const has = (scope: string): boolean => scopes.includes(scope);
      const canWrite = has('workspace:write'), canAdmin = has('host:content:publish');
      const translator = (canWrite || canAdmin) && Boolean(await grant);
      if (live) setAnswer({ canAdmin: canAdmin && !translator, canWrite: canWrite && !translator, canManage: has('host:members:manage'), canRun: has('runs:create'), translator });
    }).catch((e: unknown) => {
      if (live) console.warn('[cms] effective-access read failed:', e instanceof Error ? e.message : e);
    });
    return () => { live = false; };
  }, [orgId, systemSiteAdmin, askGrant]);
  return answer;
}

/** Here by a right of their own, not as an administrator: the screens call themselves "Website",
 *  as their menu does. Only on a known answer. */
export function useHereByRight(): boolean {
  const { access, resolved, failed } = useEffectiveAccessState();
  return resolved && !failed && !isAdminCaller(access);
}

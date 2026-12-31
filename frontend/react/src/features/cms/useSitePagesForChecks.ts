/**
 * Campaign Studio PAG-12 — every page of the workspace (slug, status, title), for the
 * pre-publish checklist's "where does this button lead" check. Its own UNFILTERED read:
 * the editor's page list follows the search, tag and status filters, and a page hidden
 * by a filter must never read as "this workspace has no page there".
 *
 * Read only while the checklist is open. `undefined` while loading and after a failed
 * read: the checklist then says nothing about links.
 */
import { useEffect, useState } from 'react';
import { listPages, type Page } from './cmsClient.js';
import { listRedirects } from './redirectClient.js';

export function useSitePagesForChecks(orgId: string, active: boolean): readonly Page[] | undefined {
  const [loaded, setLoaded] = useState<{ orgId: string; pages: readonly Page[] } | null>(null);
  useEffect(() => {
    if (!active || !orgId) return;
    let current = true;
    setLoaded(null); // a list read for an earlier opening may be stale by now
    void listPages(orgId).then((pages) => { if (current) setLoaded({ orgId, pages }); }).catch(() => { if (current) setLoaded(null); });
    return () => { current = false; };
  }, [orgId, active]);
  return active && loaded?.orgId === orgId ? loaded.pages : undefined;
}

/** The old addresses whose redirect works, read and forgotten the same way: a button to one of them
 *  leads somewhere. No answer where the app itself answers at `/login` and the like. */
export function useRedirectsForChecks(orgId: string, active: boolean): readonly string[] | undefined {
  const [loaded, setLoaded] = useState<{ orgId: string; from: readonly string[] } | null>(null);
  useEffect(() => {
    if (!active || !orgId) return;
    let current = true;
    setLoaded(null);
    void listRedirects(orgId).then((r) => { if (current && !r.site.withApp) setLoaded({ orgId, from: r.redirects.flatMap((x) => (x.kind === 'path' && x.fromPath && (!x.problem || x.problem === 'page_here') ? [x.fromPath] : [])) }); }).catch(() => { if (current) setLoaded(null); });
    return () => { current = false; };
  }, [orgId, active]);
  return active && loaded?.orgId === orgId ? loaded.from : undefined;
}

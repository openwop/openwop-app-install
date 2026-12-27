/**
 * The open page's comment thread, read once when the page opens so the editor can
 * show how many comments are open (ADR-1317 D6). `CommentsPanel` owns the thread
 * while the dialog is open and hands every fresh read back through `setThread`.
 *
 * A failed or unfinished read is `null`, never zero: the editor then shows the
 * control without a number, and the panel reports the failure when it is opened.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { readThread, type Comment } from '../comments/commentsClient.js';

/** The section a comment is pinned to, or `null` for one on the whole page. */
export function pinnedSectionOf(c: Comment): string | null {
  return c.anchor?.target.kind === 'element' ? c.anchor.target.sectionId : null;
}

export interface PageCommentsState {
  thread: Comment[] | null;
  setThread: (comments: Comment[]) => void;
  /** Open threads (roots) on the page, sections included. */
  openTotal: number | null;
  openBySection: ReadonlyMap<string, number> | null;
}

export function usePageComments(orgId: string, pageId: string, enabled: boolean): PageCommentsState {
  const key = enabled && orgId && pageId ? `${orgId}/${pageId}` : '';
  // Keyed, so a page never shows the previous page's numbers while its own read runs.
  const [held, setHeld] = useState<{ key: string; comments: Comment[] } | null>(null);
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    readThread(orgId, 'cms_page', pageId)
      // Never over a newer read the open panel already handed back.
      .then((r) => { if (live) setHeld((h) => (h?.key === key ? h : { key, comments: r.comments })); })
      .catch(() => { /* stays `null`: unknown, not zero */ });
    return () => { live = false; setHeld(null); };
  }, [key, orgId, pageId]);
  const setThread = useCallback((comments: Comment[]) => setHeld({ key, comments }), [key]);
  const thread = key && held?.key === key ? held.comments : null;
  const counts = useMemo(() => {
    if (!thread) return null;
    const open = thread.filter((c) => !c.parentId && c.status === 'open');
    const bySection = new Map<string, number>();
    for (const c of open) {
      const id = pinnedSectionOf(c);
      if (id) bySection.set(id, (bySection.get(id) ?? 0) + 1);
    }
    return { total: open.length, bySection };
  }, [thread]);
  return { thread, setThread, openTotal: counts?.total ?? null, openBySection: counts?.bySection ?? null };
}

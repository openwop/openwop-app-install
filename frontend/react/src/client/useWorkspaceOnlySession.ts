/**
 * ADR-1345 — did this person come through the workspace's OWN sign-on? Such a
 * session may not make anything that would keep working after the sign-on is
 * turned off (an invitation, an API key, a shop agent client), so a screen says
 * that instead of offering a form the server refuses (`403 workspace_only_session`).
 *
 * False until known and when the read fails: the form shows, and the server decides.
 */
import { useEffect, useState } from 'react';
import { listMyWorkspaces } from './workspaceClient.js';

export function useWorkspaceOnlySession(enabled = true): boolean {
  const [only, setOnly] = useState(false);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    listMyWorkspaces({ rememberTenant: false }).then(
      (w) => { if (live) setOnly(w.workspaceOnly === true); },
      () => { /* unknown: the server decides */ },
    );
    return () => { live = false; };
  }, [enabled]);
  return only;
}

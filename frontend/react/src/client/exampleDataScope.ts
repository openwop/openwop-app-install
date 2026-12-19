/**
 * The example-data write scope, split out of `exampleDataClient` so the ENTRY chunk
 * carries only this helper (#6783, bundle budget).
 *
 * The roster client (`agents/rosterClient`, entry-loaded) seeds example agents
 * through this scope. Rollup places a module shared by the entry and a lazy chunk
 * wholly in the entry, so while the helper lived in `exampleDataClient` the whole
 * demo-data dashboard client (status, seed, stream, provision, clear) rode the
 * entry for every user. It now ships with the lazy `ExampleDataPage` chunk.
 * `exampleDataClient` re-exports this, so its callers are unchanged.
 */
import { onAuthChange } from './config.js';

/** Capture host workspace intent before any asynchronous write preparation.
 * The ID is only an assertion; the server retains all tenant/role authority. */
export async function withExampleDataScope<T>(
  run: (scope: { expectedTenantId: string; signal: AbortSignal; assertCurrent: () => void; selectionHeaders: Record<string, string> }) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let changed = false;
  const unsubscribe = onAuthChange(() => { changed = true; controller.abort(); });
  const assertCurrent = (): void => {
    if (changed) throw new Error('The workspace changed. Review the selected example data and try again.');
  };
  try {
    // Loaded here, not statically: the roster client imports this module from the
    // entry chunk, and the workspace client need not ride with it.
    const { listMyWorkspaces, WORKSPACE_SELECTION_HEADER } = await import('./workspaceClient.js');
    assertCurrent(); // an auth change while it loaded: no scope read at all
    const workspace = await listMyWorkspaces({ rememberTenant: false });
    assertCurrent();
    if (typeof workspace.active !== 'string' || !workspace.active) throw new Error('The active workspace could not be confirmed. Reload and try again.');
    // ADR 1158 — the streamed writes go straight to the backend host, where this
    // origin's cookie (and with it the workspace switch) does not travel: carry
    // the selection explicitly. The server still checks membership.
    const selectionHeaders: Record<string, string> = workspace.selectionToken ? { [WORKSPACE_SELECTION_HEADER]: workspace.selectionToken } : {};
    const result = await run({ expectedTenantId: workspace.active, signal: controller.signal, assertCurrent, selectionHeaders });
    assertCurrent();
    return result;
  } finally {
    unsubscribe();
  }
}

/**
 * The roster calls the app SHELL makes at boot: the pinned-agents nav lists the
 * roster (`chrome/PinnedAgentsNav.tsx`) and the first-load auto-seed loads the demo
 * data (`chrome/AutoSeedExampleData.tsx`). Split out of `rosterClient.ts`
 * (core-shrink Wave 2, ADR 1241) so the rest of that client loads with the agent
 * pages instead of the entry chunk. `rosterClient.ts` re-exports both, unchanged.
 */

import { authedHeaders, config, fetchOpts } from '../client/config.js';
import { apiErrorFrom } from '../client/errorEnvelope.js';
import { cachedRead } from '../client/requestCache.js';
import { withExampleDataScope } from '../client/exampleDataScope.js';
import type { RosterEntry } from './rosterClient.js';

const rosterBase = `${config.baseUrl}/host/openwop-app/roster`;
const jsonHeaders = (): HeadersInit => authedHeaders({ 'content-type': 'application/json' });

/** The named agents. Advisor-subject agents (ADR 0040) are excluded by default —
 *  they live only in the Board of Advisors feature; pass `includeAdvisors` to get
 *  them (the advisory picker + the chat `@@`-convene do). */
export async function listRoster(opts?: { includeAdvisors?: boolean }): Promise<RosterEntry[]> {
  // Read on mount by the welcome card + roster pickers. Coalesce concurrent reads
  // (TTL 0 = in-flight-only), keyed by the includeAdvisors variant so the two
  // shapes don't share a slot; roster edits reflect on the next read.
  return cachedRead(`roster.list:${opts?.includeAdvisors ? 'all' : 'named'}`, 0, async () => {
    const res = await fetch(`${rosterBase}${opts?.includeAdvisors ? '?includeAdvisors=true' : ''}`, fetchOpts({ headers: authedHeaders() }));
    if (!res.ok) throw new Error(`listRoster returned ${res.status}`);
    return ((await res.json()) as { roster: RosterEntry[] }).roster;
  });
}

export interface SeedExampleAgentsResult {
  seeded: boolean;
  agents: number;
  domains?: string[];
  healed?: { boards: number; schedules: number; orgChart: boolean };
}

/** "Load demo data" — idempotently seed the built-in demo domains for the
 *  caller's tenant. A no-op when the tenant already has those demo rows.
 *
 *  Streamed (#4239): the full reseed runs 90–170 s in prod and the `/api`
 *  rewrite cuts at 60 s, so this goes to the direct backend URL (the
 *  `sseBaseUrl` bypass `/run` already uses) and asks for NDJSON — keepalive
 *  lines, then one `result` (or `error`) line. */
export async function seedExampleAgents(opts: { heal?: boolean } = {}): Promise<SeedExampleAgentsResult> {
  return withExampleDataScope(async (scope) => {
    const res = await fetch(`${config.sseBaseUrl}/host/openwop-app/example-data/seed`, fetchOpts({
      method: 'POST',
      headers: { ...jsonHeaders(), ...scope.selectionHeaders, accept: 'application/x-ndjson' },
      // heal:true = explicit restore (the "Load demo data" buttons); the silent
      // auto-seed omits heal, so it never resurrects deletions.
      body: JSON.stringify({ ...(opts.heal ? { heal: true } : {}), expectedTenantId: scope.expectedTenantId }),
      signal: scope.signal,
    }));
    if (!res.ok) throw await apiErrorFrom(res, `seedExampleAgents returned ${res.status}`);
    const result = await readSeedStream(res);
    scope.assertCurrent();
    return result;
  });
}

/** The terminal line of a streamed seed. A non-NDJSON 200 (a host without the
 *  stream mode) is read as the plain JSON body. Never resolves without a
 *  `result`: an `error` line or a stream that ends early is a thrown error. */
export async function readSeedStream(res: Response): Promise<SeedExampleAgentsResult> {
  if (!(res.headers.get('content-type') ?? '').includes('application/x-ndjson') || !res.body) {
    return (await res.json()) as SeedExampleAgentsResult;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let outcome: { result: SeedExampleAgentsResult } | { error: string } | null = null;
  const take = (line: string): void => {
    if (!line.trim()) return;
    let evt: { type?: string; result?: SeedExampleAgentsResult; message?: string };
    try { evt = JSON.parse(line) as typeof evt; } catch { return; }
    if (evt.type === 'result' && evt.result) outcome = { result: evt.result };
    else if (evt.type === 'error') outcome = { error: evt.message ?? 'The demo seed failed.' };
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl !== -1) { take(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1); nl = buffer.indexOf('\n'); }
  }
  take(buffer);
  const done = outcome as { result: SeedExampleAgentsResult } | { error: string } | null;
  if (!done) throw new Error('The demo seed stream ended without a result.');
  if ('error' in done) throw new Error(done.error);
  return done.result;
}


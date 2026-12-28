/** ADR 1381 — where a run, its workflow copy and its approval answers came from. */
import { ApiError } from './requestJson.js';
import { authedHeaders, config, fetchOpts } from './config.js';

export interface ActorTrailEntry {
  rowId: string;
  kind: 'workflow.copy' | 'run.start' | 'interrupt.answer';
  nodeId?: string;
  name?: string;
  signIn: string;
  session?: string;
  ip: string;
  userAgent: string;
  at: string;
}

/** `null`: not kept here, or not the caller's to read. */
export async function getRunActorTrail(runId: string): Promise<ActorTrailEntry[] | null> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/runs/${encodeURIComponent(runId)}/actor-trail`, fetchOpts({ headers: authedHeaders() }));
  if (res.status === 403 || res.status === 404) return null;
  if (!res.ok) throw new ApiError({ status: res.status, statusText: res.statusText, url: res.url, message: `getRunActorTrail returned ${res.status}` });
  const body = (await res.json()) as { enabled: boolean; entries: ActorTrailEntry[] };
  return body.enabled || body.entries.length > 0 ? body.entries : null;
}

/**
 * Stable per-process instance id, used as the owner token for dispatch leases
 * (run dispatch + webhook delivery). Distinct across instances so a claimed
 * row/run can be traced to the instance holding the lease, and so a crashed
 * instance's leases are recognizably not the current owner's.
 *
 * ADR 1238 D6 — on Cloud Run `hostname()` is `localhost` and the server is
 * pid 1 on every instance, so `hostname-pid` was `localhost-1` EVERYWHERE: two
 * instances could not tell each other's leases apart. There (`K_REVISION` is
 * set) the id is the revision plus a per-process random value. Elsewhere it
 * stays `hostname-pid`, which is distinct on a developer machine.
 */
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';

let cached: string | undefined;

export function deriveInstanceId(
  env: NodeJS.ProcessEnv = process.env,
  host: string = hostname(),
  pid: number = process.pid,
  random: () => string = () => randomBytes(6).toString('hex'),
): string {
  const revision = env.K_REVISION?.trim();
  if (revision) return `${revision}-${random()}`;
  return `${host}-${pid}`;
}

export function getInstanceId(): string {
  if (cached === undefined) cached = deriveInstanceId();
  return cached;
}

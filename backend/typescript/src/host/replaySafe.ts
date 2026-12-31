/**
 * ADR 0873 D14 — a write a device may hold while it is offline and send again later.
 *
 * A route handler calls this AFTER its own access checks:
 *
 *   app.post('/host/openwop-app/x/:id/counts', async (req, res, next) => {
 *     try {
 *       const who = await authorizeOrgScope(…);
 *       await replaySafe('POST /host/openwop-app/x/:id/counts', storage, req, res, async () => ({ status: 201, body: await save(…) }));
 *     } catch (err) { next(err); }
 *   });
 *
 * With an `Idempotency-Key`, the work runs once; the same request again gets the same status
 * and `{ replayed: true }`. A refusal, thrown or returned (400 and up), is not recorded, so it
 * must have written nothing: the person can try again under the same key. The ledger keeps no answer body, because it may hold people's
 * data and has no eraser. Without a key it is an ordinary write.
 *
 * What it does not cover: a process that dies after the work and before the ledger is told.
 * The key frees up after the lease and the work can run again, so the write itself should
 * still tolerate a repeat (a set, a compare-and-set, a row keyed by the caller).
 *
 * The first argument is a literal on purpose: the web build reads it from this source to
 * decide which routes a feature may queue (`frontend/react/scripts/gen-service-worker.mjs`).
 */
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { createLogger } from '../observability/logger.js';
import type { Storage } from '../storage/storage.js';
import { OpenwopError } from '../types.js';
import { claimIdempotentLedger, redactKey, type IdempotentEndpoint } from './idempotentResponse.js';
import { tenantOf } from './requestSubject.js';

const log = createLogger('host.replaySafe');
const ENDPOINT = 'QUEUED:/host/openwop-app' satisfies IdempotentEndpoint;

/** A queued write's key is `q.<this>.<random>`: whose write it is, so one saved under
 *  another person or workspace is refused, not recorded under the current one. The web
 *  app computes the same value (`frontend/react/src/sw/writeQueue.ts`). */
export function queuedWriteOwner(principalId: string, tenantId: string): string {
  return createHash('sha256').update(`${principalId}\n${tenantId}`).digest('hex').slice(0, 16);
}

export async function replaySafe(
  route: `${'POST' | 'PUT' | 'PATCH'} /host/openwop-app/${string}`,
  storage: Pick<Storage, 'claimIdempotentResponse' | 'completeIdempotentResponse' | 'releaseIdempotentResponse'>,
  req: Request,
  res: Response,
  work: () => Promise<{ status: number; body: unknown }>,
): Promise<void> {
  const served = `${req.method} ${String((req.route as { path?: unknown } | undefined)?.path)}`;
  if (served !== route) throw new Error(`replaySafe is marked "${route}" but serves "${served}"`);
  const key = req.header('idempotency-key');
  if (!key) {
    const out = await work();
    res.status(out.status).json(out.body);
    return;
  }
  const tenantId = tenantOf(req);
  const principalId = req.principal?.principalId;
  if (!principalId) throw new OpenwopError('unauthenticated', 'Sign in to send this.', 401, {});
  if (key.startsWith('q.') && key.split('.')[1] !== queuedWriteOwner(principalId, tenantId)) {
    throw new OpenwopError('conflict', 'This was saved by another person or in another workspace.', 409, { reason: 'queued_write_owner' });
  }
  const claim = await claimIdempotentLedger(storage, {
    tenantId, endpoint: ENDPOINT, key, body: { method: req.method, path: req.path, principalId, body: req.body as unknown },
  });
  if (claim.outcome === 'replay') {
    res.status(claim.responseStatus).set('openwop-Idempotent-Replay', 'true').json({ replayed: true });
    return;
  }
  if (claim.outcome === 'mismatch') throw new OpenwopError('idempotency_key_mismatch', 'Idempotency-Key was used for a different request.', 409, {});
  if (claim.outcome === 'in-flight') throw new OpenwopError('idempotency_in_flight', 'This request is already being handled. Retry with the same key.', 409, { retryAfter: 1 });
  const row = { tenantId, endpoint: claim.claimedAs, key, claimToken: claim.claimToken };
  const release = (): Promise<unknown> => storage.releaseIdempotentResponse(row).catch((e: unknown) => {
    log.warn('replay_safe_release_failed', { key: redactKey(key), error: e instanceof Error ? e.name : 'unknown' });
  });
  let out: { status: number; body: unknown };
  try {
    out = await work();
  } catch (err) {
    await release();
    throw err;
  }
  if (out.status >= 400) {
    await release();
    res.status(out.status).json(out.body);
    return;
  }
  // The work is done: failing here would tell the caller it was not.
  await storage.completeIdempotentResponse({ ...row, responseStatus: out.status, responseBody: '{"replayed":true}', updatedAt: new Date().toISOString() }).catch((e: unknown) => {
    log.warn('replay_safe_complete_failed', { key: redactKey(key), error: e instanceof Error ? e.name : 'unknown' });
  });
  res.status(out.status).json(out.body);
}

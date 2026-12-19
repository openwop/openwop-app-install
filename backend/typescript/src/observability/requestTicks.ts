/**
 * ADR 1242 D2 (P1c) — per-request ticks: a feature's bounded, in-memory work
 * that runs at the start of each request, before auth.
 *
 * Why a registry: instance-scoped alert signals are evaluated "on the first
 * request after each interval, inside that request" (D2), by every process. A
 * feature cannot mount an early middleware itself (features register after the
 * core routes, and Express runs middleware in mount order), and core must not
 * import a feature (ADR 0001). So core mounts ONE middleware that runs whatever
 * features registered here at boot.
 *
 * The contract for a tick:
 *  - synchronous, and it reads no storage: it runs on every request's hot path;
 *  - it decides itself whether there is anything to do (an interval check);
 *  - it never fails the request: a throw is logged and the request goes on.
 *
 * Registration is by name, so registering the same tick again (a test that
 * builds the app twice) replaces it instead of running it twice.
 */
import type { RequestHandler } from 'express';
import { createLogger } from './logger.js';

const log = createLogger('request-ticks');

export type RequestTick = (nowMs: number) => void;

const ticks = new Map<string, RequestTick>();

/** Register (or replace) a named tick. Call at boot, from a feature's registration. */
export function registerRequestTick(name: string, tick: RequestTick): void {
  ticks.set(name, tick);
}

/** The names registered, in registration order (tests and diagnostics). */
export function requestTickNames(): string[] {
  return [...ticks.keys()];
}

/** Tests only: forget every tick. */
export function __resetRequestTicksForTest(): void {
  ticks.clear();
}

/** Run every registered tick, then continue. A failing tick never fails the request. */
export function runRequestTicks(nowMs: number): void {
  for (const [name, tick] of ticks) {
    try {
      tick(nowMs);
    } catch (err) {
      log.warn('request_tick_failed', { tick: name, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export function requestTickMiddleware(): RequestHandler {
  return (_req, _res, next) => {
    if (ticks.size > 0) runRequestTicks(Date.now());
    next();
  };
}

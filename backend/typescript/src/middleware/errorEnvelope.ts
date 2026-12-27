/**
 * Final error-envelope formatter. Catches OpenwopError + thrown
 * unknowns and returns the canonical openwop ErrorEnvelope shape per
 * spec/v1/rest-endpoints.md §"Error envelope".
 *
 * Locale (ADR 0143 / i18n.md annex): when the host advertises i18n
 * (`hostI18nEnabled()`), the human `message` is localized to the request's
 * negotiated `Accept-Language` and `Content-Language` + `details.locale` are set
 * to the locale ACTUALLY used. Negotiation happens here, at format time (no
 * app-wide middleware): the projection is request-scoped, never stamped on a run,
 * so replay/fork localize independently. Localization runs AFTER the
 * credential-scrub below, so it cannot re-open the leak channel.
 */

import type { ErrorRequestHandler, Request, Response } from 'express';
import { TenantScopeMismatchError, TenantScopeMissingError } from '../storage/tenantScopeErrors.js';
import type { HostErrorEnvelope } from '../types.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';
import { HostExtValueTooLargeError } from '../host/hostExtPersistence.js';
import { sanitizeForErrorMessage, sanitizeDetails } from './sanitize.js';
import { applyErrorCacheControl } from './errorCacheControl.js';
import { countAlertLogEvent } from '../observability/alertSignalWindow.js';
import {
  hostI18nEnabled,
  hostSupportedLocales,
  hostDefaultLocale,
  negotiateLocale,
  localizeErrorEnvelope,
} from '../host/i18n/index.js';

const log = createLogger('error-envelope');

/**
 * Emit an (already-scrubbed) envelope, localizing the `message` for the request's
 * negotiated locale when i18n is enabled. `Content-Language` + `details.locale`
 * are set only when a translation was actually applied — never merely requested.
 */
function emitEnvelope(req: Request, res: Response, status: number, envelope: HostErrorEnvelope): void {
  // #5841 — an error is an answer about THIS caller now (a 403 before a grant, a
  // 404 before a workspace switch). With no Cache-Control, Firebase Hosting caches
  // it for 10 minutes with no `Vary: cookie`, so it outlived the access change and
  // could reach another caller. Overrides anything WEAKER a route set before it
  // failed (`public, max-age=…`), but keeps a header that already forbids storing
  // (the sharing routes' `private, no-store`, ADR 0887 D4): an error must never
  // loosen what the route chose.
  // The rule itself lives in errorCacheControl.ts (ADR 1147), shared with the exit guard.
  applyErrorCacheControl(res);
  if (hostI18nEnabled()) {
    const locale = negotiateLocale(
      req.header('accept-language'),
      hostSupportedLocales(),
      hostDefaultLocale(),
    );
    const { envelope: out, localized } = localizeErrorEnvelope(envelope, locale);
    // The catalog column actually used (ADR 0748: `es-419` is answered from `es`),
    // so the header and `details.locale` can never disagree.
    if (localized) res.setHeader('Content-Language', String(out.details?.locale ?? locale));
    res.status(status).json(out);
    return;
  }
  res.status(status).json(envelope);
}

/**
 * Emit the canonical FLAT error envelope from an inline route handler
 * (H27 / S22 / `spec/v1/rest-endpoints.md` §"Error response shape").
 *
 * The middleware above is the flat-envelope owner for THROWN errors. Route
 * handlers that answer inline — a validation guard, a seam that must not
 * unwind, a 404 with no exception to raise — go through here instead of
 * hand-building a body, so there is exactly ONE envelope shape in the host.
 *
 * Between 2026-06 and 2026-08 a NESTED `{ error: { code, message, retriable } }`
 * form drifted into ~92 inline sites (it was prescribed by four seam contracts
 * and a few code-list entries in `rest-endpoints.md` itself). S22 settled it:
 * `schemas/error-envelope.schema.json` is authoritative, `error` is a STRING,
 * and `additionalProperties: false` means every extra fact — `retriable`,
 * `retryAfter`, `provider`, `protocol` — lives under `details`, never at a new
 * top level and never inside `error`.
 *
 * `code` is deliberately a plain `string`, not `OpenwopErrorCode`: several seams
 * emit host-extension codes (`sandbox_pack_not_found`, `realtime_provider_error`,
 * `nothing_to_compact`) that are not in the closed union, and widening that union
 * is a separate decision from fixing the wire shape.
 *
 * Scrub + locale negotiation are identical to the thrown path — the same
 * credential scrub, the same `Content-Language` + `details.locale` stamping —
 * because an inline 4xx echoes user input just as readily as a thrown one.
 */
export function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  if (res.headersSent) return;
  const envelope: HostErrorEnvelope = {
    error: code,
    message: sanitizeForErrorMessage(message),
    ...(details ? { details: sanitizeDetails(details) } : {}),
  };
  emitEnvelope(res.req, res, status, envelope);
}

/**
 * The same envelope as {@link sendError}, from a body already in the envelope's shape
 * (`{ error, message, details? }`). The middleware refusals (auth, protocol version,
 * rate limit, request timeout) used to write `res.status(n).json(body)` directly, which
 * skipped this path and so the `Cache-Control: no-store` it sets: an unauthenticated
 * 401 reached the CDN with no cache header (the #5841 class, measured live
 * 2026-11-17). Routing them here keeps ONE place that decides an error's caching,
 * scrub and locale.
 */
export function sendErrorBody(res: Response, status: number, body: { error: string; message: string; details?: Record<string, unknown> }): void {
  sendError(res, status, body.error, body.message, body.details);
}

/**
 * ADR 0858 P4 — `sendError`, plus identifiers THIS HOST MINTED, merged into
 * `details` AFTER the entropy scrub. The scrub exists for echoed caller input; a
 * run id is a 36-char UUID (≥32 chars of `[A-Za-z0-9-]`) and is always redacted
 * by it, which made a refusal that names its audit run (`details.runId`, read by
 * the corpus's negotiation scenarios) unaddressable. Never pass caller input in
 * `minted`.
 */
export function sendErrorWithMintedIds(
  res: Response,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown>,
  minted: Readonly<Record<string, string>>,
): void {
  if (res.headersSent) return;
  emitEnvelope(res.req, res, status, {
    error: code,
    message: sanitizeForErrorMessage(message),
    details: { ...sanitizeDetails(details), ...minted },
  });
}

export function errorEnvelopeMiddleware(): ErrorRequestHandler {
  // The 4-arg signature is required for express to recognize this as
  // an error-handling middleware. _next stays unused.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (err, req, res, _next) => {
    if (res.headersSent) return;
    if (err instanceof OpenwopError) {
      // Defense-in-depth: scrub credential-shaped substrings from the
      // outgoing message + details so user input can't weaponize the
      // error envelope as a leak channel.
      const env = err.toEnvelope();
      const scrubbed: HostErrorEnvelope = {
        ...env,
        message: sanitizeForErrorMessage(env.message ?? ''),
        ...(env.details ? { details: sanitizeDetails(env.details) } : {}),
      };
      // A retriable 503 carries its hint as a header too (v2 errors.md), so a
      // webhook sender or SDK retries on the header without parsing the body. So
      // does the retriable 409 `idempotency_in_flight` (its `details.retryAfter`,
      // `idempotency.md` §"Concurrent duplicates"), so a thrown one needs no
      // hand-set header (the canvas create, CANVAS-IDEM-ORPHAN-1).
      const retryAfter = err.code === 'idempotency_in_flight' ? err.details?.retryAfter : err.details?.retryAfterSeconds;
      if ((err.httpStatus === 503 || err.code === 'idempotency_in_flight') && typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
        res.setHeader('Retry-After', String(Math.ceil(retryAfter)));
      }
      emitEnvelope(req, res, err.httpStatus, scrubbed);
      return;
    }
    // ADR 1180 DOC-10 — a host-ext write over the per-value cap (enforce mode)
    // is the caller's payload being too large to store, not a server fault: 413
    // in the canonical envelope. The namespace stays in the log, not the body.
    if (err instanceof HostExtValueTooLargeError) {
      log.warn('hostext_value_over_cap_refused', { path: req.path, method: req.method, namespace: err.namespace, bytes: err.bytes, cap: err.cap });
      emitEnvelope(req, res, 413, {
        error: err.code,
        message: 'The value is too large to store.',
        details: { bytes: err.bytes, cap: err.cap },
      });
      return;
    }
    // ADR 1185 D7 (correction 2026-12-03) — a storage call that row-level
    // security refused before it reached the database. The body stays the
    // generic 500 (the error-code set is wire surface); the log line carries the
    // code and the storage method, which is what an operator searches for.
    if (err instanceof TenantScopeMissingError || err instanceof TenantScopeMismatchError) {
      countAlertLogEvent('tenant_scope_refused');
      log.error('tenant_scope_refused', { path: req.path, method: req.method, code: err.code, storageMethod: err.method, tables: [...err.tables] });
      emitEnvelope(req, res, 500, { error: 'internal_error', message: 'An unexpected error occurred.' });
      return;
    }
    log.error('unhandled error', {
      path: req.path,
      method: req.method,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    emitEnvelope(req, res, 500, {
      error: 'internal_error',
      message: 'An unexpected error occurred.',
    });
  };
}

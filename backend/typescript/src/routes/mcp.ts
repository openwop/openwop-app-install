/**
 * MCP server mount — RFC 0020 reference implementation.
 *
 * Exposes a JSON-RPC endpoint at `POST /v1/host/openwop-app/mcp` so external
 * MCP clients (Claude Desktop, Cursor, conformance harness) can:
 *   - discover workflows exposed via `core.openwop.mcp.expose-{tool,
 *     resource,prompt}` nodes;
 *   - invoke them via `tools/call` / `resources/read` / `prompts/get`;
 *   - issue bidirectional `sampling/createMessage` + `elicitation/create`
 *     that bridge into the workflow's `ctx.callAI` / `ctx.suspend`.
 *
 * Env-gated on `OPENWOP_MCP_SERVER_ENABLED=true`. OFF by default; boot
 * log warns when ON. Sample-vendor-namespaced under `/v1/host/openwop-app/*`
 * per `spec/v1/host-extensions.md` §"Canonical prefixes" — NOT part of
 * the openwop wire contract.
 *
 * @see RFCS/0020-host-mcp-server-composition.md
 */

import type { Express, Request, Response } from 'express';
import type { Storage } from '../storage/storage.js';
import type { HostAdapterSuite } from '../host/index.js';
import type { Principal } from '../types.js';
import { dispatch, dispatchAnonymous } from '../host/mcpServerRouter.js';
import { dispatchCurrent } from '../host/mcpCurrentCodec.js';
import { MCP_ERR_UNSUPPORTED_VERSION, MCP_PROTOCOL_VERSION_HEADER, MCP_SUPPORTED_VERSIONS, selectMcpCodec } from '../host/mcpProfile.js';
import { parseRequest, rpcError, RPC_INTERNAL_ERROR } from '../host/mcpJsonRpc.js';
import { enforceMcpAnonIpRateLimit, enforceMcpPrincipalRateLimit } from '../middleware/rateLimit.js';
import { anonymousMcpDocsEnabled, anonymousMcpTools } from '../host/mcpAnonymousTools.js';
import { clientIp } from '../host/clientIp.js';
import { sendError, sendErrorBody } from '../middleware/errorEnvelope.js';
import { vendorPath } from '../middleware/protocolVersion.js';
import { anonymousActorAdvertised } from '../host/anonymousActor.js';
import { mcpCallerFor } from '../host/mcpCaller.js';
import { exposureFor, type ExposedToolManifest } from '../host/mcpServerRegistry.js';
import { exposureKey, setEntryDisabled } from '../host/mcpExposure.js';
import { toDescriptor } from './toolCatalog.js';
import { requireTenantScope } from '../features/featureRoute.js';
import { requestOrigin } from '../host/requestOrigin.js';
import { apiPathPrefixOf } from '../middleware/authChallenge.js';
import { tenantOf } from '../host/requestSubject.js';
import { OpenwopError } from '../types.js';
import { mcpAuditTarget, recordMcpAudit } from '../host/mcpAudit.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('routes.mcp');

/** ADR 0788 D4 — the methods that start a workflow run, on either codec. */
const RUN_STARTING_METHODS: ReadonlySet<string> = new Set([
  'tools/call',
  'resources/read',
  'prompts/get',
  'sampling/createMessage',
  'elicitation/create',
]);

interface Deps {
  storage: Storage;
  hostSuite: HostAdapterSuite;
}

export function registerMcpServerRoutes(app: Express, deps: Deps): void {
  // ADR 0788 D5/D6 — the exposure view is registered even when the mount is off,
  // so the "AI clients" page can say so plainly instead of 404ing.
  registerMcpExposureRoutes(app, deps);
  if (process.env.OPENWOP_MCP_SERVER_ENABLED !== 'true') {
    log.info('mcp server mount disabled (set OPENWOP_MCP_SERVER_ENABLED=true to enable)');
    return;
  }
  // ADR 1045 D6/D7 — the auth review this warning used to ask for is recorded
  // in docs/adr/1045-mcp-a2a-server-hardening.md (method-by-method: auth,
  // tenant source, the shared HTTP predicate, rate limit, audit). Enabling it in
  // PRODUCTION is still an operator decision, recorded in ADR 1041.
  log.warn(
    'mcp server mount ENABLED — POST /host/openwop-app/mcp is reachable to authenticated, non-anonymous principals (auth review: ADR 1045). Production enable is an operator decision (ADR 1041).',
  );

  app.post('/host/openwop-app/mcp', async (req, res) => {
    // ADR 0788 (grade-code MCPCD-1) — Express 4 does not catch an async
    // handler's rejection, and an unhandled rejection shuts the instance down
    // (`index.ts`). Resolving the caller reads storage, so a Cloud SQL blip used
    // to be able to take an instance down through this route. Fail as a JSON-RPC
    // internal error instead; the cause goes to the log, never to the peer.
    try {
      await handleMcpRequest(req, res, deps);
    } catch (err) {
      log.error('mcp_request_failed', { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) res.status(500).json(rpcError(null, RPC_INTERNAL_ERROR, 'internal error'));
    }
  });
}

async function handleMcpRequest(req: Request, res: Response, deps: Deps): Promise<void> {
  {
    // ADR 0553 P3 — every refusal below emits ONE content-free audit row
    // (`host/mcpAudit.ts`), so an inbound refusal is as auditable as an outbound
    // one and the two share a payload shape. `durationMs` is measured from here
    // because a refusal's cost is a real signal: an unauthenticated prober and a
    // version-refused peer have very different profiles.
    const startedAtMs = Date.now();
    const principal = principalFromReq(req);
    // ADR 0557 (REVISED 2026-12-19) — the ONE exception to the two anonymous
    // refusals below: when the operator has switched the public-docs lane on and
    // it is open, an anonymous caller gets `docs_search` / `docs_get` over the
    // public site's published docs, and nothing else. The predicate is EXACTLY
    // "this request would be refused as anonymous below", so an authenticated
    // caller, the test seam, and an advertised-anonymousActor host all keep
    // today's path byte-for-byte. When the lane is closed this returns false and
    // the refusals run unchanged.
    const refusedAsAnonymous = !principal || (
      req.anonymousPrincipal === true
      && !anonymousActorAdvertised()
      && process.env.OPENWOP_TEST_SEAM_ENABLED !== 'true'
    );
    if (refusedAsAnonymous && (await serveAnonymousDocsLane(req, res))) return;
    if (!principal) {
      // ADR 0553 P0 — fail CLOSED. No principal, no MCP. Returned before the
      // body is even parsed, so an unauthenticated caller learns nothing about
      // which methods or tools this host exposes.
      // DELIBERATELY NOT an audit-chain row (H53 self-review). This branch is
      // reachable by any unauthenticated caller, and a durable hash-chain append
      // takes a per-tenant lock and a seq CAS — so auditing it would let an
      // anonymous prober drive unbounded writes into a tenant bucket it does not
      // belong to (there IS no tenant here; the row would have to invent one).
      // The refusal is already recorded content-free in the structured log, and
      // the ADR's audit requirement is about MCP DECISIONS, which presuppose a
      // principal. Every branch below has one and is audited.
      log.warn('mcp_unauthenticated_rejected', { path: req.path });
      sendErrorBody(res, 401, { error: 'unauthorized', message: 'MCP requires an authenticated principal.' });
      return;
    }
    // RFC 0153 §E (H43, MEASURED on prod 2026-08-17): "an anonymous MCP
    // principal MUST NOT be the production default for an advertised current
    // profile — refuse (401/403) or advertise anonymousActor". The check above
    // is not that boundary: in the cookie posture the auth middleware MINTS a
    // principal for a credential-less caller (`anon:<sid>`, ADR 0015) and marks
    // it `req.anonymousPrincipal`, so `principalFromReq` returned a principal
    // and an unauthenticated POST to the mount got a live 2026-07-28 session —
    // `mcp-current-auth-boundary` red against prod (`expected [401,403] to
    // include 200`), green locally only because the driver's unauthenticated
    // request carries no cookie either. Consumers MUST NOT treat an anonymous
    // principal as authenticated (`auth.ts` § anonymousPrincipal); the one
    // sanctioned exception is the RFC 0132 anonymous-actor capability, and only
    // when the host ADVERTISES it — the advert and the behaviour must agree.
    // The test-seam posture (`OPENWOP_TEST_SEAM_ENABLED`, OFF in production and
    // documented above as a non-production affordance) keeps its existing
    // behaviour so the seam-driven codec/mount tests can post credential-less;
    // the guard is the PRODUCTION boundary, and prod runs with the seam off.
    if (
      req.anonymousPrincipal === true
      && !anonymousActorAdvertised()
      && process.env.OPENWOP_TEST_SEAM_ENABLED !== 'true'
    ) {
      log.warn('mcp_anonymous_principal_refused', { path: req.path });
      // ADR 1045 D5 — the tenant every decision on this request is made in
      // (`tenantOf`, which `mcpCallerFor` resolves below), never
      // `principal.tenants[0]` (`*` for a wildcard operator key).
      await recordMcpAudit({ tenantId: tenantOf(req), direction: 'inbound', method: 'unknown', target: mcpAuditTarget('mount'), principal: principal.principalId, outcome: 'unauthenticated', reason: 'anonymous_principal', durationMs: Date.now() - startedAtMs });
      sendError(res, 401, 'unauthenticated', 'MCP requires an authenticated, non-anonymous principal (RFC 0153 §E); this host does not advertise anonymousActor.', { reason: 'anonymous_principal_refused' });
      return;
    }
    const parsed = parseRequest(req.body);
    if ('error' in parsed) {
      res.status(200).json(parsed);
      return;
    }
    // MCP-1 (ADR 0087 OQ-2) — per-principal budget on `tools/call` (which runs a
    // workflow), layered on the per-IP floor. Reads (`tools/list`, etc.) stay on
    // the IP floor. On exceed, a canonical 429 is already sent. Applied before
    // codec selection: the budget is about what the method DOES, and both
    // revisions spell `tools/call` the same way.
    //
    // ADR 0788 D4 — EVERY method that starts a run shares that budget, not just
    // `tools/call`: `resources/read`, `prompts/get` and the two legacy handler
    // bridges each run a workflow (sampling one reaches `ctx.callAI` on the
    // tenant's model key), and they used to sit on the per-IP floor alone.
    if (RUN_STARTING_METHODS.has(parsed.method) && enforceMcpPrincipalRateLimit(res, principal.principalId)) {
      return;
    }
    // ADR 0788 D1 — the ONE tenant + launch authority for this request.
    const caller = await mcpCallerFor(req, principal, deps.hostSuite.workflowCatalog);
    const semanticDeps = { storage: deps.storage, hostSuite: deps.hostSuite, principal, caller };

    // ADR 0553 P2 — ONE mount, TWO codecs, selected by `MCP-Protocol-Version`
    // (RFC 0153 §B). There is deliberately no second route: a `/mcp-2026`
    // endpoint would duplicate this file's authorization boundary, which is the
    // alternative ADR 0553 weighed and rejected.
    const selection = selectMcpCodec(req.headers[MCP_PROTOCOL_VERSION_HEADER]);
    if (selection.kind === 'unsupported') {
      // THE FAIL-CLOSED PATH ADR 0553 P1 DEFERRED. An explicit header naming a
      // revision this host does not serve is refused with the revisions it does
      // serve — never silently downgraded into the legacy codec, which is what
      // ignoring the header would amount to.
      log.info('mcp_version_refused', { requested: selection.requested });
      // `selection.requested` is peer-controlled text and therefore does NOT
      // reach the audit row; the closed `reason` code carries the fact and the
      // structured log above carries the value for diagnosis.
      await recordMcpAudit({
        tenantId: caller.tenantId, // ADR 1045 D5
        direction: 'inbound',
        method: parsed.method,
        target: mcpAuditTarget('mount'),
        principal: principal.principalId,
        outcome: 'version_refused',
        reason: selection.requested === '' ? 'header_absent_legacy_unserved' : 'unsupported_revision',
        durationMs: Date.now() - startedAtMs,
      });
      res.status(400).json(
        rpcError(parsed.id ?? null, MCP_ERR_UNSUPPORTED_VERSION, `protocol version ${selection.requested} is not supported by this host`, {
          supported: [...MCP_SUPPORTED_VERSIONS],
          requested: selection.requested,
        }),
      );
      return;
    }
    if (selection.kind === 'current') {
      const current = await dispatchCurrent({ request: parsed, headers: req.headers, deps: semanticDeps });
      res.status(current.status).json(current.body);
      return;
    }
    const response = await dispatch(parsed, semanticDeps);
    res.status(200).json(response);
  }
}

/**
 * ADR 0557 (REVISED 2026-12-19) — serve an anonymous caller on the public-docs
 * lane, or return `false` (nothing sent) so the caller takes the existing
 * anonymous refusal.
 *
 * Order matters, and each step is a guard:
 *  1. The operator switch (`OPENWOP_MCP_ANON_DOCS_ENABLED`, default OFF).
 *  2. The LEGACY profile only. RFC 0153 §E: an anonymous principal on the
 *     current (2026-07-28) profile must be refused unless the host advertises
 *     RFC 0132 `anonymousActor`, and this lane does not advertise it. So a
 *     current-profile anonymous request keeps its 401, and the conformance leg
 *     `mcp-current-auth-boundary` stays true with the lane on.
 *  3. The per-IP anonymous budget, BEFORE any storage read, so a prober pays the
 *     limiter, not the database. Over budget ⇒ the canonical 429 + `Retry-After`.
 *  4. The lane is open: at least one allowlisted tool's public resource is
 *     (`docs` toggle on for the public site org's tenant). Closed ⇒ refusal.
 *
 * No audit-chain row, for the H53 reason documented below: this branch is
 * reachable by anyone, and a durable chain append per anonymous request would
 * hand an anonymous caller unbounded writes. The structured log records it.
 */
async function serveAnonymousDocsLane(req: Request, res: Response): Promise<boolean> {
  if (!anonymousMcpDocsEnabled()) return false;
  if (selectMcpCodec(req.headers[MCP_PROTOCOL_VERSION_HEADER]).kind !== 'legacy') return false;
  if (enforceMcpAnonIpRateLimit(res, clientIp(req))) return true;
  if ((await anonymousMcpTools()).length === 0) return false;
  const parsed = parseRequest(req.body);
  if ('error' in parsed) {
    res.status(200).json(parsed);
    return true;
  }
  log.info('mcp_anonymous_docs_request', { method: parsed.method });
  res.status(200).json(await dispatchAnonymous(parsed));
  return true;
}

/**
 * ADR 0553 P0 — the principal for an inbound MCP call, or `null` to fail closed.
 *
 * This used to SYNTHESIZE `{ principalId: 'mcp-anonymous', tenants: ['*'] }`
 * whenever auth middleware had not populated a principal, with a comment
 * explaining that the conformance harness might not. Two things were wrong
 * with that:
 *
 *  1. **A tenant WILDCARD as a fallback.** `tenants: ['*']` is the widest
 *     possible authority, handed out precisely when the host could not
 *     establish who was calling. The safe default for "I do not know who you
 *     are" is no authority, not all of it.
 *  2. **It was unconditional**, so the conformance convenience was reachable on
 *     any deployment where middleware failed to attach a principal. ADR 0553:
 *     "A warning is not an authorization boundary. This must never be
 *     production-reachable."
 *
 * `isAnonymousPrincipal` (ADR 0087) did mitigate this — it denies *gated* tools
 * to `mcp-anonymous` and to any wildcard principal. But that is a per-tool
 * check, so any tool that never opted into gating stayed reachable. A per-tool
 * denial is not a substitute for a route-level boundary.
 *
 * Now: an explicit, NON-wildcard test principal behind the same
 * `OPENWOP_TEST_SEAM_ENABLED` flag the rest of the host uses for conformance
 * seams, and `null` — a 401 — everywhere else.
 */
export const MCP_TEST_SEAM_PRINCIPAL_ID = 'mcp-test-seam';

/** Exported for tests: the boundary itself, independent of the global auth
 *  middleware that sits in front of it. */
export function principalFromReq(req: Request): Principal | null {
  const maybe = (req as Request & { principal?: Principal }).principal;
  if (maybe) return maybe;
  if (process.env.OPENWOP_TEST_SEAM_ENABLED === 'true') {
    // Scoped to ONE named tenant, never `['*']`. The conformance harness needs
    // a caller; it does not need omniscience, and giving it a wildcard is what
    // made the seam a production hazard rather than a test affordance.
    return {
      principalId: MCP_TEST_SEAM_PRINCIPAL_ID,
      tenants: ['default'],
      token: '',
      // ADR 0601 — named so an authority resolver can see it is the seam and
      // give it nothing. A test affordance must not accumulate authority by
      // being indistinguishable from a real credential.
      auth: { kind: 'test-seam' },
    };
  }
  return null;
}


// ─────────────────────────────────────────────────────────────────
// ADR 0788 D5 + D6 — the workspace's MCP exposure: what external AI clients can
// reach, the switch to narrow it, and how to connect one.
// ─────────────────────────────────────────────────────────────────

/** The canonical `/host/openwop-app/…` root the SPA reaches (ADR 0652). */
export const MCP_EXPOSURE_PATH = vendorPath('/mcp/exposure');
/** The CANONICAL RFC 0181 form (ADR 0656): the `/v1/host/openwop-app/` twin
 *  retires with `/v1`, and a URL pasted into a client config is durable. */
const MCP_MOUNT_PATH = '/host/openwop-app/mcp';

/** Where an external client should point. The BACKEND answers this, not the
 *  SPA (architect H2): the SPA's `/api` base runs through the Hosting rewrite,
 *  whose request timeout would cut a long synchronous `tools/call`. An operator
 *  sets `OPENWOP_MCP_PUBLIC_URL` (the direct service URL); otherwise the URL is
 *  derived from how THIS request arrived, and says so. */
export function mcpPublicEndpoint(req: Request): { url: string; derived: boolean; viaProxy: boolean } {
  const configured = process.env.OPENWOP_MCP_PUBLIC_URL?.trim();
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === 'https:' || u.protocol === 'http:') return { url: u.toString().replace(/\/$/, ''), derived: false, viaProxy: false };
    } catch { /* fall through to the derived URL */ }
    log.warn('mcp_public_url_invalid', { reason: 'not an absolute http(s) URL' });
  }
  const prefix = apiPathPrefixOf(req);
  return { url: `${requestOrigin(req)}${prefix}${MCP_MOUNT_PATH}`, derived: true, viaProxy: prefix !== '' };
}

async function holdsScope(req: Request, scope: 'workspace:read' | 'host:mcp:manage'): Promise<boolean> {
  try {
    await requireTenantScope(req, scope);
    return true;
  } catch (err) {
    if (err instanceof OpenwopError && (err.httpStatus === 401 || err.httpStatus === 403)) return false;
    throw err;
  }
}

function requirePerson(req: Request): Principal {
  const principal = req.principal;
  // A person manages exposure, never an anonymous session: an anon visitor has
  // no workspace an external client could reach (the mount refuses them).
  if (!principal || principal.auth?.kind === 'anon') {
    throw new OpenwopError('unauthenticated', 'Sign in to manage AI client access.', 401, {});
  }
  return principal;
}

function registerMcpExposureRoutes(app: Express, deps: Deps): void {
  app.get(MCP_EXPOSURE_PATH, async (req, res, next) => {
    try {
      const principal = requirePerson(req);
      if (!(await holdsScope(req, 'workspace:read'))) {
        throw new OpenwopError('forbidden_scope', 'Missing required scope: workspace:read', 403, { requiredScope: 'workspace:read' });
      }
      const caller = await mcpCallerFor(req, principal, deps.hostSuite.workflowCatalog);
      const exposure = await exposureFor(caller);
      const view = (m: ExposedToolManifest, disabled: boolean) => {
        const d = toDescriptor(m);
        return {
          key: exposureKey(m.source, m.workflowId, m.name),
          name: m.name,
          description: m.description ?? '',
          source: m.source,
          safetyTier: d.safetyTier,
          approval: d.approval,
          requiredScopes: (d.auth as { scopes: string[] }).scopes,
          ...(m.mcpFeatureToggle ? { featureToggle: m.mcpFeatureToggle } : {}),
          disabled,
        };
      };
      const tools = [...exposure.tools.map((m) => view(m, false)), ...exposure.suppressed.map((m) => view(m, true))]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      res.json({
        enabled: process.env.OPENWOP_MCP_SERVER_ENABLED === 'true',
        endpoint: mcpPublicEndpoint(req),
        protocolVersions: [...MCP_SUPPORTED_VERSIONS],
        canManage: await holdsScope(req, 'host:mcp:manage'),
        tools,
      });
    } catch (err) { next(err); }
  });

  // ONE entry per write, merged server-side by CAS (grade-code MCPCD-3): never a
  // whole-set replace built from one admin's filtered view.
  app.patch(MCP_EXPOSURE_PATH, async (req, res, next) => {
    try {
      const principal = requirePerson(req);
      await requireTenantScope(req, 'host:mcp:manage');
      const tenantId = tenantOf(req);
      const body = (req.body ?? {}) as { key?: unknown; disabled?: unknown };
      const record = await setEntryDisabled(tenantId, body.key, body.disabled);
      // Visible in the workspace Audit Log (the flat log that page reads); the
      // payload carries the tenant stamp that log's tenant filter requires.
      await deps.storage.appendAudit({
        timestamp: record.updatedAt,
        principalId: principal.principalId,
        action: 'mcp.exposure.updated',
        resource: `mcp-exposure:${tenantId}`,
        outcome: 'success',
        // WHICH entry and which way (grade-ux MCPUX-11), not just a count. The key
        // is host vocabulary (source:workflowId:toolName), never peer text.
        payload: { tenantId, key: body.key, disabled: body.disabled, disabledCount: record.disabled.length },
      });
      res.json({ disabled: record.disabled, updatedAt: record.updatedAt });
    } catch (err) { next(err); }
  });
}

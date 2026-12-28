/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the share-resolver SEAM.
 *
 * `sharingService.ts` used to hold a closed `RESOLVERS` map that statically
 * imported crm, commerce, campaign-ops, creative-briefs, documents, app-builder,
 * slides, cms, kb and prompts into a CORE feature. A build that dropped any of
 * those still compiled and shipped them through sharing. The map is inverted:
 * each OWNING feature registers its own resolver (from its `feature.ts`), and
 * sharing keeps only the link substrate (mint / resolve / revoke / verify) plus
 * the two resolvers it owns itself (`conversation`, `collab_invite`, both over
 * host stores — `coreShareResolvers.ts`).
 *
 * FAIL CLOSED. A type with no registered resolver behaves exactly like a type
 * whose owning feature is OFF: the public lane answers the uniform reason-less
 * 404 (never a 500, never the content of another type), a mint answers the same
 * 404, and it exposes no asset. `sharingService` asks `shareResolverFor` at every
 * site that used to index `RESOLVERS[...]` and treats `undefined` that way.
 *
 * The resolver objects, their access predicates and their toggle ids moved
 * VERBATIM into the owning modules; nothing about who may mint or read changed.
 * `test/sharing-resolver-registry.test.ts` pins the default-build table.
 */
import { getCanvasForTenant, getCanvasForCaller, canvasWriteAllowed, type CanvasRecordView } from '../../host/canvasSurface.js';
import { getToggleDefault } from '../../host/featureToggles/registry.js';
import { OpenwopError } from '../../types.js';

/** The closed list of the host's own shareable types. */
export type BuiltinResourceType = 'cms_page' | 'cms_release' | 'kb_collection' | 'document' | 'conversation' | 'prompt' | 'commerce_quote' | 'commerce_order' | 'app_builder_canvas' | 'slides_canvas' | 'creative_brief' | 'booking_manage' | 'sign_request' | 'campaign_approval' | 'client_report' | 'collab_invite';
/** Issue 5924 (ADR 1380) — a canvas type's own share type IS its canvas type id. It exists
 *  only once `registerCanvasShare` was called for it. */
export type CanvasShareType = `canvas.${string}`;
export type ResourceType = BuiltinResourceType | CanvasShareType;
export const RESOURCE_TYPES: readonly BuiltinResourceType[] = ['cms_page', 'cms_release', 'kb_collection', 'document', 'conversation', 'prompt', 'commerce_quote', 'commerce_order', 'app_builder_canvas', 'slides_canvas', 'creative_brief', 'booking_manage', 'sign_request', 'campaign_approval', 'client_report', 'collab_invite'];

/** Bound on a social-card description (public, bounded). */
export const SHARE_DESCR_MAX = 320;

export interface ShareCard { title: string; description: string; imageToken?: string }

export interface ShareResolver {
  /**
   * SHARE-1 — the OWNING feature's toggle id, consulted against the **link's**
   * tenant (never the caller's — that was the org-invitations defect) on every
   * public read and at mint. ONE gate, driven from this table, rather than a
   * per-resolver `resolveOne` call: repeating the check per method is how
   * `creative_brief.card` ended up serving an OG card for content its own
   * `load` had already darkened (SHARE-3).
   *
   * `null` is a DECISION recorded in place, never silence. `resolveOne` returns
   * `null` for a feature that declares no toggle default — so a fail-closed
   * gate keyed on an always-on feature would darken every link of that type
   * forever, which is strictly worse than the gap it closes. Each `null`
   * carries the reason it is null, at its resolver.
   *
   * DRIFT GUARD: `test/sharing-owning-feature-gate.test.ts` asserts every non-null
   * id is a REGISTERED toggle default. If an owning feature later graduates to
   * always-on, CI goes red — instead of the public lane silently going dark.
   */
  toggleId: string | null;
  /** ADR 0924 P2c (review L1) — an EXPIRED link of this type answers the uniform
   *  404, not the honest 410. For a capability link whose holder decides
   *  something (the client approver), "this link existed and lapsed" is one more
   *  fact a probe could learn, and the approver's next step is the same either
   *  way (the agency sends a new link). Absent ⇒ the 410 (R2 SR-10). */
  expiredAsNotFound?: true;
  /** Mint-time: assert the resource exists in (tenant, org) and is in a mintable
   *  STATUS; throw 404 (or the status 409) otherwise. ADR 0887 D1 — WHO may mint
   *  (the ADR 0643 R3 subject binding, ADR 0644 D1's prompt visibility, the canvas
   *  read/write floor) moved to `entitlement`, which the public lane re-runs. */
  validate(tenantId: string, orgId: string, resourceId: string): Promise<void>;
  /** Public read-only projection (or null if the resource is gone). `opts.snapshotAt`
   *  (ADR 0122 Phase 3) is the link's mint time — a resolver that snapshots
   *  time-ordered content (a conversation) MUST NOT expose anything created after it. */
  load(tenantId: string, orgId: string, resourceId: string, opts?: { snapshotAt?: string }): Promise<Record<string, unknown> | null>;
  /** Social-card metadata (or null if gone). */
  card(tenantId: string, orgId: string, resourceId: string, opts?: { snapshotAt?: string }): Promise<ShareCard | null>;
  /**
   * ADR 0887 D1 — may `subject` PUBLISH (`mode:'publish'`) or READ (`mode:'read'`,
   * the D2 owner-list redaction) this resource? `null` = yes; an OpenwopError =
   * no, and is exactly what the MINT throws. The ONE subject predicate: the mint,
   * every public read (re-run for the link's publisher) and the owner list all
   * call it, so they cannot disagree.
   *
   * ABSENCE is not this hook's question: a resource that no longer exists answers
   * `null` and `load` reports it gone (the SHARE-UX-1 `resource-gone` reason).
   * Existence MUST be decided by an UNFILTERED read — never by a subject-filtered
   * read that returns null for a refused caller (architect H2: that would read a
   * refusal as absence and grant).
   *
   * `validate` keeps existence + mint-only STATUS rules (an approved brief, a
   * `sent` quote); this hook is never asked about status, which is why the read
   * lane re-runs it and not `validate` (an accepted quote is still served).
   */
  entitlement(tenantId: string, orgId: string, resourceId: string, subject: string, mode: 'publish' | 'read'): Promise<OpenwopError | null>;
}

const registry = new Map<ResourceType, ShareResolver>();

/**
 * Register the resolver for one resource type. Called by the owning feature
 * (its `feature.ts`, at route registration). The type must be one of
 * `RESOURCE_TYPES` (the closed wire vocabulary of `resourceType`); a later
 * registration for the same type replaces the earlier one, so a repeated
 * `createApp` (tests, hot reload) is idempotent.
 */
export function registerShareResolver(type: ResourceType, resolver: ShareResolver): void {
  if (!(RESOURCE_TYPES as readonly string[]).includes(type)) {
    throw new Error(`registerShareResolver: unknown share resource type "${String(type)}"`);
  }
  registry.set(type, resolver);
}

/** The registered resolver, or `undefined` — which every caller treats as the
 *  owning feature being OFF (fail closed: uniform 404, no content, no assets). */
export function shareResolverFor(type: string): ShareResolver | undefined {
  return registry.get(type as ResourceType);
}

/** The types that currently have a resolver: `RESOURCE_TYPES` order, then canvas types. */
export function registeredShareResourceTypes(): ResourceType[] {
  return [...RESOURCE_TYPES.filter((t) => registry.has(t)), ...[...registry.keys()].filter(isCanvasShareType)];
}

const isCanvasShareType = (t: string): t is CanvasShareType => t.startsWith('canvas.');

/** May a link name this type at all? A canvas type counts only once registered. */
export function isShareResourceType(t: unknown): t is ResourceType {
  return typeof t === 'string' && ((RESOURCE_TYPES as readonly string[]).includes(t) || (isCanvasShareType(t) && registry.has(t)));
}

/** Test seam (never routed): drop one type's resolver; returns a restore fn. */
export function __unregisterShareResolverForTests(type: ResourceType): () => void {
  const prev = registry.get(type);
  registry.delete(type);
  return () => { if (prev) registry.set(type, prev); };
}

/** The uniform not-found every resolver throws/returns for an absent resource. */
export function shareResourceNotFound(resourceId: string): OpenwopError {
  return new OpenwopError('not_found', 'Resource not found in this organization.', 404, { resourceId });
}

/** ADR 0887 D1 — org-scoped resources: the publisher's org write (checked by the
 *  presence gate) is the whole entitlement; no per-subject visibility exists. */
export const ORG_SCOPED_ENTITLEMENT = async (): Promise<OpenwopError | null> => null;

/** ADR 0887 D1 — the canvas entitlement, shared by both canvas types. Order keeps
 *  the mint's codes (architect L2): read refusal 404 → write 403 `forbidden_scope`
 *  → user-owner 403 `forbidden`. */
export async function canvasEntitlement(typeId: string, tenantId: string, orgId: string, resourceId: string, subject: string, mode: 'publish' | 'read'): Promise<OpenwopError | null> {
  const exists = await getCanvasForTenant(tenantId, resourceId); // UNFILTERED existence (H2)
  if (!exists || exists.canvasTypeId !== typeId) return null;
  const c = await getCanvasForCaller(tenantId, resourceId, { subject });
  if (!c) return shareResourceNotFound(resourceId);
  // ADR 1160 D3 — a link is minted, and keeps serving, only in the canvas's own
  // org: a link from another org's path is absent (a stamped canvas moved out of
  // the link's org stops serving through the publisher re-check, `mode: 'read'`).
  if (c.orgId && c.orgId !== orgId) return shareResourceNotFound(resourceId);
  if (mode === 'read') return null;
  // ADR 0886 D1 — publishing a live public link is a WRITE on the owner,
  // decided in the owner's org (a reader of a project's canvas, or a writer
  // in some other org, must not publish it).
  if (!(await canvasWriteAllowed(tenantId, c, { subject }))) {
    return new OpenwopError('forbidden_scope', 'Missing required scope: workspace:write on the canvas owner', 403, { requiredScope: 'workspace:write' });
  }
  // Grade pass 2026-07-07 (DATA finding 6): a USER-owned canvas (ADR 0153 §R6
  // ownerSubject anchor) is publishable only by its owner. (Moved here from
  // `createLink` by ADR 0887, unchanged. Whether the write check above already
  // refuses every such caller is unmeasured, so the rule stays explicit.)
  if (c.ownerSubject?.kind === 'user' && c.ownerSubject.id !== subject) {
    return new OpenwopError('forbidden', 'Only the owner of this canvas may share it.', 403, { resourceId });
  }
  return null;
}

/** What an anonymous link holder gets of one canvas. Nothing else leaves the server. */
export interface CanvasAudienceView { title: string; description?: string; state: Record<string, unknown> }

export interface CanvasShareDefinition {
  canvasTypeId: CanvasShareType;
  /** The owning feature's toggle, checked on every public read and on every mint. */
  featureId: string;
  /**
   * The public view of one canvas. REQUIRED: the stored state is never served as it is, so
   * a type decides what an outsider may see (prices, notes, images it may not republish).
   * Asset tokens in the answer become publicly readable while the link is live. Null: there
   * is nothing to show, and the link reads as deleted content.
   */
  audience(canvas: { tenantId: string; orgId: string; canvasId: string; name?: string; state: Record<string, unknown> }): CanvasAudienceView | null | Promise<CanvasAudienceView | null>;
}

/** The canvas types whose links have a built-in type of their own. */
export const BUILTIN_CANVAS_SHARE_TYPES: Readonly<Record<string, BuiltinResourceType>> = { 'canvas.app-builder': 'app_builder_canvas', 'canvas.slides': 'slides_canvas' };

/**
 * Issue 5924 (ADR 1380) — make a canvas type shareable by public link. Call it from the
 * owning feature's `registerRoutes`. Who may publish is the host's rule for every canvas
 * (`canvasEntitlement`), so a type cannot loosen it.
 */
export function registerCanvasShare(def: CanvasShareDefinition): void {
  const { canvasTypeId, featureId } = def;
  if (!/^canvas\.[a-z0-9][a-z0-9-]{0,63}$/.test(canvasTypeId)) throw new Error(`registerCanvasShare: '${canvasTypeId}' is not a canvas type id (canvas.<lower-case name>)`);
  if (Object.hasOwn(BUILTIN_CANVAS_SHARE_TYPES, canvasTypeId)) throw new Error(`registerCanvasShare: '${canvasTypeId}' already has a share type of its own`);
  if (!getToggleDefault(featureId)) throw new Error(`registerCanvasShare('${canvasTypeId}'): '${featureId}' is not a registered feature toggle`);
  // Unfiltered on purpose, as the built-in canvas shares read: the visitor is anonymous, and
  // `entitlement` has decided for the publisher before `load` or `card` runs.
  const ofType = async (tenantId: string, canvasId: string): Promise<CanvasRecordView | null> => {
    const c = await getCanvasForTenant(tenantId, canvasId);
    return c?.canvasTypeId === canvasTypeId ? c : null;
  };
  const view = async (tenantId: string, orgId: string, canvasId: string): Promise<CanvasAudienceView | null> => {
    const c = await ofType(tenantId, canvasId);
    if (!c) return null;
    const state = c.state && typeof c.state === 'object' && !Array.isArray(c.state) ? c.state as Record<string, unknown> : {};
    return def.audience({ tenantId, orgId: c.orgId ?? orgId, canvasId, ...(c.name ? { name: c.name } : {}), state });
  };
  registry.set(canvasTypeId, {
    toggleId: featureId,
    async validate(tenantId, _orgId, canvasId) {
      if (!(await ofType(tenantId, canvasId))) throw shareResourceNotFound(canvasId);
    },
    entitlement: (tenantId, orgId, canvasId, subject, mode) => canvasEntitlement(canvasTypeId, tenantId, orgId, canvasId, subject, mode),
    async load(tenantId, orgId, canvasId) {
      const v = await view(tenantId, orgId, canvasId);
      return v && { kind: 'canvas', canvasTypeId, title: v.title, state: v.state };
    },
    async card(tenantId, orgId, canvasId) {
      const v = await view(tenantId, orgId, canvasId);
      return v && { title: v.title, description: (v.description ?? '').slice(0, SHARE_DESCR_MAX) };
    },
  });
}

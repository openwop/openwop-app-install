/**
 * ADR 1122 — who may read an asset's bytes at `GET /host/openwop-app/assets/:token`.
 *
 * The token used to be the credential: anyone holding a URL could read the bytes
 * for as long as they existed (a ~100-year backstop TTL), so removing a member or
 * unpublishing a page revoked nothing. The URL stays an identifier, because it is
 * stored in drawings, slides, documents and replayed run events. The decision is
 * made here, when the bytes are read.
 *
 * A read passes on one arm:
 *  - `operator`: superadmin, a wildcard bearer, or an env key bound to the asset's tenant;
 *  - `session`: the person is present in the asset's tenant. A personal tenant
 *    (`user:`/`anon:`) admits only its own owner. Any other tenant admits whoever
 *    `resolveTenantLevelScopes` places there (a workspace member, an API key through
 *    its issuer), keyed on the person, not on the active tenant;
 *  - `public`: a public surface holds a grant on the token (D2.2). This is a point
 *    lookup keyed by token, never a scan; providers write and delete grants (P1).
 * The signed arm (`?exp&sig`, D2.3) lands in P2.
 *
 * Staged by `OPENWOP_ASSET_ACCESS` (D5): `off` (default) serves as before, `report`
 * serves and logs each read that would be refused, and `enforce` refuses with the
 * same 404 an unknown token gets.
 */
import { ASSET_SIGNATURE_PARAM, assetSignatureRemaining } from './assetSigning.js';
import { createLogger } from '../observability/logger.js';
import { OpenwopError } from '../types.js';
import type { Request } from 'express';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { isMembershipRootedWorkspace, resolveEffectiveAccess, resolveTenantLevelScopes } from './accessControlService.js';
import { callerSubject, isPersonalTenantId, personalTenantOf } from './requestSubject.js';
import { isSuperadmin } from './superadmin.js';
import { levelSatisfies, resolveSubjectAccess } from './subjectAccess.js';
import { privateProjectIds } from './runProjectAccess.js';
import type { MediaOwner, MediaOwnerSubject, MediaScopedBy } from './inMemorySurfaces.js';

const log = createLogger('host.assetAccess');

export type AssetAccessMode = 'off' | 'report' | 'enforce';
export type AssetAccessArm = 'operator' | 'session' | 'public' | 'signed';
/** `remaining` (seconds) is set for a signed read, so its cache lifetime never outlives the signature. */
export type AssetAccessDecision = { allowed: true; arm: AssetAccessArm; remaining?: number; onPage?: boolean } | { allowed: false; arm: null };

export function assetAccessMode(): AssetAccessMode {
  const v = process.env.OPENWOP_ASSET_ACCESS?.trim().toLowerCase();
  return v === 'report' || v === 'enforce' ? v : 'off';
}

/** ADR 1211 D3 — `OPENWOP_ASSET_SCOPE`, the owner-scope check on the session arm.
 *  Same parsing as `assetAccessMode`. It only ever narrows the session arm, and is
 *  inert while `OPENWOP_ASSET_ACCESS` is `off` (the route evaluates nothing). */
export function assetScopeMode(): AssetAccessMode {
  const v = process.env.OPENWOP_ASSET_SCOPE?.trim().toLowerCase();
  return v === 'report' || v === 'enforce' ? v : 'off';
}

/** ADR 1211 D3 — the boot warnings for the two switches. Called once from `index.ts`. */
export function assetAccessBootWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const access = (() => { const v = env.OPENWOP_ASSET_ACCESS?.trim().toLowerCase(); return v === 'report' || v === 'enforce' ? v : 'off'; })();
  const scope = (() => { const v = env.OPENWOP_ASSET_SCOPE?.trim().toLowerCase(); return v === 'report' || v === 'enforce' ? v : 'off'; })();
  const out: string[] = [];
  if (env.NODE_ENV === 'production' && access === 'off') {
    out.push('asset_access_off_in_production');
    log.warn('asset_access_off_in_production', { note: 'OPENWOP_ASSET_ACCESS is off: anyone holding an asset URL reads its bytes for as long as they exist (ADR 1122, ADR 1211 D3)' });
  }
  if (access === 'off' && scope !== 'off') {
    out.push('asset_scope_inert');
    log.warn('asset_scope_inert', { scope, note: 'OPENWOP_ASSET_SCOPE has no effect while OPENWOP_ASSET_ACCESS is off (ADR 1211 D3)' });
  }
  if (access === 'report' && scope === 'enforce') {
    out.push('asset_scope_enforce_under_report');
    log.warn('asset_scope_enforce_under_report', { note: 'OPENWOP_ASSET_SCOPE=enforce under OPENWOP_ASSET_ACCESS=report: owner-scope failures are logged as asset_access_would_deny and still served (ADR 1211 D3)' });
  }
  return out;
}

/** D2.2 — one row per (tenant, token): which public surfaces of that tenant reference
 *  it. Keyed by BOTH, so a tenant can only ever write its own rows. Keyed by token
 *  alone (P0), a tenant that put another tenant's token on its own page could write
 *  the row first and block the owner's grant for good. */
interface AssetGrant { key: string; token: string; tenantId: string; grantors: string[] }
const grantKey = (tenantId: string, token: string): string => `${tenantId}|${token}`;
const grants = new DurableCollection<AssetGrant>('asset:grant', (g) => g.key, undefined, (g) => g.tenantId);
declareCollection('asset:grant', { // ADR 1169 P2
  owner: 'host', description: 'For one (tenant, media token), the public surfaces of that tenant that show it, which makes the asset publicly readable', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept while a surface shows the token; a revoke leaves an empty set that grants nothing' }, references: [{ field: 'token', target: 'media:asset', onDelete: 'keep' }],
});

/** Apply `change` to the (tenant, token) grantor set under compare-and-swap, so two
 *  surfaces granting or revoking at once never drop each other's entry. A revoke
 *  leaves an empty set rather than deleting the row: a delete cannot be made
 *  conditional, and an unconditional one could remove a grant written in between.
 *  An empty set grants nothing (`hasPublicGrant`). */
async function updateGrant(tenantId: string, token: string, create: boolean, change: (grantors: string[]) => string[]): Promise<void> {
  const key = grantKey(tenantId, token);
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await grants.get(key);
    if (!cur && !create) return; // revoking a grant that never existed
    const grantors = change(cur?.grantors ?? []);
    if (cur && grantors.length === cur.grantors.length && grantors.every((g, i) => g === cur.grantors[i])) return;
    if (await grants.compareAndSwap(cur, { key, token, tenantId, grantors })) return;
  }
  throw new Error(`asset grant for a token stayed contended after 8 attempts`);
}

/** A public surface of `tenantId` (`grantor`, e.g. `cms-page:<id>`) now shows `token`.
 *  Idempotent. A token of another tenant is never admitted by it (`hasPublicGrant`
 *  reads the row under the asset's own tenant). */
export async function grantPublicAsset(tenantId: string, token: string, grantor: string): Promise<void> {
  await updateGrant(tenantId, token, true, (g) => (g.includes(grantor) ? g : [...g, grantor]));
}

/** `grantor` of `tenantId` no longer shows `token`. Idempotent. */
export async function revokePublicAsset(tenantId: string, token: string, grantor: string): Promise<void> {
  await updateGrant(tenantId, token, false, (g) => g.filter((x) => x !== grantor));
}

/**
 * The P0 grant shape (`hostext:asset:grant:<token>`, no tenant in the key) must not
 * outlive P1a: such a row is inert under the `<tenantId>|<token>` lookup, but its
 * presence means a store was written by the P0 build with the switch on, which this
 * ADR forbids (P0's key let one tenant block another's grant). Finds them, says so
 * loudly, and deletes them. Bounded: one page of rows per call.
 */
export async function purgeLegacyGrantRows(storage: { kvListPage?: (p: string, o: { after?: string; limit: number }) => Promise<ReadonlyArray<{ key: string; value: string }>> }): Promise<number> {
  if (!storage.kvListPage) return 0;
  const prefix = 'hostext:asset:grant:';
  const legacy = (await storage.kvListPage(prefix, { limit: 500 })).filter((r) => !r.key.slice(prefix.length).includes('|'));
  if (legacy.length === 0) return 0;
  log.error('asset_access_legacy_grant_rows', {
    count: legacy.length,
    note: 'P0 token-only grant rows found: OPENWOP_ASSET_ACCESS was on before P1a deployed. They are inert and are being deleted.',
  });
  for (const r of legacy) await grants.delete(r.key.slice(prefix.length));
  return legacy.length;
}

/** The public surfaces that show `token` now; empty when none does. */
async function publicGrantorsOf(token: string, tenantId: string): Promise<readonly string[]> {
  return (await grants.get(grantKey(tenantId, token)))?.grantors ?? [];
}
async function hasPublicGrant(token: string, tenantId: string): Promise<boolean> {
  return (await publicGrantorsOf(token, tenantId)).length > 0;
}

function isOperatorFor(req: Request, tenantId: string): boolean {
  if (isSuperadmin(req) || req.principal?.tenants?.includes('*') === true) return true;
  return req.principal?.auth?.kind === 'env-key' && req.principal.tenants?.includes(tenantId) === true;
}

async function presentInTenant(req: Request, tenantId: string): Promise<boolean> {
  if (isPersonalTenantId(tenantId)) return personalTenantOf(req) === tenantId;
  const subject = callerSubject(req);
  if (!subject) return false;
  return (await resolveTenantLevelScopes(tenantId, subject)).basis !== 'none';
}

/**
 * ADR 1122 D2.1 / P1c — the org that owns an asset, when the asset is a media-library
 * row that names one. A host seam (the host never imports a feature): the media
 * feature registers a point lookup over its own token index, plus one bounded step of
 * a backfill that fills index rows for assets created before the index existed. The
 * asset-grant reconcile drives that backfill.
 */
export interface AssetOrgResolver {
  /** The owning org, or undefined when the token is not a library asset (or is not
   *  indexed yet). A point read only: never a scan on the serve path. */
  orgOf(tenantId: string, token: string): Promise<string | undefined>;
  /** ADR 1211 D6 — the library row's owner (org and project) for the token, the
   *  backfill's `library` source and its repair path. Same point read as `orgOf`.
   *  Optional so a resolver registered before ADR 1211 keeps compiling. */
  ownerOf?(tenantId: string, token: string): Promise<{ orgId: string; ownerSubject?: MediaOwnerSubject } | undefined>;
  /** One bounded backfill step. `next` absent means the walk is complete. */
  backfillStep(cursor: string | undefined): Promise<{ next?: string }>;
}
let orgResolver: AssetOrgResolver | null = null;
export function registerAssetOrgResolver(r: AssetOrgResolver): void { orgResolver = r; }
export function assetOrgResolver(): AssetOrgResolver | null { return orgResolver; }

/**
 * D2.1 — a session read of an org-owned library asset also needs the caller's access
 * in that org (`workspace:read`), so a workspace member outside client org X does not
 * see org X's library. These pass without it:
 *  - a personal tenant (one principal);
 *  - an asset that is not a library row, or that belongs to the workspace root;
 *  - a workspace admin (`host:members:manage` on the root of a membership-rooted
 *    workspace, the #5930 org-list exit).
 * A failed index read is retried once, then FAILS CLOSED (the uniform 404) and is
 * logged. Falling back to the tenant floor would reopen, on every store blip, the
 * cross-client read this floor closes. Public-grant reads are unaffected, so
 * published pages keep loading.
 */
async function passesOrgFloor(req: Request, tenantId: string, token: string): Promise<boolean> {
  if (isPersonalTenantId(tenantId) || !orgResolver) return true;
  let orgId: string | undefined;
  try {
    orgId = await orgResolver.orgOf(tenantId, token);
  } catch {
    try {
      orgId = await orgResolver.orgOf(tenantId, token); // one quick retry
    } catch (err) {
      log.error('asset_org_floor_lookup_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }
  if (!orgId || orgId === tenantId) return true;
  return callerReadsOrg(req, tenantId, orgId); // ADR 1211 D2 rule 3: the one copy of the rule
}

/** Decide one read of `token`, owned by `tenantId`. Never throws for a refusal; a
 *  store error propagates (an unreadable member store is not "you may not").
 *
 *  ADR 1211 — `entry` is the byte row the route already resolved. With
 *  `OPENWOP_ASSET_SCOPE` at `report` or `enforce` the session arm also needs
 *  `passesOwnerScope`. Under `enforce` a failure fails the arm (the read falls
 *  through to `public`); under `report` the arm still admits, and `scopeWouldDeny`
 *  is set when nothing else would have admitted the read, for the route to log. */
export async function decideAssetRead(req: Request, token: string, tenantId: string, entry?: AssetOwnerFields | null): Promise<AssetAccessDecision & { scopeWouldDeny?: ScopeRefusal }> {
  // D2.3 / P2 — a valid signature for exactly this token admits, with no session and no
  // store read. A bad one is ignored here, never an error: the other arms still decide.
  const remaining = assetSignatureRemaining(token, req.query[ASSET_SIGNATURE_PARAM]);
  if (remaining !== null) return { allowed: true, arm: 'signed', remaining };
  if (isOperatorFor(req, tenantId)) return { allowed: true, arm: 'operator' };
  if (await presentInTenant(req, tenantId) && (await passesOrgFloor(req, tenantId, token))) {
    const scope = assetScopeMode();
    if (scope === 'off' || !entry) return { allowed: true, arm: 'session' };
    const verdict = await passesOwnerScope(req, { ...entry, tenantId });
    if (verdict.ok) return { allowed: true, arm: 'session' };
    const refusal: ScopeRefusal = { reason: verdict.reason, ...(entry.scopedBy ? { scopedBy: entry.scopedBy } : {}) };
    if (scope === 'report') {
      // Logged only when the read would actually be refused: public would not admit.
      return (await hasPublicGrant(token, tenantId)) ? { allowed: true, arm: 'session' } : { allowed: true, arm: 'session', scopeWouldDeny: refusal };
    }
    // enforce: the session arm fails; public may still admit below.
  }
  const grantors = await publicGrantorsOf(token, tenantId);
  if (grantors.length > 0) return { allowed: true, arm: 'public', onPage: grantors.some((g) => g.startsWith('cms-page:')) };
  return { allowed: false, arm: null };
}

// ── ADR 1211 D2 — the owner scope on the session arm ─────────────────────────

/** The byte-row fields the owner-scope check reads (`MediaAssetEntry`'s ADR 1211 stamp). */
export interface AssetOwnerFields { tenantId: string; orgId?: string; ownerSubject?: MediaOwnerSubject; scopedBy?: MediaScopedBy }
export interface ScopeRefusal { reason: 'org' | 'subject'; scopedBy?: MediaScopedBy }

/** Run `fn`, retrying once on a throw; a second throw logs and yields `undefined`. */
async function retryOnce<T>(tenantId: string, step: 'org' | 'subject', fn: () => Promise<T>): Promise<{ value: T } | undefined> {
  try { return { value: await fn() }; } catch {
    try { return { value: await fn() }; } catch (err) {
      log.error('asset_scope_lookup_failed', { tenantId, step, error: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }
}

/**
 * ADR 1211 D2 rule 3 / ADR 1122 P1c — may the caller read org `orgId` of `tenantId`?
 * `workspace:read` in the org, or `host:members:manage` on the root of a
 * membership-rooted workspace (the #5930 org-list exit). The ONE copy of that rule:
 * `passesOrgFloor` and `passesOwnerScope` both call it, so they cannot drift. The
 * root itself (`orgId === tenantId`) is the tenant floor, already passed.
 */
export async function callerReadsOrg(req: Request, tenantId: string, orgId: string): Promise<boolean> {
  return subjectReadsOrg(callerSubject(req), tenantId, orgId);
}
async function subjectReadsOrg(subject: string | undefined, tenantId: string, orgId: string): Promise<boolean> {
  if (orgId === tenantId) return true;
  if (!subject) return false;
  if (isMembershipRootedWorkspace(tenantId) && (await resolveTenantLevelScopes(tenantId, subject)).scopes.includes('host:members:manage')) return true;
  return (await resolveEffectiveAccess(tenantId, { subject, orgId })).scopes.includes('workspace:read');
}

let warnedNoResolver = false;

/**
 * ADR 1211 D2 — the owner-scope condition of the session arm, evaluated after
 * `presentInTenant` and `passesOrgFloor`, on the byte row's own `tenantId` (never
 * the request's):
 *  1. a personal tenant passes (one principal);
 *  2. a row with no `orgId` passes: an unscoped pre-ADR row (counted, D7) or a
 *     `system:` row;
 *  3. org: `callerReadsOrg(tenantId, orgId)`;
 *  4. project: `resolveSubjectAccess` + `levelSatisfies(…, 'read')`, the pair
 *     `canReadDocument` makes. A project the private-project cache says is NOT
 *     private was decided by rule 3, so the resolver is skipped. A `null` answer
 *     (no resolver) FAILS CLOSED, unlike Documents: for an asset the kind is
 *     always `project`, so `null` can only mean the resolver is missing;
 *  5. a lookup that throws is retried once, then fails closed
 *     (`asset_scope_lookup_failed`).
 */
export async function passesOwnerScope(req: Request, entry: AssetOwnerFields): Promise<{ ok: true } | { ok: false; reason: 'org' | 'subject' }> {
  const { tenantId } = entry;
  if (isPersonalTenantId(tenantId)) return { ok: true };
  if (!entry.orgId) {
    if (!entry.scopedBy) countUnscopedRead(tenantId);
    return { ok: true };
  }
  const orgOk = await retryOnce(tenantId, 'org', () => callerReadsOrg(req, tenantId, entry.orgId!));
  if (!orgOk?.value) return { ok: false, reason: 'org' };
  const project = entry.ownerSubject;
  if (!project) return { ok: true };
  const readsProject = assetProjectReader(tenantId, callerSubject(req));
  const verdict = await retryOnce(tenantId, 'subject', () => readsProject(project.id));
  return verdict?.value ? { ok: true } : { ok: false, reason: 'subject' };
}

/**
 * ADR 1211 D5.1 — may `subject` pick this file for something others will see? For a store
 * with no organization of its own (a collection record). The serve route's rules, without
 * a request. `causedBy` is who set up a run nobody started: it limits the organization and
 * opens no private project. With neither, only a file the workspace owns passes.
 */
export async function subjectReadsAsset(tenantId: string, token: string, entry: AssetOwnerFields, subject: string | undefined, causedBy?: string): Promise<boolean> {
  if (entry.tenantId === HOST_BRAND_TENANT) return true;
  if (entry.tenantId !== tenantId) return false;
  if (isPersonalTenantId(tenantId)) return true;
  const owner = entry.orgId ? entry : await orgResolver?.ownerOf?.(tenantId, token);
  if (!owner?.orgId) return true;
  if (!(await subjectReadsOrg(subject ?? causedBy, tenantId, owner.orgId))) return false;
  return !owner.ownerSubject || assetProjectReader(tenantId, subject)(owner.ownerSubject.id);
}

/**
 * ADR 1211 D2 rule 4 / D5.1 — may `subject` read assets owned by a project of
 * `tenantId`? The ONE copy of the asset project rule, shared by the serve route
 * and the library's read filters (P1), so the two cannot disagree about a row:
 *  - a project the private-project cache says is NOT private: yes (the org rule,
 *    checked by the caller, decided);
 *  - otherwise `resolveSubjectAccess` + `levelSatisfies(…, 'read')`, the pair
 *    `canReadDocument` makes; a `null` (no `project` resolver) is a NO, logged
 *    once per process (`asset_scope_no_resolver`).
 * The private set and each project's answer are memoised for the reader's life
 * (one request). A lookup error propagates; the caller decides how to fail.
 */
export function assetProjectReader(tenantId: string, subject: string | undefined): (projectId: string) => Promise<boolean> {
  let privates: Promise<ReadonlySet<string> | null> | undefined;
  const answers = new Map<string, Promise<boolean>>();
  return (projectId) => {
    let p = answers.get(projectId);
    if (!p) {
      p = (async () => {
        privates ??= privateProjectIds(tenantId).catch(() => null);
        const ids = await privates;
        if (ids !== null && !ids.has(projectId)) return true;
        const level = await resolveSubjectAccess(tenantId, { kind: 'project', id: projectId }, subject);
        if (level === null) {
          if (!warnedNoResolver) { warnedNoResolver = true; log.error('asset_scope_no_resolver', { tenantId, note: 'no `project` subject-access resolver is registered; project-owned asset reads are refused (ADR 1211 D2)' }); }
          return false;
        }
        return levelSatisfies(level, 'read');
      })();
      // A failure is not memoised: the retry must ask again.
      p.catch(() => { if (answers.get(projectId) === p) answers.delete(projectId); });
      answers.set(projectId, p);
    }
    return p;
  };
}

/** ADR 0511 — the one tenant that holds the app's own published logos (`brandAssets.ts`).
 *  They are shown to everyone, signed in or not, so any export may embed them. Compared
 *  as an exact id: no other tenant passes. */
export const HOST_BRAND_TENANT = 'host:brand';

/**
 * ADR 1211 D4 — may this request's caller have the bytes of `entry` copied into a file it is
 * making (a slide deck export)? The session arm's own rule, with the tenant compared here: the
 * same tenant, the D2.1 org floor, then the owner scope. It does NOT consult the two switches:
 * they stage who may open a URL, and a copy made for someone else's tenant is never right.
 * Bytes stored before ADR 1211 name no owner: the library's own record of the token decides,
 * as in `readTokenAs`. Answers who owns the file, for `ownerOfExport`, or `null` for no.
 */
export async function ownerIfCopyable(req: Request, tenantId: string, token: string, entry: AssetOwnerFields): Promise<AssetOwnerFields | null> {
  if (entry.tenantId === HOST_BRAND_TENANT) return entry;
  if (entry.tenantId !== tenantId || !(await passesOrgFloor(req, tenantId, token))) return null;
  let owned = entry;
  if (!entry.orgId) {
    const recorded = await retryOnce(tenantId, 'org', async () => orgResolver?.ownerOf?.(tenantId, token));
    if (!recorded) return null; // the library could not be read
    owned = { ...entry, ...recorded.value };
  }
  return (await passesOwnerScope(req, owned)).ok ? owned : null;
}

/**
 * ADR 1211 D4 — who owns an exported file (a deck, a document) that holds copies of
 * `embedded`. Its source's own owner, unless a copy comes from a private project the source
 * is not in: then that project, because a link to the export must not show more people the
 * picture. Two private projects are refused, as `ownerOfDerived` does: one owner cannot keep
 * both promises.
 */
export async function ownerOfExport(tenantId: string, source: MediaOwner, embedded: ReadonlyArray<AssetOwnerFields>): Promise<MediaOwner> {
  const own = source.orgId === null ? undefined : source.ownerSubject?.id;
  const others = new Map<string, { orgId: string; ownerSubject: MediaOwnerSubject }>();
  for (const { orgId, ownerSubject } of embedded) {
    if (orgId && ownerSubject && ownerSubject.id !== own) others.set(ownerSubject.id, { orgId, ownerSubject });
  }
  if (others.size === 0) return source;
  const privates = await privateProjectIds(tenantId);
  const isPrivate = (id: string): boolean => privates === null || privates.has(id); // unknown counts as private
  const [first, second] = [...others.values()].filter((o) => isPrivate(o.ownerSubject.id));
  if (!first) return source;
  if (second || (own !== undefined && isPrivate(own))) {
    throw new OpenwopError('validation_error', 'This file would combine images of different private projects. Use images from one project.', 422, { reason: 'mixed_private_projects' });
  }
  return first;
}

// ── ADR 1211 D7 — unscoped reads, counted per instance and per tenant ────────

const UNSCOPED_FLUSH_MS = 10 * 60 * 1000;
const unscoped = new Map<string, { reads: number; lastFlushMs: number }>();

/** A session read of an unscoped row in a membership-rooted workspace. Flushed as
 *  `asset_access_scope_unscoped {tenantId, reads}` at most once per tenant per 10
 *  minutes (the first read of a window flushes at once). */
function countUnscopedRead(tenantId: string): void {
  if (!isMembershipRootedWorkspace(tenantId)) return;
  const now = Date.now();
  const cur = unscoped.get(tenantId) ?? { reads: 0, lastFlushMs: 0 };
  cur.reads += 1;
  if (now - cur.lastFlushMs >= UNSCOPED_FLUSH_MS) {
    log.info('asset_access_scope_unscoped', { tenantId, reads: cur.reads });
    cur.reads = 0;
    cur.lastFlushMs = now;
  }
  unscoped.set(tenantId, cur);
  if (unscoped.size > 10_000) unscoped.delete(unscoped.keys().next().value as string); // bounded
}

/** Test seam: the reads counted since the last flush, per tenant. */
export function unscopedReadsPending(tenantId: string): number { return unscoped.get(tenantId)?.reads ?? 0; }
/** Test seam: forget the counters so the next read flushes at once. */
export function resetUnscopedReadCounters(): void { unscoped.clear(); }

/** Where a refused read came from, for the report log: the referring origin and the
 *  fetch destination. Never the token, the path or a query. */
export function assetReadConsumer(req: Request): { referrerOrigin?: string; dest?: string } {
  const out: { referrerOrigin?: string; dest?: string } = {};
  const ref = req.header('referer');
  if (ref) { try { out.referrerOrigin = new URL(ref).origin; } catch { out.referrerOrigin = 'invalid'; } }
  const dest = req.header('sec-fetch-dest');
  if (dest) out.dest = dest;
  return out;
}

/** ADR 1370 D3 — how long a browser may keep a published page's image, in seconds. Also
 *  the longest a withdrawn image can still show. `OPENWOP_PAGE_IMAGE_TTL_S` shortens it;
 *  a value that is not a number of seconds keeps the default, and an hour is the most. */
function pageImageTtlSeconds(): number {
  const raw = process.env.OPENWOP_PAGE_IMAGE_TTL_S?.trim();
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 3600) : 3600;
}

/** D4 — the Cache-Control a served read carries, by the arm that admitted it. */
export function assetCacheControl(decision: AssetAccessDecision, contentType = ''): string {
  if (decision.allowed && decision.arm === 'public') {
    // A token's bytes never change, so only a withdrawal limits how long to keep them.
    return `public, max-age=${decision.onPage && contentType.startsWith('image/') ? pageImageTtlSeconds() : 60}`;
  }
  // A signed read is cached no longer than its signature lives.
  if (decision.allowed && decision.arm === 'signed') return `private, max-age=${Math.min(300, decision.remaining ?? 0)}`;
  return 'private, max-age=300';
}

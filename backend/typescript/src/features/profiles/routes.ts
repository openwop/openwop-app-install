/**
 * User-profiles feature routes (host-extension, best-effort — ADR 0005).
 *
 * Surface under /v1/host/openwop-app/profiles:
 *   GET   /me                       the caller's own profile (lazily created)
 *   PATCH /me                       self-edit (text / contact / equipment /
 *                                   interests / availability)        [self only]
 *   GET   /                         tenant directory (every profile)
 *   GET   /:userId                  one user's profile (team-visible)
 *
 * TOGGLE-GATED (backend authority — ADR 0001 §3.4): every route resolves the
 * caller's `profiles` assignment server-side; off ⇒ 404. AUTHORITY (ADR 0005):
 * read = any signed-in tenant member; write = the caller's OWN profile only.
 * Tenant-scoped throughout (IDOR guard — a foreign-tenant id reads as 404).
 *
 * @see docs/adr/0005-profiles.md
 */

import type { Request, Response, NextFunction } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { callerSubject, personalTenantOf, isDurableCaller } from '../../host/requestSubject.js';
import { projectAgentActivity } from '../../host/agentActivity.js';
import { getUser, isEmailVouched, type User } from '../users/usersService.js';
import { indexProfile, teamPortfolioShareableKbProvider } from './profilesKnowledgeService.js';
import { getLiveShare, listLiveShares, resolveRouteDirectory } from './directory.js';
import { listHomeDirectory } from './homeDirectory.js';
import { getWorkspace } from '../../host/accessControlService.js';
import { registerShareableKb } from '../../host/shareableKb.js';
import { getRosterEntry } from '../../host/rosterService.js';
import { resolveMediaAsset } from '../../host/inMemorySurfaces.js';
import { passesOwnerScope } from '../../host/assetAccess.js';
import { isInlineImageType } from '../../host/assetServeHeaders.js';
import {
  addPortfolioToken,
  clearAvatar,
  getOrCreateProfile,
  getProfile,
  removePortfolioToken,
  setAvatarToken,
  setEndorsement,
  setOwnSkills,
  setOwnWorkflows,
  setAgentPinned,
  setWorkspaceShare,
  updateOwnProfile,
  viewOwnProfile,
  viewProfile,
  type AvailabilityStatus,
  type ProfileAvailability,
  type ProfileContact,
  type ProfilePatch,
} from './profilesService.js';

// Graduated to always-on (feature.ts § Correction 2026-06-12) — the routes
// serve unconditionally; identity + tenant scoping still gate every handler
// (resolveCallerUser fails closed for anonymous callers).

// ── Patch parsing (null = clear, undefined = leave) ─────────────────────────

/** A patch key absent ⇒ undefined (leave); JSON `null` ⇒ null (clear); a string
 *  ⇒ the trimmed value. Anything else is a validation error. */
function patchText(body: Record<string, unknown>, field: string): string | null | undefined {
  if (!(field in body)) return undefined;
  const v = body[field];
  if (v === null) return null;
  if (typeof v === 'string') return v;
  throw new OpenwopError('validation_error', `Field \`${field}\` must be a string or null.`, 400, { field });
}

function parseStringArray(body: Record<string, unknown>, field: string): string[] | undefined {
  if (!(field in body)) return undefined;
  const v = body[field];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new OpenwopError('validation_error', `Field \`${field}\` must be an array of strings.`, 400, { field });
  }
  return v as string[];
}

const AVAIL_STATUS: AvailabilityStatus[] = ['available', 'busy', 'away'];

function parseAvailability(body: Record<string, unknown>): ProfileAvailability | null | undefined {
  if (!('availability' in body)) return undefined;
  const v = body.availability;
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new OpenwopError('validation_error', 'Field `availability` must be an object or null.', 400, { field: 'availability' });
  }
  const a = v as Record<string, unknown>;
  const out: ProfileAvailability = {};
  if (typeof a.timezone === 'string') out.timezone = a.timezone;
  if (a.hoursPerWeek !== undefined) {
    if (typeof a.hoursPerWeek !== 'number' || !Number.isFinite(a.hoursPerWeek)) {
      throw new OpenwopError('validation_error', '`availability.hoursPerWeek` must be a number.', 400, { field: 'availability.hoursPerWeek' });
    }
    out.hoursPerWeek = a.hoursPerWeek;
  }
  if (a.status !== undefined) {
    if (!AVAIL_STATUS.includes(a.status as AvailabilityStatus)) {
      throw new OpenwopError('validation_error', `\`availability.status\` must be one of ${AVAIL_STATUS.join(', ')}.`, 400, { field: 'availability.status' });
    }
    out.status = a.status as AvailabilityStatus;
  }
  return out;
}

function parseContact(body: Record<string, unknown>): ProfileContact | null | undefined {
  if (!('contact' in body)) return undefined;
  const v = body.contact;
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new OpenwopError('validation_error', 'Field `contact` must be an object or null.', 400, { field: 'contact' });
  }
  const c = v as Record<string, unknown>;
  const links: { label: string; url: string }[] = [];
  if (c.links !== undefined) {
    if (!Array.isArray(c.links)) throw new OpenwopError('validation_error', '`contact.links` must be an array.', 400, { field: 'contact.links' });
    for (const raw of c.links) {
      if (typeof raw !== 'object' || raw === null) continue;
      const l = raw as Record<string, unknown>;
      const label = typeof l.label === 'string' ? l.label : '';
      const url = typeof l.url === 'string' ? l.url : '';
      if (label || url) links.push({ label, url });
    }
  }
  return {
    ...(typeof c.location === 'string' ? { location: c.location } : {}),
    links,
  };
}

/**
 * Surface (NOT own) the email-ownership status (ADR 0005 Phase 4, closing the
 * ADR 0004:167 deferral). A federated identity's email is verified by an
 * authoritative third party (the IdP). Since the host owns no password store
 * anymore (ADR 0026), every real account is federated (Firebase OIDC / SAML /
 * SCIM) — a non-federated `manual` account (admin-seeded) has no proof, so it is
 * reported unverified. Returns undefined when the user has no email at all.
 *
 * > CORRECTED 2026-10-05 (ADR 0833 D9): "federated ⇒ verified" was false — a
 * > federated row's address can still be self-set. Decided by provenance now.
 */
function resolveEmailVerified(user: User): boolean | undefined {
  if (!user.email) return undefined;
  // ADR 0833 D9 — WHO asserted the address, not which lane created the row: a
  // `source:'oidc'` user's address may be one they typed themselves (`'self'`),
  // and this flag said "verified" for it. The same predicate the invitation
  // gate uses, so the badge and the gate can no longer disagree.
  return isEmailVouched(user);
}

export function registerProfilesRoutes(deps: RouteDeps): void {
  const { app } = deps;
  // ADR 0100 D2 — the Team Portfolio KB is a bindable Board-of-Advisors source
  // (GRADE DATA-4: makes the indexed team-capability docs retrievable).
  registerShareableKb(teamPortfolioShareableKbProvider);

  // GET /me/activity — the caller's own run-activity feed (ADR 0025), the
  // user-side mirror of the agent `/roster/:id/activity` feed. Surfaces runs the
  // user's personal board / schedule fired on their behalf. Scans the caller's
  // PERSONAL-tenant runs and projects those attributed to them (`ownerUserId`).
  // The personal tenant is single-principal + low-volume, so a scan is cheap;
  // the indexed path (agent_run_activity) is the future optimization if personal
  // tenants ever grow (agentActivity.ts). Durable-only.
  app.get('/host/openwop-app/profiles/me/activity', async (req, res, next) => {
    try {
      const subject = callerSubject(req);
      const personal = personalTenantOf(req);
      if (!subject || !personal || !isDurableCaller(req)) {
        throw new OpenwopError('unauthenticated', 'A durable signed-in account is required.', 401, {});
      }
      const limit = Math.min(50, Math.max(1, Number.parseInt(String(req.query.limit ?? '25'), 10) || 25));
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const SCAN = 200; // bound the projection scan; flag truncation honestly
      const runs = await deps.storage.listRuns({ tenantId: personal, ...(status ? { status } : {}), limit: SCAN });
      const items = projectAgentActivity(runs, { userId: subject }).slice(0, limit);
      res.status(200).json({ items, truncated: runs.length >= SCAN });
    } catch (err) {
      next(err);
    }
  });

  // GET /me — the caller's own profile (lazily materialized).
  app.get('/host/openwop-app/profiles/me', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const profile = await getOrCreateProfile(user.tenantId, user.userId);
      // ADR 0624 D4 — the OWN lane carries `completenessMissing` (self-only guidance).
      res.json(viewOwnProfile(profile, { emailVerified: await resolveEmailVerified(user), ...(user.displayName ? { displayName: user.displayName } : {}) }));
    } catch (err) {
      next(err);
    }
  });

  // PATCH /me — self-edit. Authority is intrinsic: a caller can only patch the
  // profile keyed on THEIR OWN resolved userId.
  app.patch('/host/openwop-app/profiles/me', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: ProfilePatch = {
        preferredName: patchText(body, 'preferredName'),
        jobTitle: patchText(body, 'jobTitle'),
        department: patchText(body, 'department'),
        bio: patchText(body, 'bio'),
        contact: parseContact(body),
        availability: parseAvailability(body),
      };
      const equipment = parseStringArray(body, 'equipment');
      if (equipment !== undefined) patch.equipment = equipment;
      const interests = parseStringArray(body, 'interests');
      if (interests !== undefined) patch.interests = interests;
      const growthInterests = parseStringArray(body, 'growthInterests');
      if (growthInterests !== undefined) patch.growthInterests = growthInterests; // ADR 0356 P6

      const updated = await updateOwnProfile(user.tenantId, user.userId, patch);
      // ADR 0643 D6 — AWAITED, not `void`ed. This host suspends detached
      // continuations under Cloud Run `cpu-throttling=true` (`CLAUDE.md:503`,
      // ADR 0556 `:577`, ADR 0585 `:88`), so a fire-and-forget derived-index
      // write on a mutation path may simply never run while the 200 says the
      // profile is indexed. `indexProfile` try/catches + `log.warn`s internally
      // (`profilesKnowledgeService.ts`), so awaiting cannot fail the mutation —
      // including on the `assertNoLiveReindex` 409 — and in provider embed mode
      // `ingestDocument` defers vectorization to the next hydrate, so the cost
      // is a durable put, not a provider round-trip. ADR 0172 P4 team-portfolio KB.
      await indexProfile(user.tenantId, user.userId, updated);
      res.json(viewOwnProfile(updated));
    } catch (err) {
      next(err);
    }
  });

  // GET / — the directory (ADR 0888 D1). In the reader's HOME tenant: every
  // profile there (orphans skipped). In a shared workspace the reader is a root
  // member of: only the people who shared their profile with it, each
  // re-verified live. `scope` + `sharedByMe` let the SPA say which it is showing.
  app.get('/host/openwop-app/profiles', async (req, res, next) => {
    try {
      const { viewer, scope } = await resolveRouteDirectory(req);
      if (scope.kind === 'workspace') {
        const { users, truncated } = await listLiveShares(scope.workspaceId);
        const profiles = [];
        for (const u of users) {
          const p = await getProfile(u.tenantId, u.userId);
          if (p) profiles.push(viewProfile(p, { viewerUserId: viewer.userId, scope: 'workspace', ...(u.displayName ? { displayName: u.displayName } : {}) }));
        }
        // `sharedByMe` from the reader's OWN profile (the source of truth), not the
        // capped, re-verified list — past the cap the list would say "not shared"
        // to someone who is (`PROF2UX-6`). The name lets the page say WHERE the
        // share publishes (`PROF2UX-1`).
        const [mine, ws] = await Promise.all([getProfile(viewer.tenantId, viewer.userId), getWorkspace(scope.workspaceId)]);
        res.json({
          scope: 'workspace',
          workspaceId: scope.workspaceId,
          ...(ws?.name ? { workspaceName: ws.name } : {}),
          sharedByMe: (mine?.sharedWorkspaceIds ?? []).includes(scope.workspaceId),
          truncated,
          profiles,
        });
        return;
      }
      res.json({
        scope: 'home',
        // Orphans skipped inside `listHomeDirectory` (the ONE home lister — the run
        // lane uses it too). Team view: `endorsedByMe` for the caller; NO
        // `completenessMissing` (D4 self-only).
        profiles: (await listHomeDirectory(scope.tenantId)).map(({ profile, displayName }) =>
          viewProfile(profile, { viewerUserId: viewer.userId, ...(displayName ? { displayName } : {}) })),
      });
    } catch (err) {
      next(err);
    }
  });

  // PUT /me/workspace-share — list MY profile in the ACTIVE workspace's directory
  // (ADR 0888 D1, an explicit per-workspace opt-in). The caller must be in a
  // shared workspace they are a root member of; the subject that proved it is
  // stored so every later read re-checks membership with the same spelling.
  app.put('/host/openwop-app/profiles/me/workspace-share', async (req, res, next) => {
    try {
      const { viewer, scope, memberSubject } = await resolveRouteDirectory(req);
      if (scope.kind !== 'workspace' || !memberSubject) {
        throw new OpenwopError('conflict', 'Switch into a shared workspace to share your profile with it.', 409, { reason: 'not_in_a_shared_workspace' });
      }
      // Membership must be proved by a USER id, never a principal: a principal is
      // not issuer-qualified, so a share keyed on one could later match a
      // DIFFERENT person's member row with the same string (ADR 0780). An unbound
      // bearer caller finishes signing in first; its member row is then re-keyed.
      if (!memberSubject.startsWith('user:')) {
        throw new OpenwopError('conflict', 'Finish signing in to this workspace before sharing your profile with it.', 409, { reason: 'account_not_bound' });
      }
      res.json(viewOwnProfile(await setWorkspaceShare(viewer.tenantId, viewer.userId, scope.workspaceId, memberSubject, true)));
    } catch (err) {
      next(err);
    }
  });

  // DELETE /me/workspace-share/:workspaceId — stop being listed there. Self-only
  // and needs no membership: leaving a workspace's directory is always allowed.
  app.delete('/host/openwop-app/profiles/me/workspace-share/:workspaceId', async (req, res, next) => {
    try {
      const viewer = await resolveCallerUser(req);
      res.json(viewOwnProfile(await setWorkspaceShare(viewer.tenantId, viewer.userId, req.params.workspaceId ?? '', '', false)));
    } catch (err) {
      next(err);
    }
  });

  // ── Phase 2: avatar + portfolio (media-asset references) ──
  // Validate a candidate token resolves IN THE CALLER'S TENANT and is an image
  // before persisting the reference (the media-asset-url-tenant-scoped
  // invariant — a foreign-tenant or non-image token fails closed). VALIDATION
  // ONLY — the PROF-1 durable-lane promotion happens in the SERVICE, after the
  // row write commits (review F2: promoting here ran before the portfolio
  // capacity check, so every full-portfolio 409 stranded durable bytes). The
  // service also releases the byte ref on every reference-OUT path (review F1).
  const requireImageToken = async (req: Request, tenantId: string, token: unknown, kept: ReadonlyArray<string | undefined>): Promise<string> => {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new OpenwopError('validation_error', 'Field `token` is required (a media-asset token).', 400, { field: 'token' });
    }
    const asset = await resolveMediaAsset(token);
    // ADR 1211 D5.1 — a profile picture is shown to everyone who can see the profile, so
    // the person must be able to open the file: its organization and its project too. The
    // picture already in that place is kept: sending it again shows nobody anything new.
    if (!asset || asset.tenantId !== tenantId || !(kept.includes(token) || (await passesOwnerScope(req, asset)).ok)) {
      throw new OpenwopError('not_found', 'Media asset not found in this tenant.', 404, { token });
    }
    // ADR 0888 D5 — an image the asset exit serves INLINE (PNG/JPEG/GIF/WebP/AVIF/
    // ICO). `image/*` alone admitted TIFF/HEIC/BMP, which the exit sends as an
    // attachment, so the avatar rendered broken everywhere it appeared.
    if (!isInlineImageType(asset.contentType)) {
      throw new OpenwopError('validation_error', 'Avatar/portfolio asset MUST be a PNG, JPEG, GIF, WebP or AVIF image.', 400, { contentType: asset.contentType ?? null });
    }
    return token;
  };

  app.put('/host/openwop-app/profiles/me/avatar', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const kept = [(await getProfile(user.tenantId, user.userId))?.avatarAssetToken];
      const token = await requireImageToken(req, user.tenantId, (req.body as { token?: unknown })?.token, kept);
      res.json(viewOwnProfile(await setAvatarToken(user.tenantId, user.userId, token)));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/profiles/me/avatar', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      res.json(viewOwnProfile(await clearAvatar(user.tenantId, user.userId)));
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/profiles/me/portfolio', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const kept = (await getProfile(user.tenantId, user.userId))?.portfolioAssetTokens ?? [];
      const token = await requireImageToken(req, user.tenantId, (req.body as { token?: unknown })?.token, kept);
      res.status(201).json(viewOwnProfile(await addPortfolioToken(user.tenantId, user.userId, token)));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/profiles/me/portfolio/:token', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const updated = await removePortfolioToken(user.tenantId, user.userId, req.params.token);
      if (!updated) throw new OpenwopError('not_found', 'Portfolio asset not found.', 404, { token: req.params.token });
      res.json(viewOwnProfile(updated));
    } catch (err) {
      next(err);
    }
  });

  // ── Phase 3: skills (self) + endorsements (peer) ──
  // PUT /me/skills — replace the caller's skill list. Endorsements on surviving
  // skill names are preserved by the service.
  app.put('/host/openwop-app/profiles/me/skills', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const raw = (req.body as { skills?: unknown })?.skills;
      if (!Array.isArray(raw)) {
        throw new OpenwopError('validation_error', 'Field `skills` must be an array of { name, proficiency }.', 400, { field: 'skills' });
      }
      const skills = raw.map((s, i) => {
        if (typeof s !== 'object' || s === null) {
          throw new OpenwopError('validation_error', `skills[${i}] must be an object.`, 400, { index: i });
        }
        const o = s as Record<string, unknown>;
        if (typeof o.name !== 'string' || o.name.trim().length === 0) {
          throw new OpenwopError('validation_error', `skills[${i}].name is required.`, 400, { index: i });
        }
        if (typeof o.proficiency !== 'number' || !Number.isFinite(o.proficiency)) {
          throw new OpenwopError('validation_error', `skills[${i}].proficiency must be a number 1..5.`, 400, { index: i });
        }
        return { name: o.name, proficiency: o.proficiency };
      });
      const skilled = await setOwnSkills(user.tenantId, user.userId, skills);
      await indexProfile(user.tenantId, user.userId, skilled); // ADR 0643 D6 — awaited (see the PATCH /me site); fail-open INSIDE
      res.json(viewOwnProfile(skilled));
    } catch (err) {
      next(err);
    }
  });

  // PUT /me/workflows — replace the caller's assigned-workflow portfolio (ADR
  // 0025). Self-only authority (keyed on the caller's resolved userId).
  app.put('/host/openwop-app/profiles/me/workflows', async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const raw = (req.body as { workflows?: unknown })?.workflows;
      if (!Array.isArray(raw) || raw.some((w) => typeof w !== 'string')) {
        throw new OpenwopError('validation_error', 'Field `workflows` must be an array of workflow ids (strings).', 400, { field: 'workflows' });
      }
      res.json(viewOwnProfile(await setOwnWorkflows(user.tenantId, user.userId, raw as string[])));
    } catch (err) {
      next(err);
    }
  });

  // PUT/DELETE /me/pinned-agents/:rosterId        — pin/unpin to the SIDEBAR
  // PUT/DELETE /me/pinned-chat-agents/:rosterId   — pin/unpin to the AI-CHAT
  //   welcome "hand it to an agent" row. Two independent pin targets (ADR 0023
  //   sidebar pin + the chat-welcome curation); same fail-closed IDOR on pin.
  const pin = (target: 'sidebar' | 'chat', pinned: boolean) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = await resolveCallerUser(req);
      const rosterId = req.params.rosterId ?? '';
      // PINNING is fail-closed: the agent MUST exist in the caller's tenant
      // (IDOR guard). UN-pinning never is — removing a (possibly already-deleted)
      // id from your OWN list is always safe, and is exactly how the surface
      // self-heals a stale pin after its agent was deleted.
      if (pinned) {
        const entry = await getRosterEntry(user.tenantId, rosterId);
        if (!entry) {
          throw new OpenwopError('not_found', 'Agent not found.', 404, { rosterId });
        }
      }
      // The 13th pin is an honest 409 from the service (`validation_error`, `details.maxPinned` — PROF-10).
      res.json(viewOwnProfile(await setAgentPinned(user.tenantId, user.userId, rosterId, pinned, target)));
    } catch (err) {
      next(err);
    }
  };
  app.put('/host/openwop-app/profiles/me/pinned-agents/:rosterId', pin('sidebar', true));
  app.delete('/host/openwop-app/profiles/me/pinned-agents/:rosterId', pin('sidebar', false));
  app.put('/host/openwop-app/profiles/me/pinned-chat-agents/:rosterId', pin('chat', true));
  app.delete('/host/openwop-app/profiles/me/pinned-chat-agents/:rosterId', pin('chat', false));

  // POST/DELETE /:userId/skills/:skill/endorse — endorse a PEER's skill.
  // Fail-closed: not your own profile; the target + skill must exist in your
  // tenant; one endorsement per endorser (idempotent).
  const endorse = (add: boolean) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { viewer: user, scope } = await resolveRouteDirectory(req);
      // ADR 0888 D1 — endorsements live in the target's HOME-tenant row, and an
      // erasure in a workspace cannot reach that row. Until a workspace store
      // exists (OQ-5), a workspace reader cannot endorse.
      if (scope.kind === 'workspace') {
        throw new OpenwopError('conflict', 'Endorsements can only be given in your home workspace.', 409, { reason: 'endorse_unavailable_here' });
      }
      const targetUserId = req.params.userId;
      // PROF-9 (ADR 0624 D6): Express already decodes route params — a second
      // `decodeURIComponent` threw `URIError` (→ 500) on a legal skill name
      // containing `%` (`50% off`). A RAW `%` in the path is Express's own 400.
      const skillName = req.params.skill ?? '';
      if (user.userId === targetUserId) {
        throw new OpenwopError('forbidden', 'You cannot endorse your own skill.', 403, {});
      }
      // Single read: setEndorsement loads + validates the target profile/skill in
      // the caller's tenant and returns null for a missing profile OR skill (no
      // existence leak — both map to 404).
      const result = await setEndorsement(scope.tenantId, targetUserId, skillName, user.userId, add);
      if (!result) throw new OpenwopError('not_found', 'Profile or skill not found.', 404, { userId: targetUserId, skill: skillName });
      // PROF-12 (ADR 0624 D7) — the ONE cross-principal write on this surface is
      // audited, IDS ONLY (the `users/routes.ts` appendAudit shape): target,
      // endorser/actor, tenant, the verb. Never the skill name or a value.
      // Audited on the CAS-WON transition ONLY — an idempotent re-add/re-remove
      // is a no-op and writes no row (an audit row that says `removed` for
      // nothing removed is a lie in the chain). Same gate as the host event.
      // Best-effort — the audit trail never blocks the endorsement itself.
      if (result.changed) {
        const { appendAudit } = await import('../../host/auditChainService.js');
        await appendAudit(user.tenantId, `profiles.endorsement.${add ? 'given' : 'removed'}`, {
          tenantId: user.tenantId,
          userId: targetUserId,
          endorserUserId: user.userId,
          actor: req.userId ?? user.userId,
        }).catch(() => { /* audit is best-effort */ });
      }
      res.json(viewProfile(result.profile, { viewerUserId: user.userId }));
    } catch (err) {
      next(err);
    }
  };
  app.post('/host/openwop-app/profiles/:userId/skills/:skill/endorse', endorse(true));
  app.delete('/host/openwop-app/profiles/:userId/skills/:skill/endorse', endorse(false));

  // GET /:userId — one person's profile, through the same D1 scope as the
  // directory: the reader's home tenant, or — in a shared workspace — only a
  // person who shared their profile with it (anything else is the same 404).
  app.get('/host/openwop-app/profiles/:userId', async (req, res, next) => {
    try {
      const { viewer, scope } = await resolveRouteDirectory(req);
      const userId = req.params.userId ?? '';
      let profile = null;
      let owner: User | null = null;
      if (scope.kind === 'workspace') {
        owner = await getLiveShare(scope.workspaceId, userId);
        profile = owner ? await getProfile(owner.tenantId, userId) : null;
      } else {
        profile = await getProfile(scope.tenantId, userId);
        owner = profile ? await getUser(profile.userId) : null;
        // An orphan (its user is gone) is the same 404 the list implies (`PROF2CD-4`).
        if (!owner) profile = null;
      }
      if (!profile) throw new OpenwopError('not_found', 'Profile not found.', 404, { userId });
      const emailVerified = owner ? await resolveEmailVerified(owner) : undefined;
      // Team-visible view: `endorsedByMe` for the caller; NO `completenessMissing` (D4 self-only).
      res.json(viewProfile(profile, { viewerUserId: viewer.userId, scope: scope.kind, emailVerified, ...(owner?.displayName ? { displayName: owner.displayName } : {}) }));
    } catch (err) {
      next(err);
    }
  });
}

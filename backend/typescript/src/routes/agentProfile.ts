/**
 * Agent profile — host-extension routes (non-normative).
 *
 * The reference implementation of ADR 0031 §2:
 *   GET    /v1/host/openwop-app/agents/:id/profile   read the rich profile
 *   PUT    /v1/host/openwop-app/agents/:id/profile   create-or-replace it
 *   PUT    /v1/host/openwop-app/agents/:id/capabilities/:capabilityId   elect one (ADR 0373)
 *   DELETE /v1/host/openwop-app/agents/:id/capabilities/:capabilityId   revoke it (ADR 0373)
 *
 * The capability routes are a SEPARATE surface from the profile PUT on purpose:
 * `capabilities` is owned by capability ACTIVATION, not the governance/profile
 * editor (see `upsertAgentProfile`'s preserve list) — so the editor keeps not
 * owning them, and this surface keeps not owning governance. Only
 * `TENANT_ELECTABLE_CAPABILITIES` may be elected here; the rest are
 * feature-owned (activating `'assistant'` by hand would break
 * `ensureAssistantAgent`'s single-holder invariant).
 *
 * `:id` is the owning agent id — a standing-agent `rosterId` (`host:<slug>`).
 * Both routes are gated by the SAME tenant rule the roster routes enforce
 * (`host/rosterService.ts`): the caller must own the roster member, or the
 * route 404s — so one tenant can neither read nor write another's profile, and
 * an unknown/foreign agent fails closed (ADR 0031 §2 "fail closed on
 * unknown/disabled"). The profile is vendor-prefixed host-extension config; it
 * never touches the RFC 0003 manifest wire shape.
 *
 * @see src/host/agentProfileService.ts
 * @see src/routes/roster.ts — the gating + tenant pattern this mirrors
 * @see docs/adr/0031-agent-profile-and-seeding.md
 */

import type { Express, Request } from 'express';
import { OpenwopError, type AgentCapabilityId } from '../types.js';
import { getRosterEntry, autonomyOf, type RosterEntry } from '../host/rosterService.js';
import {
  getAgentProfile,
  specLevelForLevel,
  activateAgentCapability,
  deactivateAgentCapability,
  TENANT_ELECTABLE_CAPABILITIES,
  EDITOR_PROFILE_FIELDS,
  agentProfileEtag,
  putAgentProfileMerged,
  type AgentProfileInput,
  type EditorProfileField,
} from '../host/agentProfileService.js';
import { parseProfileBody } from '../host/agentProfileInput.js';
import { etagHeader, parseIfMatch } from '../host/entityVersion.js';
import { resolveConnectionReadiness, gateAutonomyByReadiness } from '../host/connectionReadiness.js';
import { requireTenantWrite } from '../features/featureRoute.js';

function tenantOf(req: Request): string {
  return (req as { tenantId?: string }).tenantId ?? 'default';
}

/** Resolve the owning agent, fail-closed: a missing OR cross-tenant agent
 *  yields a generic 404 (never leaks that the id exists in another tenant).
 *  Returns the entry so callers can read `autonomyLevel` (ADR 0493 SSoT). */
async function requireOwnedAgent(req: Request): Promise<RosterEntry> {
  const id = req.params.id;
  const entry = await getRosterEntry(tenantOf(req), id);
  if (!entry) {
    throw new OpenwopError('not_found', 'Agent not found.', 404, { id });
  }
  return entry;
}

const LIST_EDITOR_FIELDS = new Set<EditorProfileField>(['hitl', 'adminControls', 'riskCompliance', 'requiredConnections', 'metrics']);

/** ADR 0775 P4 — the profile PUT merges, so an omitted field is KEPT. To clear an
 *  editor field the caller sends `null`, or an empty array for a list field (the
 *  stored shape then matches a never-set field, as before). Returns the body with
 *  those members removed, for the ordinary parser, and the set to clear. */
function splitProfileClears(raw: unknown): { body: unknown; clear: Set<EditorProfileField> } {
  const clear = new Set<EditorProfileField>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { body: raw, clear };
  const body = { ...(raw as Record<string, unknown>) };
  for (const field of EDITOR_PROFILE_FIELDS) {
    const value = body[field];
    if (value === null || (LIST_EDITOR_FIELDS.has(field) && Array.isArray(value) && value.length === 0)) {
      clear.add(field);
      delete body[field];
    }
  }
  // The auto allowlist is nested and has its own clear (`[]`), so `null` becomes that.
  const autonomy = body.autonomy;
  if (typeof autonomy === 'object' && autonomy !== null && 'withinPolicyActions' in autonomy && autonomy.withinPolicyActions === null) {
    body.autonomy = { ...autonomy, withinPolicyActions: [] };
  }
  return { body, clear };
}

export function registerAgentProfileRoutes(app: Express): void {
  // ── ADR 0373 — tenant election of a capability on their OWN agent. ──
  // Closed-world: only TENANT_ELECTABLE_CAPABILITIES are electable here. An
  // unknown OR feature-owned capability yields the same 404 as an unknown agent
  // — never a 403, which would confirm the name exists.
  const requireElectableCapability = (req: Request): AgentCapabilityId => {
    const raw = req.params.capabilityId;
    const found = TENANT_ELECTABLE_CAPABILITIES.find((c) => c === raw);
    if (!found) throw new OpenwopError('not_found', 'Capability not found.', 404, { capabilityId: raw });
    return found;
  };

  app.put('/host/openwop-app/agents/:id/capabilities/:capabilityId', async (req, res, next) => {
    try {
      await requireTenantWrite(req); // ADR 0775 D1
      const entry = await requireOwnedAgent(req);
      const capability = requireElectableCapability(req);
      // `activateAgentCapability` creates a minimal profile when none exists, so
      // seed it from the roster entry's OWN role/autonomy — ADR 0493 keeps
      // `roster.autonomyLevel` the single autonomy source of truth, so derive it
      // exactly as the profile PUT does rather than inventing a level.
      const level = autonomyOf(entry);
      const profile = await activateAgentCapability(tenantOf(req), entry.rosterId, capability, {
        roleKey: entry.roleKey ?? 'agent',
        autonomy: { level, specLevel: specLevelForLevel(level) },
      });
      res.json({ capabilities: profile.capabilities ?? [] });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/agents/:id/capabilities/:capabilityId', async (req, res, next) => {
    try {
      await requireTenantWrite(req); // ADR 0775 D1
      const entry = await requireOwnedAgent(req);
      const capability = requireElectableCapability(req);
      const profile = await deactivateAgentCapability(tenantOf(req), entry.rosterId, capability);
      // No profile ⇒ nothing was ever activated ⇒ the revoke is already true.
      res.json({ capabilities: profile?.capabilities ?? [] });
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/agents/:id/profile', async (req, res, next) => {
    try {
      const entry = await requireOwnedAgent(req);
      const profile = await getAgentProfile(tenantOf(req), entry.rosterId);
      if (!profile) {
        throw new OpenwopError('not_found', 'Agent profile not found.', 404, { id: entry.rosterId });
      }
      res.setHeader('ETag', etagHeader(agentProfileEtag(profile)));
      res.json({ ...profile, etag: agentProfileEtag(profile) });
    } catch (err) {
      next(err);
    }
  });

  app.put('/host/openwop-app/agents/:id/profile', async (req, res, next) => {
    try {
      await requireTenantWrite(req); // ADR 0775 D1
      const entry = await requireOwnedAgent(req);
      const { body, clear } = splitProfileClears(req.body);
      const input = parseProfileBody(body);
      // ADR 0493 — `roster.autonomyLevel` is the single autonomy source of truth
      // (owned by the Edit-details modal). Derive the profile's enforced `level`
      // + provenance `specLevel` from it, never from the request body, so the two
      // can't disagree. `withinPolicyActions` (the auto allowlist) is preserved.
      const level = autonomyOf(entry);
      const derived: AgentProfileInput = {
        ...input,
        autonomy: {
          level,
          specLevel: specLevelForLevel(level, input.autonomy.specLevel),
          ...(input.autonomy.withinPolicyActions !== undefined
            ? { withinPolicyActions: input.autonomy.withinPolicyActions }
            : {}),
        },
      };
      const profile = await putAgentProfileMerged(tenantOf(req), entry.rosterId, derived, {
        ifMatch: parseIfMatch(req.header('If-Match')),
        // A first save says "only if there is none", so it never lands on a profile the caller did not see.
        createOnly: req.header('If-None-Match')?.trim() === '*',
        clear,
      });
      res.setHeader('ETag', etagHeader(agentProfileEtag(profile)));
      res.json({ ...profile, etag: agentProfileEtag(profile) });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0033 §3.3 — the activation-honesty advertisement. Reflects which of the
  // agent's `requiredConnections` are configured vs missing, and the effective
  // autonomy after the connection gate (the same gate `heartbeatService` applies
  // at pick time). A twin with unmet connections reports `gatedAutonomy:'review'`
  // and `effective.acting:false` — the honest `supported:false` signal the FE
  // connection-status surface renders. Same fail-closed tenant gate as /profile.
  app.get('/host/openwop-app/agents/:id/connection-readiness', async (req, res, next) => {
    try {
      const entry = await requireOwnedAgent(req);
      const id = entry.rosterId;
      const profile = await getAgentProfile(tenantOf(req), id);
      const actingUserId = (req as Request & { userId?: string }).userId;
      const readiness = await resolveConnectionReadiness(tenantOf(req), id, actingUserId);
      const declaredLevel = profile?.autonomy.level ?? 'review';
      const gatedAutonomy = gateAutonomyByReadiness(declaredLevel, readiness);
      res.json({
        agentId: id,
        ...readiness,
        declaredAutonomy: declaredLevel,
        gatedAutonomy,
        // `acting` is the honest "can this twin autonomously act?" bit: only when
        // every required connection is configured AND its level permits action.
        effective: { acting: readiness.allConfigured && gatedAutonomy !== 'review' },
      });
    } catch (err) {
      next(err);
    }
  });
}

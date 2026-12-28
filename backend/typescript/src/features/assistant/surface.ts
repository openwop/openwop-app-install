/**
 * Assistant workflow surface (ADR 0023 / ADR 0014) — `ctx.features.assistant`.
 *
 * The typed surface the loop node-pack calls. Reads project out host-internal
 * columns; writes are tenant-guarded at the SERVICE layer (CTI-1) and intended
 * for `role:action` nodes (recorded → replay-safe). Tenant comes from the run
 * scope; a cross-tenant id reads/writes as not-found.
 */

import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { surfaceStr as str, surfaceOptStr as optStr, type FeatureSurface } from '../../host/featureSurfaces.js';
import { OpenwopError } from '../../types.js';
import {
  upsertCommitmentBySource,
  updateCommitment,
  listDecisions,
  logDecision,
  listMeetings,
  getMeeting,
  recordMeeting,
  listStakeholders,
  upsertStakeholder,
  projectCommitmentToBoard,
  getTenantBoardCard,
  contentHashOf,
  ENQUEUEABLE_ACTION_KINDS,
  type PersonRef,
  type SourceRef,
  type CommitmentStatus,
  type EnqueueableActionKind,
} from './assistantService.js';
import { listPendingActions } from '../../host/actionQueue/store.js';
import { isPersonalTenantId } from '../../host/requestSubject.js';
import { prioritize, PRIORITY_PROFILES, type PriorityProfile } from './prioritization.js';
import { composeBriefing } from './briefing.js';
import { commitmentViewerOf, getCommitmentFor, listCommitmentsFor, mayEditCommitment, ownerForPerson } from './commitmentAccess.js';
import { enqueueActionWithApproval } from '../../host/actionQueue/approval.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { sanitizeFreeText } from '../../byok/textRedaction.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('features.assistant.surface');

const INTERNAL = new Set(['tenantId', 'createdAt', 'updatedAt']);
function project<T extends object>(o: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!INTERNAL.has(k)) out[k] = v;
  return out;
}
const projectOne = (o: object | null): Record<string, unknown> | null => (o ? project(o) : null);

/** Coerce a node-supplied person arg into a PersonRef; defaults to 'self'. */
function personRefOf(v: unknown): PersonRef {
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.kind === 'crm-contact' && typeof o.orgId === 'string' && typeof o.contactId === 'string') {
      return { kind: 'crm-contact', orgId: o.orgId, contactId: o.contactId };
    }
    if (o.kind === 'email' && typeof o.address === 'string') return { kind: 'email', address: o.address };
  }
  return { kind: 'self' };
}

/** Coerce a node-supplied source arg into a SourceRef (hashing text if needed). */
function sourceRefOf(v: unknown): SourceRef {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const kind = (['drive', 'gmail', 'calendar', 'transcript', 'kb-doc', 'manual'] as const).find((k) => k === o.kind) ?? 'manual';
  const externalId = typeof o.externalId === 'string' ? o.externalId : '';
  const contentHash = typeof o.contentHash === 'string' && o.contentHash.length > 0
    ? o.contentHash
    : contentHashOf(`${externalId}:${typeof o.text === 'string' ? o.text : ''}`);
  return {
    kind,
    externalId,
    contentHash,
    capturedAt: typeof o.capturedAt === 'string' ? o.capturedAt : new Date().toISOString(),
    ...(typeof o.kbDocumentId === 'string' ? { kbDocumentId: o.kbDocumentId } : {}),
    ...(typeof o.url === 'string' ? { url: o.url } : {}),
    // ADR 0027 — taint survives the surface coercion: a perception node's
    // 'untrusted' stamp must reach the stored row (laundering here would
    // un-taint every provider-derived entity).
    ...(o.contentTrust === 'trusted' || o.contentTrust === 'untrusted' ? { contentTrust: o.contentTrust } : {}),
  };
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * `asPerson` is the lane of a person asking in a conversation only they can read: they get
 * their own commitments, and what they record is theirs. A workflow run never has it, even one started for a
 * person: its loops feed the whole workspace, and others can open its output.
 */
export function buildAssistantSurface(scope: BundleScope, opts: { asPerson?: true } = {}): FeatureSurface {
  const tenantId = scope.tenantId;
  const person = opts.asPerson ? scope.actingUserId : undefined;
  const viewer = () => commitmentViewerOf(tenantId, person);
  /** May this scope put the commitment on a board? Someone else's reads as absent. */
  const mayEdit = async (commitmentId: string): Promise<boolean> => {
    const v = await viewer();
    const c = await getCommitmentFor(tenantId, v, commitmentId);
    return c !== null && mayEditCommitment(c, v);
  };
  return {
    // ── reads ──
    listCommitments: async (args) => {
      const filter: { status?: CommitmentStatus; projectId?: string } = {};
      if (optStr(args.status)) filter.status = str(args.status) as CommitmentStatus;
      if (optStr(args.projectId)) filter.projectId = str(args.projectId);
      return { commitments: (await listCommitmentsFor(tenantId, await viewer(), filter)).map(project) };
    },
    listDecisions: async (args) => ({ decisions: (await listDecisions(tenantId, optStr(args.projectId))).map(project) }),
    getMeeting: async (args) => ({ meeting: projectOne(await getMeeting(tenantId, str(args.meetingId))) }),
    listMeetings: async () => ({ meetings: (await listMeetings(tenantId)).map(project) }),
    listStakeholders: async () => ({ stakeholders: (await listStakeholders(tenantId)).map(project) }),
    listPendingActions: async (args) => {
      const all = await listPendingActions(tenantId, optStr(args.status) as 'pending' | undefined);
      // ADR 0878 D6 — a run acting for a person lists an org's action (a support
      // reply) only when that person may decide it. A run with no person stays
      // tenant-trusted, as on every surface (the briefing loop).
      const person = scope.actingUserId ?? scope.orgScopeSubject;
      if (!person) return { pendingActions: all.map(project) };
      const { mayActOnAction } = await import('../../host/actionQueue/approval.js');
      // The personal-owner exit is the ACTOR's only — a causing member is answered by
      // membership (ADR 0832 D3). The tenant must also have a personal shape: under SAML
      // the session's "personal" tenant is the one every SAML user shares.
      const actor = { spellings: [person], ...(scope.actingUserId && scope.personalTenant === tenantId && isPersonalTenantId(tenantId) ? { isPersonalOwner: true } : {}) };
      const visible = [];
      for (const a of all) if (await mayActOnAction(tenantId, a, actor)) visible.push(a);
      return { pendingActions: visible.map(project) };
    },

    // ── writes (role:action; idempotent where the service derives the key) ──
    upsertCommitment: async (args) => {
      const named = personRefOf(args.owner);
      const { commitment, created } = await upsertCommitmentBySource(tenantId, {
        owner: named.kind === 'self' ? ownerForPerson(tenantId, person) : named,
        description: str(args.description),
        source: sourceRefOf(args.source),
        ...(optStr(args.dueAt) ? { dueAt: str(args.dueAt) } : {}),
        ...(num(args.confidence) !== undefined ? { confidence: num(args.confidence) } : {}),
        ...(optStr(args.projectId) ? { projectId: str(args.projectId) } : {}),
      });
      return { commitment: project(commitment), created };
    },
    setCommitmentCard: async (args) => {
      if (!(await getTenantBoardCard(tenantId, str(args.kanbanCardId)))) {
        throw new OpenwopError('not_found', 'Kanban card not found.', 404, { commitmentId: str(args.commitmentId) });
      }
      if (!(await mayEdit(str(args.commitmentId)))) return { commitment: null };
      const c = await updateCommitment(tenantId, str(args.commitmentId), { kanbanCardId: str(args.kanbanCardId) });
      return { commitment: projectOne(c) };
    },
    logDecision: async (args) => {
      const d = await logDecision(tenantId, {
        statement: str(args.statement),
        decidedBy: personRefOf(args.decidedBy),
        source: sourceRefOf(args.source),
        ...(optStr(args.rationale) ? { rationale: str(args.rationale) } : {}),
        ...(optStr(args.projectId) ? { projectId: str(args.projectId) } : {}),
      });
      return { decision: project(d) };
    },
    recordMeeting: async (args) => {
      const m = await recordMeeting(tenantId, {
        calendarEventId: str(args.calendarEventId),
        title: str(args.title),
        startAt: str(args.startAt),
        ...(optStr(args.endAt) ? { endAt: str(args.endAt) } : {}),
        ...(optStr(args.prepBriefRef) ? { prepBriefRef: str(args.prepBriefRef) } : {}),
        ...(optStr(args.transcriptKbDocId) ? { transcriptKbDocId: str(args.transcriptKbDocId) } : {}),
      });
      return { meeting: project(m) };
    },
    upsertStakeholder: async (args) => {
      const s = await upsertStakeholder(tenantId, {
        person: personRefOf(args.person),
        ...(num(args.importance) !== undefined ? { importance: num(args.importance) } : {}),
        ...(num(args.intendedCadenceDays) !== undefined ? { intendedCadenceDays: num(args.intendedCadenceDays) } : {}),
        ...(optStr(args.lastMeaningfulContactAt) ? { lastMeaningfulContactAt: str(args.lastMeaningfulContactAt) } : {}),
      });
      return { stakeholder: project(s) };
    },
    enqueueAction: async (args) => {
      // §12 T4 — enqueue ALSO creates the PendingApproval (the single loop)
      // and the inbox notification; card metadata rides through additively.
      // COS-9 — validate `kind` at THIS surface owner. This used to be
      // `str(args.kind) as 'email.send'` — a bare cast over arbitrary
      // node-supplied input, so a node pack could store any string and it only
      // failed CLOSED later (`action_execution_workflow_missing`, which reads
      // like a deploy problem, not bad input). Reject an unknown kind as a typed
      // failure BEFORE anything is enqueued, using the SAME allowlist the
      // agent-tool lane checks (`ENQUEUEABLE_ACTION_KINDS`, the one SSoT).
      const kind = str(args.kind);
      if (!(ENQUEUEABLE_ACTION_KINDS as readonly string[]).includes(kind)) {
        throw new OpenwopError(
          'validation_error',
          `Unknown assistant action \`kind\` — must be one of: ${ENQUEUEABLE_ACTION_KINDS.join(', ')}.`,
          400,
          { field: 'kind', kind },
        );
      }
      const riskLevel = args.riskLevel === 'low' || args.riskLevel === 'medium' || args.riskLevel === 'high' ? args.riskLevel : undefined;
      const sourceRefs = Array.isArray(args.sourceRefs) ? args.sourceRefs.map((s) => sourceRefOf(s)) : undefined;
      const a = await enqueueActionWithApproval(tenantId, {
        kind: kind as EnqueueableActionKind,
        payload: (args.payload && typeof args.payload === 'object' ? args.payload : {}) as Record<string, unknown>,
        draft: str(args.draft),
        ...(optStr(args.sourceCommitmentId) ? { sourceCommitmentId: str(args.sourceCommitmentId) } : {}),
        ...(riskLevel !== undefined ? { riskLevel } : {}),
        ...(Array.isArray(args.requiredScopes) ? { requiredScopes: args.requiredScopes.filter((x): x is string => typeof x === 'string') } : {}),
        ...(optStr(args.reason) ? { reason: str(args.reason) } : {}),
        ...(sourceRefs !== undefined ? { sourceRefs } : {}),
        ...(args.derivedFromUntrusted === true ? { derivedFromUntrusted: true } : {}),
      });
      return { pendingAction: project(a) };
    },

    // Loop 5 (ADR 0023 §12 T3) — the ONE briefing composer (briefing.ts),
    // shared with the GET /assistant/briefing route. `notify: true` (the
    // scheduled morning run) also drops an inbox notification (ADR 0010) —
    // emitted HOST-side here, never from pack code; best-effort like every
    // notification emit.
    composeBriefing: async (args) => {
      const brief = await composeBriefing(tenantId, {
        // A brief that is announced to the workspace holds nobody's private commitments.
        viewer: args.notify === true ? null : await viewer(),
        ...(optStr(args.profile) ? { profile: str(args.profile) as PriorityProfile['key'] } : {}),
      });
      if (args.notify === true) {
        try {
          await getNotificationEmitter().emit({
            tenantId,
            type: 'assistant.briefing',
            priority: 'normal',
            title: 'Your briefing is ready',
            message: sanitizeFreeText(brief.headline),
            actionUrl: '/inbox',
            metadata: { generatedAt: brief.generatedAt },
          });
        } catch (err) {
          // WF-COS-8 — best-effort, but NOT silent. The notification IS the
          // morning-briefing loop's entire product: the run records the brief
          // and reports success, so a swallowed emit means the loop looks
          // healthy while the human is never told. That failure was previously
          // invisible in production and user-affecting at once.
          log.warn('assistant_briefing_notification_failed', {
            tenantId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { brief };
    },

    // Loop 3 — project a commitment onto the owner's board (idempotent by back-ref).
    projectToBoard: async (args) => {
      if (!(await mayEdit(str(args.commitmentId)))) return { card: null, created: false };
      const res = await projectCommitmentToBoard(tenantId, str(args.commitmentId), {
        ...(optStr(args.boardId) ? { boardId: str(args.boardId) } : {}),
        ...(optStr(args.ownerUserId) ? { ownerUserId: str(args.ownerUserId) } : {}),
      });
      if (!res) return { card: null, created: false };
      // §11 Q4 — `status` distinguishes created / reused / drifted / dismissed.
      // A dismissed (human-deleted) card returns no card and is NOT recreated.
      if (!res.card) return { card: null, created: false, status: res.status };
      return {
        card: { cardId: res.card.id, boardId: res.card.boardId, columnId: res.card.columnId, priority: res.card.priority },
        created: res.created,
        status: res.status,
      };
    },

    // Prioritization (ADR §4) — score a surface item and bucket it.
    prioritize: async (args) => {
      const profileKey = (optStr(args.profile) as PriorityProfile['key'] | undefined) ?? 'balanced';
      const profile = PRIORITY_PROFILES[profileKey] ?? PRIORITY_PROFILES.balanced;
      const { score, bucket } = prioritize(
        {
          senderImportance: num(args.senderImportance) ?? 0,
          deadlineProximity: num(args.deadlineProximity) ?? 0,
          projectPriority: num(args.projectPriority) ?? 0,
          priorEngagement: num(args.priorEngagement) ?? 0,
        },
        profile,
      );
      return { score, bucket, profile: profile.key };
    },
  };
}

/**
 * VoiceSession (ADR 0138 §1) — EPHEMERAL live-audio session state keyed to a chat
 * conversation. It holds the transport handle (current `streamRef`), the bound
 * agent/conversation, and per-session counters — NOT a second conversation store
 * (the RFC 0005 conversation remains the single owner of turns; ADR 0138 finding #7).
 * Read by deterministic POINT-GET (`get(${tenantId}:${sessionId})`), never `list()`
 * on the hot turn loop (finding #2). GC-able + exempt from replay.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { getAgentProfile } from '../../host/agentProfileService.js';
import { resolveAgentIdentity } from '../../host/agentIdentity.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';

export interface VoiceSession {
  sessionId: string;
  tenantId: string;
  /** The RFC 0005 conversation this voice session drives (optional until bound in P2). */
  conversationId?: string;
  /** The agent the session is scoped to (the ADR 0058 voice persona, optional in P1). */
  agentId?: string;
  /** ADR 0893 (architect M5) — the opener's `callerSubject(req)`. Every walkie route
   *  answers only this caller: the session holds the caller's live audio and its
   *  transcripts, and spends the tenant's speech key. */
  subject?: string;
  /** The current live-utterance handle (re-minted per turn). */
  streamRef: string;
  /** Host-internal transport floor (P1). WebSocket/WebRTC plug in behind the same model. */
  transport: 'http-chunked';
  status: 'open' | 'closed';
  turns: number;
  createdAt: string;
  updatedAt: string;
}

// Keyed by tenant+session → point-get, no cross-tenant scan (finding #2).
// ADR 0893 — tenant-indexed so the subject eraser below reads one tenant's slice.
const sessions = new DurableCollection<VoiceSession>(
  'voice:session',
  (s) => `${s.tenantId}:${s.sessionId}`,
  undefined,
  (s) => s.tenantId,
);
declareCollection('voice:session', { // ADR 1169 P2
  owner: 'voice', description: 'A live walkie voice session bound to a conversation: agent, opener subject, current stream handle, status and turn count', tenantKey: 'indexed', pii: ['subject'], erasure: 'eraser', eraser: 'eraseSubjectVoiceSessions', retention: { kind: 'permanent', reason: 'no age-out: a call that is never closed keeps its row until the opener is erased or the tenant is torn down' },
  references: [{ field: 'agentId', target: 'roster', onDelete: 'keep' }, { field: 'conversationId', target: 'chat:conversation', onDelete: 'keep' }],
});

const keyOf = (tenantId: string, sessionId: string): string => `${tenantId}:${sessionId}`;

export interface CreateVoiceSessionInput {
  /** The session id, minted by the caller so the first stream buffer shares it. */
  sessionId: string;
  conversationId?: string;
  agentId?: string;
  subject?: string;
  streamRef: string;
}

export async function createVoiceSession(tenantId: string, input: CreateVoiceSessionInput): Promise<VoiceSession> {
  const now = new Date().toISOString();
  const session: VoiceSession = {
    sessionId: input.sessionId,
    tenantId,
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.subject ? { subject: input.subject } : {}),
    streamRef: input.streamRef,
    transport: 'http-chunked',
    status: 'open',
    turns: 0,
    createdAt: now,
    updatedAt: now,
  };
  await sessions.put(session);
  return session;
}

/** Point-get a session, tenant- AND opener-bound (ADR 0893 M5). Throws 404 (no
 *  existence oracle) when missing / closed / another tenant's / another caller's. */
export async function getOpenVoiceSession(tenantId: string, sessionId: string, subject: string | undefined): Promise<VoiceSession> {
  const s = await sessions.get(keyOf(tenantId, sessionId));
  if (!s || s.tenantId !== tenantId || s.status !== 'open' || s.subject !== subject) {
    throw new OpenwopError('not_found', 'Voice session not found.', 404, { sessionId });
  }
  return s;
}

/** Rotate the session to a fresh utterance handle + bump the turn counter (post-commit). */
export async function advanceVoiceSession(session: VoiceSession, nextStreamRef: string): Promise<VoiceSession> {
  const updated: VoiceSession = { ...session, streamRef: nextStreamRef, turns: session.turns + 1, updatedAt: new Date().toISOString() };
  await sessions.put(updated);
  return updated;
}

/** Close + remove the session (end of call). Idempotent. */
export async function closeVoiceSession(tenantId: string, sessionId: string): Promise<void> {
  await sessions.delete(keyOf(tenantId, sessionId));
}

/** The per-agent spoken voice (ADR 0138 P3 / user ask, 2026-06-25). Read from the
 *  agent's profile — the existing ADR 0031 agent-config seam (`configParameters.voice
 *  = { provider, voiceId }`), set in agent settings — NOT a new per-agent voice store. */
export interface AgentVoice {
  provider?: string;
  voiceId?: string;
  /** BYOK credential for a non-managed TTS provider (ElevenLabs/OpenAI/Google) — an opaque
   *  `credentialRef` into the tenant's BYOK store, resolved tenant-scoped in `/speak`.
   *
   *  ADR 0499: no persisted credentialRef in THIS module's own store. `AgentVoice`
   *  is not a row here — it is read out of the agent profile's `configParameters`,
   *  so the delete-guard consumer is registered as `agent-profile:voice` by
   *  `host/agentProfileService.ts`, which owns that collection. The unrelated
   *  `VoiceSession` store below holds no credentialRef. */
  credentialRef?: string;
}

export async function resolveAgentVoice(tenantId: string, agentId: string | undefined): Promise<AgentVoice | null> {
  if (!agentId) return null;
  // ADR 0277 — the per-agent voice lives on the rosterId-keyed profile; an
  // agent-scoped TAB passes the `user.*` registry id, which previously missed
  // the profile → the agent's configured voice silently fell back to the host
  // default. Per-session/per-speak call sites only, so the reverse scan is fine.
  const identity = await resolveAgentIdentity(tenantId, agentId, { allowReverseScan: true });
  const profile = await getAgentProfile(tenantId, identity.profileId);
  const v = (profile?.configParameters as { voice?: unknown } | undefined)?.voice;
  if (!v || typeof v !== 'object') return null;
  const { provider, voiceId, credentialRef } = v as AgentVoice;
  return {
    ...(typeof provider === 'string' && provider ? { provider } : {}),
    ...(typeof voiceId === 'string' && voiceId ? { voiceId } : {}),
    ...(typeof credentialRef === 'string' && credentialRef ? { credentialRef } : {}),
  };
}

/**
 * ADR 0893 (M5) — a walkie session row now names its opener (`subject`). A session
 * that is never ended (tab closed mid-call) keeps its row, so DSAR erasure deletes
 * the subject's sessions outright: the row holds no conversation content (the
 * committed turns live in the chat, which has its own eraser), only the binding.
 */
export async function eraseSubjectVoiceSessions(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  const forms = subjectKeyForms(subjectKey).forms;
  let rowsTouched = 0;
  for (const s of await sessions.listForTenantIndexed(tenantId)) {
    if (s.subject && forms.has(s.subject)) {
      await sessions.delete(keyOf(s.tenantId, s.sessionId));
      rowsTouched += 1;
    }
  }
  return { rowsTouched };
}

/** Idempotent (the seam dedupes by reference). Called from `feature.ts`. */
export function registerVoiceSessionErasure(): void {
  registerSubjectEraser(eraseSubjectVoiceSessions);
  registerSubjectExporter(exportSubjectVoiceSessions, { mirrors: ['eraseSubjectVoiceSessions'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectVoiceSessions`, matched
 * the SAME way (`subjectKeyForms` against `subject`, this tenant's index).
 *  - `voiceSessions`: each session the person opened: id, conversation, agent,
 *    status, turn count and times.
 * Left out: `streamRef`, the live-utterance handle (a capability to the audio
 * stream, not data about the person). Read only.
 */
export async function exportSubjectVoiceSessions(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const out = (await sessions.listForTenantIndexed(tenantId))
    .filter((s) => s.tenantId === tenantId && s.subject !== undefined && forms.has(s.subject))
    .map((s) => ({
      sessionId: s.sessionId, subject: s.subject,
      ...(s.conversationId ? { conversationId: s.conversationId } : {}), ...(s.agentId ? { agentId: s.agentId } : {}),
      transport: s.transport, status: s.status, turns: s.turns, createdAt: s.createdAt, updatedAt: s.updatedAt,
    }));
  return out.length ? { voiceSessions: out } : {};
}


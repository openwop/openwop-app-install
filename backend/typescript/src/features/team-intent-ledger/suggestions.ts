/**
 * ADR 0853 D1 — decision SUGGESTIONS: the one place automatic sources (the
 * suggester, inbound messages, resolved approvals, meeting notes, drift
 * findings) put what MIGHT be a decision. A suggestion never changes the ledger:
 * a person either Records it (ADR 0853 D2, which marks it recorded) or Dismisses
 * it.
 *
 * Bounded and redacted at write; idempotent on (project, source kind, source
 * ref) so a retried or replayed source does not suggest twice; at most
 * `SUGGESTION_LIMITS.open` open per project (a looping source cannot flood the
 * owner — the excess is refused and logged, not queued).
 */
import { randomUUID } from 'node:crypto';
import { DurableCollection, hostExtStorage } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { ERASED, subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { scrubSecretShaped } from '../../host/redactSecrets.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';

const log = createLogger('feature.team-intent-ledger.suggestions');

export const SUGGESTION_LIMITS = { open: 50, title: 160, text: 1000, ref: 256, link: 512, reason: 500 } as const;
export type SuggestionSourceKind = 'message' | 'inbound' | 'approval' | 'meeting' | 'drift';

export interface DecisionSuggestion {
  suggestionId: string;
  tenantId: string;
  projectId: string;
  title: string;
  text: string;
  source: { kind: SuggestionSourceKind; ref: string; link?: string };
  suggestedBy: { kind: 'agent' | 'host' | 'user'; id: string };
  /** CHAN-F19 follow-up D — for a suggestion an AGENT filed from a person's chat message
   *  (`source.kind === 'message'`): who wrote that message. The title and text are the
   *  model's summary of their words, so an erasure of that person blanks them. Absent on
   *  rows from before 2026-11-22 (matched best-effort through the source message). */
  sourceAuthorUserId?: string;
  /** `sent-back` (ADR 0855 D2): a drift finding returned to whoever started the run. */
  status: 'open' | 'recorded' | 'dismissed' | 'sent-back';
  createdAt: string;
  decidedBy?: string;
  decidedAt?: string;
  documentId?: string;
  /** Why it was dismissed or what to change (ADR 0855 D2: a dismissal records who and why). */
  reason?: string;
}

declarePiiFields('teamLedger.suggestion', ['text', 'title', 'reason']);
// CHAN-F19 follow-up D — the colon-form name the erasure census reads (the dotted one names
// no store). `eraseSuggestionSubject` covers every field.
declarePiiFields('team-ledger:suggestions', ['text', 'title', 'reason', 'decidedBy', 'sourceAuthorUserId'], { maskGloballyByFieldName: false });

const rows = new DurableCollection<DecisionSuggestion>('team-ledger:suggestions', (s) => s.suggestionId, undefined, (s) => s.tenantId);
declareCollection('team-ledger:suggestions', { // ADR 1169 P2
  owner: 'team-intent-ledger', description: 'A decision suggestion for a project: title, text, source, who or what suggested it, the author of the source message, status, who decided and why', tenantKey: 'indexed', pii: ['title', 'text', 'reason', 'decidedBy', 'sourceAuthorUserId', 'suggestedBy'], erasure: 'eraser', eraser: 'eraseSuggestionSubject', retention: { kind: 'permanent', reason: 'kept until the project is deleted; erasure blanks the person\'s text and decider identity' }, references: [{ field: 'projectId', target: 'projects:project', onDelete: 'cascade' }],
});

const nowIso = (): string => new Date().toISOString();
const bound = (s: string, max: number): string => {
  const t = scrubSecretShaped(s.trim().replace(/\s+\n/g, '\n'));
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export async function listSuggestions(tenantId: string, projectId: string, status: DecisionSuggestion['status'] = 'open'): Promise<DecisionSuggestion[]> {
  return (await rows.listForTenantIndexed(tenantId))
    .filter((s) => s.tenantId === tenantId && s.projectId === projectId && s.status === status)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getSuggestion(tenantId: string, suggestionId: string): Promise<DecisionSuggestion | null> {
  const s = await rows.get(suggestionId);
  return s && s.tenantId === tenantId ? s : null;
}

/** Create a suggestion, or return the existing one for the same source. Null when the project's queue is full. */
export async function createSuggestion(input: {
  tenantId: string; projectId: string; title: string; text: string;
  source: DecisionSuggestion['source']; suggestedBy: DecisionSuggestion['suggestedBy'];
  /** Who wrote the source message (an agent-filed `message` suggestion only). */
  sourceAuthorUserId?: string;
}): Promise<DecisionSuggestion | null> {
  const all = (await rows.listForTenantIndexed(input.tenantId)).filter((s) => s.tenantId === input.tenantId && s.projectId === input.projectId);
  const ref = input.source.ref.slice(0, SUGGESTION_LIMITS.ref);
  const same = all.find((s) => s.source.kind === input.source.kind && s.source.ref === ref);
  if (same) return same;
  if (all.filter((s) => s.status === 'open').length >= SUGGESTION_LIMITS.open) {
    log.info('decision_suggestion_queue_full', { tenantId: input.tenantId, projectId: input.projectId, source: input.source.kind });
    return null;
  }
  const title = bound(input.title, SUGGESTION_LIMITS.title);
  const text = bound(input.text, SUGGESTION_LIMITS.text);
  if (!title || !text) return null;
  const link = input.source.link && input.source.link.length <= SUGGESTION_LIMITS.link
    && ((input.source.link.startsWith('/') && !input.source.link.startsWith('//')) || /^https:\/\//.test(input.source.link)) ? input.source.link : undefined;
  const s: DecisionSuggestion = {
    suggestionId: `tls_${randomUUID()}`, tenantId: input.tenantId, projectId: input.projectId, title, text,
    source: { kind: input.source.kind, ref, ...(link ? { link } : {}) },
    suggestedBy: input.suggestedBy, status: 'open', createdAt: nowIso(),
    ...(input.sourceAuthorUserId && input.source.kind === 'message' ? { sourceAuthorUserId: input.sourceAuthorUserId } : {}),
  };
  await rows.put(s);
  return s;
}

/** Close an OPEN suggestion of THIS project; a missing, foreign or closed one is a 404. */
async function close(tenantId: string, projectId: string, suggestionId: string, by: string, status: Exclude<DecisionSuggestion['status'], 'open'>, documentId?: string, reason?: string): Promise<DecisionSuggestion> {
  const s = await getSuggestion(tenantId, suggestionId);
  if (!s || s.projectId !== projectId || s.status !== 'open') {
    throw new OpenwopError('not_found', 'No open suggestion with that id on this project.', 404, { suggestionId });
  }
  const why = reason ? bound(reason, SUGGESTION_LIMITS.reason) : '';
  const next: DecisionSuggestion = { ...s, status, decidedBy: by, decidedAt: nowIso(), ...(documentId ? { documentId } : {}), ...(why ? { reason: why } : {}) };
  await rows.put(next);
  return next;
}
export const dismissSuggestion = (tenantId: string, projectId: string, suggestionId: string, by: string, reason?: string): Promise<DecisionSuggestion> =>
  close(tenantId, projectId, suggestionId, by, 'dismissed', undefined, reason);
export const markSuggestionSentBack = (tenantId: string, projectId: string, suggestionId: string, by: string, reason: string): Promise<DecisionSuggestion> =>
  close(tenantId, projectId, suggestionId, by, 'sent-back', undefined, reason);
export const markSuggestionRecorded = (tenantId: string, projectId: string, suggestionId: string, by: string, documentId: string): Promise<DecisionSuggestion> =>
  close(tenantId, projectId, suggestionId, by, 'recorded', documentId);

/** Asserts an OPEN suggestion of this project exists (before a record writes anything). */
export async function requireOpenSuggestion(tenantId: string, projectId: string, suggestionId: string): Promise<DecisionSuggestion> {
  const s = await getSuggestion(tenantId, suggestionId);
  if (!s || s.projectId !== projectId || s.status !== 'open') {
    throw new OpenwopError('not_found', 'No open suggestion with that id on this project.', 404, { suggestionId });
  }
  return s;
}

/** The conversation id in an agent message suggestion's `/chat?conversation=<id>` link. */
function conversationOfLink(link: string | undefined): string | null {
  if (!link || !link.startsWith('/chat?')) return null;
  const id = new URLSearchParams(link.slice('/chat?'.length)).get('conversation');
  return id || null;
}

/**
 * CHAN-F19 follow-up D — a suggestion from before `sourceAuthorUserId` existed: look the
 * source message up and match its author, or find it already erased (the chat-post eraser
 * may have run first, and it tombstones the message with meta `erased: true`). Resolves
 * only where the ref is the stored message id (channel posts). A ref it cannot resolve
 * (a chat turn's `<session>:<index>`) is the stated residual.
 *
 * A storage failure PROPAGATES (release-manager review): swallowing it would report a
 * complete erasure while the subject's paraphrased words survive, which is fail-open. The
 * erasure then reports incomplete and is retried. `getChatMessage` is a required `Storage`
 * method, so no adapter lacks it. Only an unparseable `meta` is read as "not erased": that
 * is a corrupt row, not a failed read.
 */
async function legacySourceIsSubjects(s: DecisionSuggestion, forms: ReadonlySet<string>): Promise<boolean> {
  if (s.sourceAuthorUserId !== undefined || s.suggestedBy.kind !== 'agent' || s.source.kind !== 'message') return false;
  const sessionId = conversationOfLink(s.source.link);
  if (!sessionId) return false;
  const m = await hostExtStorage().getChatMessage(sessionId, s.source.ref);
  if (!m) return false;
  if (m.authorSubject && forms.has(m.authorSubject)) return true;
  let meta: { erased?: unknown } | null = null;
  try { meta = m.meta ? JSON.parse(m.meta) as { erased?: unknown } : null; } catch { meta = null; }
  return meta?.erased === true;
}

/** DSAR: a person's suggestion text (when a person suggested it, or an agent summarized
 *  their message), and their decider identity + reason. */
export async function eraseSuggestionSubject(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  const { forms } = subjectKeyForms(subjectKey);
  for (const s of await rows.listForTenantIndexed(tenantId)) {
    if (s.tenantId !== tenantId) continue;
    const suggested = s.suggestedBy.kind === 'user' && forms.has(s.suggestedBy.id);
    const decided = s.decidedBy !== undefined && forms.has(s.decidedBy);
    // CHAN-F19 follow-up D (user decision 2026-11-22): the agent's summary of the
    // subject's own message is their words, at every status. The row, its status and
    // another person's `decidedBy` stay; a decision already recorded into the ledger
    // document is the team's record and is not reached here (stated limit).
    const authored = (s.sourceAuthorUserId !== undefined && forms.has(s.sourceAuthorUserId))
      || (await legacySourceIsSubjects(s, forms));
    if (!suggested && !decided && !authored) continue;
    await rows.put({
      ...s,
      ...(suggested ? { suggestedBy: { kind: 'user' as const, id: ERASED }, text: ERASED, title: ERASED } : {}),
      ...(authored ? { text: ERASED, title: ERASED, ...(s.sourceAuthorUserId !== undefined ? { sourceAuthorUserId: ERASED } : {}) } : {}),
      ...(decided ? { decidedBy: ERASED, ...(s.reason ? { reason: ERASED } : {}) } : {}),
    });
  }
}
/**
 * ADR 1170 P2 — the access-export mirror of `eraseSuggestionSubject`, matched the
 * SAME way (the tenant index; a person suggester, the source message's author, or
 * the decider in `subjectKeyForms`, with the same best-effort read of a legacy
 * row's source message, a read with no write).
 *  - `teamLedgerSuggestions`: each decision suggestion the person made, that
 *    summarised their own message, or that they decided: project, source kind,
 *    status, when. Title and text only when they are the person's words (they
 *    suggested it, or it summarises their message); `reason` only when they
 *    decided. Another decider is `other-participant`.
 * Read only.
 */
export async function exportSuggestionSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out: unknown[] = [];
  for (const s of await rows.listForTenantIndexed(tenantId)) {
    if (s.tenantId !== tenantId) continue;
    const suggested = s.suggestedBy.kind === 'user' && forms.has(s.suggestedBy.id);
    const decided = s.decidedBy !== undefined && forms.has(s.decidedBy);
    const authored = (s.sourceAuthorUserId !== undefined && forms.has(s.sourceAuthorUserId))
      || (await legacySourceIsSubjects(s, forms));
    if (!suggested && !decided && !authored) continue;
    out.push({
      suggestionId: s.suggestionId, projectId: s.projectId, sourceKind: s.source.kind, status: s.status, createdAt: s.createdAt,
      ...(suggested ? { suggestedBy: s.suggestedBy.id } : {}),
      ...(authored && s.sourceAuthorUserId !== undefined ? { sourceAuthorUserId: s.sourceAuthorUserId } : {}),
      ...(suggested || authored ? { title: s.title, text: s.text } : {}),
      ...(s.decidedBy !== undefined ? { decidedBy: decided ? s.decidedBy : 'other-participant' } : {}),
      ...(s.decidedAt ? { decidedAt: s.decidedAt } : {}),
      ...(decided && s.reason ? { reason: s.reason } : {}),
    });
  }
  return out.length ? { teamLedgerSuggestions: out } : {};
}

export function registerSuggestionErasure(): void {
  registerSubjectEraser(eraseSuggestionSubject);
  registerSubjectExporter(exportSuggestionSubject, { mirrors: ['eraseSuggestionSubject'] });
}

/** ADR 0839 D2 — the project-delete cascade. */
export async function countSuggestionsForProject(tenantId: string, projectId: string): Promise<number> {
  return (await rows.listForTenantIndexed(tenantId)).filter((s) => s.tenantId === tenantId && s.projectId === projectId).length;
}
export async function deleteSuggestionsForProject(tenantId: string, projectId: string): Promise<number> {
  let n = 0;
  for (const s of await rows.listForTenantIndexed(tenantId)) {
    if (s.tenantId === tenantId && s.projectId === projectId && (await rows.delete(s.suggestionId))) n += 1;
  }
  return n;
}

/** ADR 1227 P5 (ADR 0820 §7) — the workspace's decision suggestions, read only. */
export async function exportSuggestionRows(tenantId: string): Promise<FeatureDataSections> {
  return { suggestions: (await rows.listForTenantIndexed(tenantId)).filter((s) => s.tenantId === tenantId) };
}

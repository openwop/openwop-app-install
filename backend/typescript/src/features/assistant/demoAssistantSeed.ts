/**
 * `demo-assistant` seeder — the Iris assistant graph of the Solstice Roasters demo:
 * stakeholders, commitments (some projected onto the seeded projects' boards),
 * decisions, meetings and three pending actions.
 *
 * Core-shrink S4 (ADR 1241 P5 Wave 2) — moved verbatim out of the strategy
 * feature's `demo-ops-planning` seeder (its step 5 and the matching clear), so the
 * assistant's demo data leaves the build with the assistant and the strategy seed
 * no longer imports this feature. It runs after `demo-ops-planning`, whose projects
 * it links commitments to. The source markers (`demo-ops-…`), calendar ids and
 * payload flags are unchanged, so rows seeded before the split still clear.
 * Skips honestly while the `assistant` toggle is off for the tenant.
 */
import { createLogger } from '../../observability/logger.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { listOrgs } from '../../host/accessControlService.js';
import { ensureSubjectBoard } from '../../host/kanbanService.js';
import { SOLSTICE_COMPANIES, demoCrmContactId } from '../../host/seed-data/solsticeDemo.js';
import { enqueuePendingAction, listPendingActions } from '../../host/actionQueue/store.js';
import { listProjects } from '../projects/projectsService.js';
import {
  upsertStakeholder, upsertCommitmentBySource, projectCommitmentToBoard, logDecision, recordMeeting,
  listCommitments, deleteCommitment, contentHashOf,
  listStakeholders, listDecisions, listMeetings,
  type PersonRef, type SourceRef,
} from './assistantService.js';

const log = createLogger('seed.demoAssistant');
/** The ops-planning seeder's marker, kept so pre-split rows still match. */
const MARK = 'demo-ops-';
/** The `demo-ops-planning` seeder's project names (its `PROJECT_NAMES`): commitments
 *  name and link to them. Duplicated, not imported, so this feature does not depend
 *  on the strategy feature. */
const PROJECT_NAMES = ['Storefront Revamp', 'Wholesale Expansion Program', 'Subscription Growth', 'Q4 Holiday Campaign', 'Roastery Capacity'];

// Direct handles for the no-delete stores (clear-time only).
const stakeholderStore = new DurableCollection<{ stakeholderId: string; tenantId: string; person?: PersonRef }>('assistant:stakeholder', (s) => s.stakeholderId, undefined, (s) => s.tenantId);
const decisionStore = new DurableCollection<{ decisionId: string; tenantId: string; source?: { externalId?: string } }>('assistant:decision', (d) => d.decisionId, undefined, (d) => d.tenantId);
const meetingStore = new DurableCollection<{ meetingId: string; tenantId: string; calendarEventId?: string }>('assistant:meeting', (m) => m.meetingId, undefined, (m) => m.tenantId);
const pendingActionStore = new DurableCollection<{ actionId: string; tenantId: string; payload?: Record<string, unknown> }>('assistant:pending-action', (a) => a.actionId, undefined, (a) => a.tenantId);

function manualSource(externalId: string): SourceRef {
  return { kind: 'manual', externalId: `${MARK}${externalId}`, contentHash: contentHashOf(externalId), capturedAt: new Date().toISOString(), contentTrust: 'trusted' };
}

const isDemoPayload = (p: unknown): boolean => (p as { demo?: boolean } | undefined)?.demo === true;

export async function countDemoAssistant(tenantId: string): Promise<number> {
  return (await listCommitments(tenantId)).filter((c) => c.source?.externalId?.startsWith(MARK)).length;
}

export async function seedDemoAssistant(tenantId: string): Promise<{ created: number; details?: Record<string, unknown> }> {
  if ((await resolveOne('assistant', { tenantId }))?.enabled === false) {
    return { created: 0, details: { skipped: ['assistant'] } };
  }
  const orgId = (await listOrgs(tenantId))[0]?.orgId ?? tenantId;
  const CONTACT_ID = (slug: string, k: number): string => demoCrmContactId(tenantId, slug, k);
  const nowMs = Date.now();
  let created = 0;
  const contacts: PersonRef[] = SOLSTICE_COMPANIES.slice(0, 8).map((c) => ({ kind: 'crm-contact', orgId, contactId: CONTACT_ID(c.slug, 0) }));
  for (const [si, person] of contacts.entries()) {
    await upsertStakeholder(tenantId, { person, importance: 60 + (si % 4) * 10, intendedCadenceDays: 14 + (si % 3) * 14, lastMeaningfulContactAt: new Date(nowMs - (si % 20) * 86400_000).toISOString(), notes: 'Key account relationship.' }).catch(() => undefined);
  }
  const projectsForCommit = (await listProjects(tenantId)).filter((p) => PROJECT_NAMES.includes(p.name));
  for (let i = 0; i < 12; i += 1) {
    const r = await upsertCommitmentBySource(tenantId, { owner: { kind: 'self' }, description: `Follow up on ${PROJECT_NAMES[i % PROJECT_NAMES.length]} action ${i + 1}`, source: manualSource(`cmt-${i}`), dueAt: new Date(nowMs + (3 + i) * 86400_000).toISOString(), status: i % 4 === 0 ? 'in-progress' : 'open' }).catch(() => null);
    // Link ~4 commitments to a project kanban board (kanbanCardId).
    if (r?.commitment && i % 3 === 0 && projectsForCommit[i % projectsForCommit.length]) {
      const proj = projectsForCommit[i % projectsForCommit.length]!;
      const board = await ensureSubjectBoard(tenantId, { kind: 'project', id: proj.id });
      await projectCommitmentToBoard(tenantId, r.commitment.commitmentId, { boardId: board.id }).catch(() => undefined);
    }
  }
  for (let i = 0; i < 6; i += 1) {
    await logDecision(tenantId, { statement: `Approved: ${['Q4 holiday spend', 'Greenleaf expansion', 'New East territory hire', 'Subscription tier pricing', 'Roastery capacity plan', 'Wholesale price update'][i]}`, decidedBy: { kind: 'self' }, source: manualSource(`dec-${i}`), rationale: 'Reviewed with the leadership team.' }).catch(() => undefined);
  }
  for (let i = 0; i < 6; i += 1) {
    await recordMeeting(tenantId, { calendarEventId: `${MARK}mtg-${i}`, title: ['Weekly leadership sync', 'Pipeline review', 'Board prep', 'Wholesale QBR', 'Marketing planning', 'Ops review'][i]!, startAt: new Date(nowMs - (i * 2) * 86400_000).toISOString(), attendees: [{ kind: 'self' }] }).catch(() => undefined);
  }
  // 3 pending actions — the HITL queue (raw pending rows; surface in the
  // "waiting on me" list). Kinds spread across the action vocabulary.
  if ((await listPendingActions(tenantId)).filter((a) => isDemoPayload(a.payload)).length === 0) {
    const acts: { kind: 'email.send' | 'calendar.invite' | 'nudge'; draft: string }[] = [
      { kind: 'email.send', draft: 'Send the Harborview renewal summary to Dana Reyes.' },
      { kind: 'calendar.invite', draft: 'Invite the leadership team to the Q4 planning session.' },
      { kind: 'nudge', draft: 'Nudge Sofia on the Daily Grind multi-location proposal.' },
    ];
    for (const [ai, a] of acts.entries()) {
      await enqueuePendingAction(tenantId, { kind: a.kind, payload: { demo: true }, draft: a.draft, riskLevel: ai === 0 ? 'medium' : 'low', sourceRefs: [manualSource(`act-${ai}`)] }).catch(() => undefined);
    }
    created += 3;
  }
  log.info('demo_assistant_seeded', { tenantId, created });
  return { created };
}

export async function clearDemoAssistant(tenantId: string): Promise<{ cleared: number }> {
  let cleared = 0;
  // Read via the tenant-scoped service lists, delete via the store (only
  // commitments expose a delete API; the rest are direct).
  for (const c of (await listCommitments(tenantId)).filter((x) => x.source?.externalId?.startsWith(MARK))) { if (await deleteCommitment(tenantId, c.commitmentId)) cleared += 1; }
  for (const d of (await listDecisions(tenantId)).filter((x) => x.source?.externalId?.startsWith(MARK))) { await decisionStore.delete(d.decisionId); cleared += 1; }
  for (const m of (await listMeetings(tenantId)).filter((x) => x.calendarEventId?.startsWith(MARK))) { await meetingStore.delete(m.meetingId); cleared += 1; }
  for (const s of (await listStakeholders(tenantId)).filter((x) => x.person?.kind === 'crm-contact' && x.person.contactId.startsWith('crm:demo-crm-'))) { await stakeholderStore.delete(s.stakeholderId); cleared += 1; }
  for (const a of (await listPendingActions(tenantId)).filter((x) => isDemoPayload(x.payload))) { await pendingActionStore.delete(a.actionId); cleared += 1; }
  log.info('demo_assistant_cleared', { tenantId, cleared });
  return { cleared };
}

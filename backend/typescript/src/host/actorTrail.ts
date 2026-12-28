/**
 * ADR 1381 (issue 5893) — where each workflow copy, run start and approval answer came
 * from: the person, their sign-in, client address and browser. It answers "what made
 * these forty runs?" in minutes. Nothing here decides anything: it never refuses a
 * request, and a trail that cannot be written never fails one.
 *
 * It is personal data, so an operator turns it on (`OPENWOP_ACTOR_TRAIL=true`), a row lives
 * 30 days, and erasing a person deletes theirs. The sign-in is stored as a hash. None of it
 * is on the run or its events, so a replay or an export never carries it.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { createLogger } from '../observability/logger.js';
import type { RunRecord } from '../types.js';
import { listMembers, listOrgs, resolveEffectiveAccess, resolveTenantLevelScopes } from './accessControlService.js';
import { clientIp } from './clientIp.js';
import { declareCollection } from './dataCatalog.js';
import { DurableCollection } from './hostExtPersistence.js';
import { callerSubject } from './requestSubject.js';
import { foldAgeOutIntoClassSweep } from './retentionClassSweep.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { subjectKeyForms } from './subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';

const log = createLogger('host.actorTrail');
const UA_MAX = 300;
const DAYS = 30;
const ADMIN = 'host:members:manage' as const;

export type ActorTrailKind = 'workflow.copy' | 'run.start' | 'interrupt.answer';
export interface ActorTrailRow {
  tenantId: string;
  /** What it was done to: `workflow:<id>` or `run:<id>`. */
  target: string;
  rowId: string;
  kind: ActorTrailKind;
  /** The interrupt's node, for an answer. */
  nodeId?: string;
  /** The person or key. Absent for an answer given with an emailed link: a link proves
   *  possession, not who holds it. */
  subject?: string;
  /** Who issued the key, for an act done with one: it is that person's data. Kept on the
   *  row because erasing a person deletes the key's own record. */
  person?: string;
  /** How they were signed in: `cookie`, `oidc`, `api-key`, … or `link`. */
  signIn: string;
  /** A hash of the sign-in session, equal for two requests made in the same one. */
  session?: string;
  ip: string;
  userAgent: string;
  /** The orgs the person belonged to then: whose admins may read the row. */
  orgIds: string[];
  at: string;
}

const trail = new DurableCollection<ActorTrailRow>('host:actor-trail', (r) => `${r.tenantId}:${r.target}:${r.rowId}`, undefined, (r) => r.tenantId, undefined, undefined, { derived: true });
declareCollection('host:actor-trail', {
  owner: 'host', description: 'Where one workflow copy, run start or approval answer came from: person, sign-in hash, client address and browser', tenantKey: 'indexed',
  pii: ['subject', 'person', 'session', 'ip', 'userAgent'], erasure: 'eraser', eraser: 'eraseSubjectActorTrail', retention: { kind: 'event', days: DAYS },
  schema: {
    type: 'object', additionalProperties: false, required: ['tenantId', 'target', 'rowId', 'kind', 'signIn', 'ip', 'userAgent', 'orgIds', 'at'],
    properties: {
      tenantId: { type: 'string' }, target: { type: 'string' }, rowId: { type: 'string' }, kind: { enum: ['workflow.copy', 'run.start', 'interrupt.answer'] },
      nodeId: { type: 'string' }, subject: { type: 'string' }, person: { type: 'string' }, signIn: { type: 'string' }, session: { type: 'string' },
      ip: { type: 'string' }, userAgent: { type: 'string', maxLength: UA_MAX }, orgIds: { type: 'array', items: { type: 'string' } }, at: { type: 'string', format: 'date-time' },
    },
  },
});

// Write-once rows that point at nothing outside kv, so the hourly sweep may delete them.
foldAgeOutIntoClassSweep('host:actor-trail', { days: DAYS });

/** Read per call, so an operator's change needs no reload. */
export const actorTrailEnabled = (): boolean => process.env.OPENWOP_ACTOR_TRAIL === 'true';

async function orgsOf(tenantId: string, subject: string | undefined): Promise<string[]> {
  if (!subject) return [];
  const out: string[] = [];
  for (const o of await listOrgs(tenantId)) if ((await listMembers(tenantId, o.orgId)).some((m) => m.subject === subject)) out.push(o.orgId);
  return out;
}

export async function recordActor(row: Omit<ActorTrailRow, 'orgIds' | 'rowId' | 'at'>): Promise<void> {
  const at = new Date();
  await trail.put({ ...row, rowId: `${at.getTime().toString(36)}-${randomUUID().slice(0, 8)}`, orgIds: await orgsOf(row.tenantId, row.person ?? row.subject), at: at.toISOString() });
}

/** Note one act. Call it after the act succeeded; it returns at once and never throws. */
export function noteActor(req: Request, act: { kind: ActorTrailKind; tenantId: string; target: { workflowId: string } | { runId: string }; nodeId?: string; viaLink?: true }): void {
  if (!actorTrailEnabled()) return;
  try {
    const auth = req.principal?.auth?.kind;
    const sid = req.cookieSession?.sid ?? req.principal?.token;
    const subject = act.viaLink ? undefined : callerSubject(req) ?? req.principal?.principalId;
    const issuer = auth === 'api-key' && !act.viaLink ? req.principal?.auth?.issuer : undefined;
    void recordActor({
      tenantId: act.tenantId, kind: act.kind,
      target: 'runId' in act.target ? `run:${act.target.runId}` : `workflow:${act.target.workflowId}`,
      ...(act.nodeId ? { nodeId: act.nodeId } : {}), ...(subject ? { subject } : {}), ...(issuer ? { person: issuer } : {}),
      signIn: act.viaLink ? 'link' : req.cookieSession ? 'cookie' : auth ?? 'unknown',
      ...(sid && !act.viaLink ? { session: createHash('sha256').update(sid).digest('hex').slice(0, 16) } : {}),
      ip: clientIp(req), userAgent: String(req.get('user-agent') ?? '').slice(0, UA_MAX),
    }).catch((err: unknown) => log.warn('actor_trail_write_failed', { kind: act.kind, error: err instanceof Error ? err.message : String(err) }));
  } catch (err) {
    log.warn('actor_trail_write_failed', { kind: act.kind, error: err instanceof Error ? err.message : String(err) });
  }
}

/** What an administrator reads. `name`: the person's current name in this workspace (for a
 *  key, whoever issued it). */
export type ActorTrailEntry = Omit<ActorTrailRow, 'orgIds' | 'tenantId' | 'person'> & { name?: string };

/** The run's rows, and the copy that made its workflow, oldest first: those `viewer` may
 *  read. An admin of the whole workspace reads all. An admin of one org reads the rows of
 *  people in that org; a row with no person (an emailed link) needs the whole workspace.
 *  `null`: the viewer administers nothing here. The caller has checked the run itself. */
export async function actorTrailOfRun(run: Pick<RunRecord, 'runId' | 'workflowId' | 'tenantId'>, viewer: { subject?: string; all?: boolean }): Promise<ActorTrailEntry[] | null> {
  const { tenantId } = run;
  const all = viewer.all === true || (!!viewer.subject && (await resolveTenantLevelScopes(tenantId, viewer.subject)).scopes.includes(ADMIN));
  const administered = new Set<string>();
  if (!all && viewer.subject) {
    for (const orgId of await orgsOf(tenantId, viewer.subject)) {
      if ((await resolveEffectiveAccess(tenantId, { subject: viewer.subject, orgId })).scopes.includes(ADMIN)) administered.add(orgId);
    }
  }
  if (!all && administered.size === 0) return null;
  // The sweep deletes by the hour; an entry past its 30 days is not shown meanwhile.
  const since = new Date(Date.now() - DAYS * 86_400_000).toISOString();
  const rows = [...await trail.listByPrefix(`${tenantId}:workflow:${run.workflowId}:`), ...await trail.listByPrefix(`${tenantId}:run:${run.runId}:`)];
  const seen = rows
    .filter((r) => r.at >= since && (r.target === `run:${run.runId}` || r.target === `workflow:${run.workflowId}`))
    .filter((r) => all || r.orgIds.some((o) => administered.has(o)))
    .sort((a, b) => a.at.localeCompare(b.at));
  const names = new Map<string, string>();
  if (seen.length > 0) for (const o of await listOrgs(tenantId)) for (const m of await listMembers(tenantId, o.orgId)) if (m.subject) names.set(m.subject, m.displayName);
  return seen.map(({ orgIds: _orgs, tenantId: _tenant, person, ...r }) => {
    const who = person ?? r.subject;
    const name = who ? names.get(who) : undefined;
    return { ...r, ...(name ? { name } : {}) };
  });
}

const ownRows = async (tenantId: string, subjectKey: string): Promise<ActorTrailRow[]> => {
  if (!tenantId || !subjectKey) return [];
  const { forms } = subjectKeyForms(subjectKey);
  return (await trail.listByPrefix(`${tenantId}:`)).filter((r) => [r.subject, r.person].some((s) => s !== undefined && forms.has(s)));
};

export async function eraseSubjectActorTrail(tenantId: string, subjectKey: string): Promise<void> {
  for (const r of await ownRows(tenantId, subjectKey)) await trail.delete(`${r.tenantId}:${r.target}:${r.rowId}`);
}
export async function exportSubjectActorTrail(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  const rows = await ownRows(tenantId, subjectKey);
  return rows.length ? { actorTrail: rows } : {};
}
export function registerActorTrailErasure(): void {
  registerSubjectEraser(eraseSubjectActorTrail);
  registerSubjectExporter(exportSubjectActorTrail, { mirrors: ['eraseSubjectActorTrail'] });
}

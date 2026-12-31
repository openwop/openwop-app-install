/**
 * ADR 1282 (Campaign Studio ANL-01) — one list of the events a workspace tracks,
 * each entry versioned, and the site event intake checked against it.
 *
 * - A definition names an event (matched by `eventNameKey`: trimmed, lower-case),
 *   puts it in a category (page, form, purchase, ad, customer data, custom), and
 *   lists its properties with a type and whether each is required.
 * - Every change is a NEW version row (append-only, insert-if-absent). A write names
 *   the version it edited (`expectedVersion`, 0 for a new entry), so two editors
 *   cannot overwrite each other. Retiring is a version too.
 * - The app's own events are built in (read-only, version 1): the list is complete
 *   from day one, and a custom entry cannot take a built-in name.
 * - The intake checks a named event once the workspace has a definition of its own
 *   (before that there is nothing to check against, and nothing is counted). An
 *   event that is unlisted, retired, or does not match its definition is counted per
 *   day, by name and problem, so the list can show what the site really sends. A
 *   workspace that turns on `strict` refuses those events instead (a 400 the site's
 *   developer sees); that drops visitor data, so only an admin may turn it on.
 * - Rows name no person: who added, changed, retired or switched what goes to the
 *   tenant's audit chain (`analytics.event-definition.*`), which erasure already covers.
 * - Customer-data (CDP) event types have their own schema registry; the list shows
 *   them read-only through a host seam, so this file never imports the CDP feature.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { registerKvAgeOut } from '../../host/kvAgeOut.js';
import { eventNameKey } from '../../host/eventNameKey.js';
export { customerDataEventTypes } from '../../host/customerDataEventTypes.js';
import { OpenwopError } from '../../types.js';
import { appendAudit as appendChainAudit } from '../../host/auditChainService.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('feature.analytics.event-definitions');

export const EVENT_CATEGORIES = ['page', 'form', 'purchase', 'ad', 'customer-data', 'custom'] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];
export const PROP_TYPES = ['string', 'number', 'boolean'] as const;
export type PropType = (typeof PROP_TYPES)[number];

export interface EventPropDef { name: string; type: PropType; required: boolean }

export interface EventDefinition {
  id: string;
  tenantId: string;
  orgId: string;
  /** `eventNameKey(name)` — what the intake matches on. */
  nameKey: string;
  /** The name as the workspace wrote it. */
  name: string;
  category: EventCategory;
  description?: string;
  props: EventPropDef[];
  version: number;
  status: 'active' | 'retired';
  createdAt: string;
}

export const LIMITS = { name: 100, description: 500, props: 20, propName: 64, definitions: 200, versions: 50 } as const;
const PROP_NAME_RE = /^[A-Za-z0-9_.-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const defId = (tenantId: string, orgId: string, nameKey: string, version: number): string => `${tenantId}::${orgId}::${nameKey}::${version}`;
const defs = new DurableCollection<EventDefinition>('analytics:event-definition', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('analytics:event-definition', { // ADR 1169 P2
  owner: 'analytics', description: 'One version of a workspace\'s definition of an event it tracks: a name, a category, a description and property names with types', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'versions of a workspace\'s tracking plan; removed with the workspace' },
  // ADR 1182 P5 — mirrors `EventDefinition`; a field naming a person must not be added
  // (who changed what goes to the audit chain).
  schema: {
    type: 'object',
    required: ['id', 'tenantId', 'orgId', 'nameKey', 'name', 'category', 'props', 'version', 'status', 'createdAt'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      nameKey: { type: 'string', minLength: 1, maxLength: 100 },
      name: { type: 'string', minLength: 1, maxLength: 100 },
      category: { enum: [...EVENT_CATEGORIES] },
      description: { type: 'string', maxLength: 500 },
      props: {
        type: 'array', maxItems: 20,
        items: { type: 'object', required: ['name', 'type', 'required'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1, maxLength: 64 }, type: { enum: [...PROP_TYPES] }, required: { type: 'boolean' } } },
      },
      version: { type: 'integer', minimum: 1 },
      status: { enum: ['active', 'retired'] },
      createdAt: { type: 'string', minLength: 1 },
    },
  },
});

/** The day's count of events a site sent that the list did not cover. */
export type EventProblem = 'unlisted' | 'retired' | 'mismatch';
interface ObservationDay {
  id: string;
  tenantId: string;
  orgId: string;
  nameKey: string;
  /** The name as last sent (capped), for display. */
  name: string;
  day: string;
  dayStart: string;
  unlisted: number;
  retired: number;
  mismatch: number;
  refused: number;
  /** Property NAMES only (never values) from the last mismatch. */
  lastMissing?: string[];
  lastWrongType?: string[];
  updatedAt: string;
}
const OBS_RETENTION_DAYS = 90;
const obsId = (tenantId: string, orgId: string, nameKey: string, day: string): string => `${tenantId}::${orgId}::${nameKey}::${day}`;
const observations = new DurableCollection<ObservationDay>('analytics:event-observation-daily', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('analytics:event-observation-daily', { // ADR 1169 P2
  owner: 'analytics', description: 'Per day, how many events of a name a site sent that its event list did not cover (unlisted, retired or not matching), with the names of the properties at fault; no visitor field and no property value', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: OBS_RETENTION_DAYS },
  // ADR 1182 P5 — mirrors `ObservationDay`: counts and property NAMES, never a value
  // or anything about the visitor.
  schema: {
    type: 'object',
    required: ['id', 'tenantId', 'orgId', 'nameKey', 'name', 'day', 'dayStart', 'unlisted', 'retired', 'mismatch', 'refused', 'updatedAt'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      nameKey: { type: 'string', minLength: 1 },
      name: { type: 'string', maxLength: 100 },
      day: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
      dayStart: { type: 'string', minLength: 1 },
      unlisted: { type: 'integer', minimum: 0 },
      retired: { type: 'integer', minimum: 0 },
      mismatch: { type: 'integer', minimum: 0 },
      refused: { type: 'integer', minimum: 0 },
      lastMissing: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 64 } },
      lastWrongType: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 64 } },
      updatedAt: { type: 'string', minLength: 1 },
    },
  },
});
registerKvAgeOut({ id: 'analytics:event-observation-daily', prefix: 'hostext:analytics:event-observation-daily:', ttlDays: OBS_RETENTION_DAYS, timestampField: 'dayStart', acceptIndexed: true });

interface DefinitionSettings { id: string; tenantId: string; orgId: string; strict: boolean; updatedAt: string }
const settings = new DurableCollection<DefinitionSettings>('analytics:event-definition-settings', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('analytics:event-definition-settings', { // ADR 1169 P2
  owner: 'analytics', description: 'Whether a workspace\'s site intake refuses events its event list does not cover', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'a workspace setting; removed with the workspace' },
  schema: {
    type: 'object',
    required: ['id', 'tenantId', 'orgId', 'strict', 'updatedAt'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      strict: { type: 'boolean' },
      updatedAt: { type: 'string', minLength: 1 },
    },
  },
});
const settingsId = (tenantId: string, orgId: string): string => `${tenantId}::${orgId}`;

// ── Built-in definitions: the events the app records or reads itself ─────────
export interface BuiltInDefinition { nameKey: string; name: string; category: EventCategory; description: string; props: EventPropDef[]; note: 'server' | 'beacon' }
export const BUILT_IN_DEFINITIONS: readonly BuiltInDefinition[] = [
  { nameKey: 'cta.clicked', name: 'cta.clicked', category: 'page', description: 'A call-to-action on a page was clicked; page tests can count it as their goal.', props: [], note: 'beacon' },
  { nameKey: 'web-vital', name: 'web-vital', category: 'page', description: 'A Core Web Vitals reading from a real visit.', props: [], note: 'beacon' },
  { nameKey: 'form.submitted', name: 'form.submitted', category: 'form', description: 'A form was submitted. Recorded by the server, never sent by the site.', props: [{ name: 'formId', type: 'string', required: false }], note: 'server' },
  { nameKey: 'commerce.order.paid', name: 'commerce.order.paid', category: 'purchase', description: 'An order was paid. Recorded by the server, never sent by the site.', props: [{ name: 'orderId', type: 'string', required: true }, { name: 'total', type: 'number', required: true }, { name: 'currency', type: 'string', required: true }, { name: 'itemCount', type: 'number', required: true }], note: 'server' },
  { nameKey: 'funnel.step_viewed', name: 'funnel.step_viewed', category: 'page', description: 'A visitor saw a funnel step. Recorded by the server.', props: [], note: 'server' },
  { nameKey: 'funnel.step_completed', name: 'funnel.step_completed', category: 'page', description: 'A visitor completed a funnel step. Recorded by the server.', props: [], note: 'server' },
];
const BUILT_IN = new Map(BUILT_IN_DEFINITIONS.map((d) => [d.nameKey, d]));

// ── Reads ─────────────────────────────────────────────────────────────────────
async function orgRows(tenantId: string, orgId: string): Promise<EventDefinition[]> {
  const all = await defs.listByPrefix(`${tenantId}::${orgId}::`);
  return all.filter((d) => d.tenantId === tenantId && d.orgId === orgId);
}

async function audit(tenantId: string, action: string, payload: Record<string, unknown>): Promise<void> {
  // The change itself is already written; a lost audit line is logged, never a failed save.
  try { await appendChainAudit(tenantId, `analytics.event-definition.${action}`, { ...payload, at: new Date().toISOString() }); }
  catch (err) { log.error('event_definition_audit_failed', { tenantId, action, error: err instanceof Error ? err.message : String(err) }); }
}

/** Latest version of every definition in the org, newest name first by name. */
export async function listDefinitions(tenantId: string, orgId: string): Promise<EventDefinition[]> {
  const latest = new Map<string, EventDefinition>();
  for (const d of await orgRows(tenantId, orgId)) {
    const cur = latest.get(d.nameKey);
    if (!cur || d.version > cur.version) latest.set(d.nameKey, d);
  }
  return [...latest.values()].sort((a, b) => a.nameKey.localeCompare(b.nameKey));
}

/** Every version of one definition, newest first. */
export async function definitionVersions(tenantId: string, orgId: string, nameKey: string): Promise<EventDefinition[]> {
  return (await orgRows(tenantId, orgId)).filter((d) => d.nameKey === nameKey).sort((a, b) => b.version - a.version);
}

export async function getSettings(tenantId: string, orgId: string): Promise<{ strict: boolean; updatedAt?: string }> {
  const s = await settings.get(settingsId(tenantId, orgId));
  return s && s.tenantId === tenantId && s.orgId === orgId ? { strict: s.strict, updatedAt: s.updatedAt } : { strict: false };
}

// ── Writes ────────────────────────────────────────────────────────────────────
function badRequest(message: string, field: string): never {
  throw new OpenwopError('validation_error', message, 400, { field });
}

function cleanProps(raw: unknown): EventPropDef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) badRequest('props must be a list.', 'props');
  if (raw.length > LIMITS.props) badRequest(`An event may list at most ${LIMITS.props} properties.`, 'props');
  const seen = new Set<string>();
  return raw.map((p) => {
    const o = (p ?? {}) as { name?: unknown; type?: unknown; required?: unknown };
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (!name || name.length > LIMITS.propName || !PROP_NAME_RE.test(name)) {
      badRequest(`A property name is 1–${LIMITS.propName} letters, digits, dots, dashes or underscores.`, 'props');
    }
    if (seen.has(name)) badRequest(`Property ${name} is listed twice.`, 'props');
    seen.add(name);
    if (!PROP_TYPES.includes(o.type as PropType)) badRequest('A property type is string, number or boolean.', 'props');
    if (o.required !== undefined && typeof o.required !== 'boolean') badRequest('required is true or false.', 'props');
    return { name, type: o.type as PropType, required: o.required === true };
  });
}

export interface DefinitionInput { name: unknown; category: unknown; description?: unknown; props?: unknown; expectedVersion: unknown }

/** Add a definition (expectedVersion 0) or a new version of one. */
export async function saveDefinition(tenantId: string, orgId: string, input: DefinitionInput, actor: string, nameKeyFromPath?: string): Promise<EventDefinition> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > LIMITS.name || CONTROL_RE.test(name)) badRequest(`An event name is 1–${LIMITS.name} characters.`, 'name');
  const nameKey = eventNameKey(name);
  if (nameKeyFromPath !== undefined && nameKeyFromPath !== nameKey) badRequest('A definition keeps its name; add a new definition for a new name.', 'name');
  if (BUILT_IN.has(nameKey)) {
    throw new OpenwopError('conflict', `${name} is built in and cannot be redefined.`, 409, { reason: 'built_in', nameKey });
  }
  if (!EVENT_CATEGORIES.includes(input.category as EventCategory)) badRequest('Pick a category: page, form, purchase, ad, customer-data or custom.', 'category');
  let description: string | undefined;
  if (input.description !== undefined && input.description !== null && input.description !== '') {
    if (typeof input.description !== 'string' || input.description.length > LIMITS.description) badRequest(`A description is at most ${LIMITS.description} characters.`, 'description');
    description = input.description.trim() || undefined;
  }
  const props = cleanProps(input.props);
  const expected = input.expectedVersion;
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) badRequest('expectedVersion is the version you edited, or 0 for a new event.', 'expectedVersion');
  return writeVersion(tenantId, orgId, nameKey, expected, actor, (version) => ({
    name, category: input.category as EventCategory, ...(description ? { description } : {}), props, version, status: 'active',
  }));
}

/** Retire a definition: a new version marked retired, with the same content. */
export async function retireDefinition(tenantId: string, orgId: string, nameKey: string, expectedVersion: unknown, actor: string): Promise<EventDefinition> {
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1) badRequest('expectedVersion is the version you are retiring.', 'expectedVersion');
  const versions = await definitionVersions(tenantId, orgId, nameKey);
  const cur = versions[0];
  if (!cur) throw new OpenwopError('not_found', 'No such event definition.', 404, { nameKey });
  if (cur.status === 'retired') throw new OpenwopError('conflict', 'This event is already retired.', 409, { reason: 'retired', nameKey });
  return writeVersion(tenantId, orgId, nameKey, expectedVersion, actor, (version) => ({
    name: cur.name, category: cur.category, ...(cur.description ? { description: cur.description } : {}), props: cur.props, version, status: 'retired',
  }));
}

async function writeVersion(
  tenantId: string, orgId: string, nameKey: string, expected: number, actor: string,
  body: (version: number) => Pick<EventDefinition, 'name' | 'category' | 'description' | 'props' | 'version' | 'status'>,
): Promise<EventDefinition> {
  const versions = await definitionVersions(tenantId, orgId, nameKey);
  const current = versions[0]?.version ?? 0;
  if (current !== expected) {
    throw new OpenwopError('conflict', current === 0
      ? 'This event is not defined yet. Reload the list.'
      : `This event changed since you opened it (version ${current}, you edited ${expected}). Reload to see it.`, 409, { reason: 'version_conflict', currentVersion: current, expectedVersion: expected });
  }
  if (current === 0 && (await listDefinitions(tenantId, orgId)).length >= LIMITS.definitions) {
    throw new OpenwopError('conflict', `A workspace can define at most ${LIMITS.definitions} events.`, 409, { reason: 'too_many_definitions' });
  }
  if (current >= LIMITS.versions) {
    throw new OpenwopError('conflict', `An event keeps at most ${LIMITS.versions} versions.`, 409, { reason: 'too_many_versions' });
  }
  const version = current + 1;
  const row: EventDefinition = { id: defId(tenantId, orgId, nameKey, version), tenantId, orgId, nameKey, ...body(version), createdAt: new Date().toISOString() };
  // Insert-if-absent: a peer that wrote the same version first wins; this one is told.
  if (!(await defs.compareAndSwap(null, row))) {
    throw new OpenwopError('conflict', 'Someone else saved this event at the same moment. Reload to see it.', 409, { reason: 'version_conflict', expectedVersion: expected });
  }
  invalidateCheckCache(tenantId, orgId);
  await audit(tenantId, row.status === 'retired' ? 'retired' : version === 1 ? 'added' : 'changed', { orgId, nameKey, version, actor });
  return row;
}

export async function setStrict(tenantId: string, orgId: string, strict: boolean, actor: string): Promise<{ strict: boolean; updatedAt: string }> {
  const id = settingsId(tenantId, orgId);
  const updatedAt = new Date().toISOString();
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await settings.get(id);
    if (cur && (cur.tenantId !== tenantId || cur.orgId !== orgId)) throw new OpenwopError('not_found', 'Not found.', 404, {});
    if (await settings.compareAndSwap(cur ?? null, { id, tenantId, orgId, strict, updatedAt })) {
      invalidateCheckCache(tenantId, orgId);
      await audit(tenantId, 'strict', { orgId, strict, actor });
      return { strict, updatedAt };
    }
  }
  throw new OpenwopError('conflict', 'The setting changed at the same moment. Try again.', 409, { reason: 'contended' });
}

// ── The intake check ──────────────────────────────────────────────────────────
interface CheckView { own: number; byKey: Map<string, EventDefinition>; strict: boolean; at: number }
const CHECK_CACHE_MS = 30_000;
const CHECK_CACHE_MAX = 2_000;
const checkCache = new Map<string, CheckView>();
function invalidateCheckCache(tenantId: string, orgId: string): void { checkCache.delete(`${tenantId}\u0000${orgId}`); }

async function checkView(tenantId: string, orgId: string, now: number): Promise<CheckView> {
  const key = `${tenantId}\u0000${orgId}`;
  const hit = checkCache.get(key);
  if (hit && now - hit.at <= CHECK_CACHE_MS) return hit;
  const [list, s] = await Promise.all([listDefinitions(tenantId, orgId), getSettings(tenantId, orgId)]);
  const view: CheckView = { own: list.length, byKey: new Map(list.map((d) => [d.nameKey, d])), strict: s.strict, at: now };
  checkCache.delete(key);
  if (checkCache.size >= CHECK_CACHE_MAX) checkCache.delete(checkCache.keys().next().value as string);
  checkCache.set(key, view);
  return view;
}

export interface EventCheck {
  /** `ok` also when the org defines nothing yet (nothing to check against). */
  outcome: 'ok' | EventProblem;
  strict: boolean;
  missing?: string[];
  wrongType?: string[];
}

/** Check one named event's properties against the org's list. Pure past the read. */
export async function checkEvent(tenantId: string, orgId: string, name: string, props: Record<string, unknown> | undefined, now = Date.now()): Promise<EventCheck> {
  const view = await checkView(tenantId, orgId, now);
  if (view.own === 0) return { outcome: 'ok', strict: false };
  const nameKey = eventNameKey(name);
  if (BUILT_IN.has(nameKey)) return { outcome: 'ok', strict: view.strict };
  const def = view.byKey.get(nameKey);
  if (!def) return { outcome: 'unlisted', strict: view.strict };
  if (def.status === 'retired') return { outcome: 'retired', strict: view.strict };
  const missing: string[] = [];
  const wrongType: string[] = [];
  for (const p of def.props) {
    const v = props?.[p.name];
    if (v === undefined) { if (p.required) missing.push(p.name); continue; }
    if (typeof v !== p.type) wrongType.push(p.name);
  }
  if (missing.length || wrongType.length) return { outcome: 'mismatch', strict: view.strict, ...(missing.length ? { missing } : {}), ...(wrongType.length ? { wrongType } : {}) };
  return { outcome: 'ok', strict: view.strict };
}

/** Distinct names counted per site per day; past it, one shared row. The beacon is
 *  public, so without a cap every made-up name would be a new row. */
export const OTHER_NAMES_KEY = '*other*';
export const MAX_NAMES_PER_DAY = 200;
const namesSeen = new Map<string, Set<string>>();
export function __resetNamesSeenForTests(): void { namesSeen.clear(); }

async function nameSlot(tenantId: string, orgId: string, nameKey: string, day: string): Promise<string> {
  const k = `${tenantId}\u0000${orgId}\u0000${day}`;
  let seen = namesSeen.get(k);
  if (!seen) {
    // First use on this instance today: learn what is already stored, so a restart
    // or a second instance does not reopen the cap.
    const stored = (await observations.listByPrefix(`${tenantId}::${orgId}::`)).filter((r) => r.day === day && r.tenantId === tenantId && r.orgId === orgId);
    seen = new Set(stored.map((r) => r.nameKey));
    for (const key of [...namesSeen.keys()]) if (!key.endsWith(day)) namesSeen.delete(key);
    namesSeen.set(k, seen);
  }
  if (seen.has(nameKey)) return nameKey;
  if (seen.size >= MAX_NAMES_PER_DAY) return OTHER_NAMES_KEY;
  seen.add(nameKey);
  return nameKey;
}

/** Count one event the list did not cover. Never throws: a lost count must not fail the beacon. */
export async function countProblem(tenantId: string, orgId: string, name: string, check: EventCheck, refused: boolean, now: Date = new Date()): Promise<void> {
  if (check.outcome === 'ok') return;
  const day = now.toISOString().slice(0, 10);
  let nameKey: string;
  try { nameKey = await nameSlot(tenantId, orgId, eventNameKey(name), day); }
  catch (err) { log.warn('event_observation_failed', { tenantId, orgId, error: err instanceof Error ? err.message : String(err) }); return; }
  const shownName = nameKey === OTHER_NAMES_KEY ? OTHER_NAMES_KEY : name.trim().slice(0, LIMITS.name);
  const id = obsId(tenantId, orgId, nameKey, day);
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const cur = await observations.get(id);
      if (cur && (cur.tenantId !== tenantId || cur.orgId !== orgId)) return;
      const base: ObservationDay = cur ?? { id, tenantId, orgId, nameKey, name: '', day, dayStart: `${day}T00:00:00.000Z`, unlisted: 0, retired: 0, mismatch: 0, refused: 0, updatedAt: '' };
      const next: ObservationDay = { ...base, name: shownName, [check.outcome]: base[check.outcome] + 1, refused: base.refused + (refused ? 1 : 0), updatedAt: now.toISOString() };
      if (check.outcome === 'mismatch') {
        if (check.missing) next.lastMissing = check.missing.slice(0, LIMITS.props); else delete next.lastMissing;
        if (check.wrongType) next.lastWrongType = check.wrongType.slice(0, LIMITS.props); else delete next.lastWrongType;
      }
      if (await observations.compareAndSwap(cur ?? null, next)) return;
    }
    log.warn('event_observation_contended', { tenantId, orgId });
  } catch (err) {
    log.warn('event_observation_failed', { tenantId, orgId, error: err instanceof Error ? err.message : String(err) });
  }
}

export interface ProblemSummary { nameKey: string; name: string; unlisted: number; retired: number; mismatch: number; refused: number; lastSeen: string; lastMissing?: string[]; lastWrongType?: string[] }

/** The last `days` days of problems, one line per name, most recent first. */
export async function problemSummary(tenantId: string, orgId: string, days = 30, now: Date = new Date()): Promise<ProblemSummary[]> {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const rows = (await observations.listByPrefix(`${tenantId}::${orgId}::`)).filter((r) => r.tenantId === tenantId && r.orgId === orgId && r.day >= since);
  const by = new Map<string, ProblemSummary>();
  for (const r of rows.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    const cur = by.get(r.nameKey) ?? { nameKey: r.nameKey, name: r.name, unlisted: 0, retired: 0, mismatch: 0, refused: 0, lastSeen: r.updatedAt };
    cur.unlisted += r.unlisted; cur.retired += r.retired; cur.mismatch += r.mismatch; cur.refused += r.refused;
    cur.name = r.name; cur.lastSeen = r.updatedAt;
    if (r.lastMissing) cur.lastMissing = r.lastMissing;
    if (r.lastWrongType) cur.lastWrongType = r.lastWrongType;
    by.set(r.nameKey, cur);
  }
  return [...by.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

/** ADR 1227 P5 (PRV-7) — one export page of the event definitions, through the tenant index with
 *  the tenant re-checked on every row. Read only. */
export async function exportEventDefinitionsPage(tenantId: string, after: string | undefined, limit: number): Promise<{ items: EventDefinition[]; lastId?: string }> {
  const got = await defs.listForTenantIndexedPage(tenantId, { limit, ...(after !== undefined ? { afterId: after } : {}) });
  return { items: got.items.filter((r) => r.tenantId === tenantId), ...(got.lastId ? { lastId: got.lastId } : {}) };
}

/** ADR 1227 P5 (PRV-7) — one export page of the per-org event-list settings, through the tenant index with
 *  the tenant re-checked on every row. Read only. */
export async function exportDefinitionSettingsPage(tenantId: string, after: string | undefined, limit: number): Promise<{ items: DefinitionSettings[]; lastId?: string }> {
  const got = await settings.listForTenantIndexedPage(tenantId, { limit, ...(after !== undefined ? { afterId: after } : {}) });
  return { items: got.items.filter((r) => r.tenantId === tenantId), ...(got.lastId ? { lastId: got.lastId } : {}) };
}

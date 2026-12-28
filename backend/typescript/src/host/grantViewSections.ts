/**
 * ADR 1099 D10 (P4) — sections a feature adds to what a collaborator sees on a
 * granted resource (the client portal page). A section writes NOTHING: answers go
 * through the propose tools (D6), held for the firm's review, whether the person
 * typed them in the chat or pressed a section's button (D12, below).
 *
 * The host's half of the contract:
 *  - the scope comes from the grant only (`clientScopeOf`, the same builder the
 *    turn lane's client tools use). `read` takes the scope and nothing else, so no
 *    request field can reach it;
 *  - every read and every list passes the one per-use check (`checkGrantUse`,
 *    action `view`) and the kind's switch, or answers the uniform 404 (the route);
 *  - the output is a JSON object of at most 64 KB. A least view is closed to
 *    `{ available: false, message, code? }`;
 *  - a reader's own typed 4xx refusal passes its code and message; anything else
 *    is 502 (reason `section_unavailable`), with no internals, and is logged
 *    (`collab_section_read_failed`: ids and the error only) for the operator;
 *  - an optional `enabledFor(tenantId)` hides a section the firm switched off. Over 64 KB is 502
 *    (reason `section_too_large`).
 *
 * The feature's half, which the host cannot check: `read` must answer from the
 * scope's audience (absent ⇒ the least view) and must never return another
 * party's rows. A builder's grant must never receive a client's rows.
 * Sections store nothing, so erasure is unaffected.
 *
 * D11 — a section may name the library files it shows (`assets`). The host serves
 * those and no other (`grantSectionAsset`), and never tells the browser a file's
 * serve token: that token can be shared, and the grant's end would not stop it.
 *
 * D12 — a section may have buttons (`registerGrantViewSectionAction`). A button runs
 * one registered PROPOSE tool on typed input, so the firm still approves.
 */
import { OpenwopError } from '../types.js';
import { clientProjectTool, scopeKeysNamedIn, type ClientProposeTool, type ClientToolScope } from './clientProjectTools.js';
import { compileToolSchema } from './toolSchemaValidation.js';
import { resolveMediaAsset } from './inMemorySurfaces.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.grantViewSections');

export interface GrantViewSection {
  /** The grant resource kind this section serves (e.g. `project`). */
  kind: string;
  /** Stable id, prefixed by the feature id: `<featureId>.<name>` (e.g. `casavoga.due`). */
  id: string;
  featureId: string;
  /** Ascending; ties break by id. */
  order: number;
  read: (scope: ClientToolScope) => Promise<unknown>;
  /** Optional: whether the section exists for this tenant (e.g. the owning
   *  feature's toggle). Off ⇒ absent from the list and 404 on a read, so a feature
   *  the firm switched off leaves no empty card. A fault counts as off. */
  enabledFor?: (tenantId: string) => boolean | Promise<boolean>;
  /** Optional (D11): the media-library ids of the files this section shows on THIS
   *  scope. Asked again on every file read, so leaving an id out stops the next read.
   *  A fault serves nothing. */
  assets?: (scope: ClientToolScope) => Promise<string[]>;
}

/** D12 — a button on a section: it runs `toolId` (a propose tool) without the model. */
export interface GrantViewSectionAction {
  kind: string;
  sectionId: string;
  /** `[a-z0-9-]`, unique in the section. */
  actionId: string;
  /** An already registered propose tool of the same kind and feature. */
  toolId: string;
  /** What the button may send. Must not name a scope key. */
  inputSchema: Record<string, unknown>;
}

export const SECTION_MAX_BYTES = 64 * 1024;
const SLUG = '[a-z0-9][a-z0-9-]*';
const FEATURE_RE = new RegExp(`^${SLUG}(\\.${SLUG})*$`);
const CODE_RE = /^[a-z0-9_.-]{1,64}$/;
const LEAST_VIEW_MESSAGE_MAX = 500;

const sections = new Map<string, GrantViewSection>();
const keyOf = (kind: string, id: string): string => `${kind}\u0000${id}`;

export function registerGrantViewSection(section: GrantViewSection): void {
  if (!section.kind || !/^[a-z0-9-]+$/.test(section.kind)) throw new Error(`grantViewSections: invalid kind '${section.kind}'`);
  if (!FEATURE_RE.test(section.featureId)) throw new Error(`grantViewSections: invalid featureId '${section.featureId}'`);
  const name = section.id.startsWith(`${section.featureId}.`) ? section.id.slice(section.featureId.length + 1) : '';
  if (!new RegExp(`^${SLUG}$`).test(name) || section.id.length > 96) {
    throw new Error(`grantViewSections: id '${section.id}' must be '${section.featureId}.<name>'`);
  }
  if (!Number.isFinite(section.order)) throw new Error(`grantViewSections: '${section.id}' needs a finite order`);
  if (typeof section.read !== 'function') throw new Error(`grantViewSections: '${section.id}' needs read()`);
  const key = keyOf(section.kind, section.id);
  if (sections.has(key)) throw new Error(`grantViewSections: '${section.id}' is already registered for '${section.kind}'`);
  sections.set(key, section);
}

const actions = new Map<string, GrantViewSectionAction>();
const actionKey = (kind: string, sectionId: string, actionId: string): string => `${keyOf(kind, sectionId)}\u0000${actionId}`;

/** D12 — register after the section and its tool. */
export function registerGrantViewSectionAction(action: GrantViewSectionAction): void {
  const at = `grantViewSections: action '${action.sectionId}/${action.actionId}'`;
  const section = sections.get(keyOf(action.kind, action.sectionId));
  if (!section) throw new Error(`${at}: register the section first`);
  if (action.actionId.length > 64 || !new RegExp(`^${SLUG}$`).test(action.actionId)) throw new Error(`${at}: invalid actionId`);
  const tool = clientProjectTool(action.toolId);
  if (!tool) throw new Error(`${at}: register the tool '${action.toolId}' first`);
  if (tool.effect !== 'propose') throw new Error(`${at}: '${action.toolId}' is not a propose tool`);
  if (tool.kind !== action.kind || tool.featureId !== section.featureId) throw new Error(`${at}: '${action.toolId}' belongs to another kind or feature`);
  const named = scopeKeysNamedIn(action.inputSchema);
  if (named.length > 0) throw new Error(`${at}: the input schema names host-owned scope keys (${named.join(', ')})`);
  compileToolSchema(action.inputSchema); // a broken schema fails the boot, not a click
  const key = actionKey(action.kind, action.sectionId, action.actionId);
  if (actions.has(key)) throw new Error(`${at} is already registered`);
  actions.set(key, action);
}

/** A section's button and its tool. The caller checks the section and the grant. */
export function grantViewSectionAction(kind: string, sectionId: string, actionId: string): { action: GrantViewSectionAction; tool: ClientProposeTool } | undefined {
  const action = actions.get(actionKey(kind, sectionId, actionId));
  const tool = action && clientProjectTool(action.toolId);
  return action && tool?.effect === 'propose' ? { action, tool } : undefined;
}

/** The buttons of a section that a grant with these actions may press. */
function actionIdsFor(kind: string, sectionId: string, granted: readonly string[]): string[] {
  return [...actions.values()]
    .filter((a) => a.kind === kind && a.sectionId === sectionId && granted.includes(clientProjectTool(a.toolId)?.action ?? ''))
    .map((a) => a.actionId);
}

/**
 * D11 — a library file by id, for a reader with no account in the firm. The media
 * feature answers: only a file of `scope.orgId`, and never one that belongs to a
 * private project other than the granted one.
 */
export type GrantAssetLookup = (scope: ClientToolScope, assetId: string) => Promise<{ serveToken: string } | null>;
let assetLookup: GrantAssetLookup | null = null;
export function registerGrantAssetLookup(lookup: GrantAssetLookup): void { assetLookup = lookup; }

/** The stored file `assetId`, when the section names it on this scope. `null` for
 *  every other case, so the caller's answer never says which check failed. */
export async function grantSectionAsset(section: GrantViewSection, scope: ClientToolScope, assetId: string): ReturnType<typeof resolveMediaAsset> {
  if (!section.assets || !assetLookup) return null;
  try {
    const named = await section.assets(scope);
    if (!Array.isArray(named) || !named.includes(assetId)) return null;
    const found = await assetLookup(scope, assetId);
    const entry = found ? await resolveMediaAsset(found.serveToken) : null;
    return entry && entry.tenantId === scope.tenantId && !entry.copyOf ? entry : null;
  } catch (err) {
    log.warn('collab_section_asset_failed', { kind: section.kind, section: section.id, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Whether a section is on for a tenant (`enabledFor`; absent ⇒ on; a fault ⇒ off). */
export async function sectionEnabledFor(section: GrantViewSection, tenantId: string): Promise<boolean> {
  if (!section.enabledFor) return true;
  try {
    return (await section.enabledFor(tenantId)) === true;
  } catch (err) {
    log.warn('collab_section_enabled_check_failed', { kind: section.kind, section: section.id, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** The sections of a kind that are on for the tenant, in display order: id, order, and
 *  the buttons (D12) a grant with the `granted` actions may press. */
export async function grantViewSectionsFor(kind: string, tenantId: string, granted: readonly string[]): Promise<Array<{ id: string; order: number; actions?: string[] }>> {
  const of = [...sections.values()]
    .filter((s) => s.kind === kind)
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const on = await Promise.all(of.map((s) => sectionEnabledFor(s, tenantId)));
  return of.filter((_, i) => on[i]).map(({ id, order }) => {
    const buttons = actionIdsFor(kind, id, granted);
    return { id, order, ...(buttons.length > 0 ? { actions: buttons } : {}) };
  });
}

/** A kind's section by id, only while it is on for the tenant. */
export async function grantViewSection(kind: string, id: string, tenantId: string): Promise<GrantViewSection | undefined> {
  const section = sections.get(keyOf(kind, id));
  return section && (await sectionEnabledFor(section, tenantId)) ? section : undefined;
}

const unavailable = (): OpenwopError =>
  new OpenwopError('internal_error', 'This section could not be read right now.', 502, { reason: 'section_unavailable' });

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A feature's OWN refusal (a typed 4xx), closed to its code and sentence: any other
 *  detail it attached stays here. `undefined` for a 5xx or a raw fault. */
export function featureRefusal(err: unknown): OpenwopError | undefined {
  if (!(err instanceof OpenwopError) || err.httpStatus < 400 || err.httpStatus >= 500) return undefined;
  const raw = typeof err.details?.code === 'string' ? err.details.code : err.code;
  return new OpenwopError(err.code, err.message.slice(0, LEAST_VIEW_MESSAGE_MAX), err.httpStatus, { reason: CODE_RE.test(raw) ? raw : 'refused' });
}

/**
 * Run a section's reader on a scope the caller built from a checked grant, and
 * close its output. The caller (the route) has already run the per-use check.
 */
export async function readGrantViewSection(section: GrantViewSection, scope: ClientToolScope): Promise<Record<string, unknown>> {
  let out: unknown;
  try {
    out = await section.read(scope);
  } catch (err) {
    const refusal = featureRefusal(err);
    if (refusal) throw refusal;
    // A broken reader must be visible to the operator: ids and the error only,
    // never the scope's people.
    log.warn('collab_section_read_failed', { kind: section.kind, section: section.id, error: err instanceof Error ? err.message : String(err) });
    throw unavailable();
  }
  if (!isPlainObject(out)) {
    log.warn('collab_section_read_failed', { kind: section.kind, section: section.id, error: 'not a JSON object' });
    throw unavailable();
  }
  if (out.available === false) {
    // The least view is closed: nothing else a reader puts beside it is sent.
    const message = typeof out.message === 'string' ? out.message.slice(0, LEAST_VIEW_MESSAGE_MAX) : '';
    const code = typeof out.code === 'string' && CODE_RE.test(out.code) ? out.code : undefined;
    return { available: false, message, ...(code ? { code } : {}) };
  }
  let bytes: number;
  try { bytes = Buffer.byteLength(JSON.stringify(out), 'utf8'); } catch (err) {
    log.warn('collab_section_read_failed', { kind: section.kind, section: section.id, error: err instanceof Error ? err.message : String(err) });
    throw unavailable();
  }
  if (bytes > SECTION_MAX_BYTES) {
    log.warn('collab_section_too_large', { kind: section.kind, section: section.id, bytes });
    throw new OpenwopError('internal_error', 'This section is too large to show.', 502, { reason: 'section_too_large' });
  }
  return out;
}

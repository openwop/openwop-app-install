/**
 * CFP-1 (CHAT-FIRST-PORT-AUDIT #1) — the CMS agents' REAL conversational tools.
 *
 * The `vendor.openwop-app.cms.agents` pack (localizer + content-editor, ADR 0204 C6)
 * allowlisted `openwop:feature.cms.nodes.<verb>` — WORKFLOW-node typeIds, which
 * the live dispatch lanes (`conversationToolLoop` / `agentRunnerNode`) intersect
 * against `builtinAgentToolIds()` and silently DROP (they are not registered
 * agent tools). So both agents loaded, responded, and could call nothing — the
 * exact founding shape of ADR 0308 / ADR 0358. These registrations make the
 * exchange real: the same governed capabilities the `feature.cms.nodes` pack
 * projects for a WORKFLOW are now offerable to a CHAT turn, over the same
 * `ctx.features.cms` surface owner (`buildCmsSurface`), with the org-RBAC gate
 * the HTTP editor path enforces added on top (the surface trusts a run's tenant;
 * a chat turn must prove the acting user's org access — the app-builder
 * `resolveOrgScope` precedent, mirroring `requireCmsScope` → `requireOrgScope`).
 *
 * Clean ids (`openwop:cms.<verb>`, the documents/app-builder convention), NOT
 * the node-typeId-shaped ids the pack used to allowlist: those never resolved so
 * nothing depends on them, and the node-projection namespace
 * (`openwop:<typeId>`) stays unambiguous — the workflow nodes keep their ids.
 *
 * Governed-write posture (unchanged from the node pack + the Phase-C review):
 * the write verbs DRAFT and SUBMIT only; there is NO publish tool — publishing
 * stays a human action (route or the ADR 0066 ApprovalsInbox). Reads FAIL EMPTY
 * without an acting user (no system/scheduled turn enumerates a tenant's pages —
 * the kicktodo-core read-tool posture); writes fail TYPED so the agent loop can
 * repair.
 */
import { registerFeatureAgentTool } from '../../host/agentToolProvider.js';
import { listOrgs, resolveEffectiveAccess } from '../../host/accessControlService.js';
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { OpenwopError } from '../../types.js';
import { ManagedProviderError } from '../../providers/managedProvider.js';
import { LOCALE_RE } from '../../host/i18n/index.js';
import { buildCmsSurface } from './surface.js';
import { translateSectionData } from './translate.js';
import { getLocaleGrant, getPage, listPages, orgOfPage, SECTION_TYPES, type SectionType } from './cmsService.js';
import { CMS_SECTION_FIELDS, getField, type SectionField, type SectionShape } from './cmsSectionFields.js';
import { DEVICE_ALIGNS, DEVICE_ORDER_MAX, DEVICE_SIZES, DEVICE_SPACINGS, DEVICES } from './sectionDevices.js';
import { PAGE_FOCUS } from './proposalRoutes.js';
import { asText, MAX_CHANGES, MAX_SECTION_CHANGES, propose } from './proposalService.js';
import { resolveAuthorizedFocusTarget } from '../../host/conversationFocus.js';
import { RELEASE_ITEM_KINDS } from './releaseStore.js';
import { findCompactionMarkerPath, COMPACTION_MARKER_IN_INPUT } from '../../host/toolResultTransform.js';
import { untrustedToolError, resolveFeatureToggle, type ToolAccessScope } from '../../host/agentToolKit.js';

export const CMS_GET_PAGE_TOOL_ID = 'openwop:cms.get-page';
export const CMS_LIST_PAGES_TOOL_ID = 'openwop:cms.list-pages';
export const CMS_GET_DRAFT_PAGE_TOOL_ID = 'openwop:cms.get-draft-page';
export const CMS_TRANSLATE_SECTION_TOOL_ID = 'openwop:cms.translate-section';
export const CMS_UPDATE_SECTION_DRAFT_TOOL_ID = 'openwop:cms.update-section-draft';
export const CMS_SUBMIT_PAGE_TOOL_ID = 'openwop:cms.submit-page';
export const CMS_CREATE_RELEASE_TOOL_ID = 'openwop:cms.create-release';
export const CMS_ADD_TO_RELEASE_TOOL_ID = 'openwop:cms.add-to-release';
export const CMS_GET_RELEASE_TOOL_ID = 'openwop:cms.get-release';
export const CMS_SUBMIT_RELEASE_TOOL_ID = 'openwop:cms.submit-release';
export const CMS_LIST_SECTION_FIELDS_TOOL_ID = 'openwop:cms.list-section-fields';
export const CMS_PROPOSE_PAGE_CHANGES_TOOL_ID = 'openwop:cms.propose-page-changes';

type ToolResult = { content: string; isError?: boolean; hostMessage?: true };

/** Structured tool error — the agent loop surfaces `content` verbatim to the
 *  model, so the message must say what failed and what to do next. */
function toolError(error: string, message: string, extra?: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify({ ...(extra ?? {}), error, message }), isError: true, hostMessage: true };
}

function ok(payload: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify(payload) };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Per-tenant `cms-localization` toggle (dynamic, fail-closed) — the SAME gate
 *  the `/translate-section` route enforces (`requireFeatureEnabled`). CMS itself
 *  is always-on (ADR 0027), so only the localization capability is gated. */
async function cmsLocalizationEnabled(scope: ToolAccessScope): Promise<boolean> {
  // ADR 1108 — the kit's subject: the route's shape plus the operator exemption.
  return resolveFeatureToggle('cms-localization', scope);
}

/** The org RBAC gate the HTTP editor path applies via `requireCmsScope` →
 *  `requireOrgScope` (`resolveEffectiveAccess`), reproduced for a chat turn: the
 *  surface trusts a run's tenant, so a conversational call must prove the acting
 *  user's org access. Explicit `orgId`, else the workspace's sole org; with
 *  several the model must name one. (The reserved system-site superadmin
 *  exception is deliberately NOT reachable from chat — an agent tool never
 *  confers host-site authority.) */
async function resolveOrgScope(
  scope: BundleScope,
  orgIdInput: string | undefined,
  needed: 'workspace:read' | 'workspace:write',
): Promise<{ orgId: string; actingUserId: string } | ToolResult> {
  const actingUserId = scope.actingUserId;
  if (!actingUserId) {
    return toolError('acting_user_required', 'CMS pages can only be read or edited from a human-initiated turn.');
  }
  const orgs = await listOrgs(scope.tenantId);
  const orgId = orgIdInput ?? (orgs.length === 1 ? orgs[0]!.orgId : undefined);
  if (!orgId) {
    return toolError('org_required', `This workspace has ${orgs.length} organizations — pass \`orgId\` (ask the user which).`);
  }
  if (!orgs.some((o) => o.orgId === orgId)) return toolError('not_found', 'Organization not found in this workspace.');
  const access = await resolveEffectiveAccess(scope.tenantId, { subject: actingUserId, orgId });
  if (!access.scopes.includes(needed)) {
    return toolError('forbidden_scope', `The user does not have ${needed === 'workspace:write' ? 'write' : 'read'} access to that organization.`);
  }
  return { orgId, actingUserId };
}

/** Narrow an unknown surface field to a string, else the fallback. */
function strField(v: unknown, fallback: string): string {
  return typeof v === 'string' && v ? v : fallback;
}

/** Catch a surface `OpenwopError` (non-draft 409, translator-grant 403) and hand
 *  it back to the loop as a typed, repairable result rather than a raw throw. */
function fromSurfaceError(err: unknown): ToolResult {
  if (err instanceof OpenwopError) return toolError(err.code, err.message, err.details);
  throw err;
}

// ── Site releases (ADR 1366 P6) ─────────────────────────────────────────────
type ReleaseVerb = 'createRelease' | 'addToRelease' | 'getRelease' | 'submitRelease';
const RELEASE_OUT = '{ releaseId, name, state, items: [{ kind, pageId, title }], problems: [{ pageId, title, reason }] }';

/** The four release tools differ only in their words and their inputs. */
function registerReleaseTool(o: { id: string; verb: ReleaseVerb; description: string; required: string[]; properties: Record<string, { type: 'string'; description: string; enum?: readonly string[] }>; note?: string }): void {
  const reads = o.verb === 'getRelease';
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: reads ? 'read' : 'write',
    def: {
      name: o.id,
      description: o.description,
      inputSchema: {
        type: 'object',
        properties: { ...o.properties, orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' } },
        required: o.required,
      },
    },
    async run(input, scope) {
      if (reads && !scope.actingUserId) return ok({ release: null });
      const gate = await resolveOrgScope(scope, str(input.orgId), reads ? 'workspace:read' : 'workspace:write');
      if ('content' in gate) return gate;
      if (!(await resolveFeatureToggle('cms-site-releases', scope))) return toolError('feature_disabled', 'Site releases are not turned on in this workspace. Submit pages one at a time instead.');
      const args: Record<string, unknown> = { orgId: gate.orgId };
      for (const key of Object.keys(o.properties)) { const v = str(input[key]); if (v) args[key] = v; }
      if (o.required.some((key) => !args[key])) return toolError('validation_error', 'A required input is missing. Send every input this tool lists as required.');
      const fn = buildCmsSurface(scope)[o.verb];
      if (!fn) return toolError('surface_unavailable', 'Site releases are not available on this server.');
      try {
        const res = await fn(args);
        return ok(reads ? res : { release: res, ...(o.note ? { note: o.note } : {}) });
      } catch (err) { return fromSurfaceError(err); }
    },
  });
}

function registerReleaseTools(): void {
  const releaseId = { type: 'string', description: 'The release id from create-release.' } as const;
  registerReleaseTool({
    id: CMS_CREATE_RELEASE_TOOL_ID, verb: 'createRelease', required: ['name'],
    description: `Start a site release: several page changes that a human approves once and that go live at the same moment. Inputs: { name, orgId? } → { release: ${RELEASE_OUT} }. It is empty until you add pages.`,
    properties: { name: { type: 'string', description: 'A short name people will recognise, up to 120 characters.' } },
  });
  registerReleaseTool({
    id: CMS_ADD_TO_RELEASE_TOOL_ID, verb: 'addToRelease', required: ['releaseId', 'pageId'],
    description: `Add one page to a DRAFT release. Inputs: { releaseId, pageId, kind?, orgId? } → { release: ${RELEASE_OUT} }. The page then goes live only with the release. A page can be in one open release at a time.`,
    properties: { releaseId, pageId: { type: 'string', description: 'A draft page, or a live page.' }, kind: { type: 'string', enum: RELEASE_ITEM_KINDS, description: '`page`: the draft changes of a live page. `new-page`: a page that is not live yet. `unpublish`: take a live page down. Left out, it is chosen from the page; `unpublish` never is.' } },
  });
  registerReleaseTool({
    id: CMS_GET_RELEASE_TOOL_ID, verb: 'getRelease', required: ['releaseId'],
    description: `Read a release: its state, its pages, and what stops each page from going live. Inputs: { releaseId, orgId? } → { release: ${RELEASE_OUT} | null }. Read it before you change or submit it.`,
    properties: { releaseId },
  });
  registerReleaseTool({
    id: CMS_SUBMIT_RELEASE_TOOL_ID, verb: 'submitRelease', required: ['releaseId'],
    description: `Send a DRAFT release for one human review of all its pages. Inputs: { releaseId, at?, orgId? } → { release: ${RELEASE_OUT} }. Fails while a page has a problem. You CANNOT publish a release.`,
    properties: { releaseId, at: { type: 'string', description: 'Optional launch time, ISO 8601 with a time zone. Left out, it goes live when it is approved.' } },
    note: 'The release is awaiting human review — tell the user a human must approve it before anything goes live.',
  });
}

// ── The page open beside the chat (ADR 1368) ─────────────────────────────────
interface OpenPage { pageId: string; orgId: string; part?: string }
/** The page this conversation sits beside, when the person speaking may read it now. With
 *  `named`, only when that is the page they named. */
async function openPage(scope: BundleScope, named?: string): Promise<OpenPage | undefined> {
  const at = await resolveAuthorizedFocusTarget(scope, PAGE_FOCUS);
  if (!at || (named && named !== at.id)) return undefined;
  const orgId = await orgOfPage(scope.tenantId, at.id);
  return orgId ? { pageId: at.id, orgId, ...(at.part ? { part: at.part } : {}) } : undefined;
}
/** What the person chose on it, read from the stored page: their browser sends only where. */
async function chosenPart(tenantId: string, at: OpenPage): Promise<Record<string, unknown> | undefined> {
  const [sectionId = '', path = ''] = (at.part ?? '').split('#');
  const section = (await getPage(tenantId, at.orgId, at.pageId))?.sections.find((s) => s.sectionId === sectionId);
  if (!section) return undefined;
  const text = path ? asText(getField(section.data, path)) : '';
  return { sectionId, ...(text ? { path, text } : {}) };
}

/** What `cleanResponsive` keeps of a section's settings for one kind of screen. */
const DEVICE_FIELDS = {
  screens: DEVICES,
  each: { hidden: [true], order: { min: 1, max: DEVICE_ORDER_MAX }, spacing: DEVICE_SPACINGS, align: DEVICE_ALIGNS, size: DEVICE_SIZES, oneColumn: [true] },
};

/** A section type's fields as the assistant reads them, from the one list the page's own
 *  checks and forms use (`cmsSectionFields.ts`). */
function fieldList(shape: SectionShape): Record<string, unknown> {
  return Object.fromEntries((Object.entries(shape) as [string, SectionField][]).map(([key, f]) => {
    const { kind, ...limits } = f;
    if (f.kind === 'list') return [key, { kind, cap: f.cap, item: fieldList(f.item) }];
    if (f.kind === 'object') return [key, { kind, fields: fieldList(f.shape) }];
    if (f.kind === 'devices') return [key, { kind, ...DEVICE_FIELDS }];
    return [key, { kind, ...limits }];
  }));
}
const FIELD_TYPES = Object.keys(CMS_SECTION_FIELDS);

function registerPageAssistantTools(): void {
  registerFeatureAgentTool({
    // TRUSTED: host-authored constants only (`CMS_SECTION_FIELDS`); the input picks keys of it, and no workspace text is in the answer.
    contentTrust: 'trusted', contentOrigin: 'workspace',
    effect: 'read',
    schemaCarrying: true,
    def: {
      name: CMS_LIST_SECTION_FIELDS_TOOL_ID,
      description: 'The fields of one or more section types: each field\'s kind, longest length and allowed values. Read it before you propose a change to a section type for the first time. '
        + 'Inputs: { types } (1 to 4) → { types: { [type]: { [field]: { kind, max?, values?, cap?, item?, needed?, when? } } } }. '
        + 'A field inside a list is addressed `list/0/field`. `devices` is one object of settings for each kind of screen: `{ mobile: { oneColumn: true, size: "smaller" } }`; name only what differs there. `rich` text takes paragraphs, `- ` lists, `**bold**` and `[words](address)`.',
      inputSchema: {
        type: 'object',
        properties: { types: { type: 'array', items: { type: 'string', enum: FIELD_TYPES }, description: 'Section types, 1 to 4.' } },
        required: ['types'],
      },
    },
    async run(input) {
      const types = Array.isArray(input.types) ? input.types.filter((x): x is string => typeof x === 'string') : [];
      if (types.length < 1 || types.length > 4 || types.some((x) => !FIELD_TYPES.includes(x))) return toolError('validation_error', '`types` must name 1 to 4 known section types.');
      return ok({ types: Object.fromEntries(types.map((x) => [x, fieldList((CMS_SECTION_FIELDS as Readonly<Record<string, SectionShape>>)[x]!)])) });
    },
  });
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CMS_PROPOSE_PAGE_CHANGES_TOOL_ID,
      description: 'Suggest changes to the page the person has open. Nothing on the page changes: they see the old and the new text and accept or refuse each one. '
        + `Inputs: { summary, changes?, sections? } → { proposalId, waiting }. \`changes\` (at most ${MAX_CHANGES}): { sectionId, path, expected, value, reason? }, where \`expected\` is the field's text exactly as get-draft-page returned it ("" when empty) and \`value\` the new text ("" clears it). `
        + 'A list or other structure is sent as JSON text; a flag as "true" or "false"; a number as digits. To add or remove list entries, send the whole list. '
        + `\`sections\` (at most ${MAX_SECTION_CHANGES}): { op: "add", type, data, afterSectionId? }, { op: "move", sectionId, afterSectionId? } or { op: "remove", sectionId }; afterSectionId "" means first, left out means last. `
        + 'If one change cannot be made, nothing is stored and the error names it: fix that one and send all of them again. Only use a picture the page already has.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'One sentence: what these changes do.' },
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sectionId: { type: 'string', description: 'From get-draft-page.' },
                path: { type: 'string', description: 'The field, e.g. `heading` or `items/0/q`.' },
                expected: { type: 'string', description: 'What the field says now, exactly.' },
                value: { type: 'string', description: 'What it should say.' },
                reason: { type: 'string', description: 'Why, in a few words the person will read.' },
              },
              required: ['sectionId', 'path', 'expected', 'value'],
            },
          },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['add', 'move', 'remove'] },
                type: { type: 'string', enum: SECTION_TYPES, description: 'For add.' },
                data: { type: 'object', description: 'For add: the new section\'s fields.' },
                sectionId: { type: 'string', description: 'For move and remove.' },
                afterSectionId: { type: 'string', description: 'For add and move.' },
                reason: { type: 'string' },
              },
              required: ['op'],
            },
          },
        },
        required: ['summary'],
      },
    },
    async run(input, scope) {
      const marker = findCompactionMarkerPath(input);
      if (marker) return untrustedToolError(COMPACTION_MARKER_IN_INPUT, 'Input contains a tool-output compaction marker (its path is below): it stands for rows you were not shown. Re-read the full value and send every element.', marker);
      if (!scope.actingUserId) return toolError('acting_user_required', 'Changes can only be suggested to a person in a chat.');
      const here = await openPage(scope);
      if (!here) return toolError('no_open_page', 'This chat is not beside an open page. Ask the user to open the page and use the assistant there.');
      const gate = await resolveOrgScope(scope, here.orgId, 'workspace:write');
      if ('content' in gate) return gate;
      if (await getLocaleGrant(scope.tenantId, here.orgId, scope.actingUserId)) return toolError('forbidden_scope', 'This user may only change translations, so changes to the page cannot be suggested to them.');
      const page = await getPage(scope.tenantId, here.orgId, here.pageId);
      if (!page) return toolError('not_found', 'The page is no longer there.');
      try {
        const row = await propose(page, input, { userId: scope.actingUserId, ...(scope.agentProfileId ? { agentId: scope.agentProfileId } : {}) });
        return ok({ proposalId: row.proposalId, waiting: row.items.length, note: 'The changes are shown beside the page. Tell the user what you suggested and why; they decide.' });
      } catch (err) { return fromSurfaceError(err); }
    },
  });
}

export function registerCmsAgentTools(): void {
  registerReleaseTools();
  registerPageAssistantTools();
  // ── Reads (workspace:read; FAIL EMPTY without an acting user) ─────────────
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CMS_GET_PAGE_TOOL_ID,
      description:
        'Read a PUBLISHED CMS page resolved for a locale — the base content the localizer translates FROM. '
        + 'Inputs: { slug, locale?, orgId? } → { page: { slug, title, sections: [{ sectionId, sectionType, data }] } | null, locale }. '
        + 'Omit `locale` for the org base locale. Published-only; a draft/unknown slug returns page:null.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'The page slug.' },
          locale: { type: 'string', description: 'Optional BCP-47 target locale (defaults to the org base locale).' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['slug'],
      },
    },
    async run(input, scope) {
      if (!scope.actingUserId) return ok({ page: null, locale: null });
      const slug = str(input.slug);
      if (!slug) return toolError('validation_error', '`slug` is required.');
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:read');
      if ('content' in gate) return gate;
      const surface = buildCmsSurface(scope);
      const locale = str(input.locale);
      const getPageFn = surface.getPage;
      if (!getPageFn) return toolError('surface_unavailable', 'cms surface method getPage is not available.');
      const res = await getPageFn({ orgId: gate.orgId, slug, ...(locale ? { locale } : {}) });
      return ok({ page: res.page, locale: res.locale });
    },
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: CMS_LIST_PAGES_TOOL_ID,
      description:
        'List an org\'s CMS pages (titles/slugs/status, not section bodies). '
        + 'Inputs: { include?, orgId? } → { pages: [{ pageId, slug, title, status, draftOf? }] }. `include` is '
        + '`published` (the default), `drafts` (pages that are not live, and the drafts of live ones) or `all`.',
      inputSchema: {
        type: 'object',
        properties: {
          include: { type: 'string', enum: ['published', 'drafts', 'all'], description: 'Which pages to list. Left out, only published ones.' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
      },
    },
    async run(input, scope) {
      if (!scope.actingUserId) return ok({ pages: [] });
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:read');
      if ('content' in gate) return gate;
      if (input.include === 'drafts' || input.include === 'all') {
        const wanted = (await listPages(scope.tenantId, gate.orgId)).filter((p) => input.include === 'all' || p.status !== 'published');
        return ok({ pages: wanted.map((p) => ({ pageId: p.pageId, slug: p.slug, title: p.title, status: p.status, ...(p.draftOf ? { draftOf: p.draftOf } : {}) })) });
      }
      if (input.include !== undefined && input.include !== 'published') return toolError('validation_error', '`include` must be published, drafts or all.');
      const surface = buildCmsSurface(scope);
      const listPagesFn = surface.listPages;
      if (!listPagesFn) return toolError('surface_unavailable', 'cms surface method listPages is not available.');
      const res = await listPagesFn({ orgId: gate.orgId });
      return ok({ pages: res.pages });
    },
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    // ADR 0604 review H4 — the READ-BEFORE-WRITE body for CMS editing, and its
    // `sections[]` is the closed set of legal `sectionId`s the WRITE tool
    // enforces: `cms.update-section-draft` requires a `sectionId` and
    // `surface.updateSectionDraft` returns `{updated:false,
    // reason:'section_not_found'}` for anything not in that array — a typed
    // refusal, no write. Under `lossy` a page with more than five sections
    // elides its middle, so the model patches a section it was never shown, or
    // reports a real section as missing. (Its published sibling
    // `cms.get-page` is NOT exempt — nothing writes against a published
    // section id; see the adjudication table in
    // test/schema-read-exemption-completeness.test.ts.)
    schemaCarrying: true,
    def: {
      name: CMS_GET_DRAFT_PAGE_TOOL_ID,
      description:
        'Read a DRAFT/in-review page\'s RAW sections (base data + which overlay locales already exist) — the '
        + 'read-before-write for editing. Inputs: { pageId?, orgId? } → { page: { pageId, slug, title, status, '
        + 'sections: [{ sectionId, sectionType, data, locales, shared? }] } | null, selected? }. `shared: true` marks a '
        + 'reference to a shared section, whose content (`data: {}`) is not included. Beside an open page, leave '
        + '`pageId` out to read that page as the person sees it; `selected` is what they chose on it: '
        + '{ sectionId, path?, text? }, and what they mean by "this".',
      inputSchema: {
        type: 'object',
        properties: {
          pageId: { type: 'string', description: 'The page id. Beside an open page it may be left out.' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
      },
    },
    async run(input, scope) {
      if (!scope.actingUserId) return ok({ page: null });
      const here = await openPage(scope, str(input.pageId));
      const pageId = here?.pageId ?? str(input.pageId);
      if (!pageId) return toolError('validation_error', '`pageId` is required.');
      const gate = await resolveOrgScope(scope, here?.orgId ?? str(input.orgId), 'workspace:read');
      if ('content' in gate) return gate;
      const surface = buildCmsSurface(scope);
      const getDraftPageFn = surface.getDraftPage;
      if (!getDraftPageFn) return toolError('surface_unavailable', 'cms surface method getDraftPage is not available.');
      const res = await getDraftPageFn({ orgId: gate.orgId, pageId });
      const selected = here && res.page ? await chosenPart(scope.tenantId, here) : undefined;
      return ok({ page: res.page, ...(selected ? { selected } : {}) });
    },
  });

  // ── Generative draft: translate a section (workspace:write + localization) ─
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    // ADR 0999 D3.1 (TOC2CD-3) — category (c), read-before-write: the `overlay`
    // this returns is the body the model saves back through
    // `update-section-draft` (with `locale`). Under `lossy` a section's row
    // lists (columns, comparison rows) were elided, and `buildSectionData`
    // FILTERS the `{"_elided":N}` element instead of refusing it, so the
    // shortened overlay was persisted as the whole translation.
    schemaCarrying: true,
    def: {
      name: CMS_TRANSLATE_SECTION_TOOL_ID,
      description:
        'Draft a structure-preserving per-locale overlay for one section\'s base `data` (JSON-in / JSON-out; keys '
        + 'preserved, only human-readable VALUES translated; URLs / media tokens / {{variables}} left intact). '
        + 'Inputs: { sectionType, data, targetLocale, orgId? } → { overlay, targetLocale }. The overlay is a DRAFT '
        + 'to review and save via update-section-draft — it is NOT persisted here. Requires content-localization to '
        + 'be enabled for the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          sectionType: { type: 'string', description: `One of: ${SECTION_TYPES.join(', ')}.` },
          data: { type: 'object', description: 'The section\'s base data object to translate.' },
          targetLocale: { type: 'string', description: 'BCP-47 target locale (e.g. "es", "pt-BR").' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['sectionType', 'data', 'targetLocale'],
      },
    },
    async run(input, scope) {
      if (!(await cmsLocalizationEnabled(scope))) {
        return toolError('feature_disabled', 'Content localization is not enabled for this workspace — tell the user AI translation is unavailable here.');
      }
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:write');
      if ('content' in gate) return gate;
      const sectionType = str(input.sectionType);
      if (!sectionType || !SECTION_TYPES.includes(sectionType as SectionType)) {
        return toolError('validation_error', `\`sectionType\` must be one of: ${SECTION_TYPES.join(', ')}.`);
      }
      const targetLocale = str(input.targetLocale);
      if (!targetLocale || !LOCALE_RE.test(targetLocale)) {
        return toolError('validation_error', 'Invalid `targetLocale` (expected BCP-47, e.g. "es", "pt-BR").');
      }
      // ADR 0205 D1 — a translator may only AI-draft into granted locales (the
      // same narrowing the route applies before dispatching the translation).
      const grant = await getLocaleGrant(scope.tenantId, gate.orgId, gate.actingUserId);
      if (grant && !grant.locales.includes(targetLocale)) {
        return toolError('forbidden_scope', `Your translator grant is limited to [${grant.locales.join(', ')}].`, { grantedLocales: grant.locales });
      }
      const data = (typeof input.data === 'object' && input.data !== null ? input.data : {}) as Record<string, unknown>;
      try {
        const overlay = await translateSectionData(scope.tenantId, sectionType as SectionType, data, targetLocale);
        return ok({ overlay, targetLocale });
      } catch (err) {
        // ADR 0592 §7/§9 (CMSL-12) — mirror the ROUTE's discrimination instead
        // of a catch-all: provider-unavailable and unusable-model-output are
        // honest degrades the agent can explain; anything else is a genuine
        // internal error and must NOT masquerade as "provider down".
        if (err instanceof ManagedProviderError) {
          return toolError('translation_unavailable', 'Automatic translation is unavailable right now — the section must be translated manually.');
        }
        if (err instanceof OpenwopError && err.code === 'translation_invalid' && err.details?.reason === 'too_large') {
          // ADR 1112 P2 — refused before any model call; the message names the size and the limit.
          return toolError('translation_too_large', err.message);
        }
        if (err instanceof OpenwopError && err.code === 'translation_invalid' && err.details?.reason === 'timeout') {
          // ADR 1112 P3 — a section in parts ran out of time; trying again may succeed.
          return toolError('translation_timeout', err.message);
        }
        if (err instanceof OpenwopError && err.code === 'translation_invalid') {
          return toolError('translation_invalid', 'Automatic translation returned unusable output (one repair was attempted) — the section must be translated manually.');
        }
        if (err instanceof OpenwopError && err.code === 'internal_error' && err.httpStatus === 503) {
          // resolveHeadlessAi found no text-capable provider — provider-down.
          return toolError('translation_unavailable', 'No AI provider is available for translation right now — the section must be translated manually.');
        }
        throw err;
      }
    },
  });

  // ── Governed writes (workspace:write; DRAFT + SUBMIT only, never publish) ──
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CMS_UPDATE_SECTION_DRAFT_TOOL_ID,
      description:
        'Patch ONE section of a DRAFT page — its base `data`, or one per-locale overlay when `locale` is set. '
        + 'Inputs: { pageId, sectionId, data, locale?, orgId? } → { updated, locale? }. Works ONLY on draft pages '
        + '(a non-draft page is a typed error — do not try to work around it); the write is sanitized like any '
        + 'editor save. Read the page with get-draft-page first.',
      inputSchema: {
        type: 'object',
        properties: {
          pageId: { type: 'string', description: 'The DRAFT page id.' },
          sectionId: { type: 'string', description: 'The section to patch.' },
          data: { type: 'object', description: 'The fields to set (base data, or the overlay when `locale` is set).' },
          locale: { type: 'string', description: 'Optional BCP-47 locale — set to write a per-locale overlay instead of base data.' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['pageId', 'sectionId', 'data'],
      },
    },
    async run(input, scope) {
      // ADR 0999 D3.3 — the WRITER refuses a compaction marker (`{"_elided":N}`)
      // with a typed error rather than filtering it: a filtered marker persists a
      // SHORTENED list as if it were whole. The tool loop refuses it too under a
      // lossy decision; this holds on every path that reaches the writer. First, before
      // any read: it is a pure function of the input and reveals nothing.
      const marker = findCompactionMarkerPath(input);
      if (marker) return untrustedToolError(COMPACTION_MARKER_IN_INPUT, 'Input contains a tool-output compaction marker (its path is below): it stands for rows you were not shown. Re-read the full value and send every element.', marker);
      // ADR 1368 D3 — somebody has this page open beside this chat: they decide, not the tool.
      const open = await openPage(scope);
      if (open && open.pageId === str(input.pageId)) return toolError('propose_instead', 'The person has this page open. Suggest the change with openwop:cms.propose-page-changes, and they accept it.');
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:write');
      if ('content' in gate) return gate;
      const pageId = str(input.pageId);
      const sectionId = str(input.sectionId);
      if (!pageId || !sectionId) return toolError('validation_error', '`pageId` and `sectionId` are required.');
      const locale = str(input.locale);
      if (locale && !LOCALE_RE.test(locale)) return toolError('validation_error', 'Invalid `locale` (expected BCP-47).');
      const data = (typeof input.data === 'object' && input.data !== null ? input.data : {}) as Record<string, unknown>;
      const surface = buildCmsSurface(scope);
      try {
        const updateSectionDraftFn = surface.updateSectionDraft;
      if (!updateSectionDraftFn) return toolError('surface_unavailable', 'cms surface method updateSectionDraft is not available.');
      const res = await updateSectionDraftFn({ orgId: gate.orgId, pageId, sectionId, data, ...(locale ? { locale } : {}) });
        if (!res.updated) {
          return untrustedToolError(strField(res.reason, 'not_updated'), 'The section was not updated; the reason is below.', strField(res.reason, 'unknown reason'));
        }
        return ok({ updated: true, ...(res.locale ? { locale: res.locale } : {}) });
      } catch (err) {
        return fromSurfaceError(err);
      }
    },
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: CMS_SUBMIT_PAGE_TOOL_ID,
      description:
        'Submit a DRAFT page for editorial review — your TERMINAL action. Inputs: { pageId, orgId? } → '
        + '{ submitted, status, checks }. `checks.results` is a report, not a gate: `fix` should be fixed before '
        + 'readers see the page, `warn` is worth fixing, `unknown` could not be checked; `checks: null` means the '
        + 'page was not checked. Publishing is refused only for a [TODO] marker in one of the page\'s own sections or for '
        + '`checkTooLarge`; every other result, `fix` included, does not stop it. Tell the user about every result that is not `ok`. This ALWAYS queues an Approvals-inbox row for '
        + 'a human. You CANNOT publish; after submitting, tell the user it is awaiting human review.',
      inputSchema: {
        type: 'object',
        properties: {
          pageId: { type: 'string', description: 'The DRAFT page id.' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['pageId'],
      },
    },
    async run(input, scope) {
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:write');
      if ('content' in gate) return gate;
      const pageId = str(input.pageId);
      if (!pageId) return toolError('validation_error', '`pageId` is required.');
      const surface = buildCmsSurface(scope);
      try {
        const submitPageFn = surface.submitPage;
      if (!submitPageFn) return toolError('surface_unavailable', 'cms surface method submitPage is not available.');
      const res = await submitPageFn({ orgId: gate.orgId, pageId });
        if (!res.submitted) {
          return untrustedToolError(strField(res.reason, 'not_submitted'), 'The page was not submitted; the reason is below.', strField(res.reason, 'unknown reason'));
        }
        return ok({ submitted: true, status: res.status, checks: res.checks ?? null, note: 'The page is awaiting human review — tell the user a human must approve and publish it.' });
      } catch (err) {
        return fromSurfaceError(err);
      }
    },
  });
}

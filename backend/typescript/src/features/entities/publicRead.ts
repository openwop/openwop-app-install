/**
 * The ONE anonymous entity-read gate (ADR 0407 D3) — extracted from the
 * `public-entities` route so the crawler prerender resolver and the public
 * route share IDENTICAL semantics: published + `publicRead` types only, LIVE
 * rows only (`excludeDrafts`), scalar projection (`toPublicEntity`), locale-
 * resolved. Sharing this gate is what makes server-side prerender no-cloaking
 * BY CONSTRUCTION — a crawler literally cannot see a draft or non-public row.
 */
import { OpenwopError } from '../../types.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { listOrgs } from '../../host/accessControlService.js';
import { getContentLanguageSettings } from '../../host/contentLocales.js';
import { LOCALE_RE, negotiateLocale } from '../../host/i18n/index.js';
import { registerPublicAssetRefProvider } from '../../host/assetGrants.js';
import { isInternalHref } from '../../host/internalHref.js';
import { getProject } from '../projects/projectsService.js';
import {
  getEntity,
  getEntityType,
  RECORD_ASSET_SURFACE,
  publicRecordsStep,
  queryEntities,
  recordRefOf,
  toPublicEntity,
  type PublicEntity,
} from '../../host/contentKernel/entitiesService.js';
import {
  LIST_PAGE_MAX,
  hasContentSectionResolver,
  registerContentSectionResolver,
  type ContentSectionResolver,
  type ResolvedContentItem, type ResolvedContentSection,
} from '../../host/contentDataSources.js';

const PUBLIC_LIMIT_MAX = 50;
const notFound = (): OpenwopError => new OpenwopError('not_found', 'Not found.', 404, {});

/** ADR 0406 D5 — the anonymous read's locale context (shared by route + resolver).
 *  Undefined when localization is off / no org / no authored locales (base
 *  values, byte-identical to pre-localization). `explicit` (route `?locale=`)
 *  wins; else negotiate `acceptLanguage`. Anchor: the tenant's primary org. */
export async function resolveEntityPublicLocale(
  tenantId: string,
  pref: { explicit?: string; acceptLanguage?: string },
): Promise<{ negotiated: string; baseLocale: string } | undefined> {
  if (!(await resolveOne('entities-localization', { tenantId }))?.enabled) return undefined;
  const orgId = (await listOrgs(tenantId))[0]?.orgId;
  if (!orgId) return undefined;
  const settings = await getContentLanguageSettings(tenantId, orgId);
  if (settings.supportedLocales.length === 0) return undefined;
  if (pref.explicit !== undefined) {
    if (!LOCALE_RE.test(pref.explicit)) {
      throw new OpenwopError('validation_error', `Invalid locale \`${pref.explicit}\` (expected BCP-47).`, 400, { locale: pref.explicit });
    }
    return { negotiated: pref.explicit, baseLocale: settings.baseLocale };
  }
  const negotiated = negotiateLocale(pref.acceptLanguage ?? '', [settings.baseLocale, ...settings.supportedLocales], settings.baseLocale);
  return { negotiated, baseLocale: settings.baseLocale };
}

/** The public-read type gate: published + publicRead, else a uniform 404
 *  (also 404 when the `entities` toggle is off / type absent — no existence
 *  leak). Returns the type. */
async function gatePublicType(tenantId: string, projectId: string | undefined, typeName: string) {
  const assignment = await resolveOne('entities', { tenantId });
  if (!assignment || !assignment.enabled) throw notFound();
  const type = await getEntityType(tenantId, projectId, typeName);
  // ADR 0409 Phase 1 — lock 2 of 2: a `neverPublic` type (CRM records) is
  // refused OUTRIGHT here, the SINGLE funnel every anonymous path routes
  // through (both public routes + the crawler prerender resolver), even if
  // `publicRead` were somehow force-set in storage. Defense-in-depth over the
  // `updateEntityType` refusal (lock 1).
  if (!type || type.status !== 'published' || type.publicRead !== true || type.neverPublic) throw notFound();
  // ADR 0847 D1/D2 (review A6) — a public type inside a project is served only while
  // that project exists. The project-delete purge removes the namespace; this refuses it
  // for the window, and for any namespace orphaned before the purge existed.
  if (type.projectId && !(await getProject(tenantId, type.projectId))) throw notFound();
  return type;
}

export interface PublicEntityQuery {
  tenantId: string;
  projectId?: string;
  typeName: string;
  filters?: unknown;
  sort?: { key: string; dir?: 'asc' | 'desc' };
  termId?: string;
  limit?: number;
  cursor?: string;
  offset?: number;
  locale?: { negotiated: string; baseLocale: string };
}

/** Anonymous LIST read — throws a uniform 404 unless the type is publicly
 *  readable; returns LIVE rows only, scalar-projected + locale-resolved. */
export async function readPublicEntities(input: PublicEntityQuery): Promise<{ entities: PublicEntity[]; nextCursor?: string }> {
  const type = await gatePublicType(input.tenantId, input.projectId, input.typeName);
  const page = await queryEntities({
    tenantId: input.tenantId,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    typeName: input.typeName,
    ...(input.filters !== undefined ? { filters: input.filters } : {}),
    ...(input.sort !== undefined ? { sort: input.sort } : {}),
    ...(input.termId !== undefined ? { termId: input.termId } : {}),
    limit: Math.min(input.limit ?? 20, PUBLIC_LIMIT_MAX),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    excludeDrafts: true,
  });
  return {
    entities: page.entities.map((rec) => toPublicEntity(rec, input.locale, type.fields)),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}

/** Anonymous single-entity read — 404 unless publicly readable; null for a
 *  missing OR draft row (a draft is invisible to the anonymous surface). */
export async function readPublicEntity(input: {
  tenantId: string;
  projectId?: string;
  typeName: string;
  entityId: string;
  locale?: { negotiated: string; baseLocale: string };
}): Promise<PublicEntity | null> {
  const type = await gatePublicType(input.tenantId, input.projectId, input.typeName);
  const rec = await getEntity({
    tenantId: input.tenantId,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    typeName: input.typeName,
    entityId: input.entityId,
  });
  if (!rec || rec.status === 'draft') return null;
  return toPublicEntity(rec, input.locale, type.fields);
}

// ─── Content-section resolvers (ADR 0407 D3) ────────────────────────────────

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * ADR 0593 §C9 (review, `CMSA-12` cross-tenant half) — a section may only
 * resolve entities from ITS OWN PAGE'S tenant.
 *
 * `ContentResolveContext.pageTenantId` was threaded in by the prerenderer
 * (`prerenderService.ts`) and never read, while the resolvers took the tenant
 * from `data.tenantId` — a field a `workspace:write` editor controls. So a
 * section could embed another tenant's rows into an approved published page's
 * crawler HTML and JSON-LD. `readPublicEntities` still gates
 * `published + publicRead`, so this is a cross-tenant EMBED of already-public
 * rows rather than a data leak — but "already public over there" is not consent
 * to appear as this org's content, and the page's own approval gate cannot see
 * a row it does not own.
 *
 * The context is advisory-by-absence: when the caller does not supply a page
 * tenant (no page context) there is nothing to compare and the resolver
 * proceeds, which is why the WRITE side refuses a foreign tenant too — the SPA
 * lane reads `data.tenantId` straight from the section and never passes through
 * here at all, so a read-only cure would make the crawler see less than a human.
 */
function sameTenantOrNull(dataTenantId: string, ctx: { pageTenantId?: string }): boolean {
  if (!ctx.pageTenantId) return true;
  return dataTenantId === ctx.pageTenantId;
}

/** ADR 1367 D3 — the few words a list needs that no author wrote. */
const LIST_WORDS = {
  en: { previous: 'Previous', next: 'Next', end: 'Nothing more', yes: 'Yes', no: 'No' },
  es: { previous: 'Anterior', next: 'Siguiente', end: 'No hay más', yes: 'Sí', no: 'No' },
  fr: { previous: 'Précédent', next: 'Suivant', end: 'Rien de plus', yes: 'Oui', no: 'Non' },
  'pt-BR': { previous: 'Anterior', next: 'Próxima', end: 'Nada mais', yes: 'Sim', no: 'Não' },
};
type ListLocale = keyof typeof LIST_WORDS;
const LIST_LOCALES = Object.keys(LIST_WORDS) as ListLocale[];

/** Kinds that read as a short detail. The others hold an id, a token or paragraphs. */
const DETAIL_KINDS = new Set(['string', 'number', 'boolean', 'date', 'enum']);

/** A filter's stored text as the field's own kind, so "3" matches the number 3. */
function filterValueOf(kind: string | undefined, value: string): string | number | boolean {
  if (kind === 'number' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (kind === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
  return value;
}

/** The picture and the details a list or a single record shows beside its words. A field
 *  that is not of a kind that can be shown there is left out. */
function besideWords(fields: ReadonlyMap<string, { key: string; type: string; label: string }>, data: Record<string, unknown>, locale: ListLocale): {
  meta: Array<{ key: string; type: string; label: string }>;
  of: (values: Record<string, string | number | boolean | undefined>) => Pick<ResolvedContentItem, 'imageToken' | 'meta'>;
} {
  const words = LIST_WORDS[locale];
  const meta = (Array.isArray(data.metaFields) ? data.metaFields : []).flatMap((k) => {
    const f = fields.get(str(k));
    return f && DETAIL_KINDS.has(f.type) ? [f] : [];
  });
  const detail = (type: string, v: string | number | boolean | undefined): string => {
    if (v === undefined) return '';
    if (typeof v === 'boolean') return v ? words.yes : words.no;
    if (typeof v === 'number') return new Intl.NumberFormat(locale).format(v);
    return type === 'date' ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${v}T00:00:00Z`)) : v;
  };
  const imageField = fields.get(str(data.imageField))?.type === 'media' ? str(data.imageField) : '';
  return {
    meta,
    of: (values) => ({
      ...(imageField && str(values[imageField]) ? { imageToken: str(values[imageField]) } : {}),
      ...(meta.length > 0 ? { meta: meta.map((f) => ({ label: f.label, value: detail(f.type, values[f.key]) })) } : {}),
    }),
  };
}

/** The resolved items of an `entityList` section. Both renderers draw from this one
 *  answer (the public page's own read calls it too), so crawler HTML == what a human
 *  sees. Throws the public gate's 404 for a type that is not public. */
export const entityListResolver: ContentSectionResolver = async (data, ctx): Promise<ResolvedContentSection | null> => {
  const tenantId = str(data.tenantId);
  const typeName = str(data.typeName);
  const titleField = str(data.titleField);
  if (!tenantId || !typeName || !titleField) return null;
  if (!sameTenantOrNull(tenantId, ctx)) return null; // §C9 CMSA-12
  const fields = new Map((await gatePublicType(tenantId, undefined, typeName)).fields.map((f) => [f.key, f]));
  const bodyField = str(data.bodyField);
  const sortKey = str(data.sortKey);
  const sortDir = data.sortDir === 'asc' || data.sortDir === 'desc' ? data.sortDir : undefined;
  const filters = [{ key: data.filterKey, value: data.filterValue }, ...(Array.isArray(data.filters) ? data.filters as Array<{ key?: unknown; value?: unknown }> : [])]
    .flatMap((f) => (str(f?.key) && str(f?.value) ? [{ key: str(f.key), op: 'eq', value: filterValueOf(fields.get(str(f.key))?.type, str(f.value)) }] : []));
  const loc = await resolveEntityPublicLocale(tenantId, ctx.locale ? { acceptLanguage: ctx.locale } : {}).catch(() => undefined);
  const limit = typeof data.limit === 'number' && Number.isFinite(data.limit) ? data.limit : 6;
  const page = data.paged === true ? Math.min(Math.max(Math.floor(ctx.listPage ?? 1), 1), LIST_PAGE_MAX) : 1;
  const res = await readPublicEntities({
    tenantId,
    typeName,
    ...(filters.length > 0 ? { filters } : {}),
    ...(sortKey ? { sort: { key: sortKey, ...(sortDir ? { dir: sortDir } : {}) } } : {}),
    ...(str(data.termId) ? { termId: str(data.termId) } : {}),
    limit,
    offset: (page - 1) * Math.min(limit, PUBLIC_LIMIT_MAX),
    ...(loc ? { locale: loc } : {}),
  });
  const locale = negotiateLocale(loc?.negotiated ?? ctx.locale ?? '', LIST_LOCALES, 'en') as ListLocale;
  const words = LIST_WORDS[locale];
  const { meta, of: beside } = besideWords(fields, data, locale);
  const items = res.entities
    .map((e) => {
      const title = e.values[titleField];
      const body = bodyField ? e.excerpts?.[bodyField] ?? e.values[bodyField] : undefined;
      const href = str(e.values[str(data.linkField)]);
      return {
        title: title === undefined || title === null ? '' : String(title),
        ...(body !== undefined && body !== null && String(body) ? { body: String(body) } : {}),
        ...(isInternalHref(href) || /^https?:\/\/\S+$/i.test(href) ? { href } : {}),
        ...beside(e.values),
      };
    })
    .filter((i) => i.title.length > 0);
  return {
    items,
    ...(data.layout === 'table' ? { columns: { title: fields.get(titleField)?.label ?? titleField, ...(bodyField ? { body: fields.get(bodyField)?.label ?? bodyField } : {}), meta: meta.map((f) => f.label) } } : {}),
    ...(data.paged === true ? { paging: { page, more: res.nextCursor !== undefined, words: { previous: words.previous, next: words.next, end: words.end } } } : {}),
  };
};

/** The one record of an `entityDetail` section; both renderers draw from it, as for a list. */
export const entityDetailResolver: ContentSectionResolver = async (data, ctx): Promise<ResolvedContentSection | null> => {
  const tenantId = str(data.tenantId);
  const typeName = str(data.typeName);
  const entityId = str(data.entityId);
  const titleField = str(data.titleField);
  if (!tenantId || !typeName || !entityId || !titleField) return null;
  if (!sameTenantOrNull(tenantId, ctx)) return null; // §C9 CMSA-12
  const fields = new Map((await gatePublicType(tenantId, undefined, typeName)).fields.map((f) => [f.key, f]));
  const bodyField = str(data.bodyField);
  const loc = await resolveEntityPublicLocale(tenantId, ctx.locale ? { acceptLanguage: ctx.locale } : {}).catch(() => undefined);
  const rec = await readPublicEntity({ tenantId, typeName, entityId, ...(loc ? { locale: loc } : {}) });
  if (!rec) return null;
  const title = rec.values[titleField];
  const titleStr = title === undefined || title === null ? '' : String(title);
  if (!titleStr) return null;
  const body = bodyField ? rec.values[bodyField] : undefined;
  const locale = negotiateLocale(loc?.negotiated ?? ctx.locale ?? '', LIST_LOCALES, 'en') as ListLocale;
  return {
    items: [{
      title: titleStr,
      ...(body !== undefined && body !== null && String(body) ? { body: String(body) } : {}),
      ...(rec.excerpts?.[bodyField] !== undefined ? { bodyIsText: true as const } : {}),
      ...besideWords(fields, data, locale).of(rec.values),
    }],
  };
};

/** ADR 1367 D3 — the pictures one record makes public now: those of a live record of a
 *  type the anonymous read serves. Any other record shows none. */
export async function publicAssetTokensForRecord(tenantId: string, ref: { projectId?: string; typeName: string; entityId: string }): Promise<string[]> {
  try {
    const media = (await gatePublicType(tenantId, ref.projectId, ref.typeName)).fields.filter((f) => f.type === 'media');
    if (media.length === 0) return [];
    const rec = await readPublicEntity({ tenantId, ...ref });
    return media.map((f) => str(rec?.values[f.key])).filter(Boolean);
  } catch (err) {
    if (err instanceof OpenwopError && err.httpStatus === 404) return [];
    throw err; // a failed read keeps the grants it has
  }
}

/** ADR 1122 — the pictures records make public. A record is named by its kernel key. */
export function registerEntityAssetGrantProvider(): void {
  registerPublicAssetRefProvider({
    surface: RECORD_ASSET_SURFACE,
    tokensFor: async (tenantId, recordKey) => {
      const ref = await recordRefOf(tenantId, recordKey);
      return ref ? publicAssetTokensForRecord(tenantId, ref) : [];
    },
    backfillStep: publicRecordsStep,
  });
}

/** Register the entity content-section resolvers into the core registry (called
 *  at entities-feature init). Idempotent — a multi-`createApp` test process
 *  re-inits the feature; the has-guard keeps that safe. Publishing consumes
 *  these via `resolveContentSection`. */
export function registerEntityContentResolvers(): void {
  if (!hasContentSectionResolver('entityList')) registerContentSectionResolver('entityList', entityListResolver);
  if (!hasContentSectionResolver('entityDetail')) registerContentSectionResolver('entityDetail', entityDetailResolver);
}

/**
 * FRM-10 (ADR-1324 D1) — where a form opens over a page: the stored rules of a
 * form's displays, and the one validator every write goes through.
 *
 * A display has no life without its form, so it lives on the form row: publishing,
 * erasing and deleting the form take it along. Whether a display opens for a given
 * visitor is decided in the browser by `features/site/displayRules.ts`; the server
 * says only which displays belong to a page (`publicDisplays.ts`).
 *
 * An out-of-range value is refused, never clamped: a rule that was quietly changed
 * would act on a live page in a way nobody chose.
 */
import { randomUUID } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { getSystemEntities } from '../../host/contentKernel/entitiesService.js';

export const MAX_DISPLAYS = 5;
export const MAX_DISPLAY_PAGES = 50;
export const MAX_DISPLAY_LABEL = 60;
export const DEFAULT_EVERY_DAYS = 30;
const DISPLAY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const DISPLAY_KINDS = ['popup', 'slide-in', 'bar'] as const;
export type FormDisplayKind = (typeof DISPLAY_KINDS)[number];
export type FormDisplayTrigger =
  | { kind: 'delay'; seconds: number }
  | { kind: 'scroll'; percent: number }
  | { kind: 'leave' }
  | { kind: 'button'; label: string };

export interface FormDisplay {
  displayId: string;
  enabled: boolean;
  as: FormDisplayKind;
  /** This org's pages. A page deleted later is ignored. */
  pages: { all: true } | { pageIds: string[] };
  trigger: FormDisplayTrigger;
  audience: 'everyone' | 'returning';
  /** Once shown, not shown again to the same browser for this many days. */
  everyDays: number;
}

/** What the overlay lane needs of a page. Pages are content-kernel rows (ADR 0408),
 *  so they are read there and `forms` takes no dependency on the CMS feature. */
export interface DisplayPage { pageId: string; slug: string; published: boolean }

export async function readDisplayPages(tenantId: string, orgId: string, pageIds: readonly string[]): Promise<DisplayPage[]> {
  if (pageIds.length === 0) return [];
  const out: DisplayPage[] = [];
  for (const rec of await getSystemEntities(tenantId, 'cms.page', pageIds)) {
    if (rec.values.org_id !== orgId || typeof rec.values.slug !== 'string') continue;
    out.push({ pageId: rec.entityId, slug: rec.values.slug, published: rec.values.workflow_status === 'published' });
  }
  return out;
}

const refuse = (field: string, message: string, reason: string): OpenwopError =>
  new OpenwopError('validation_error', `${field} ${message}`, 400, { field, reason });

function wholeNumber(raw: unknown, field: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw refuse(field, `MUST be a whole number from ${min} to ${max}.`, 'display_number');
  }
  return raw;
}

function sanitizeTrigger(raw: unknown, at: string): FormDisplayTrigger {
  const t = (raw ?? {}) as Record<string, unknown>;
  switch (t.kind) {
    case 'delay': return { kind: 'delay', seconds: wholeNumber(t.seconds, `${at}.seconds`, 5, 120) };
    case 'scroll': return { kind: 'scroll', percent: wholeNumber(t.percent, `${at}.percent`, 10, 90) };
    case 'leave': return { kind: 'leave' };
    case 'button': {
      const label = typeof t.label === 'string' ? t.label.trim() : '';
      if (!label || label.length > MAX_DISPLAY_LABEL) throw refuse(`${at}.label`, `MUST be text of 1 to ${MAX_DISPLAY_LABEL} characters.`, 'display_label');
      return { kind: 'button', label };
    }
    default: throw refuse(`${at}.kind`, 'MUST be delay, scroll, leave or button.', 'display_trigger');
  }
}

/**
 * Validate authored displays. `null`, absent or `[]` means none.
 *
 * Every page id must be a page of this org. An id that is ALREADY stored on this
 * form but no longer resolves is a page someone deleted: it is dropped, so a
 * deleted page never blocks an unrelated edit of the form. A display whose last page
 * is gone is switched off, and an off display may name no page.
 */
export async function sanitizeDisplays(
  input: unknown, scope: { tenantId: string; orgId: string; stored?: readonly FormDisplay[] | undefined },
): Promise<FormDisplay[] | undefined> {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) throw refuse('displays', 'MUST be an array.', 'display_shape');
  if (input.length > MAX_DISPLAYS) throw refuse('displays', `MUST hold at most ${MAX_DISPLAYS} entries.`, 'too_many_displays');

  const seen = new Set<string>();
  const parsed = input.map((raw: unknown, i): FormDisplay => {
    const at = `displays[${i}]`;
    const d = (raw ?? {}) as Record<string, unknown>;
    if (d.displayId !== undefined && (typeof d.displayId !== 'string' || !DISPLAY_ID_RE.test(d.displayId))) {
      throw refuse(`${at}.displayId`, 'MUST be 1 to 64 letters, digits, dashes or underscores.', 'display_id');
    }
    const displayId = typeof d.displayId === 'string' ? d.displayId : `d-${randomUUID()}`;
    if (seen.has(displayId)) throw refuse(`${at}.displayId`, 'is used twice on this form.', 'display_id');
    seen.add(displayId);
    if (typeof d.enabled !== 'boolean') throw refuse(`${at}.enabled`, 'MUST be true or false.', 'display_shape');
    const as = DISPLAY_KINDS.find((k) => k === d.as);
    if (!as) throw refuse(`${at}.as`, `MUST be one of ${DISPLAY_KINDS.join(', ')}.`, 'display_kind');
    if (d.audience !== undefined && d.audience !== 'everyone' && d.audience !== 'returning') {
      throw refuse(`${at}.audience`, 'MUST be everyone or returning.', 'display_audience');
    }
    const p = (d.pages ?? {}) as Record<string, unknown>;
    let pages: FormDisplay['pages'];
    if (p.all === true && p.pageIds === undefined) pages = { all: true };
    else {
      const ids: unknown = p.pageIds;
      if (p.all !== undefined || !Array.isArray(ids) || !ids.every((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200)) {
        throw refuse(`${at}.pages`, 'MUST be either { all: true } or { pageIds: [...] }.', 'display_pages');
      }
      const unique = [...new Set(ids)];
      if (unique.length === 0 && d.enabled) throw refuse(`${at}.pages`, 'MUST name at least one page while the display is on.', 'display_no_page');
      if (unique.length > MAX_DISPLAY_PAGES) throw refuse(`${at}.pages`, `MUST name at most ${MAX_DISPLAY_PAGES} pages.`, 'too_many_pages');
      pages = { pageIds: unique };
    }
    return {
      displayId, enabled: d.enabled, as, pages,
      trigger: sanitizeTrigger(d.trigger, `${at}.trigger`),
      audience: d.audience === 'returning' ? 'returning' : 'everyone',
      everyDays: d.everyDays === undefined ? DEFAULT_EVERY_DAYS : wholeNumber(d.everyDays, `${at}.everyDays`, 1, 365),
    };
  });
  if (parsed.length === 0) return undefined;

  const wanted = [...new Set(parsed.flatMap((d) => ('pageIds' in d.pages ? d.pages.pageIds : [])))];
  const found = new Set((await readDisplayPages(scope.tenantId, scope.orgId, wanted)).map((p) => p.pageId));
  const alreadyStored = new Set((scope.stored ?? []).flatMap((d) => ('pageIds' in d.pages ? d.pages.pageIds : [])));
  return parsed.map((d, i) => {
    if (!('pageIds' in d.pages)) return d;
    const unknown = d.pages.pageIds.find((id) => !found.has(id) && !alreadyStored.has(id));
    if (unknown !== undefined) throw new OpenwopError('validation_error', `displays[${i}].pages names a page that is not in this organization.`, 400, { field: `displays[${i}].pages`, reason: 'display_page_unknown', pageId: unknown });
    const pageIds = d.pages.pageIds.filter((id) => found.has(id));
    return { ...d, enabled: d.enabled && pageIds.length > 0, pages: { pageIds } };
  });
}

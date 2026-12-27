/**
 * Draft-page search description seam (Campaign Studio GEN-02, ADR 0162 addition).
 *
 * A workflow that creates a DRAFT page through `ctx.features.cms.createDraftPage`
 * may also have a generated search description for it. A page's search settings
 * belong to the `publishing` feature, which imports `cms`; `cms` must not import
 * it back. This is the in-process hook between them, like
 * `host/cmsPageLifecycle.ts`: `publishing` registers the one writer at boot, and
 * the cms surface asks through here.
 *
 * Unlike the lifecycle fan-out this returns WHAT HAPPENED, because the caller
 * reports it: a dropped description must be visible, not silent.
 *
 *   - `set`          the description was stored on the page's search settings;
 *   - `kept`         the page already has search settings, or is past draft: a
 *                    person's (or an earlier run's) settings are never replaced;
 *   - `none`         nothing to store (empty after cleaning);
 *   - `unavailable`  no writer is registered (the publishing feature is absent).
 *
 * A writer that throws is the caller's to report; nothing is swallowed here.
 */
export type DraftPageDescriptionResult = 'set' | 'kept' | 'none' | 'unavailable';

export interface DraftPageDescriptionInput {
  tenantId: string;
  orgId: string;
  pageId: string;
  /** Recorded as the settings' last editor (a run id or `workflow`). */
  actor: string;
  description: string;
}

type Writer = (input: DraftPageDescriptionInput) => Promise<Exclude<DraftPageDescriptionResult, 'unavailable'>>;

let writer: Writer | null = null;

/** The publishing feature registers its writer at boot (a repeat boot overwrites). */
export function registerDraftPageDescriptionWriter(fn: Writer): void {
  writer = fn;
}

/** ADR 1369 D1 — a workflow step sets a draft's search title and description. A field that
 *  already has a value is kept unless `replace` says otherwise, and what happened to each
 *  field is returned. */
export interface DraftPageSeoInput {
  tenantId: string;
  orgId: string;
  pageId: string;
  actor: string;
  title?: string;
  description?: string;
  replace: boolean;
}
export type DraftPageSeoField = 'set' | 'kept' | 'none';
export type DraftPageSeoResult = { title: DraftPageSeoField; description: DraftPageSeoField };
type SeoWriter = (input: DraftPageSeoInput) => Promise<DraftPageSeoResult>;

let seoWriter: SeoWriter | null = null;
export function registerDraftPageSeoWriter(fn: SeoWriter): void {
  seoWriter = fn;
}
/** Null when no writer is registered (the publishing feature is absent). */
export async function writeDraftPageSeo(input: DraftPageSeoInput): Promise<DraftPageSeoResult | null> {
  return seoWriter ? seoWriter(input) : null;
}

export async function writeDraftPageDescription(input: DraftPageDescriptionInput): Promise<DraftPageDescriptionResult> {
  if (!writer) return 'unavailable';
  return writer(input);
}

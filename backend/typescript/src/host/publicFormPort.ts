/**
 * The public-form port (ADR 0295 / ADR 0331, correction 2026-12-15): how a page
 * served by the host as plain HTML shows a published form and takes a submission.
 *
 * A workspace's custom domain serves the semantic prerender, not the SPA, so the
 * SPA's form renderer never runs there. `publishing` owns the page, `forms` owns
 * the form; neither imports the other. `forms` registers this port at boot and
 * `publishing` calls it with a form REFERENCE read from the stored page, never
 * from the request, so a visitor cannot choose which form a page submits to.
 */
import type { Request } from 'express';
import type { BoundSite } from './boundSite.js';

/** One form reference on the page being rendered. */
export interface PublicFormPlacement {
  /** The page section holding the form; names the form in the post's query. */
  sectionId: string;
  formId: string;
  /** The page's negotiated locale: the form's own words (errors, button) follow it. */
  locale: string;
  /** The section's own words for the button, when it has some. */
  submitLabel?: string;
  /** The section has no heading of its own, so the form shows its title. */
  showTitle: boolean;
  /** ADR 0948 D13 — where the page is shown (a funnel step: `funnelId`, `stepId`),
   *  set by the server from the address it resolved, never from the post. Stored on
   *  the submission like the SPA's embed context, so the lead attributes to the step. */
  context?: Readonly<Record<string, string>>;
}

/** What a post produced: the HTML that replaces the form, and the page's status. */
/** `redirect` (FRM-03): after a clean submit, send the visitor here with a 303
 *  instead of the thank-you page. Only ever one of the form's own client's live
 *  custom domains (`redirectTarget`). */
export interface PublicFormOutcome {
  status: number; html: string; redirect?: string;
  /** ADR 0948 D13 — the submission a clean post recorded. A funnel step moves on
   *  with it, as the SPA does with the id its submit returns. */
  submissionId?: string;
}

/** Whether visitors can use a form. `unknown`: it could not be looked up (forms are
 *  off for the workspace, or the asker may not read its org). */
export type FormPublishState = 'published' | 'draft' | 'missing' | 'unknown';

export interface PublicFormPort {
  /** ADR-1316 — is this form of this org published? The caller has checked that the
   *  asker may read the org. Throws when the read itself fails. */
  state(tenantId: string, orgId: string, formId: string): Promise<FormPublishState>;
  /** The form as escaped HTML, or an honest "not available" notice. Never throws. */
  render(req: Request, site: BoundSite, at: PublicFormPlacement): Promise<string>;
  /** Take a posted form. `bodyStatus` is set when the body could not be read
   *  (413 too large, 400 malformed). Never throws. */
  submit(req: Request, site: BoundSite, at: PublicFormPlacement, bodyStatus?: number): Promise<PublicFormOutcome>;
}

/** The query parameter naming the posted form's section. */
export const PUBLIC_FORM_SECTION_PARAM = 'owp_form';

/** The anchor of a form on its page: where a post lands the visitor. */
export function publicFormAnchor(sectionId: string): string {
  return `owp-form-${sectionId.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

let port: PublicFormPort | null = null;
export function registerPublicFormPort(p: PublicFormPort): void { port = p; }
/** Null when the forms feature is not in this build. */
export function publicFormPort(): PublicFormPort | null { return port; }

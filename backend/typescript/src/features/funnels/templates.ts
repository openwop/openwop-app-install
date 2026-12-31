/**
 * ADR 1277 (Campaign Studio FUN-05) — the funnel template gallery: seven starting
 * points a person picks without any AI. A template is DATA: an ordered list of step
 * kinds with starter copy in each supported language. Using one creates the step
 * pages as drafts and a draft funnel bound to them (`createFromTemplate`), the way
 * `cloneFunnel` creates a copy; nothing is published and nothing runs.
 *
 * The two AI blueprints (lead magnet, tripwire, ADR 0948) stay what they are: chains
 * that draft from a confirmed brief. A template is what to use when there is no brief,
 * no AI, or a person would rather write the words themselves.
 *
 * Page shape: the same sections the blueprint's `compose-step-page` node writes (a hero,
 * the points as a bulleted rich text, and on an opt-in step the chosen form), so a page
 * from a template and a page from a blueprint edit alike.
 */
import { OpenwopError } from '../../types.js';
import { CMS_FIELD_LIMITS, createPage, deletePage } from '../cms/cmsService.js';
import { getForm } from '../forms/formsService.js';
import { createFunnel, type Funnel, type FunnelStepKind } from './funnelsService.js';
import { TEMPLATE_COPY, TEMPLATE_LOCALES, type TemplateLocale, type StepCopy } from './templateCopy.js';

export const FUNNEL_TEMPLATE_IDS = ['lead-magnet', 'webinar', 'launch', 'consultation', 'tripwire', 'b2b-demo', 'account-campaign'] as const;
export type FunnelTemplateId = (typeof FUNNEL_TEMPLATE_IDS)[number];

/** Each template's steps, in order. The copy for step `i` is `TEMPLATE_COPY[locale][id][i]`. */
export const TEMPLATE_STEPS: Record<FunnelTemplateId, readonly FunnelStepKind[]> = {
  'lead-magnet': ['optin', 'thankyou'],
  webinar: ['webinar', 'thankyou'],
  launch: ['optin', 'sales', 'checkout', 'thankyou'],
  consultation: ['landing', 'application', 'thankyou'],
  tripwire: ['sales', 'checkout', 'upsell', 'downsell', 'thankyou'],
  'b2b-demo': ['landing', 'application', 'thankyou'],
  'account-campaign': ['landing', 'optin', 'thankyou'],
};

/** What a template needs before it can be PUBLISHED, so the gallery can say so up
 *  front. Only the opt-in form is needed to create one: an opt-in page without its
 *  form would capture nothing. The rest are bound in the funnel editor, and the
 *  publish gate refuses the funnel until they are. */
export interface TemplateNeeds { form: boolean; webinar: boolean; applicationForm: boolean; products: boolean }

export function templateNeeds(id: FunnelTemplateId): TemplateNeeds {
  const kinds = TEMPLATE_STEPS[id];
  return {
    form: kinds.includes('optin'),
    webinar: kinds.includes('webinar'),
    applicationForm: kinds.includes('application'),
    products: kinds.some((k) => k === 'checkout' || k === 'upsell' || k === 'downsell'),
  };
}

export interface FunnelTemplateView {
  templateId: FunnelTemplateId;
  steps: Array<{ kind: FunnelStepKind; name: string }>;
  needs: TemplateNeeds;
}

export const isTemplateLocale = (v: unknown): v is TemplateLocale => typeof v === 'string' && (TEMPLATE_LOCALES as readonly string[]).includes(v);

/** The gallery: every template, its steps named in the reader's language. */
export function listFunnelTemplates(locale: TemplateLocale): FunnelTemplateView[] {
  return FUNNEL_TEMPLATE_IDS.map((templateId) => ({
    templateId,
    steps: TEMPLATE_STEPS[templateId].map((kind, i) => ({ kind, name: TEMPLATE_COPY[locale][templateId][i]!.name })),
    needs: templateNeeds(templateId),
  }));
}

const bullets = (xs: readonly string[] | undefined): string => (xs ?? []).map((x) => `- ${x}`).join('\n');

/** One step page's sections, in the `compose-step-page` shape. */
export function stepSections(kind: FunnelStepKind, copy: StepCopy, formId?: string): Array<{ type: string; data: Record<string, unknown> }> {
  return [
    { type: 'hero', data: { heading: copy.headline, ...(copy.subheadline ? { subheading: copy.subheadline } : {}) } },
    ...(copy.points?.length ? [{ type: 'richText', data: { ...(copy.pointsHeading ? { heading: copy.pointsHeading } : {}), text: bullets(copy.points) } }] : []),
    ...(kind === 'optin' && formId ? [{ type: 'form', data: { formId, ...(copy.formHeading ? { heading: copy.formHeading } : {}) } }] : []),
  ];
}

export interface FromTemplateInput {
  tenantId: string; orgId: string; createdBy: string;
  templateId: unknown; name: unknown; locale: unknown;
  /** The org's form an opt-in step captures with; required when the template has one. */
  formId?: unknown;
  /** Optional bindings, checked by `createFunnel` like an editor's (same org). */
  webinarEventId?: unknown; applicationFormId?: unknown;
  campaignId?: unknown;
  /** ADR 1365 D5 — whether the person may design, asked only while the organisation limits it. */
  mayDesign?: () => Promise<boolean>;
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** `<funnel> — <step>`. Nobody typed this title, so a long funnel name is shortened in it and the step stays whole. */
function stepTitle(funnel: string, step: string): string {
  const room = CMS_FIELD_LIMITS.title - ` — ${step}`.length;
  return `${funnel.length > room ? `${funnel.slice(0, room - 1).trimEnd()}…` : funnel} — ${step}`;
}

/**
 * Create the template's step pages (drafts) and a draft funnel bound to them. All or
 * nothing: when the funnel create refuses (a bad binding, a name taken), the pages
 * this call made are deleted again, so a failed attempt leaves no orphan pages.
 */
export async function createFromTemplate(input: FromTemplateInput): Promise<Funnel> {
  const templateId = str(input.templateId, 64) as FunnelTemplateId;
  if (!(FUNNEL_TEMPLATE_IDS as readonly string[]).includes(templateId)) {
    throw new OpenwopError('validation_error', `templateId must be one of ${FUNNEL_TEMPLATE_IDS.join(', ')}.`, 400, { field: 'templateId' });
  }
  const locale: TemplateLocale = isTemplateLocale(input.locale) ? input.locale : 'en';
  const name = str(input.name);
  if (!name) throw new OpenwopError('validation_error', 'name is required.', 400, { field: 'name' });
  const needs = templateNeeds(templateId);
  const formId = str(input.formId, 128);
  if (needs.form && !formId) {
    throw new OpenwopError('validation_error', 'This template has an opt-in step: choose the form that captures the lead.', 400, { field: 'formId', code: 'form_required' });
  }
  if (formId) await assertOrgForm(input.tenantId, input.orgId, formId);
  const webinarEventId = str(input.webinarEventId, 128);
  const applicationFormId = str(input.applicationFormId, 128);

  const kinds = TEMPLATE_STEPS[templateId];
  const copies = TEMPLATE_COPY[locale][templateId];
  const made: string[] = [];
  try {
    const steps: Array<Record<string, unknown>> = [];
    for (const [i, kind] of kinds.entries()) {
      const copy = copies[i]!;
      const page = await createPage({
        tenantId: input.tenantId, orgId: input.orgId, createdBy: input.createdBy,
        title: stepTitle(name, copy.name), sections: stepSections(kind, copy, formId || undefined), baseLocale: locale,
        ...(input.mayDesign ? { mayDesign: input.mayDesign } : {}),
      });
      made.push(page.pageId);
      steps.push({
        kind, pageId: page.pageId, name: copy.name,
        ...(kind === 'webinar' && webinarEventId ? { webinar: { marketingEventId: webinarEventId } } : {}),
        ...(kind === 'application' && applicationFormId ? { application: { formId: applicationFormId } } : {}),
      });
    }
    return await createFunnel({
      tenantId: input.tenantId, orgId: input.orgId, createdBy: input.createdBy,
      name, steps, ...(input.campaignId !== undefined ? { campaignId: input.campaignId } : {}),
    });
  } catch (err) {
    for (const pageId of made) await deletePage(input.tenantId, input.orgId, pageId).catch(() => false);
    throw err;
  }
}

/** The opt-in form must be one of this org's forms (the blueprint node's rule). */
async function assertOrgForm(tenantId: string, orgId: string, formId: string): Promise<void> {
  const form = await getForm(tenantId, orgId, formId);
  if (!form || form.orgId !== orgId) {
    throw new OpenwopError('validation_error', 'That form is not one of this workspace\'s forms.', 400, { field: 'formId', code: 'form_not_found' });
  }
}

/**
 * Which forms a funnel step serves (ADR 1023 D6, extended by ADR-1326 D1). One answer
 * for three callers: attributing a submission to a step (`formsAttributionSink.ts`),
 * reading a visitor's answers when they leave the step (`stepOutcome.ts`), and checking
 * and offering the questions a rule may name (`funnelsService.ts`, the funnel read).
 */
import { OpenwopError } from '../../types.js';
import { deliverableSectionsForPage, getPage, resolveSharedRefs } from '../cms/cmsService.js';
import { getForm, type FormField } from '../forms/formsService.js';
import { getMarketingEvent } from '../webinars/entities/marketingEvent.js';
import { PAGE_BREAK_TYPE } from '../../host/formFieldConditions.js';
import { resolveStepExperiment } from './stepExperimentsEngine.js';
import type { FunnelStep } from './funnelsService.js';

/** Collect every string `formId` anywhere in `value`. */
function collectFormIds(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 8 || !value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    if (k === 'formId' && typeof v === 'string') into.add(v);
    else collectFormIds(v, into, depth + 1);
  }
}

/**
 * The forms a step serves: its bound form (an application step's form, a webinar's
 * registration form) and every form in what DELIVERY serves for any of the step's
 * pages. That is the holdout and every step-experiment variant page (an unconsented
 * submitter has no assigned variant to check), each with its running CMS page
 * experiment's sections and its shared-section refs resolved: a form kept in a shared
 * section has an empty `data` on the page itself (architect round 1, B3).
 */
export async function formIdsOnStep(tenantId: string, orgId: string, funnelId: string, step: FunnelStep): Promise<Set<string>> {
  const out = new Set<string>();
  if (step.application) out.add(step.application.formId);
  if (step.webinar) {
    const ev = await getMarketingEvent(tenantId, orgId, step.webinar.marketingEventId);
    if (ev?.formId) out.add(ev.formId);
  }
  const exp = await resolveStepExperiment(tenantId, orgId, funnelId, step.stepId, step.experiment);
  const pageIds = new Set([step.pageId, ...(exp?.variants ?? []).map((v) => v.pageId).filter((id): id is string => typeof id === 'string')]);
  for (const pageId of pageIds) {
    const page = await getPage(tenantId, orgId, pageId);
    if (!page) continue;
    const delivered = await resolveSharedRefs({ ...page, sections: await deliverableSectionsForPage(page) });
    collectFormIds(delivered.sections, out);
  }
  return out;
}

/** The questions a rule on this step may name, first form first. */
export async function answerFieldsOnStep(tenantId: string, orgId: string, funnelId: string, step: FunnelStep): Promise<Array<Pick<FormField, 'key' | 'label' | 'type' | 'options'>>> {
  const out = new Map<string, Pick<FormField, 'key' | 'label' | 'type' | 'options'>>();
  for (const formId of await formIdsOnStep(tenantId, orgId, funnelId, step)) {
    for (const f of (await getForm(tenantId, orgId, formId))?.fields ?? []) {
      if (f.type === PAGE_BREAK_TYPE || out.has(f.key)) continue;
      out.set(f.key, { key: f.key, label: f.label, type: f.type, ...(f.options ? { options: f.options } : {}) });
    }
  }
  return [...out.values()];
}

/** ADR-1326 D1 — a rule by answer must name a question this step really asks, compared in a
 *  way its kind of answer can meet; one that does not would never match, and every visitor
 *  would silently take the other path. */
export async function assertAnswerRules(tenantId: string, orgId: string, funnelId: string, steps: readonly FunnelStep[]): Promise<void> {
  for (const step of steps) {
    const conditions = (step.routing ?? []).flatMap((r) => (r.when?.answers ?? []).map((a) => ({ key: String(a.left).replace(/^fields\./, ''), type: a.type })));
    if (conditions.length === 0) continue;
    const known = new Map((await answerFieldsOnStep(tenantId, orgId, funnelId, step)).map((f) => [f.key, f.type]));
    // A multiple-choice answer is kept as a list, which never equals a text.
    const list = conditions.find((c) => known.get(c.key) === 'multiselect' && (c.type === 'equals' || c.type === 'notEquals'));
    if (list) {
      throw new OpenwopError('validation_error', `The step "${step.name ?? step.kind}" has a rule on the question "${list.key}", which takes several answers. Use "contains" with one of its options.`,
        400, { field: 'steps', stepId: step.stepId, reason: 'answer_takes_several', key: list.key });
    }
    const missing = conditions.find((c) => !known.has(c.key))?.key;
    if (missing === undefined) continue;
    throw new OpenwopError('validation_error', known.size === 0
      ? `The step "${step.name ?? step.kind}" has a rule by answer, but its page has no form.`
      : `The step "${step.name ?? step.kind}" has a rule on the question "${missing}", which its form does not ask.`,
    400, { field: 'steps', stepId: step.stepId, reason: 'answer_field_missing', key: missing });
  }
}

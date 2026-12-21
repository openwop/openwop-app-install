/**
 * feature.email.nodes — Email read/render nodes over the `ctx.features.email`
 * surface (ADR 0014). role:"read" — pure reads, NOT replay-served (they re-execute
 * on a fork and re-read live templates; ADR 0655 D4 corrected the old docblock's
 * "outputs recorded so replay/fork read the recorded result", which was never true
 * — only `side-effect` nodes are served from the recorded outcome). Pure-JS,
 * Node-20 stdlib only.
 *
 * Inputs are read from `{...ctx.config, ...ctx.inputs}` (inputs win) so an author
 * may bind via either; a missing `orgId`/`templateId` is a TYPED failure raised by
 * the surface (`validation_error`), never a coerced '' that answers for nobody.
 */

function ensureEmail(ctx) {
  const email = ctx.features && ctx.features.email;
  if (!email || typeof email.listTemplates !== 'function') {
    throw Object.assign(
      new Error('host does not expose ctx.features.email — the Email feature must be composed (ADR 0014)'),
      { code: 'host_capability_missing', capability: 'host.sample.email' },
    );
  }
  return email;
}

const argsOf = (ctx) => ({ ...(ctx.config ?? {}), ...(ctx.inputs ?? {}) });
const strOf = (v) => (typeof v === 'string' ? v : undefined);

export async function listTemplates(ctx) {
  const email = ensureEmail(ctx);
  const a = argsOf(ctx);
  const out = await email.listTemplates({ orgId: strOf(a.orgId) });
  return { status: 'success', outputs: { templates: out.templates ?? [] } };
}

export async function getTemplate(ctx) {
  const email = ensureEmail(ctx);
  const a = argsOf(ctx);
  const out = await email.getTemplate({ orgId: strOf(a.orgId), templateId: strOf(a.templateId) });
  if (!out.template) {
    throw Object.assign(new Error('email template not found for this tenant'), { code: 'not_found' });
  }
  return { status: 'success', outputs: { template: out.template } };
}

export async function render(ctx) {
  const email = ensureEmail(ctx);
  const a = argsOf(ctx);
  const out = await email.render({
    orgId: strOf(a.orgId),
    templateId: strOf(a.templateId),
    contact: typeof a.contact === 'object' && a.contact !== null ? a.contact : {},
  });
  if (!out.rendered) {
    throw Object.assign(new Error('email template not found for this tenant'), { code: 'not_found' });
  }
  return { status: 'success', outputs: { rendered: out.rendered } };
}

/** ADR 0905 D5 — submit a campaign for send review. A side effect (it writes the
 *  approval row), so it is classified `side-effect`: a replay fork serves the recorded
 *  outcome instead of re-executing. It cannot approve or send. */
export async function submitForReview(ctx) {
  const email = ensureEmail(ctx);
  if (typeof email.submitForReview !== 'function') {
    throw Object.assign(new Error('host does not expose ctx.features.email.submitForReview (ADR 0905)'), { code: 'host_capability_missing', capability: 'host.sample.email' });
  }
  const a = argsOf(ctx);
  const out = await email.submitForReview({ orgId: strOf(a.orgId), campaignId: strOf(a.campaignId) });
  return { status: 'success', outputs: out };
}

/** ADR 1257 P3 — schedule an approved campaign. A side effect (it writes the schedule
 *  the minute sweep sends from), so it is classified `side-effect`: a replay fork serves
 *  the recorded outcome. Every guard is the host's (`ctx.features.email.schedule` calls
 *  the same service as the Email page); this node only passes the inputs through. */
export async function schedule(ctx) {
  const email = ensureEmail(ctx);
  if (typeof email.schedule !== 'function') {
    throw Object.assign(new Error('host does not expose ctx.features.email.schedule (ADR 1257)'), { code: 'host_capability_missing', capability: 'host.sample.email' });
  }
  const a = argsOf(ctx);
  const out = await email.schedule({
    orgId: strOf(a.orgId),
    campaignId: strOf(a.campaignId),
    ...(a.kind !== undefined ? { kind: a.kind } : {}),
    ...(a.at !== undefined ? { at: a.at } : {}),
    ...(a.localDate !== undefined ? { localDate: a.localDate } : {}),
    ...(a.localTime !== undefined ? { localTime: a.localTime } : {}),
  });
  return { status: 'success', outputs: out };
}

export const nodes = {
  'feature.email.nodes.list-templates': listTemplates,
  'feature.email.nodes.get-template': getTemplate,
  'feature.email.nodes.render': render,
  'feature.email.nodes.submit-for-review': submitForReview,
  'feature.email.nodes.schedule': schedule,
};

export default nodes;

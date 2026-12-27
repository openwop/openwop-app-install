/**
 * ADR-1347 D2 — a step that writes an approved draft leaves out what a person rejected.
 *
 * Wrapped around each writing node where the nodes are registered, so the step itself is
 * unchanged: it receives the draft without the rejected items, and its content key covers
 * only what it writes. What an item is, and which are rejected, is the host's answer
 * (`ctx.features['campaign-brief'].draftVerdicts`), the same one the review panel shows.
 *
 * It fails closed: a verdict that cannot be read publishes nothing. The one exception is
 * a workspace with Campaign Brief turned off. Nobody can review a line there, so the step
 * runs as it did before and says `verdictsChecked: false`.
 */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const failed = (code, message) => ({ status: 'failed', error: { code, message } });

export function withoutRejected(channel, publish) {
  return async function publishWithoutRejected(ctx) {
    const i = ctx.inputs ?? {};
    const draft = isObj(i.draft) ? i.draft : isObj(i.input) && isObj(i.input.draft) ? i.input.draft : null;
    const orgId = str(i.orgId);
    const briefId = str(i.briefId) || str(draft && draft.briefId);
    // No draft, or no client: the step refuses these itself, in its own words.
    if (!draft || (!orgId && !briefId)) return publish(ctx);

    const unchecked = async () => {
      const out = await publish(ctx);
      return out && out.status === 'success' ? { ...out, outputs: { ...out.outputs, verdictsChecked: false } } : out;
    };
    const brief = ctx.features && ctx.features['campaign-brief'];
    if (!brief) return unchecked();
    if (typeof brief.draftVerdicts !== 'function') {
      return failed('host_capability_missing', "ctx.features['campaign-brief'].draftVerdicts is required: nothing is published before the review of each item is read (ADR-1347).");
    }
    let read;
    try {
      read = await brief.draftVerdicts({ channel, draft, ...(orgId ? { orgId } : {}), ...(briefId ? { briefId } : {}) });
    } catch (e) {
      if (e && e.code === 'host_capability_disabled') return unchecked();
      return failed('verdicts_unreadable', `The review of each item could not be read, so nothing was published. ${e instanceof Error ? e.message : ''}`.trim());
    }
    if (!isObj(read) || !isObj(read.draft) || !Array.isArray(read.leftOut) || !Number.isInteger(read.kept)) {
      return failed('verdicts_unreadable', 'The review of each item could not be read, so nothing was published.');
    }
    if (read.leftOut.length === 0) return publish(ctx);
    if (read.kept === 0) return failed('all_items_rejected', 'Every item in this draft was rejected, so nothing was published. Write a new draft.');
    const out = await publish({ ...ctx, inputs: { ...i, draft: read.draft } });
    return out && out.status === 'success' ? { ...out, outputs: { ...out.outputs, leftOut: read.leftOut } } : out;
  };
}

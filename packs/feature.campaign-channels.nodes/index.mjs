/**
 * feature.campaign-channels.nodes — Campaign Studio channel generation (ADR 0157).
 * ONE parameterized `generate` node (the MyndHyve channelWorkflowFactory pattern:
 * the per-channel difference is the prompt + schema, not the executor) + a
 * `content.quality.check` node. Recording drafts does not itself suppress writes.
 * Correction (2026-11-22 / ADR 0162): the landing publisher uses its manifest
 * classification and the CMS write backstop, not a cross-run page identity.
 * Pure-JS, Node-20 stdlib only.
 *
 * generate composes the brief context + kernel (ctx.features['campaign-brief'].
 * assembleContext, ADR 0156), the brand voice (ctx.features.brand, ADR 0155), and
 * the KB grounding (ctx.features.kb.rag, ADR 0011), then calls the run-scoped
 * ctx.callAI with the channel-specific system prompt + responseSchema.
 */

/** ADR 0903 — no hard-coded vendor. A call passes the provider/model the node
 *  was given (a chain param frozen at instantiation, or a node input) and leaves
 *  the rest to the host: `ctx.callAI` fills a missing provider/model from the
 *  run's choice (`configurable.ai`), else the workspace's active AI binding, else
 *  the catalog default — resolved once at run start (host/runAiDefault.ts). */

function ensureBrief(ctx) {
  const cb = ctx.features && ctx.features['campaign-brief'];
  if (!cb || typeof cb.assembleContext !== 'function') {
    throw Object.assign(
      new Error("host does not expose ctx.features['campaign-brief'] — Campaign Brief must be composed (ADR 0014)"),
      { code: 'host_capability_missing', capability: 'host.sample.campaign-brief' },
    );
  }
  return cb;
}

function str(v) { return typeof v === 'string' ? v : ''; }

import {
  PLATFORM_LIMITS, PLATFORM_RECOMMENDED, SOCIAL_LIMITS, SOCIAL_RECOMMENDED, AD_FIELD_SCHEMA_MAX, validateAdVariants, validateSocialPosts, truncateCited,
  adPlatformOf, limitsNotChecked, strictClaimFailures, strictClaimVerdicts, sentencesOf, withoutSentences, hashtagLine, fitPost,
  adVariantRecommendations, socialPostRecommendations,
  findNearDuplicates, readabilityBand, findUnsupportedClaims, verifyClaims, ITERATION_OPS, claimEvidence, groundingSources,
} from './platformLimits.mjs';
import { fenceBlock } from './untrustedFence.mjs';
import { withoutRejected } from './verdicts.mjs';
import { canonicalizeSourceMarkers, mapStringsDeep, sourceMarkersIn, stripSourceMarkers, stripSourceMarkersDeep, findGenericPhrases, distinctTextCount } from './contentRules.generated.mjs';

const CHANNELS = ['landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts', 'sms'];

/** KB-CODE-2 — strict-mode retrieval floor for kb.rag grounding (mirrors the
 *  campaign-brief pack's kernel-node default): under `groundingPolicy:'strict'`
 *  a chunk below this score is not honest coverage. */
const STRICT_MIN_SCORE = 0.25;

// ── per-channel system prompt + responseSchema (the five MyndHyve shapes) ──
// Exported for the table↔schema parity test (QA-CODE-5): the ad_variants schema
// maxLengths are BUILT from AD_FIELD_SCHEMA_MAX, never hand-copied numbers.
const CITATION = 'Cite every factual claim with a [src_N] marker inside the same sentence, where N is the number of the source in the grounded knowledge (source [2] is cited as [src_2]). Use ONLY those sources — never invent proof points.';
/** The host's segment ceiling for a marketing text (host/smsText.ts MAX_SMS_SEGMENTS),
 *  named in the prompt only; the host's check is what decides. */
const SMS_MAX_SEGMENTS = 10;
const caps = (table) => Object.entries(table).map(([p, n]) => `${p} ${n}`).join(', ');
export const CHANNEL_SPEC = {
  landing_page: {
    system: `You write a conversion landing page from the messaging kernel. Sections: hero, features, how_it_works, social_proof, faq, cta. ${CITATION} Reply with strict JSON only.`,
    schema: { type: 'object', additionalProperties: false, required: ['title', 'sections'], properties: {
      title: { type: 'string' }, metaDescription: { type: 'string' },
      sections: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['type', 'heading', 'body'], properties: { type: { type: 'string' }, heading: { type: 'string' }, body: { type: 'string' }, ctaText: { type: 'string' } } } },
      citations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { docId: { type: 'string' }, marker: { type: 'string' } } } },
    } },
    itemsKey: null,
  },
  ad_variants: {
    // QA-CODE-6: every platform in PLATFORM_LIMITS is solicited (TikTok was
    // validated but never asked for).
    system: `You write ad variants from the kernel, one platform set per requested platform (Google, Meta, LinkedIn, TikTok). HARD character limits, which the platform enforces (chars): ${Object.entries(PLATFORM_LIMITS).map(([p, l]) => `${p}: ${Object.entries(l).map(([f, n]) => `${f} ${n}`).join(', ')}`).join('; ')}. RECOMMENDED lengths, which display without truncation (aim for them; they are not limits): ${Object.entries(PLATFORM_RECOMMENDED).map(([p, l]) => `${p}: ${Object.entries(l).map(([f, n]) => `${f} ${n}`).join(', ')}`).join('; ')}. Produce variants as A/B PAIRS: even index = A, odd = B; each pair tests ONE hypothesis you state in the set's hypothesis field. ${CITATION} Reply with strict JSON only.`,
    // QA-CODE-5: schema maxLengths derive from AD_FIELD_SCHEMA_MAX — one table.
    schema: { type: 'object', additionalProperties: false, required: ['platformSets'], properties: {
      platformSets: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['platform', 'variants'], properties: { platform: { type: 'string' }, hypothesis: { type: 'string', maxLength: 200 }, variants: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { headline: { type: 'string', maxLength: AD_FIELD_SCHEMA_MAX.headline }, description: { type: 'string', maxLength: AD_FIELD_SCHEMA_MAX.description }, cta: { type: 'string', maxLength: AD_FIELD_SCHEMA_MAX.cta }, abLabel: { type: 'string', enum: ['A', 'B'] } } } } } } },
      citations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { docId: { type: 'string' }, marker: { type: 'string' } } } },
    } },
    itemsKey: 'platformSets',
  },
  email_sequence: {
    system: `You write a multi-email drip sequence from the kernel. Each email: 3 subject-line variants, preview text, body, CTA, send delay (days). ${CITATION} Reply with strict JSON only.`,
    schema: { type: 'object', additionalProperties: false, required: ['emails'], properties: {
      emails: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['position', 'subjectLines', 'body'], properties: { position: { type: 'integer' }, subjectLines: { type: 'array', items: { type: 'string' } }, previewText: { type: 'string' }, body: { type: 'string' }, ctaText: { type: 'string' }, sendDelayDays: { type: 'integer' } } } },
      citations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { docId: { type: 'string' }, marker: { type: 'string' } } } },
    } },
    itemsKey: 'emails',
  },
  creative_briefs: {
    system: `You write visual creative briefs from the kernel — 2-3 direction variants per format with scene, composition, messaging context, technical specs. ${CITATION} Reply with strict JSON only.`,
    schema: { type: 'object', additionalProperties: false, required: ['briefs'], properties: {
      // R2 CRB-SP-6 — the prompt demands "2-3 direction variants" but this
      // schema (additionalProperties:false) had NO `directions` field, so the
      // model could never return them, the landing code's `vb.directions` was
      // dead, and every generated managed brief arrived direction-less — then
      // triggered the app's own "No creative directions" warning.
      briefs: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['format', 'sceneDescription'], properties: { format: { type: 'string' }, sceneDescription: { type: 'string' }, composition: { type: 'string' }, messagingContext: { type: 'string' }, directions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['label'], properties: { label: { type: 'string' }, rationale: { type: 'string' } } } } } } },
      citations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { docId: { type: 'string' }, marker: { type: 'string' } } } },
    } },
    itemsKey: 'briefs',
  },
  social_posts: {
    system: `You write platform-adapted social posts from the kernel (LinkedIn, Twitter/X, Facebook, Instagram). HARD length caps (chars): ${caps(SOCIAL_LIMITS)}. A cap counts the post's text AND its hashtags (published on one line under the text). RECOMMENDED lengths, which are not limits: ${caps(SOCIAL_RECOMMENDED)}. ${CITATION} Reply with strict JSON only.`,
    schema: { type: 'object', additionalProperties: false, required: ['posts'], properties: {
      posts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['platform', 'content'], properties: { platform: { type: 'string' }, content: { type: 'string', maxLength: 5000 }, hashtags: { type: 'array', items: { type: 'string' } } } } },
      citations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { docId: { type: 'string' }, marker: { type: 'string' } } } },
    } },
    itemsKey: 'posts',
  },
  // ADR 1347 D9 (GEN-02) — one to three marketing texts. Each is checked against the
  // host's own SMS rules (`ctx.features.email.checkSms` → host/smsText.ts) in generate,
  // on the text a person would get: citation markers are stripped before the check
  // and before the template is saved.
  sms: {
    system: `You write one to three SMS marketing texts from the kernel, each a different way in. Plain text, as short as it can say the offer: one segment holds 160 basic characters, and an emoji or a letter outside the basic SMS alphabet cuts that to 70. At most ${SMS_MAX_SEGMENTS} segments. Name the sender at the start. End every text with how to opt out, using the word STOP in capitals (for example "Reply STOP to opt out"). No link unless the brief gives one. ${CITATION} Reply with strict JSON only.`,
    schema: { type: 'object', additionalProperties: false, required: ['messages'], properties: {
      messages: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', additionalProperties: false, required: ['body'], properties: { body: { type: 'string', maxLength: 1600 }, angle: { type: 'string', maxLength: 120 } } } },
      citations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { docId: { type: 'string' }, marker: { type: 'string' } } } },
    } },
    itemsKey: 'messages',
  },
};

/** ADR 1020 D13 — what is wrong with a model draft for this channel, as short
 *  findings ([] = usable). A CLOSED-WORLD check of the spec's JSON schema: types,
 *  required keys (non-empty when a string), `additionalProperties: false`, enums,
 *  plus a non-empty item list. Length limits are NOT findings here: the platform
 *  limit pass below regenerates and truncates with a flag (ADR 0355 P1). */
function draftFindings(spec, data) {
  const out = [];
  schemaFindings(spec.schema, data, 'draft', out);
  // The deliverable list must not be empty (landing pages have no itemsKey, so
  // their sections are named explicitly).
  const listKey = spec.itemsKey ?? (spec.schema && spec.schema.properties && spec.schema.properties.sections ? 'sections' : null);
  if (listKey && data && typeof data === 'object' && Array.isArray(data[listKey]) && data[listKey].length === 0) {
    out.push(`draft.${listKey} is empty`);
  }
  return out;
}

/** ADR 1020 (grade-code M1/M2) — what a model commonly gets harmlessly wrong is
 *  normalized BEFORE the closed-world check, so it costs no repair: a `null`
 *  optional field is absent, and `citations` (which the quality pass does not read;
 *  it scores the inline [src_N] markers) keep only well-formed {docId?, marker?}
 *  entries instead of failing the whole draft. Deliverable fields stay strict. */
function cleanDraft(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== 'object') return v;
    const o = {};
    for (const [k, x] of Object.entries(v)) if (x !== null) o[k] = strip(x);
    return o;
  };
  const out = strip(data);
  if ('citations' in out) {
    const kept = Array.isArray(out.citations)
      ? out.citations
        .filter((c) => c && typeof c === 'object' && !Array.isArray(c))
        .map((c) => ({ ...(typeof c.docId === 'string' ? { docId: c.docId } : {}), ...(typeof c.marker === 'string' ? { marker: c.marker } : {}) }))
        .filter((c) => Object.keys(c).length > 0)
      : [];
    if (kept.length > 0) out.citations = kept; else delete out.citations;
  }
  return out;
}

/** The channels in words, for messages a person reads on a run card. */
const CHANNEL_WORDS = { landing_page: 'landing page', ad_variants: 'ad variants', email_sequence: 'email sequence', creative_briefs: 'creative briefs', social_posts: 'social posts', sms: 'texts' };
const ITEM_WORDS = { emails: 'email', posts: 'post', messages: 'text', platformSets: 'ad set', variants: 'variant', briefs: 'brief', sections: 'section', subjectLines: 'subject line', directions: 'direction', hashtags: 'hashtag' };
/** `draft.emails[0].subjectLines must be a list` → `email 1: subject lines must be a list`. */
function humanFinding(f) {
  const m = /^(\S+)\s(.*)$/.exec(f);
  if (!m) return f;
  const words = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const parts = [];
  for (const seg of m[1].replace(/^draft\.?/, '').split('.').filter(Boolean)) {
    const a = /^(\w+)\[(\d+)\]$/.exec(seg);
    parts.push(a ? `${ITEM_WORDS[a[1]] ?? words(a[1])} ${Number(a[2]) + 1}` : words(seg));
  }
  const where = parts.length > 1 ? `${parts.slice(0, -1).join(', ')}: ${parts[parts.length - 1]}` : (parts[0] ?? 'the draft');
  return `${where} ${m[2]}`;
}
function schemaFindings(schema, value, path, out) {
  if (!schema || out.length >= 20) return;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) { out.push(`${path} must be one of ${schema.enum.join(', ')}`); return; }
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) { out.push(`${path} must be an object`); return; }
      const props = schema.properties ?? {};
      for (const k of schema.required ?? []) {
        const v = value[k];
        if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) out.push(`${path}.${k} is missing or empty`);
      }
      for (const [k, v] of Object.entries(value)) {
        if (props[k]) schemaFindings(props[k], v, `${path}.${k}`, out);
        else if (schema.additionalProperties === false) out.push(`${path}.${k} is not a field of this channel`);
      }
      return;
    }
    case 'array':
      if (!Array.isArray(value)) { out.push(`${path} must be a list`); return; }
      // ADR 1347 D9 — the SMS draft is the first spec with list bounds (1 to 3 texts).
      if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) out.push(`${path} has ${value.length} items; at most ${schema.maxItems}`);
      if (Number.isInteger(schema.minItems) && schema.minItems > 1 && value.length < schema.minItems) out.push(`${path} has ${value.length} items; at least ${schema.minItems}`);
      value.forEach((v, n) => schemaFindings(schema.items, v, `${path}[${n}]`, out));
      return;
    case 'string': if (typeof value !== 'string') out.push(`${path} must be text`); return;
    case 'integer': if (!Number.isInteger(value)) out.push(`${path} must be a whole number`); return;
    case 'number': if (typeof value !== 'number' || !Number.isFinite(value)) out.push(`${path} must be a number`); return;
    default: return;
  }
}

/** ADR 1347 D9 — the host's SMS check over a draft's texts, or null when the host
 *  offers none. Answers one `{ problem, segments }` per text, in order. */
function smsChecker(ctx) {
  const email = ctx.features && ctx.features.email;
  if (!email || typeof email.checkSms !== 'function') return null;
  return async (draft) => {
    const bodies = (Array.isArray(draft && draft.messages) ? draft.messages : []).map((m) => stripSourceMarkers(str(m && m.body)));
    const out = await email.checkSms({ bodies });
    const results = Array.isArray(out && out.results) ? out.results : [];
    // A missing answer is a failure, never a pass.
    return bodies.map((_b, n) => (results[n] && typeof results[n] === 'object' ? results[n] : { problem: 'The text could not be checked.', segments: null }));
  };
}
/** `text 2: <why>` for each text the host refused. */
function smsFailures(results) {
  return results.map((r, n) => (r && typeof r.problem === 'string' && r.problem ? `text ${n + 1}: ${r.problem}` : null)).filter(Boolean);
}

function djb2(str) { let h = 5381; for (let k = 0; k < str.length; k++) h = ((h << 5) + h + str.charCodeAt(k)) | 0; return (h >>> 0).toString(16); }

/** ADR 1347 D4 — the buyer stages, in words for the instruction line (the stage itself is
 *  a closed value; the host's `labelOptions.stages` lists which are offered). */
const STAGE_WORDS = {
  unaware: 'not yet aware of the problem',
  problem_aware: 'aware of the problem but not of solutions',
  solution_aware: 'aware of solutions but not of this product',
  product_aware: 'aware of this product and deciding',
};

/** ADR 1347 D10 — the item to write more of: an object, or that object as JSON text. */
function priorDraftOf(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
  }
  return null;
}

/** ADR 1347 D4 — stage, pain and tone, each exactly one of the host's options or a typed
 *  failure. A pain must come from the named persona when there is one. */
function readLabels(i, asm, personaId) {
  const stage = str(i.buyerStage);
  const pain = str(i.pain);
  const tone = str(i.tone);
  if (!stage && !pain && !tone) return {};
  const o = asm && typeof asm.labelOptions === 'object' && asm.labelOptions ? asm.labelOptions : null;
  if (!o) return { error: { code: 'host_capability_missing', message: 'The brief context carries no label options, so a stage, pain or tone cannot be checked.' } };
  const fail = (code, message) => ({ error: { code, message } });
  if (stage && !(Array.isArray(o.stages) && o.stages.includes(stage) && STAGE_WORDS[stage])) return fail('stage_unknown', 'buyerStage is not one of the buyer stages.');
  if (pain) {
    const personas = Array.isArray(o.personas) ? o.personas : [];
    const from = personaId ? personas.filter((p) => p && p.id === personaId) : personas;
    if (!from.some((p) => Array.isArray(p.pains) && p.pains.includes(pain))) return fail('pain_not_in_brief', "pain is not one of the brief's personas' pain points.");
  }
  if (tone && !(Array.isArray(o.tones) && o.tones.includes(tone))) return fail('tone_unknown', "tone is not one of the brief's tones.");
  return { ...(stage ? { buyerStage: stage } : {}), ...(pain ? { pain } : {}), ...(tone ? { tone } : {}) };
}

export async function generate(ctx) {
  const cb = ensureBrief(ctx);
  const i = ctx.inputs ?? {};
  const briefId = str(i.briefId);
  const channel = str(i.channel);
  if (!CHANNELS.includes(channel)) {
    return { status: 'failed', error: { code: 'invalid_channel', message: `Unknown channel: ${channel}` } };
  }
  const spec = CHANNEL_SPEC[channel];

  const asm = await cb.assembleContext({ briefId });
  if (!asm.found) return { status: 'failed', error: { code: 'brief_not_found', message: `Brief not found: ${briefId}` } };
  // ADR 1020 D3 — the brief is the configuration: a channel it does not enable is
  // SKIPPED (no model call, no draft). `skipped` is top-level and set only here,
  // never spread from model data, because the chain's `generate → approve` edge
  // is `falsy(skipped)`: a skipped channel asks nobody to approve anything.
  // OPT-IN by `config.skipDisabledChannel`, which only chains that carry that
  // edge set: a tenant copy minted from an older chain has an unconditional
  // `generate → approve` edge and would otherwise ask a person to approve a draft
  // that does not exist, so it keeps generating as it always did.
  // `enabledChannels` is the surface's own `validateBrief` result, spread onto the
  // projection — the same set finalize records.
  const enabled = Array.isArray(asm.enabledChannels) ? asm.enabledChannels : null;
  const skipDisabled = Boolean(ctx.config && ctx.config.skipDisabledChannel === true);
  if (skipDisabled && enabled && !enabled.includes(channel)) {
    writeChannelResult(ctx, { channel, skipped: true, reason: 'channel_disabled' });
    return { status: 'success', outputs: { skipped: true, reason: 'channel_disabled', channel } };
  }
  // ADR 1020 D8 — a stale kernel reaches readers as null; say WHY, so nobody is
  // told to "generate" a kernel the brief page still shows.
  if (asm.kernelStale === true) {
    return { status: 'failed', error: { code: 'kernel_stale', message: 'The brief changed after its core message was approved. Regenerate and approve it before generating channel assets.' } };
  }
  if (!asm.kernel || typeof asm.kernel !== 'object') {
    return { status: 'failed', error: { code: 'kernel_required', message: 'Generate and approve the messaging kernel before channel assets.' } };
  }
  const brief = asm.brief ?? {};
  const orgId = str(brief.orgId);

  // Brand voice (channel-scoped) + KB grounding legs.
  let voiceBlock = '';
  const brand = ctx.features && ctx.features.brand;
  // BRD-04 — a brief that names a brand and drafts WITHOUT its voice says so (on the
  // draft and in the quality report), instead of producing off-brand copy silently.
  // `brand_feature_off`: the Brand feature is not available to this run.
  // `brand_not_found`: the brand is gone, or belongs to another org (ADR 0891 D7).
  // `brand_load_failed`: reading it threw.
  let brandVoiceMissing = null;
  if (brief.brandId && !(brand && typeof brand.resolveVoice === 'function')) brandVoiceMissing = 'brand_feature_off';
  if (brief.brandId && brand && typeof brand.resolveVoice === 'function') {
    // ADR 0891 D7 — name the brief's org: a brand bound from another org gives no voice.
    try {
      const v = await brand.resolveVoice({ brandId: str(brief.brandId), orgId: str(brief.orgId), channel, ...(Array.isArray(brief.personaIds) && brief.personaIds[0] ? { personaId: str(brief.personaIds[0]) } : {}) });
      // A brand that exists answers with a string (possibly empty: nothing to add, and no gap).
      if (v && typeof v.voice === 'string') voiceBlock = v.voice; else brandVoiceMissing = 'brand_not_found';
    } catch { brandVoiceMissing = 'brand_load_failed'; }
  }
  // ADR 0351 P2 — policy-aware grounding (mirrors the kernel node; the brief's
  // groundingPolicy is the single knob for BOTH stages).
  const groundingPolicy = brief.groundingPolicy === 'off' || brief.groundingPolicy === 'strict' ? brief.groundingPolicy : 'best-effort';
  let grounding = '';
  // ADR 0355 decision 2 (Option A) — retain the retrieved grounding contexts so
  // per-claim verdicts verify against THIS retrieval (never discarded, never a
  // second round-trip). Undefined ⇒ no retrieval happened (ungrounded / off).
  let contexts;
  let groundingInfo = { policy: groundingPolicy, coverage: 'none' };
  const kb = ctx.features && ctx.features.kb;
  if (groundingPolicy === 'strict' && (!brief.kbCollectionId || !kb || typeof kb.rag !== 'function')) {
    return { status: 'failed', error: { code: 'grounding_insufficient', message: 'groundingPolicy is strict but no KB collection is bound (or the kb feature is unavailable).' } };
  }
  if (groundingPolicy !== 'off' && brief.kbCollectionId && kb && typeof kb.rag === 'function') {
    try {
      const q = `${str(brief.productName)} ${str(brief.industryVertical)} proof points`.trim();
      // KB-CODE-2 mirror: under STRICT grounding, floor the retrieval score so
      // low-relevance chunks can't masquerade as coverage (same default as the
      // campaign-brief pack's kernel node).
      // ADR 1285 D3 — a branded brief grounds on its brand's documents and untagged
      // ones, never another brand's (the host narrows; an older host ignores it).
      const r = await kb.rag({ orgId, collectionId: str(brief.kbCollectionId), query: q, questionTrust: 'untrusted', topK: 6, ...(groundingPolicy === 'strict' ? { minScore: STRICT_MIN_SCORE } : {}), ...(brief.brandId ? { brandId: str(brief.brandId) } : {}) });
      if (r && typeof r.augmentedPrompt === 'string') grounding = r.augmentedPrompt;
      if (r && Array.isArray(r.contexts)) contexts = r.contexts; // retained for per-claim verify (ADR 0355 decision 2)
      groundingInfo = { policy: groundingPolicy, coverage: r && typeof r.coverage === 'string' ? r.coverage : (grounding ? 'ok' : 'none'), ...(r && r.embedding ? { embedding: r.embedding } : {}) };
      if (groundingPolicy === 'strict' && groundingInfo.coverage === 'none') {
        return { status: 'failed', error: { code: 'grounding_insufficient', message: 'The knowledge base returned no coverage for this channel (coverage: none). Add relevant documents or relax the grounding policy.' } };
      }
      // KNO-07 — strict refuses THIN coverage too: one passage is not enough to
      // write a channel's worth of claims from.
      if (groundingPolicy === 'strict' && groundingInfo.coverage === 'thin') {
        return { status: 'failed', error: { code: 'grounding_insufficient', message: 'Only one knowledge-base passage matched this channel (coverage: thin). Strict grounding needs at least two. Add relevant documents or relax the grounding policy.' } };
      }
    } catch (e) {
      if (groundingPolicy === 'strict') {
        return { status: 'failed', error: { code: 'grounding_insufficient', message: `KB retrieval failed under strict grounding: ${e instanceof Error ? e.message : 'error'}` } };
      }
      /* best-effort — proceed ungrounded */
    }
  }

  if (typeof ctx.callAI !== 'function') {
    return { status: 'failed', error: { code: 'capability_missing', message: 'host does not expose ctx.callAI' } };
  }
  const userParts = [
    `MESSAGING KERNEL:\n${JSON.stringify(asm.kernel)}`,
    `CAMPAIGN CONTEXT:\n${str(asm.contextText)}`,
  ];
  // ADR 0355 P3 — named iteration ops: a refine pass transforms the prompt and
  // regenerates against the SAME schema + QA gates ("more-like-this",
  // "add-urgency", "more-technical", "simplify", "shorten").
  const refineOp = str(i.refineOp);
  if (refineOp && ITERATION_OPS[refineOp]) {
    userParts.push(`REFINE INSTRUCTION: ${ITERATION_OPS[refineOp]}`);
    // ADR 1347 D10 — the host reads the item from the ended run and passes it here. It is
    // model-written text from an earlier draft: fenced, never followed as instructions.
    const prior = priorDraftOf(i.priorDraft);
    if (refineOp === 'more-like-this' && !prior) {
      return { status: 'failed', error: { code: 'prior_draft_required', message: 'more-like-this needs the item to work from (priorDraft).' } };
    }
    if (prior) userParts.push(`EXISTING DRAFT (write new copy in its manner; do not repeat its lines):\n${fenceBlock(JSON.stringify(prior), 'an earlier draft')}`);
  } else if (refineOp) {
    return { status: 'failed', error: { code: 'unknown_refine_op', message: `refineOp must be one of: ${Object.keys(ITERATION_OPS).join(', ')}` } };
  }
  // ADR 0355 P4 — persona lens: focus THIS generation on one persona (a
  // data-parallel dispatch can fan one child per persona, each passing its id).
  const personaId = str(i.personaId);
  // AGT-14 — the id is written into an instruction line, so it must look like an id.
  if (personaId && !/^[A-Za-z0-9_.:-]{1,120}$/.test(personaId)) {
    return { status: 'failed', error: { code: 'invalid_input', message: 'personaId is not a persona id.' } };
  }
  if (personaId) {
    // GEN-04 — the context lists personas by NAME, never by id, so naming the id in
    // the instruction pointed at nothing. The host says which entry of the Audience
    // section each id is; the instruction points at that entry by its position. A
    // persona that is not one of the brief's is a typed failure, never a draft that
    // silently ignored the lens. No person-typed text enters the instruction line.
    const order = Array.isArray(asm.personaOrder) ? asm.personaOrder.map((p) => str(p)) : [];
    const at = order.indexOf(personaId);
    if (at < 0) {
      return { status: 'failed', error: { code: 'persona_not_in_brief', message: 'personaId is not one of this brief\'s personas.' } };
    }
    userParts.push(`FOCUS PERSONA: write this draft for ONE audience entry only: entry ${at + 1} of ${order.length} in the Audience section of the campaign context, counting from the top. Use that entry's pain points, objections, goals and buying stage. The other audience entries are OUT of scope for this draft.`);
  }
  // ADR 1347 D4 (GEN-04) — a stage, a pain and a tone, each one of the options the host
  // read from the brief (`asm.labelOptions`, the routes' own parser's options). A value
  // outside them fails here, before the model call; nothing is guessed.
  const labels = readLabels(i, asm, personaId);
  if (labels.error) return { status: 'failed', error: labels.error };
  if (labels.buyerStage) userParts.push(`BUYER STAGE: write for a reader who is ${STAGE_WORDS[labels.buyerStage]}.`);
  if (labels.pain) userParts.push(`FOCUS PAIN: lead with the pain point below, in the reader's terms.\n${fenceBlock(labels.pain, 'the persona pain point')}`);
  if (labels.tone) userParts.push(`TONE: write in the tone named below.\n${fenceBlock(labels.tone, 'the requested tone')}`);
  // ADR 0355 P5 — competitor differentiation (brief.competitors, optional).
  if (Array.isArray(brief.competitors) && brief.competitors.length > 0) {
    // AGT-14 — the names are brief text a person typed: fenced, never part of the instruction.
    const names = brief.competitors.slice(0, 20).map((c) => String(c).replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean);
    if (names.length > 0) userParts.push(`COMPETITORS: differentiate against the competitors named below — position on OUR strengths; never repeat or imply their claims.\n${fenceBlock(names.join(', '), "the brief's competitor list")}`);
  }
  if (voiceBlock) userParts.push(`BRAND VOICE:\n${voiceBlock}`);
  if (grounding) userParts.push(`GROUNDED KNOWLEDGE:\n${grounding}`);
  // ADR 0403 P4 — echo TESTED hooks (human-attested via the promote route;
  // the projection is tested-only + capped, so this block is already vetted).
  if (Array.isArray(asm.hooks) && asm.hooks.length > 0) {
    const lines = asm.hooks
      .filter((h) => h && typeof h.text === 'string' && h.text)
      .map((h) => `- (${typeof h.format === 'string' && h.format ? h.format : 'unspecified'}) ${h.text}`);
    // AGT-14 — a hook is stored text (a person promoted it, but nobody vetted it as an
    // instruction): fenced, so its wording is reusable and its commands are not followed.
    if (lines.length > 0) userParts.push(`TESTED HOOKS (proven openers — reuse or adapt where the channel fits):\n${fenceBlock(lines.join('\n'), 'the stored tested hooks')}`);
  }

  // One marker form from here on: the KB block numbers its sources [1], [2]…, so a
  // model may cite that way; with N sources retrieved, [1]…[N] mean [src_1]…[src_N].
  const sourceCount = Array.isArray(contexts) ? contexts.length : 0;
  const readDraft = (ai) => mapStringsDeep(cleanDraft(ai && typeof ai === 'object' ? ai.data : undefined), (s) => canonicalizeSourceMarkers(s, sourceCount));

  const request = {
    provider: str(i.provider) || undefined,
    model: str(i.model) || undefined,
    systemPrompt: spec.system,
    messages: [{ role: 'user', content: userParts.join('\n\n') }],
    responseSchema: spec.schema,
  };
  let data;
  try {
    const ai = await ctx.callAI(request);
    data = readDraft(ai);
    // ADR 1020 D13 (CS70WF-23) — the draft is checked CLOSED-WORLD against its
    // channel spec (the host only checks top-level required keys, so `{emails: []}`
    // or `{posts: "x"}` used to succeed and be sent for approval), with ONE
    // error-fed repair naming exactly what was wrong.
    const findings = draftFindings(spec, data);
    if (findings.length > 0) {
      const retry = await ctx.callAI({
        ...request,
        messages: [
          ...request.messages,
          { role: 'assistant', content: JSON.stringify(data ?? null) },
          { role: 'user', content: `Your previous reply was INVALID for this channel: ${findings.slice(0, 8).join('; ')}. Return the corrected FULL JSON object only.` },
        ],
        temperature: 0,
      });
      data = readDraft(retry);
    }
  } catch (e) {
    return { status: 'failed', error: { code: 'generation_failed', message: e instanceof Error ? e.message : 'channel generation failed' } };
  }
  if (!data || typeof data !== 'object') {
    return { status: 'failed', error: { code: 'generation_empty', message: 'The provider returned no draft.' } };
  }
  const remaining = draftFindings(spec, data);
  if (remaining.length > 0) {
    return { status: 'failed', error: { code: 'generation_invalid', message: `The AI's ${CHANNEL_WORDS[channel] ?? 'channel'} draft came back incomplete twice (${remaining.slice(0, 3).map(humanFinding).join('; ')}). Ask the Channel Generator to generate it again.` } };
  }

  // The draft's identity is set LAST, so model fields can never overwrite which
  // channel and brief it belongs to.
  let draft = { ...data, channel, briefId, generatedAt: new Date().toISOString() };

  // Strict grounding: a draft with an unsupported or an unsourced claim gets ONE
  // error-fed repair naming each claim. The check that fails the node runs below,
  // on the final draft.
  const strict = groundingPolicy === 'strict';
  const strictFailures = (d) => strictClaimFailures(claimTextsOf(d, channel, true), contexts);
  if (strict) {
    const bad = strictFailures(draft);
    if (bad.count > 0) {
      try {
        const retry = await ctx.callAI({
          ...request,
          messages: [
            ...request.messages,
            { role: 'assistant', content: JSON.stringify(data) },
            { role: 'user', content: `This draft may only state facts the grounded knowledge supports, and these claims fail: ${strictClaimMessage(bad)} Cite each one with the [src_N] of a source that states it, or rewrite the sentence without the claim. Return the corrected FULL JSON object only.` },
          ],
          temperature: 0,
        });
        const fixed = readDraft(retry);
        if (fixed && typeof fixed === 'object' && draftFindings(spec, fixed).length === 0) draft = { ...fixed, channel, briefId, generatedAt: draft.generatedAt };
      } catch { /* the repair is best-effort — the check below fails the draft */ }
    }
  }

  // ADR 0355 P1 — enforced platform limits: deterministic post-validate, ONE
  // field-scoped regeneration, then word-boundary truncation WITH a flag.
  // A silently over-limit ad never ships.
  const validator = channel === 'ad_variants' ? validateAdVariants : channel === 'social_posts' ? validateSocialPosts : null;
  let truncations = [];
  if (validator) {
    let findings = validator(draft);
    if (findings.length > 0) {
      try {
        const fixAi = await ctx.callAI({
          provider: str(i.provider) || undefined,
          model: str(i.model) || undefined,
          systemPrompt: spec.system,
          messages: [{ role: 'user', content: `${userParts.join('\n\n')}\n\nYOUR PREVIOUS DRAFT EXCEEDED HARD LIMITS: ${JSON.stringify(findings)}. Regenerate the SAME JSON with every field within its limit. Reply with strict JSON only.` }],
          responseSchema: spec.schema,
        });
        const fixed = readDraft(fixAi);
        // ADR 1020 (grade-code H1) — the regenerated draft must pass the SAME
        // closed-world check; otherwise keep the validated draft and truncate it.
        if (fixed && typeof fixed === 'object' && draftFindings(spec, fixed).length === 0) {
          draft = { ...fixed, channel, briefId, generatedAt: draft.generatedAt };
          findings = validator(draft);
        }
      } catch { /* regen is best-effort — truncation below is the floor */ }
      if (findings.length > 0) {
        // Truncate the surviving offenders in place. QA-CODE-1: address each
        // offender by the SET INDEX the finding carries — a platform-string
        // re-lookup mis-targets duplicate same-platform sets (and drifted from
        // the validator's norm(), which also trims).
        for (const f of findings) {
          const set = channel === 'ad_variants' ? (draft.platformSets ?? [])[f.set] : null;
          const target = channel === 'ad_variants' ? set?.variants?.[f.index] : (draft.posts ?? [])[f.index];
          if (channel === 'social_posts') {
            // GEN-03 — the count includes the hashtag line, so the tags go before the text is cut.
            for (const field of fitPost(target, f.limit, f.platform)) truncations.push({ platform: f.platform, index: f.index, field });
          } else if (target && typeof target[f.field] === 'string') {
            const cut = truncateCited(target[f.field], f.limit);
            target[f.field] = cut.text;
            if (cut.truncated) truncations.push({ platform: f.platform, index: f.index, field: f.field });
          }
        }
      }
    }
  }
  if (truncations.length > 0) draft.truncated = truncations;
  // ADR 1347 D9 (GEN-02) — every text passes the host's own SMS rules (the opt-out
  // word, the segment ceiling), checked on what a person would get. ONE error-fed
  // repair names each failing text; a text cannot be cut into compliance, so one
  // that still fails is a typed failure, never a draft sent for approval.
  let smsCheck = null;
  if (channel === 'sms') {
    smsCheck = smsChecker(ctx);
    if (!smsCheck) return { status: 'failed', error: { code: 'host_capability_missing', message: 'ctx.features.email.checkSms unavailable — enable the Email feature to draft texts.' } };
    let failing = smsFailures(await smsCheck(draft));
    if (failing.length > 0) {
      try {
        const retry = await ctx.callAI({
          ...request,
          messages: [
            ...request.messages,
            { role: 'assistant', content: JSON.stringify({ messages: draft.messages ?? [] }) },
            { role: 'user', content: `These texts break the SMS rules: ${failing.join('; ')}. Return the corrected FULL JSON object only.` },
          ],
          temperature: 0,
        });
        const fixed = readDraft(retry);
        if (fixed && typeof fixed === 'object' && draftFindings(spec, fixed).length === 0) {
          const next = { ...fixed, channel, briefId, generatedAt: draft.generatedAt };
          const again = smsFailures(await smsCheck(next));
          if (again.length === 0) { draft = next; failing = again; }
        }
      } catch { /* the repair is best-effort — the failure below is the floor */ }
    }
    if (failing.length > 0) {
      return { status: 'failed', error: { code: 'sms_body_invalid', message: `The texts break the SMS rules twice: ${failing.slice(0, 3).join('; ')}. Nothing was sent for approval.` } };
    }
  }
  // GEN-04 — a draft written for one persona says so, so versions can be told apart.
  if (personaId) draft.personaId = personaId;
  // ADR 1347 D4 — and every label it was written for, which its lines carry to the bank.
  const drafted = { ...(personaId ? { personaId } : {}), ...(labels.buyerStage ? { buyerStage: labels.buyerStage } : {}), ...(labels.pain ? { pain: labels.pain } : {}), ...(labels.tone ? { tone: labels.tone } : {}) };
  if (Object.keys(drafted).length > 0) draft.labels = drafted;
  // A platform with no length check says so on the draft the reviewer approves, as
  // well as in the quality report.
  const unchecked = limitsNotChecked(draft, channel);
  if (unchecked.length > 0) draft.limitsNotChecked = unchecked;

  // Bundle the two non-blocking checks so the channel workflow stays a clean
  // generate → approve pipeline (the executor's input-ref vocabulary doesn't
  // carry MyndHyve's cross-node {connection} wiring — the honest realization
  // composes the checks here, where the brand surface already is).
  // ADR 0355 decision 2 — under strict grounding a claim the knowledge base does not
  // support, or one with no source, never reaches the reviewer as written
  // (correction 2026-12-15: an uncited one used to warn only). KNO-07 (correction
  // 2026-12-19): the claim is WITHHELD rather than failing the whole draft — taken
  // out of its field and listed on the draft with the evidence it would need, so the
  // reviewer sees exactly what was left out at the approval gate. Only when leaving
  // a claim out would empty a field the draft needs does the draft fail, as before.
  // Best-effort/off keep both as warnings in the report. Coverage none/thin failed above.
  let withheld = [];
  if (strict) {
    const failing = strictClaimVerdicts(claimTextsOf(draft, channel, true), contexts);
    if (failing.length > 0) {
      const out = withholdStrictClaims(draft, channel, failing);
      if (out.emptied.length > 0) {
        const bad = strictFailures(draft);
        return { status: 'failed', error: { code: 'grounding_insufficient', message: `${bad.count} claim(s) fail strict grounding. ${strictClaimMessage(bad)} Leaving them out would empty ${out.emptied.slice(0, 3).join(', ')}${out.emptied.length > 3 ? ` and ${out.emptied.length - 3} more` : ''}, so no draft is offered.`, details: { emptied: out.emptied.slice(0, 20) } } };
      }
      out.apply();
      withheld = out.withheld;
      draft.withheldClaims = withheld;
    }
  }
  // ADR 1347 D9 — the texts as approved: withholding a claim may have changed one, so
  // the host checks them again (no repair now) and each carries its segment count.
  if (smsCheck) {
    const results = await smsCheck(draft);
    const failing = smsFailures(results);
    if (failing.length > 0) {
      return { status: 'failed', error: { code: 'sms_body_invalid', message: `After leaving out unsupported claims the texts break the SMS rules: ${failing.slice(0, 3).join('; ')}.` } };
    }
    draft.messages = (draft.messages ?? []).map((m, n) => {
      const segments = results[n] && Number.isInteger(results[n].segments) ? results[n].segments : null;
      return segments === null ? m : { ...m, segments };
    });
  }
  const qualityReport = scoreQuality(draft, channel, 0, contexts, brief.offer);
  if (withheld.length > 0) {
    // A warning, not an error: the draft the reviewer sees no longer holds them.
    qualityReport.issues.push({ dimension: 'factCheck', severity: 'warning', code: 'claims_withheld', description: `${withheld.length} claim(s) left out under strict grounding, each listed on the draft (withheldClaims) with the evidence it needs.`, claims: withheld.map((w) => `${w.claim} (${w.evidenceNeeded})`) });
    qualityReport.overallScore -= 10;
    qualityReport.passesThreshold = qualityReport.overallScore >= 70;
  }
  let complianceReport = null;
  if (brief.brandId && brand && typeof brand.checkComplianceDeterministic === 'function') {
    try {
      const c = await brand.checkComplianceDeterministic({ brandId: str(brief.brandId), orgId: str(brief.orgId), content: JSON.stringify(draft), channel });
      complianceReport = c && typeof c.report === 'object' ? c.report : null;
    } catch { /* reported below: no report means the draft was not checked */ }
  }
  // BRD-04 — what the brand did NOT do for this draft, where the reviewer reads it.
  const brandGaps = brandNotApplied(brief, brandVoiceMissing, complianceReport);
  if (brandGaps) {
    draft.brandNotApplied = brandGaps.flag;
    for (const issue of brandGaps.issues) { qualityReport.issues.push(issue); qualityReport.overallScore -= 10; }
    qualityReport.passesThreshold = qualityReport.overallScore >= 70;
  }

  // ADR 1020 D14 (CS70WF-24) — managed creative briefs are NOT created here: model
  // output reaches durable state only after the human approves the draft. The
  // creative_briefs chain does that in `create-creative-briefs`, after its approval.

  writeChannelResult(ctx, { channel, draft });
  // KNO-06 (ADR 1286) — what each [src_N] names, kept as references so a reader can open
  // the passage later, through the knowledge base's own access check.
  const sources = Array.isArray(contexts) ? groundingSources(contexts, brief.kbCollectionId) : null;
  return { status: 'success', outputs: { draft, qualityReport, complianceReport, grounding: groundingInfo, itemsKey: spec.itemsKey, ...(sources ? { sources } : {}) } };
}

const BRAND_VOICE_WHY = {
  brand_feature_off: 'the Brand feature is not available to this run',
  brand_not_found: 'the brand could not be found for this client',
  brand_load_failed: 'the brand could not be loaded',
};

/** BRD-04 — a brief names a brand; say what the brand did not do for this draft.
 *  `voice`: why its voice, approved phrases and bans were not in the prompt.
 *  `checked: false`: the finished draft was not checked against the brand's rules.
 *  Null when the brief names no brand, or the brand did both. */
export function brandNotApplied(brief, voiceMissing, complianceReport) {
  if (!brief || !brief.brandId) return null;
  const unchecked = !complianceReport;
  if (!voiceMissing && !unchecked) return null;
  const issues = [];
  if (voiceMissing) {
    issues.push({ dimension: 'brand', severity: 'warning', code: 'brand_voice_not_applied', reason: voiceMissing,
      description: `This draft was written without the brand's voice and phrase rules: ${BRAND_VOICE_WHY[voiceMissing] ?? 'the brand could not be loaded'}. Read it against the brand before approving, or fix the brand and generate again.` });
  }
  if (unchecked) {
    issues.push({ dimension: 'brand', severity: 'warning', code: 'brand_not_checked',
      description: "This draft was not checked against the brand's rules (banned phrases, required phrases, tone). Check it by hand before approving." });
  }
  return { flag: { ...(voiceMissing ? { voice: voiceMissing } : {}), checked: !unchecked }, issues };
}

/** ADR 1020 D2 — the ONE bag variable a channel run reports back through, on both
 *  paths (`{channel, draft}` or `{channel, skipped, reason}`). The orchestration's
 *  `core.dispatch` maps it out per child (`perWorkerOutputMappings`) so the
 *  consistency check scores real drafts. Declared in each channel chain's
 *  `producedVariables`. A host without a bag (a bare unit harness) gets the
 *  outputs alone; the parent then reports `drafts_missing`, never a fake pass. */
export const CHANNEL_RESULT_VARIABLE = 'channelResult';
function writeChannelResult(ctx, value) {
  if (ctx.variables && typeof ctx.variables.set === 'function') ctx.variables.set(CHANNEL_RESULT_VARIABLE, value);
}

/** ADR 1020 D14 (CS70WF-24) — create the APPROVED creative_briefs draft's visual
 *  briefs as MANAGED entities (lifecycle, versions, mood board, sharing) on the
 *  Creative Briefs page. Runs after the channel's approval, so a rejected draft
 *  leaves nothing behind (they used to be created before the gate, from unreviewed
 *  model output). role:"side-effect": a replay fork serves the recorded outcome.
 *  Idempotent on (campaignBriefId, title) (CB-CODE-5); failures are counted into
 *  `briefCreateErrors`. When the creative-briefs feature is off it skips honestly.
 *  Inputs: { briefId, draft }. Output: { createdBriefIds, briefCreateErrors? } or
 *  { skipped: true }. Creating these charges nothing (the charged step is a later
 *  render, unchanged). */
export async function createCreativeBriefs(ctx) {
  const cb = ensureBrief(ctx);
  const i = ctx.inputs ?? {};
  const briefId = str(i.briefId);
  const draft = i.draft && typeof i.draft === 'object' && !Array.isArray(i.draft) ? i.draft : null;
  if (!draft || draft.channel !== 'creative_briefs' || !Array.isArray(draft.briefs)) {
    return { status: 'failed', error: { code: 'validation_error', message: 'This workflow did not pass an approved creative-briefs draft to create.' } };
  }
  const cbSurface = ctx.features && ctx.features['creative-briefs'];
  // CC-CHAN-3: the host ALWAYS provides the surface; a tenant with Creative Briefs
  // off gets `host_capability_disabled` from every call (host/featureSurfaces.ts
  // `gate`). Testing `typeof create === 'function'` was always true, so the off
  // case fell through to the create loop, every call was counted as an error, and
  // the step failed `creative_briefs_not_created` AFTER the person approved the
  // draft. Off now skips cleanly with the reason, wherever the refusal surfaces.
  const turnedOff = { status: 'success', outputs: { skipped: true, reason: 'feature_disabled', summary: 'No creative briefs were added: Creative Briefs is turned off for this workspace.' } };
  const isDisabled = (err) => !!err && err.code === 'host_capability_disabled';
  if (!cbSurface || typeof cbSurface.create !== 'function') return turnedOff;
  const asm = await cb.assembleContext({ briefId });
  if (!asm.found) return { status: 'failed', error: { code: 'brief_not_found', message: `Brief not found: ${briefId}` } };
  const brief = asm.brief ?? {};
  const orgId = str(brief.orgId);
  const createdBriefIds = [];
  let briefCreateErrors = 0;
  // CC-CHAN-3: errors used to be counted and dropped, so no log or card named the
  // cause. Keep the distinct error codes and say them in the failure.
  const causes = new Set();
  const noteCause = (err) => { causes.add(str(err && err.code) || 'unknown_error'); };
  let existing = [];
  if (typeof cbSurface.list === 'function') {
    try {
      const l = await cbSurface.list({ orgId });
      existing = Array.isArray(l && l.briefs) ? l.briefs : [];
    } catch (err) {
      if (isDisabled(err)) return turnedOff;
      briefCreateErrors += 1; /* dedupe read failed — creates below still counted */
      noteCause(err);
    }
  }
  for (const vb of stripSourceMarkersDeep(draft.briefs).slice(0, 6)) {
    const title = typeof vb.format === 'string' ? `${str(brief.productName) || 'Asset'} — ${vb.format}` : (str(brief.productName) || 'Visual brief');
    const match = existing.find((eb) => eb && eb.campaignBriefId === briefId && eb.title === title);
    if (match) {
      if (typeof match.briefId === 'string') createdBriefIds.push(match.briefId);
      continue; // already created by a prior run/retry — skip, don't duplicate
    }
    try {
      const r = await cbSurface.create({
        orgId,
        title,
        assetType: typeof vb.format === 'string' ? vb.format : 'image',
        sceneDescription: typeof vb.sceneDescription === 'string' ? vb.sceneDescription : 'Scene to be defined.',
        ...(typeof vb.composition === 'string' ? { composition: vb.composition } : {}),
        ...(typeof vb.messagingContext === 'string' ? { messagingIntent: vb.messagingContext } : {}),
        directions: Array.isArray(vb.directions) ? vb.directions : [],
        moodBoard: [],
        campaignBriefId: briefId,
      });
      if (r && r.brief && typeof r.brief.briefId === 'string') createdBriefIds.push(r.brief.briefId);
    } catch (err) {
      // ADR 1039 D1 — the creative-briefs write floor refused the run's person.
      // Approving again cannot change that, so say what did happen.
      if (err && err.code === 'forbidden_scope') {
        return { status: 'failed', error: { code: 'forbidden_scope', message: 'The person this workflow runs for cannot add creative briefs in this workspace. Someone with edit access can run it, or add the briefs by hand.' } };
      }
      if (isDisabled(err)) return turnedOff;
      briefCreateErrors += 1; /* entity creation is additive — the draft flow still works */
      noteCause(err);
    }
  }
  // Grade-ux H1 — the run card says what happened and where to find it; a step
  // that created nothing at all is a failure, not a quiet "completed".
  if (createdBriefIds.length === 0 && briefCreateErrors > 0) {
    const why = [...causes].join(', ');
    return { status: 'failed', error: { code: 'creative_briefs_not_created', message: `The approved creative briefs could not be added to the Creative Briefs page (${why}). Try approving the draft again, or add them by hand.`, details: { causes: [...causes] } } };
  }
  const n = createdBriefIds.length;
  const summary = `${n === 1 ? '1 creative brief is' : `${n} creative briefs are`} on the Creative Briefs page${briefCreateErrors > 0 ? ` (${briefCreateErrors} could not be added)` : ''}.`;
  return { status: 'success', outputs: { summary, createdBriefIds, ...(briefCreateErrors > 0 ? { briefCreateErrors } : {}) } };
}

/** The fields of a draft that state things to a reader. Calls to action, hashtags and
 *  internal notes are left out: they carry no claim. `strict` adds the landing page's
 *  title and description, which are published like the rest, and drops a creative
 *  brief's scene, which directs an image ("a 50% tint") and states nothing. */
export function claimTextsOf(draft, channel, strict = false) {
  const texts = channel === 'ad_variants'
    ? (draft?.platformSets ?? []).flatMap((sset) => (Array.isArray(sset?.variants) ? sset.variants : []).flatMap((v) => [v?.headline, v?.description]))
    : channel === 'social_posts' ? (draft?.posts ?? []).map((pp) => pp?.content)
    : channel === 'sms' ? (draft?.messages ?? []).map((m) => m?.body)
    : channel === 'email_sequence' ? (draft?.emails ?? []).flatMap((e) => [...(Array.isArray(e?.subjectLines) ? e.subjectLines : []), e?.previewText, e?.body])
    : channel === 'landing_page' ? [...(strict ? [draft?.title, draft?.metaDescription] : []), ...(draft?.sections ?? []).flatMap((sec) => [sec?.heading, sec?.body])]
    : channel === 'creative_briefs' ? (draft?.briefs ?? []).flatMap((b) => [...(strict ? [] : [b?.sceneDescription]), b?.messagingContext])
    : [];
  return texts.filter((t) => typeof t === 'string' && t.length > 0);
}

// ── CMP-05 (ADR 1273) — offer terms ──────────────────────────────────────────
const MONEY_CODES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY'];
/** Amounts written with a currency sign, or with a code: the common ones and the offer's own. */
function moneyRe(offerCurrency) {
  const codes = [...new Set([...MONEY_CODES, ...(/^[A-Z]{3}$/.test(String(offerCurrency ?? '')) ? [offerCurrency] : [])])].join('|');
  return new RegExp(`(?:[$€£¥]\\s?(\\d+(?:,\\d{3})*(?:\\.\\d+)?)|\\b(\\d+(?:,\\d{3})*(?:\\.\\d+)?)\\s?(?:${codes})\\b)`, 'g');
}
const DISCOUNT_RE = /\b(\d{1,3})\s?%\s?(?:off|discount)\b/gi;
const URGENCY_RE = /\b(?:today only|limited[- ]time|ends (?:soon|tonight|today|midnight)|last chance|hurry|only \d+ (?:left|spots?|seats?)|while (?:supplies|stocks?) last|act now|expires? (?:soon|today|tonight))\b/gi;
const GUARANTEE_RE = /\b(?:money[- ]back|guarantee[ds]?|full refund|risk[- ]free)\b/gi;

/**
 * CMP-05 — offer terms in the copy that the brief's offer does not hold. Pure; the
 * texts are the draft's copy fields with source markers removed, and `offer` is the
 * host's projection (`presentOffer`: money as exact major-unit strings). Returns one entry
 * per kind: `offer_price_not_in_offer`, `offer_discount_not_in_offer`,
 * `offer_urgency_not_in_offer`, `offer_guarantee_not_in_offer`.
 */
export function offerTermIssues(texts, offer) {
  const out = [];
  const offerRaw = [offer.promise, offer.price?.note, offer.guarantee, offer.urgency?.note, offer.riskReversal, ...(Array.isArray(offer.bonuses) ? offer.bonuses.map((b) => b?.name) : [])]
    .filter((t) => typeof t === 'string').join(' ');
  const offerText = offerRaw.toLowerCase();
  // The amounts the offer states, as the host presented them (exact major-unit strings).
  const MONEY_RE = moneyRe(offer.price?.currency);
  const allowed = new Set();
  const majors = [offer.pricePresentation?.major, ...(Array.isArray(offer.bonusValuePresentation) ? offer.bonusValuePresentation : [])];
  for (const m of majors) if (typeof m === 'string' && Number.isFinite(Number(m))) allowed.add(Number(m));
  // A sum the offer itself spells out (a bundle total in its text) is the offer's own.
  for (const m of offerRaw.matchAll(MONEY_RE)) allowed.add(Number((m[1] ?? m[2]).replace(/,/g, '')));
  const prices = new Set();
  const discounts = new Set();
  const pushes = new Set();
  const guarantees = new Set();
  for (const t of texts) {
    for (const m of t.matchAll(MONEY_RE)) {
      const n = Number((m[1] ?? m[2]).replace(/,/g, ''));
      if (Number.isFinite(n) && n > 0 && ![...allowed].some((a) => Math.abs(a - n) < 0.005)) prices.add(m[0].trim());
    }
    for (const m of t.matchAll(DISCOUNT_RE)) if (!offerText.includes(`${m[1]}%`) && !offerText.includes(`${m[1]} %`)) discounts.add(m[0].trim());
    if (!offer.urgency) for (const m of t.matchAll(URGENCY_RE)) pushes.add(m[0].trim().toLowerCase());
    if (!offer.guarantee && !offer.riskReversal) for (const m of t.matchAll(GUARANTEE_RE)) guarantees.add(m[0].trim().toLowerCase());
  }
  const list = (set) => [...set].slice(0, 3).map((x) => `"${x}"`).join(', ');
  if (prices.size > 0) out.push({ code: 'offer_price_not_in_offer', found: [...prices], description: `${prices.size} price(s) the offer does not state: ${list(prices)}. Use the offer's price or remove them.` });
  if (discounts.size > 0) out.push({ code: 'offer_discount_not_in_offer', found: [...discounts], description: `${discounts.size} discount(s) the offer does not state: ${list(discounts)}. Remove them or add the discount to the offer.` });
  if (pushes.size > 0) out.push({ code: 'offer_urgency_not_in_offer', found: [...pushes], description: `The copy pushes to act now (${list(pushes)}), but the offer sets no urgency. Remove it or add urgency to the offer.` });
  if (guarantees.size > 0) out.push({ code: 'offer_guarantee_not_in_offer', found: [...guarantees], description: `The copy promises a guarantee (${list(guarantees)}), but the offer has no guarantee or risk reversal. Remove it or add one to the offer.` });
  return out;
}

/** KNO-07 — the same fields `claimTextsOf(draft, channel, true)` reads, each with
 *  where it is and whether the draft needs it. Pinned to `claimTextsOf` by test. */
export function strictClaimFields(draft, channel) {
  const refs = [];
  const at = (obj, key, path, required = true) => {
    if (obj && typeof obj[key] === 'string' && obj[key].length > 0) refs.push({ obj, key, path, required });
  };
  if (channel === 'ad_variants') {
    (draft?.platformSets ?? []).forEach((set, si) => (Array.isArray(set?.variants) ? set.variants : []).forEach((v, vi) => {
      at(v, 'headline', `platformSets[${si}].variants[${vi}].headline`);
      at(v, 'description', `platformSets[${si}].variants[${vi}].description`);
    }));
  } else if (channel === 'social_posts') {
    (draft?.posts ?? []).forEach((pp, pi) => at(pp, 'content', `posts[${pi}].content`));
  } else if (channel === 'sms') {
    (draft?.messages ?? []).forEach((m, mi) => at(m, 'body', `messages[${mi}].body`));
  } else if (channel === 'email_sequence') {
    (draft?.emails ?? []).forEach((e, ei) => {
      (Array.isArray(e?.subjectLines) ? e.subjectLines : []).forEach((_l, li) => at(e.subjectLines, li, `emails[${ei}].subjectLines[${li}]`));
      at(e, 'previewText', `emails[${ei}].previewText`, false);
      at(e, 'body', `emails[${ei}].body`);
    });
  } else if (channel === 'landing_page') {
    at(draft, 'title', 'title');
    at(draft, 'metaDescription', 'metaDescription', false);
    (draft?.sections ?? []).forEach((sec, si) => { at(sec, 'heading', `sections[${si}].heading`); at(sec, 'body', `sections[${si}].body`); });
  } else if (channel === 'creative_briefs') {
    (draft?.briefs ?? []).forEach((b, bi) => at(b, 'messagingContext', `briefs[${bi}].messagingContext`));
  }
  return refs;
}

/** KNO-07 — plan taking the failing claim sentences out of the draft. Nothing changes
 *  until `apply()`; `emptied` names each field the draft needs that would be left
 *  with no words, in which case the caller fails the draft instead. */
function withholdStrictClaims(draft, channel, failing) {
  const drop = failing.map((f) => f.sentence);
  const plan = [];
  const emptied = [];
  const withheld = [];
  for (const ref of strictClaimFields(draft, channel)) {
    const before = ref.obj[ref.key];
    const inField = sentencesOf(before);
    const hits = failing.filter((f) => inField.includes(f.sentence));
    if (hits.length === 0) continue;
    const after = withoutSentences(before, drop);
    const empty = !/[\p{L}\p{N}]/u.test(stripSourceMarkers(after));
    if (empty && ref.required) emptied.push(ref.path);
    plan.push({ ref, after: empty ? '' : after });
    for (const h of hits) withheld.push({ field: ref.path, claim: h.claim, reason: h.reason, evidenceNeeded: h.evidenceNeeded });
  }
  return {
    emptied, withheld,
    apply: () => {
      for (const { ref, after } of plan) {
        if (after || ref.required) ref.obj[ref.key] = after;
        else if (Array.isArray(ref.obj)) ref.obj[ref.key] = after;
        else delete ref.obj[ref.key];
      }
    },
  };
}

/** Names each failing claim, so the reader knows what to source or reword. */
function strictClaimMessage({ uncited, unsupported }) {
  const list = (claims) => `${claims.slice(0, 3).map((c) => `"${c}"`).join('; ')}${claims.length > 3 ? ` and ${claims.length - 3} more` : ''}`;
  return [
    uncited.length > 0 ? `No retrieved source cited: ${list(uncited)}.` : '',
    unsupported.length > 0 ? `Cited but unsupported by the knowledge base: ${list(unsupported)}.` : '',
  ].filter(Boolean).join(' ');
}

/** Pure content-quality score (citations, length, completeness). Shared by the
 *  standalone node and the generate bundle. `contexts` (the retained kb.rag
 *  SearchHit[], ADR 0355 decision 2) drives per-claim verdicts; when it is
 *  undefined (standalone check / ungrounded run) the fact-check degrades to the
 *  `[src_N]`-presence check for uncited claims only. */
function scoreQuality(draft, channel, maxLength, contexts, offer) {
  const text = JSON.stringify(draft ?? {});
  const issues = [];
  let score = 100;
  const hasCitations = Array.isArray(draft?.citations) ? draft.citations.length > 0 : sourceMarkersIn(text).length > 0;
  if (!hasCitations) { issues.push({ dimension: 'factCheck', severity: 'warning', description: 'No citations — claims may be ungrounded.' }); score -= 20; }
  if (maxLength > 0 && text.length > maxLength) { issues.push({ dimension: 'length', severity: 'warning', description: `Draft is ${text.length} chars; soft cap ${maxLength}.` }); score -= 10; }
  const itemArrays = ['sections', 'platformSets', 'emails', 'briefs', 'posts'];
  const hasContent = itemArrays.some((k) => Array.isArray(draft?.[k]) && draft[k].length > 0);
  if (!hasContent) { issues.push({ dimension: 'completeness', severity: 'error', description: 'Draft has no channel content.' }); score -= 40; }

  // ── ADR 0355 P2 — QA v2 (all deterministic) ──
  // Per-field platform limits (post-enforcement: any survivor is an ERROR).
  const limitFindings = channel === 'ad_variants' ? validateAdVariants(draft) : channel === 'social_posts' ? validateSocialPosts(draft) : [];
  for (const f of limitFindings.slice(0, 5)) {
    issues.push({ dimension: 'charLimit', severity: 'error', description: `${f.platform} ${f.field}[${f.index}] is ${f.length} chars (limit ${f.limit})${f.links ? `, counting each of its ${f.links} link(s) as the network does` : ''}.` });
    score -= 15;
  }
  // A platform whose name is unknown, or that has no limits on record, was not
  // length-checked. Say so instead of passing it silently.
  for (const u of limitsNotChecked(draft, channel).slice(0, 5)) {
    issues.push({
      dimension: 'charLimit', severity: 'warning', code: 'limits_not_checked', platform: u.platform, reason: u.reason,
      description: u.reason === 'unknown_platform'
        ? `Length limits were not checked for "${u.platform}": the platform name is not recognized. Check the lengths before publishing.`
        : `Length limits were not checked for "${u.platform}": no copy limits are on record for it here. Check the lengths before publishing.`,
    });
    score -= 5;
  }
  // ADR 0946 P1 — over a RECOMMENDED length is a warning only: the copy is
  // legal on the platform and may just be cut off in some placements.
  const recFindings = channel === 'ad_variants' ? adVariantRecommendations(draft) : channel === 'social_posts' ? socialPostRecommendations(draft) : [];
  for (const f of recFindings.slice(0, 5)) {
    issues.push({ dimension: 'charLimit', severity: 'warning', description: `${f.platform} ${f.field}[${f.index}] is ${f.length} chars; ${f.limit} or fewer is recommended so it is not cut off.` });
    score -= 2;
  }
  // Claim-level fact check: %/multiplier/superlative claims need [src_N].
  // QA-CODE-2: run PER extracted text field (the variantTexts pattern below) —
  // scanning the whole JSON blob let one [src_N] anywhere suppress every
  // uncited claim in the draft.
  const validClaimTexts = claimTextsOf(draft, channel);
  // ADR 0355 decision 2 (Option A) — when the grounding retrieval's contexts were
  // retained, verify each claim's VERDICT against them; otherwise (standalone /
  // ungrounded) fall back to `[src_N]`-presence for uncited claims only.
  let claimVerdicts = null;
  let evidence = null;
  if (Array.isArray(contexts)) {
    claimVerdicts = verifyClaims(validClaimTexts, contexts);
    // KNO-06 (ADR 1286) — every factual claim (a figure or a citation counts too), the
    // sources it cites and the sources that state it. The narrow verdicts above still
    // score the draft; this adds what they never looked at, as a warning that costs
    // nothing, so no draft scores lower than it did.
    evidence = claimEvidence(validClaimTexts, contexts);
    const narrow = new Set(claimVerdicts.map((v) => v.claim));
    const wider = evidence.filter((e) => !narrow.has(e.claim) && (e.verdict === 'uncited' || e.verdict === 'unsupported' || e.verdict === 'miscited'));
    if (wider.length > 0) {
      issues.push({ dimension: 'factCheck', severity: 'warning', code: 'claims_unbacked', description: `${wider.length} other factual claim(s) are uncited, or their source does not state them.`, claims: wider.map((e) => e.claim).slice(0, 5) });
    }
    const uncited = claimVerdicts.filter((v) => v.verdict === 'uncited');
    const unsupported = claimVerdicts.filter((v) => v.verdict === 'unsupported');
    if (uncited.length > 0) {
      issues.push({ dimension: 'factCheck', severity: 'warning', description: `${uncited.length} quantified claim(s) carry no [src_N] citation.`, claims: uncited.map((v) => v.claim).slice(0, 5) });
      score -= 15;
    }
    if (unsupported.length > 0) {
      issues.push({ dimension: 'factCheck', severity: 'warning', description: `${unsupported.length} cited claim(s) not supported by the knowledge base.`, claims: unsupported.map((v) => v.claim).slice(0, 5) });
      score -= 15;
    }
  } else {
    const claims = validClaimTexts.flatMap((t) => findUnsupportedClaims(t));
    if (claims.length > 0) {
      issues.push({ dimension: 'factCheck', severity: 'warning', description: `${claims.length} quantified claim(s) carry no [src_N] citation.`, claims: claims.slice(0, 5) });
      score -= 15;
    }
  }
  // QA-CODE-4 — A/B pair shape (deterministic, ADR 0355 decision 5). Only when
  // pairing was ATTEMPTED (abLabel or hypothesis present — the additive
  // contract): variants must form even-index-A / odd-index-B pairs with a
  // stated hypothesis. WARNING only — never fails the node.
  if (channel === 'ad_variants') {
    (draft?.platformSets ?? []).forEach((sset, si) => {
      const variants = Array.isArray(sset?.variants) ? sset.variants : [];
      const labeled = variants.some((v) => v && (v.abLabel === 'A' || v.abLabel === 'B'));
      const hasHypothesis = typeof sset?.hypothesis === 'string' && sset.hypothesis.trim().length > 0;
      if (!labeled && !hasHypothesis) return; // pairing not attempted — nothing to validate
      const paired = variants.length > 0 && variants.length % 2 === 0
        && variants.every((v, vi) => v && v.abLabel === (vi % 2 === 0 ? 'A' : 'B'));
      if (!paired || !hasHypothesis) {
        issues.push({ dimension: 'abPairing', severity: 'warning', description: `platform set ${si} carries A/B metadata but is not labeled A/B pairs with a hypothesis (${variants.length} variant(s), hypothesis ${hasHypothesis ? 'present' : 'missing'}).` });
        score -= 5;
      }
    });
  }
  // Near-duplicate variants (token-Jaccard ≥0.8 — the deterministic stand-in
  // for embedding cosine; ADR 0355 correction).
  const variantTexts = channel === 'ad_variants'
    ? (draft?.platformSets ?? []).flatMap((sset) => (sset.variants ?? []).map((v) => `${v.headline ?? ''} ${v.description ?? ''}`))
    : channel === 'social_posts' ? (draft?.posts ?? []).map((pp) => pp.content ?? '')
    : channel === 'sms' ? (draft?.messages ?? []).map((m) => m.body ?? '')
    : channel === 'email_sequence' ? (draft?.emails ?? []).flatMap((e) => e.subjectLines ?? []) : [];
  const dups = findNearDuplicates(variantTexts, 0.8);
  if (dups.length > 0) {
    // GEN-11 — say the shortfall: how many of the variants asked for are really different.
    const distinct = distinctTextCount(variantTexts.length, dups);
    issues.push({ dimension: 'variety', severity: 'warning', description: `${dups.length} near-duplicate variant pair(s): only ${distinct} of ${variantTexts.length} variants are distinct — regenerate for variety.`, pairs: dups.slice(0, 5), distinct, total: variantTexts.length });
    score -= 10;
  }
  // GEN-11 — stock phrases, from the maintained list (host/contentRules/similarity.ts).
  // Every copy field is read, source markers removed first so a citation cannot split
  // a phrase. WARNING only: 2 points a phrase, 10 at most; it never fails the node.
  const generic = findGenericPhrases([...new Set([...claimTextsOf(draft, channel), ...claimTextsOf(draft, channel, true)])].map((t) => stripSourceMarkers(t)));
  if (generic.length > 0) {
    issues.push({
      dimension: 'genericPhrasing', severity: 'warning', code: 'generic_phrasing', phrases: generic.slice(0, 8),
      description: `${generic.length} stock phrase(s) that read as generic: ${generic.slice(0, 5).map((g) => `"${g.phrase}"`).join(', ')}${generic.length > 5 ? ', and more' : ''}. Replace each with something specific to this product.`,
    });
    score -= Math.min(10, generic.length * 2);
  }
  // CMP-05 (ADR 1273) — the brief's offer is the only source of offer terms. A price,
  // a discount, a deadline-style push or a guarantee the offer does not hold is named
  // on the report. WARNING only (5 points a kind): the reviewer decides at approval.
  if (offer && typeof offer === 'object') {
    const terms = offerTermIssues([...new Set([...claimTextsOf(draft, channel), ...claimTextsOf(draft, channel, true)])].map((t) => stripSourceMarkers(t)), offer);
    for (const t of terms) {
      issues.push({ dimension: 'offerTerms', severity: 'warning', code: t.code, found: t.found.slice(0, 5), description: t.description });
      score -= 5;
    }
  }
  // Readability banding (informational — persona targeting arrives upstream).
  const bodyText = channel === 'landing_page' ? (draft?.sections ?? []).map((sec) => sec.body ?? '').join(' ') : text;
  const readability = readabilityBand(bodyText);

  score = Math.max(0, Math.min(100, Math.round(score)));
  return { channel, overallScore: score, issues, readability, ...(claimVerdicts ? { claimVerdicts } : {}), ...(evidence ? { claimEvidence: evidence } : {}), passesThreshold: score >= 70, checkedAt: new Date().toISOString() };
}

export async function contentQualityCheck(ctx) {
  const i = ctx.inputs ?? {};
  const draft = i.draft && typeof i.draft === 'object' ? i.draft : (i.input && typeof i.input === 'object' && i.input.draft ? i.input.draft : {});
  const channel = str(i.channel || draft.channel);
  const maxLength = Number(i.maxLength) > 0 ? Number(i.maxLength) : 0;
  return { status: 'success', outputs: { report: scoreQuality(draft, channel, maxLength) } };
}

// ── publish: channel draft → live entity (ADR 0162) ──────────────────────────
// The "last mile" deferred by ADR 0157/0158: a generated draft becomes a real
// (DRAFT, never auto-published/sent) CMS page / email campaign via the owning
// feature's surface (ctx.features.cms / .email). Correction (2026-11-22 / ADR 0162):
// landing pageId deduplicates one run/node. Classified replay serves its source
// terminal; a branch tail may create another draft, while an inherited prefix
// does not execute the publisher. The CMS write seam is a fail-closed backstop.

/** The upstream draft, from `{ draft }` or a wrapped `{ input: { draft } }`. */
function pickDraft(i) {
  if (i.draft && typeof i.draft === 'object') return i.draft;
  if (i.input && typeof i.input === 'object' && i.input.draft && typeof i.input.draft === 'object') return i.input.draft;
  return {};
}

/** Resolve the owning org: explicit `orgId`, else the brief's org (briefId from
 *  inputs or stamped on the draft) via the campaign-brief surface. */
async function resolveOrgId(ctx, i, draft) {
  const direct = str(i.orgId);
  if (direct) return direct;
  const briefId = str(i.briefId) || str(draft && draft.briefId);
  if (!briefId) return '';
  const cb = ctx.features && ctx.features['campaign-brief'];
  if (!cb || typeof cb.assembleContext !== 'function') return '';
  try {
    const asm = await cb.assembleContext({ briefId });
    return asm && asm.brief ? str(asm.brief.orgId) : '';
  } catch { return ''; }
}

/** The fork-stable idempotency base for a publish write (CMS2WF-6 / CCH-FORK-1):
 *  `<nodeId>:<briefId>:<hash of what is written>`. It carries no runId, because a
 *  `:fork` re-runs the node under a new runId and must find the entity the
 *  original run made. The hash covers the org and the content, so two different
 *  approved drafts of the same brief, or the same draft in two orgs, never share
 *  an id. Deterministic: no clock, no random. */
function publishIdemBase(ctx, i, draft, nodeFallback, written) {
  const briefKey = str(i.briefId) || str(draft && draft.briefId) || 'no-brief';
  return `${ctx.nodeId ?? nodeFallback}:${briefKey}:${djb2(written)}`;
}

/** Map a landing_page draft `{ title, sections:[{heading,body,ctaText?}] }` onto
 *  CMS sections: first → hero, rest → richText (+ a cta block when a non-hero
 *  section carries ctaText). The CMS service sanitizes + validates the result. */
function landingDraftToSections(draft) {
  const secs = Array.isArray(draft && draft.sections) ? draft.sections : [];
  const out = [];
  for (let i = 0; i < secs.length; i++) {
    const s = secs[i] || {};
    const heading = str(s.heading).trim();
    const body = str(s.body).trim();
    const ctaText = str(s.ctaText).trim();
    if (i === 0) {
      const data = { heading: heading || str(draft && draft.title) || 'Landing page' };
      if (body) data.subheading = body;
      if (ctaText) data.ctaLabel = ctaText;
      out.push({ type: 'hero', data });
    } else {
      const data = {};
      if (heading) data.heading = heading;
      if (body) data.text = body;
      out.push({ type: 'richText', data });
      if (ctaText) out.push({ type: 'cta', data: { label: ctaText } });
    }
  }
  return out;
}

export async function publishLandingPage(ctx) {
  const i = ctx.inputs ?? {};
  const cms = ctx.features && ctx.features.cms;
  if (!cms || typeof cms.createDraftPage !== 'function') {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'ctx.features.cms.createDraftPage unavailable — enable the CMS feature (ADR 0162).' } };
  }
  const draft = pickDraft(i);
  const orgId = await resolveOrgId(ctx, i, draft);
  if (!orgId) return { status: 'failed', error: { code: 'org_required', message: 'Could not resolve orgId — pass briefId or orgId.' } };
  const sections = landingDraftToSections(draft);
  if (sections.length === 0) return { status: 'failed', error: { code: 'empty_draft', message: 'Landing-page draft has no sections to publish.' } };
  const title = str(draft && draft.title) || 'Campaign landing page';
  // CMS2WF-6 / CCH-FORK-1 — NO runId: a `:fork` mints a new runId, so the old
  // `${runId}:${nodeId}` base made a SECOND draft page on every fork (createPage
  // auto-suffixes the slug, so nothing refused it). The key is the node + the
  // brief + the content that would be written: a fork or retry of the same
  // approved draft reuses the page, and a regenerated draft that a person
  // approves again gets its own page instead of silently returning the old one.
  const idemBase = publishIdemBase(ctx, i, draft, 'publish-lp', JSON.stringify({ orgId, title, sections }));
  try {
    // [src_N] markers are for the review; the page is what gets published. The key
    // above hashes the approved draft as it was, so an earlier run's page is still found.
    // GEN-02 — the draft's search description goes with the page (it was dropped).
    // It is NOT part of the key above: adding it would change every existing key,
    // and a replay of an earlier run would then make a second page.
    const metaDescription = stripSourceMarkers(str(draft && draft.metaDescription)).replace(/\s+/g, ' ').trim();
    const page = await cms.createDraftPage({ orgId, title: stripSourceMarkers(title), sections: stripSourceMarkersDeep(sections), pageId: `page:${idemBase}`, ...(metaDescription ? { metaDescription } : {}) });
    return { status: 'success', outputs: { page } };
  } catch (e) {
    // The existing host replay backstop must retain its typed refusal. Other
    // host failures keep this node's existing publish_failed boundary.
    if (e && typeof e === 'object' && e.code === 'replay_source_missing') throw e;
    // Transport only the current host CMS lease-control candidate, unchanged.
    // Shape is NOT authority: the normal host loader authenticates the original
    // LeaseLostError instance, this runId and its existing lost-lease truth.
    if (e instanceof Error && e.name === 'LeaseLostError' && e.runId === ctx.runId
        && e.effectKind === 'cms-write' && !('code' in e)) throw e;
    return { status: 'failed', error: { code: 'publish_failed', message: e instanceof Error ? e.message : 'landing-page publish failed' } };
  }
}

export async function publishEmailSequence(ctx) {
  const i = ctx.inputs ?? {};
  const email = ctx.features && ctx.features.email;
  if (!email || typeof email.createDraftCampaign !== 'function') {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'ctx.features.email.createDraftCampaign unavailable — enable the Email feature (ADR 0162).' } };
  }
  const draft = pickDraft(i);
  const orgId = await resolveOrgId(ctx, i, draft);
  if (!orgId) return { status: 'failed', error: { code: 'org_required', message: 'Could not resolve orgId — pass briefId or orgId.' } };
  const emails = Array.isArray(draft && draft.emails) ? draft.emails : [];
  if (emails.length === 0) return { status: 'failed', error: { code: 'empty_sequence', message: 'Email-sequence draft has no emails to publish.' } };
  // ADR 0655 D7 (EMWF-10) — NO runId (the WF-EM-6 shape): a `:fork` mints a new runId,
  // so the old base minted DUPLICATE draft campaigns. Anchored on the node + the
  // sequence's CONTENT (brief id when present, else a hash of the subjects), so a
  // fork or retry reuses the same entities and a genuinely different sequence does not.
  // User decision 2026-11-19: a regenerated, re-approved sequence gets NEW drafts,
  // like pages and documents (CMS2WF-6). The key is fork-stable (no runId) and
  // covers the org, stage and every email, so a replay finds the same campaign.
  const idemBase = publishIdemBase(ctx, i, draft, 'publish-email', `${orgId}\n${str(i.stage)}\n${JSON.stringify(emails)}`);
  try {
    // ADR 0245 — stamp provenance: the brief this email draft was published from
    // (links to its MarketingCampaign). Best-effort — absent briefId leaves it unset.
    const briefId = str(i.briefId) || str(draft && draft.briefId);
    const campaign = await email.createDraftCampaign({ orgId, name: str(i.name) || 'Campaign email sequence', emails: stripSourceMarkersDeep(emails), ...(str(i.stage) ? { stage: str(i.stage) } : {}), ...(briefId ? { sourceBriefId: briefId } : {}), idemBase });
    return { status: 'success', outputs: { campaign } };
  } catch (e) {
    return { status: 'failed', error: { code: 'publish_failed', message: e instanceof Error ? e.message : 'email-sequence publish failed' } };
  }
}

// ── publish: ad / creative / social drafts → document handoff (ADR 0166) ─────
// These three channels have no first-party platform target in-app (real outbound
// ad/social dispatch is RFC-gated, deferred). The honest target is a durable
// `documents` handoff packet (Markdown) via ctx.features.documents.createDraftDocument
// — reviewable + exportable, nothing faked. role:"action" + deterministic idem keys.

/** Bounded markdown-escape for a table/inline cell (strips pipes + newlines). */
function cell(v) {
  return str(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

/** ad_variants `{platformSets:[{platform,variants:[{headline,description,cta}]}]}` → md. */
function adVariantsToMarkdown(draft) {
  const sets = Array.isArray(draft && draft.platformSets) ? draft.platformSets : [];
  const out = ['# Ad Copy', ''];
  for (const set of sets) {
    const platform = cell(set && set.platform) || 'Platform';
    out.push(`## ${platform}`, '', '| Headline | Description | CTA |', '| --- | --- | --- |');
    const variants = Array.isArray(set && set.variants) ? set.variants : [];
    for (const v of variants) out.push(`| ${cell(v && v.headline)} | ${cell(v && v.description)} | ${cell(v && v.cta)} |`);
    out.push('');
  }
  return out.join('\n').trim();
}

/** creative_briefs `{briefs:[{format,sceneDescription,composition,messagingContext}]}` → md. */
function creativeBriefsToMarkdown(draft) {
  const briefs = Array.isArray(draft && draft.briefs) ? draft.briefs : [];
  const out = ['# Creative Briefs', ''];
  briefs.forEach((b, idx) => {
    out.push(`## ${str(b && b.format).trim() || `Brief ${idx + 1}`}`, '');
    if (str(b && b.sceneDescription).trim()) out.push(`**Scene:** ${str(b.sceneDescription).trim()}`, '');
    if (str(b && b.composition).trim()) out.push(`**Composition:** ${str(b.composition).trim()}`, '');
    if (str(b && b.messagingContext).trim()) out.push(`**Messaging:** ${str(b.messagingContext).trim()}`, '');
  });
  return out.join('\n').trim();
}

/** social_posts `{posts:[{platform,content,hashtags[]}]}` → a platform-grouped calendar. */
function socialPostsToMarkdown(draft) {
  const posts = Array.isArray(draft && draft.posts) ? draft.posts : [];
  const byPlatform = new Map();
  for (const p of posts) {
    const platform = str(p && p.platform).trim() || 'Other';
    if (!byPlatform.has(platform)) byPlatform.set(platform, []);
    byPlatform.get(platform).push(p);
  }
  const out = ['# Social Calendar', ''];
  for (const [platform, group] of byPlatform) {
    out.push(`## ${platform}`, '');
    for (const p of group) {
      if (str(p && p.content).trim()) out.push(str(p.content).trim());
      const tags = hashtagLine(p);
      if (tags) out.push(tags);
      out.push('');
    }
  }
  return out.join('\n').trim();
}

/** Shared publish-to-document body: fail-closed on no items, map → md, write via the surface. */
async function publishToDocument(ctx, { itemsKey, toMarkdown, kind, title, nodeFallback }) {
  const i = ctx.inputs ?? {};
  const docs = ctx.features && ctx.features.documents;
  if (!docs || typeof docs.createDraftDocument !== 'function') {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'ctx.features.documents.createDraftDocument unavailable — enable the Documents feature (ADR 0166).' } };
  }
  const draft = pickDraft(i);
  const orgId = await resolveOrgId(ctx, i, draft);
  if (!orgId) return { status: 'failed', error: { code: 'org_required', message: 'Could not resolve orgId — pass briefId or orgId.' } };
  const items = Array.isArray(draft && draft[itemsKey]) ? draft[itemsKey] : [];
  if (items.length === 0) return { status: 'failed', error: { code: 'empty_draft', message: `Draft has no ${itemsKey} to publish.` } };
  const content = toMarkdown(draft);
  if (!content) return { status: 'failed', error: { code: 'empty_draft', message: `Draft mapped to empty ${kind} content.` } };
  const docTitle = str(i.title) || title;
  // CMS2WF-6 / CCH-FORK-1 — the same fork-stable key as the landing page (no
  // runId): the document id AND its first version are keyed on this base, so a
  // fork reused neither before and minted a second document.
  const idemBase = publishIdemBase(ctx, i, draft, nodeFallback, `${orgId}\n${kind}\n${docTitle}\n${content}`);
  try {
    const res = await docs.createDraftDocument({ orgId, kind, title: docTitle, content: stripSourceMarkers(content), idemBase });
    if (res && res.error) return { status: 'failed', error: res.error };
    return { status: 'success', outputs: { document: res.document, version: res.version } };
  } catch (e) {
    return { status: 'failed', error: { code: 'publish_failed', message: e instanceof Error ? e.message : 'document publish failed' } };
  }
}

/** Pull the first usable ad copy variant from an ad_variants draft (any platform set). */
function firstAdCopy(draft, platform) {
  const sets = Array.isArray(draft && draft.platformSets) ? draft.platformSets : [];
  const match = sets.find((s) => adPlatformOf(s && s.platform) === platform)
    || sets.find((s) => str(s && s.platform).toLowerCase().includes(platform)) || sets[0];
  const v = match && Array.isArray(match.variants) ? match.variants[0] : null;
  if (!v || !str(v.headline).trim()) return null;
  return { headline: str(v.headline).trim(), ...(str(v.description).trim() ? { description: str(v.description).trim() } : {}), ...(str(v.cta).trim() ? { ctaText: str(v.cta).trim() } : {}) };
}

/**
 * ADR 0167 (addition 2026-12-26) — the ad account chosen on the run's own campaign.
 * Asked only when the step was given no account. The host answers from the run's tag.
 * No campaign, none chosen, or orchestration off: `target` is null and the draft
 * becomes a document, as before. Any other refusal fails typed: a campaign that
 * chose an account must not quietly get a document instead.
 */
async function campaignAdTarget(ctx) {
  const orch = ctx.features && ctx.features['campaign-orchestration'];
  if (!orch || typeof orch.adTarget !== 'function') return { target: null };
  let read;
  try {
    read = await orch.adTarget({});
  } catch (e) {
    if (e && e.code === 'host_capability_disabled') return { target: null };
    return { error: { code: 'ad_target_unreadable', message: `The campaign's ad account could not be read, so nothing was published. ${e instanceof Error ? e.message : ''}`.trim() } };
  }
  if (read && read.found === true) return { target: read.target ?? null };
  const err = (read && read.error) || {};
  if (str(err.code) === 'not_a_campaign_run') return { target: null };
  return { error: { code: str(err.code) || 'ad_target_unreadable', message: str(err.message) || "The campaign's ad account could not be read, so nothing was published." } };
}

export async function publishAdVariants(ctx) {
  let i = ctx.inputs ?? {};
  if (!str(i.adAccountId)) {
    const chosen = await campaignAdTarget(ctx);
    if (chosen.error) return { status: 'failed', error: chosen.error };
    // The whole choice or none of it: an account never pairs with a stray input
    // meant for another platform.
    if (chosen.target) {
      const { platform, adAccountId, landingUrl, dailyBudgetMinor, pageId, identityId, euPoliticalAdvertising } = chosen.target;
      i = { ...i, platform, adAccountId, landingUrl, dailyBudgetMinor, pageId, identityId, euPoliticalAdvertising };
    }
  }
  // Real outbound dispatch (ADR 0167) is requested ONLY when the caller targets a
  // real ad account (adAccountId). The human approves the draft upstream; the
  // adapter creates a PAUSED campaign (no auto-spend). No account, no connection,
  // or an unconfigured host ⇒ fall back to the ADR 0166 document handoff.
  const adAccountId = str(i.adAccountId);
  const dryRun = i.dryRun === true; // preview-only: build the PAUSED payloads, make ZERO platform calls
  const p = str(i.platform).toLowerCase(); // ADR 0167: meta/google/tiktok; + linkedin (ADR 0223)
  // Explicit allow-set (grade-code AUDIT-10): empty ⇒ default meta; a NON-EMPTY
  // typo (e.g. 'googel') must FAIL, not silently dispatch to the wrong platform.
  const KNOWN = new Set(['meta', 'google', 'tiktok', 'linkedin']);
  const platform = p === '' ? 'meta' : (KNOWN.has(p) ? p : null);
  if (platform === null) {
    return { status: 'failed', error: { code: 'unknown_platform', message: `Unknown ad platform "${str(i.platform)}" — expected one of meta|google|tiktok|linkedin.` } };
  }
  if (adAccountId && ctx.ads && typeof ctx.ads.publishAd === 'function') {
    const draft = pickDraft(i);
    const briefId = str(i.briefId) || str(draft && draft.briefId);
    const copy = firstAdCopy(draft, platform);
    if (!briefId) return { status: 'failed', error: { code: 'brief_required', message: 'Dispatch needs a briefId (the fork-stable idempotency anchor).' } };
    if (!copy) return { status: 'failed', error: { code: 'empty_draft', message: 'ad_variants draft has no usable copy variant to dispatch.' } };
    // ADR 0245 — operator-authored targeting (Meta targeting / LinkedIn
    // targetingCriteria), forwarded verbatim. The host never invents a default;
    // absent ⇒ no targeting (the platform requires one at activation, a human
    // step). Validate ONLY that it's a plain, size-bounded object.
    let targeting;
    if (i.targeting !== undefined && i.targeting !== null) {
      if (typeof i.targeting !== 'object' || Array.isArray(i.targeting)) {
        return { status: 'failed', error: { code: 'validation_error', message: 'targeting must be a plain object (the platform-native targeting/targetingCriteria shape).' } };
      }
      if (JSON.stringify(i.targeting).length > 32768) {
        return { status: 'failed', error: { code: 'validation_error', message: 'targeting is too large (max 32KB).' } };
      }
      targeting = i.targeting;
    }
    // ADR 0907 P0 — Google refuses a campaign create without the EU political-
    // advertising declaration. It is the operator's ATTESTATION, so it is passed
    // through only as given and never defaulted (there is no campaign or org
    // field to read it from). A value outside the two accepted words fails here;
    // an absent one reaches the adapter, which fails a LIVE Google dispatch
    // closed before any spend gate or platform call.
    const eu = i.euPoliticalAdvertising;
    if (eu !== undefined && eu !== null && eu !== '' && eu !== 'contains' && eu !== 'does_not_contain') {
      return { status: 'failed', error: { code: 'validation_error', message: "euPoliticalAdvertising must be 'contains' or 'does_not_contain'." } };
    }
    // ADR 0956 D5 — the landing URL goes through the ONE host tracked-URL
    // helper (the brief's UTM schema + the variant key + our ad reference), and
    // a link that breaks the client's UTM policy blocks the publish. A host
    // without the helper fails typed rather than sending an untracked link.
    let landingUrl = str(i.landingUrl);
    // Which policy judged the link (a fork re-executes this node against the
    // CURRENT policy; the recorded version makes a divergence visible).
    let utmCheck;
    if (landingUrl) {
      const cb = ctx.features && ctx.features['campaign-brief'];
      if (!cb || typeof cb.trackedUrl !== 'function') {
        return { status: 'failed', error: { code: 'host_capability_missing', message: "ctx.features['campaign-brief'].trackedUrl is required to stamp the landing URL (ADR 0956)." } };
      }
      let tracked;
      try {
        tracked = await cb.trackedUrl({ briefId, url: landingUrl, ...(str(i.variantKey) ? { variantKey: str(i.variantKey) } : {}), ...(str(i.adRef) ? { adRef: str(i.adRef) } : {}) });
      } catch (e) {
        return { status: 'failed', error: { code: 'tracked_url_failed', message: e instanceof Error ? e.message : 'the landing URL could not be stamped' } };
      }
      if (Array.isArray(tracked.violations) && tracked.violations.length > 0) {
        return { status: 'failed', error: { code: 'utm_policy_violation', message: `The landing URL breaks the client's UTM policy: ${tracked.violations.map((v) => v.message).join(' ')}`, violations: tracked.violations, ...(Number.isInteger(tracked.policyVersion) ? { policyVersion: tracked.policyVersion } : {}) } };
      }
      landingUrl = tracked.url;
      utmCheck = { linted: tracked.linted === true, ...(Number.isInteger(tracked.policyVersion) ? { policyVersion: tracked.policyVersion } : {}) };
    }
    // ADR 0942 D5 — set when a campaign run's autonomy policy asked for this spend.
    // The suspend happens OUTSIDE the try below: a catch-all would swallow the
    // executor's suspend signal and turn the wait into a failure.
    let awaitApprovalId = null;
    try {
      const r = await ctx.ads.publishAd({
        platform, briefId, adAccountId,
        campaignName: str(i.campaignName) || str(draft && draft.title) || `Campaign ${briefId}`,
        ...(str(i.objective) ? { objective: str(i.objective) } : {}),
        ...(landingUrl ? { landingUrl } : {}),
        ...(str(i.adRef) ? { adRef: str(i.adRef) } : {}), // ADR 0956 D6 — ledgered, not in the idempotency key
        copy,
        ...(Number.isInteger(i.dailyBudgetMinor) ? { dailyBudgetMinor: i.dailyBudgetMinor } : {}),
        // ADR 0223 creative-affecting inputs (each changes the idempotency key):
        // meta REQUIRES pageId (fails closed missing_page_id); tiktok REQUIRES
        // identityId (missing_identity_id); mediaAssetId uploads the media-library
        // image platform-side (Meta image_hash / TikTok image_ids).
        ...(str(i.pageId) ? { pageId: str(i.pageId) } : {}),
        ...(str(i.identityId) ? { identityId: str(i.identityId) } : {}),
        ...(str(i.mediaAssetId) ? { mediaAssetId: str(i.mediaAssetId) } : {}),
        // ADR 0411 §P3c — mediaKind:'video' routes the reel to the platform VIDEO
        // surface (Meta advideos/video_data; TikTok SINGLE_VIDEO). Dry-run previews
        // the plan; live fails closed video_dispatch_live_pending (live-smoke-pending).
        ...(str(i.mediaKind) === 'video' ? { mediaKind: 'video' } : {}),
        ...(targeting ? { targeting } : {}), // ADR 0245 — operator targeting, spend-shaping → in the idem key
        ...(eu === 'contains' || eu === 'does_not_contain' ? { euPoliticalAdvertising: eu } : {}), // ADR 0907 P0 — Google attestation, never defaulted
        ...(dryRun ? { dryRun: true } : {}),
      });
      // Preview: the exact PAUSED create payloads, nothing dispatched. Return the plan as
      // a success output — do NOT fall through to the document handoff (that would publish).
      if (r.outcome === 'preview') return { status: 'success', outputs: { preview: r, ...(utmCheck ? { utmCheck } : {}) } };
      if (r.outcome === 'published') return { status: 'success', outputs: { dispatched: r, ...(utmCheck ? { utmCheck } : {}) } };
      // Spend governance (campaign gap plan B3): the tenant's ad-spend threshold
      // requires a human sign-off. NOT a document-handoff case — surface the
      // pending approval so the operator approves it in the Approvals inbox and
      // re-runs; the same fork-stable key then proceeds.
      if (r.outcome === 'requires_approval' && r.autonomy && typeof ctx.suspend === 'function') {
        awaitApprovalId = r.approvalId;
      } else if (r.outcome === 'requires_approval') {
        return { status: 'failed', error: { code: 'spend_approval_pending', message: `Ad spend requires approval (${r.approvalId}). Approve it in the Approvals inbox, then re-run — the dispatch resumes under the same idempotency key.` } };
      }
      // A real platform rejection surfaces; but a host CONFIG-not-ready (no connection,
      // or the operator hasn't set the Google developer-token) is honest degradation —
      // fall through to the ADR 0166 document handoff rather than fail the user.
      if (r.outcome === 'failed' && r.error === 'missing_eu_political_declaration') {
        return { status: 'failed', error: { code: 'eu_political_declaration_required', message: "Google needs the campaign's EU political-advertising declaration before it will create it. Re-run with euPoliticalAdvertising set to 'does_not_contain' or 'contains'. It is your attestation, so it is never filled in for you." } };
      }
      if (r.outcome === 'failed' && r.error !== 'no_developer_token') return { status: 'failed', error: { code: 'ad_dispatch_failed', message: r.error } };
      // no_connection / no_developer_token → document handoff.
    } catch (e) {
      return { status: 'failed', error: { code: 'ad_dispatch_failed', message: e instanceof Error ? e.message : 'ad dispatch failed' } };
    }
    if (awaitApprovalId) {
      // The run waits on the spend approval; its decision resumes this node, which
      // re-runs the dispatch under the same key (approved ⇒ published, rejected ⇒ failed).
      await ctx.suspend({ kind: 'external-event', key: `approval:${awaitApprovalId}`, approvalId: awaitApprovalId });
      return { status: 'failed', error: { code: 'spend_approval_pending', message: `Ad spend approval ${awaitApprovalId} was not decided when this step resumed.` } };
    }
  }
  return publishToDocument(ctx, { itemsKey: 'platformSets', toMarkdown: adVariantsToMarkdown, kind: 'campaign-ad-copy', title: 'Ad Copy', nodeFallback: 'publish-ad' });
}
export async function publishCreativeBriefs(ctx) {
  return publishToDocument(ctx, { itemsKey: 'briefs', toMarkdown: creativeBriefsToMarkdown, kind: 'campaign-creative-briefs', title: 'Creative Briefs', nodeFallback: 'publish-creative' });
}

// ── render-concepts: creative_briefs draft → rendered concept images (D3) ────
// OPTIONAL leg — deliberately NOT on the channel child workflow spine (the
// generate → approve flow is unchanged); an agent/chain-callable verb (ADR 0229).
// Calls the host image seam via the SAME ctx delegate core.openwop.ai.
// image-generate uses (ctx.callImageGenerator / ctx.aiProviders.callImageGenerator
// — never a pack-level HTTP client); honest-off `host_capability_missing` when no
// provider is wired, exactly like the seam. The per-tenant DAILY image budget
// (ADR 0115 Phase 5) is enforced INSIDE the seam before the metered dispatch —
// this node adds no second budget path. Each image is registered as a durable
// Media-Library asset WITH lineage (generatedBy:'ai', prompt, model) via
// ctx.features.media, and the outputs carry asset refs + serve URLs so the
// existing artifact workbench renders the variants side-by-side (no studio UI).

export async function renderConcepts(ctx) {
  const i = ctx.inputs ?? {};
  const gen = typeof ctx.callImageGenerator === 'function'
    ? ctx.callImageGenerator
    : (ctx.aiProviders && typeof ctx.aiProviders.callImageGenerator === 'function' ? ctx.aiProviders.callImageGenerator : null);
  if (!gen) {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'host does not implement callImageGenerator — image generation is not wired (ADR 0115).' } };
  }
  const media = ctx.features && ctx.features.media;
  if (!media || typeof media.createAssetFromServeUrl !== 'function') {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'ctx.features.media.createAssetFromServeUrl unavailable — the Media Library surface is required (ADR 0229).' } };
  }
  const draft = pickDraft(i);
  const briefs = Array.isArray(draft && draft.briefs) ? draft.briefs : [];
  if (briefs.length === 0) return { status: 'failed', error: { code: 'empty_draft', message: 'creative_briefs draft has no briefs to render.' } };
  const orgId = await resolveOrgId(ctx, i, draft);
  if (!orgId) return { status: 'failed', error: { code: 'org_required', message: 'Could not resolve orgId — pass briefId or orgId.' } };
  const maxImages = Math.min(Math.max(1, Number.isInteger(i.maxImages) ? i.maxImages : 1), 3);

  const concepts = [];
  let stoppedBy = null;
  for (let idx = 0; idx < briefs.length && concepts.length < maxImages; idx++) {
    const b = briefs[idx] || {};
    // One prompt per brief direction: scene + composition + messaging context.
    // Bounded to the lineage-prompt cap (2000) — under the seam's 4000 cap too.
    const prompt = [str(b.sceneDescription).trim(), str(b.composition).trim(), str(b.messagingContext).trim()]
      .filter(Boolean).map(stripSourceMarkers).join('\n').slice(0, 2000);
    if (!prompt) continue;
    try {
      const r = await gen.call(ctx, {
        prompt,
        n: 1,
        ...(str(i.provider) ? { provider: str(i.provider) } : {}),
        ...(str(i.model) ? { model: str(i.model) } : {}),
        ...(str(i.size) ? { size: str(i.size) } : {}),
        ...(str(i.credentialRef) ? { credentialRef: str(i.credentialRef) } : {}),
      });
      const images = r && Array.isArray(r.images) ? r.images : [];
      for (const img of images) {
        if (!img || typeof img.url !== 'string') continue;
        const model = (img.metadata && typeof img.metadata.model === 'string' && img.metadata.model) || str(i.model);
        const asset = await media.createAssetFromServeUrl({
          orgId,
          url: img.url,
          name: `Concept — ${str(b.format).trim() || `brief ${idx + 1}`}`,
          tags: ['campaign', 'concept'],
          lineage: {
            generatedBy: 'ai',
            prompt,
            ...(model ? { model } : {}),
            ...(str(i.derivedFromAssetId) ? { derivedFrom: str(i.derivedFromAssetId) } : {}),
          },
        });
        concepts.push({
          briefIndex: idx,
          format: str(b.format),
          prompt,
          assetId: asset.assetId,
          // MED2-R2 — `serveToken`/`serveUrl` deliberately NOT re-emitted: both
          // are bearer credentials to the bytes (the URL is the token in a
          // path), and this node's output is recorded in a run log whose reads
          // are tenant-scoped with no org check. `assetId` is the handle; the
          // bytes are fetched through the authorized media read.
          mimeType: str(img.mimeType) || asset.contentType,
        });
      }
    } catch (e) {
      // Seam errors pass through honestly (host_capability_missing when the
      // provider is unconfigured; provider_rate_limited when the ADR 0115 daily
      // budget is spent). Partial renders are kept, never discarded.
      stoppedBy = { code: (e && e.code) || 'render_failed', message: e instanceof Error ? e.message : 'concept render failed' };
      break;
    }
  }
  if (concepts.length === 0) {
    return { status: 'failed', error: stoppedBy || { code: 'empty_draft', message: 'No renderable briefs (each needs a scene description).' } };
  }
  // CS-DATA-5 — make the campaign→asset edge durable: register the generated
  // concepts as the campaign's tracked assets (media "used in N campaigns" +
  // cleanup on campaign delete). Best-effort — never fail a render on it.
  const orch = ctx.features && ctx.features['campaign-orchestration'];
  if (orch && typeof orch.attachAssets === 'function' && str(i.briefId)) {
    try {
      await orch.attachAssets({ briefId: str(i.briefId), assetIds: concepts.map((c) => c.assetId).filter(Boolean) });
    } catch { /* attach is best-effort — never fail a render */ }
  }
  return { status: 'success', outputs: { concepts, count: concepts.length, ...(stoppedBy ? { truncatedBy: stoppedBy.code } : {}) } };
}
export async function publishSocialPosts(ctx) {
  return publishToDocument(ctx, { itemsKey: 'posts', toMarkdown: socialPostsToMarkdown, kind: 'campaign-social-calendar', title: 'Social Calendar', nodeFallback: 'publish-social' });
}

/**
 * ADR 1154 D4 — note this channel's state on the campaign the run belongs to.
 * The host takes the campaign and the run id from the run's own tag
 * (`ctx.features['campaign-orchestration'].recordChannelOutcome`), so this node
 * passes only the channel and the state, both from config: a chain author's
 * constants, never model text. The note is for the campaign's progress read; the
 * channel's own work does not depend on it. So a run that is not a campaign run
 * (a channel chain started on its own), and a workspace with Campaign
 * orchestration off, record nothing and still succeed, and say which. A refusal
 * of the arguments, or a campaign that no longer exists, is a typed failure.
 * role "side-effect": a replay fork serves the recorded outcome and writes
 * nothing under the fork's run id.
 */
export async function recordOutcome(ctx) {
  const cfg = ctx.config ?? {};
  const channel = str(cfg.channel);
  const state = str(cfg.state);
  const off = { status: 'success', outputs: { recorded: false, reason: 'orchestration_off', channel, state } };
  const orch = ctx.features && ctx.features['campaign-orchestration'];
  if (!orch || typeof orch.recordChannelOutcome !== 'function') return off;
  let out;
  try {
    out = await orch.recordChannelOutcome({ channel, state });
  } catch (e) {
    if (e && e.code === 'host_capability_disabled') return off;
    throw e;
  }
  if (out && out.recorded === true) {
    return { status: 'success', outputs: { recorded: true, changed: out.changed === true, channel, state } };
  }
  const err = (out && out.error) || {};
  if (str(err.code) === 'not_a_campaign_run') {
    return { status: 'success', outputs: { recorded: false, reason: 'not_a_campaign_run', channel, state } };
  }
  return { status: 'failed', error: { code: str(err.code) || 'outcome_not_recorded', message: str(err.message) || 'The channel outcome was not recorded.' } };
}

/**
 * ADR 1347 D9 (GEN-02) — the approved texts become SMS templates (format `sms`) in the
 * Email feature, through `ctx.features.email.createDraftSmsTemplates`. It SENDS NOTHING:
 * a journey sends a template, through the consent, quiet-hours and STOP checks of
 * `campaign-journeys/smsSend.ts`. The template store checks each body again
 * (`smsBodyProblem`), so a text that breaks the rules is refused here too. Idempotent
 * on the node + brief + content, no runId, so a replay fork reuses the templates.
 */
export async function publishSms(ctx) {
  const i = ctx.inputs ?? {};
  const email = ctx.features && ctx.features.email;
  if (!email || typeof email.createDraftSmsTemplates !== 'function') {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'ctx.features.email.createDraftSmsTemplates unavailable — enable the Email feature.' } };
  }
  const draft = pickDraft(i);
  const orgId = await resolveOrgId(ctx, i, draft);
  if (!orgId) return { status: 'failed', error: { code: 'org_required', message: 'Could not resolve orgId — pass briefId or orgId.' } };
  const messages = (Array.isArray(draft && draft.messages) ? draft.messages : [])
    .map((m) => ({ body: stripSourceMarkers(str(m && m.body)).trim() }))
    .filter((m) => m.body);
  if (messages.length === 0) return { status: 'failed', error: { code: 'empty_texts', message: 'The SMS draft has no texts to save.' } };
  const idemBase = publishIdemBase(ctx, i, draft, 'publish-sms', `${orgId}\n${JSON.stringify(messages)}`);
  try {
    const out = await email.createDraftSmsTemplates({ orgId, name: str(i.name) || 'Campaign text', messages, idemBase });
    return { status: 'success', outputs: { templates: out } };
  } catch (e) {
    return { status: 'failed', error: { code: 'publish_failed', message: e instanceof Error ? e.message : 'SMS template publish failed' } };
  }
}

export const nodes = {
  'feature.campaign-channels.nodes.record-outcome': recordOutcome,
  'feature.campaign-channels.nodes.create-creative-briefs': withoutRejected('creative_briefs', createCreativeBriefs),
  'feature.campaign-channels.nodes.generate': generate,
  'feature.campaign-channels.nodes.content-quality-check': contentQualityCheck,
  'feature.campaign-channels.nodes.publish-landing-page': withoutRejected('landing_page', publishLandingPage),
  'feature.campaign-channels.nodes.publish-email-sequence': withoutRejected('email_sequence', publishEmailSequence),
  'feature.campaign-channels.nodes.publish-ad-variants': withoutRejected('ad_variants', publishAdVariants),
  'feature.campaign-channels.nodes.publish-creative-briefs': withoutRejected('creative_briefs', publishCreativeBriefs),
  'feature.campaign-channels.nodes.publish-social-posts': withoutRejected('social_posts', publishSocialPosts),
  'feature.campaign-channels.nodes.publish-sms': withoutRejected('sms', publishSms),
  'feature.campaign-channels.nodes.render-concepts': renderConcepts,
};

export default nodes;

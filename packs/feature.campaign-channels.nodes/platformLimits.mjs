/**
 * ADR 0355 P1/P2 — platform copy limits AS DATA + the deterministic QA v2
 * helpers. Pack-local (packs are standalone .mjs — no backend imports):
 * limits table, per-field validation, token-Jaccard near-dup detection, and a
 * Flesch-style readability banding. All pure + deterministic (replay-safe).
 */

// ADR 0946 P1 (D3) — the caps and the near-duplicate check come from the ONE
// host channel spec table (backend/typescript/src/host/contentRules/), via a
// generated copy. Edit the table, then run scripts/gen-content-rules.mjs.
// LIMITS are the platforms' published hard maxima: over them, copy is
// regenerated and then truncated. RECOMMENDED lengths only warn: truncating
// to a recommendation when the platform allows more is a silent quality loss.
import {
  PLATFORM_LIMITS, PLATFORM_RECOMMENDED, SOCIAL_LIMITS, SOCIAL_RECOMMENDED, SOCIAL_LINK_LENGTH, AD_FIELD_SCHEMA_MAX, findNearDuplicates,
  AD_PLATFORM_NAMES, SOCIAL_PLATFORM_NAMES, citeBeforeStop, sourceMarkersIn, sourceNumbersOf, stripSourceMarkers,
} from './contentRules.generated.mjs';

export { PLATFORM_LIMITS, PLATFORM_RECOMMENDED, SOCIAL_LIMITS, SOCIAL_RECOMMENDED, AD_FIELD_SCHEMA_MAX, findNearDuplicates };

/** The lookup key of a platform name a model or a person wrote: "Google Ads" →
 *  "google", "Meta (Facebook & Instagram)" → "meta facebook and instagram",
 *  "Twitter/X" → "twitter x". The spellings it may resolve to are data:
 *  host/contentRules/platformNames.json. */
export function platformKey(name) {
  const key = String(name ?? '').slice(0, 200).normalize('NFKC').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return key.replace(/(?: (?:ads?|advertising|posts?))+$/, '');
}

/** The platform id an ad set's platform name means, or null when nobody knows it. */
export function adPlatformOf(name) {
  const key = platformKey(name);
  return Object.hasOwn(AD_PLATFORM_NAMES, key) ? AD_PLATFORM_NAMES[key] : null;
}

/** The platform id a social post's platform name means, or null when nobody knows it. */
export function socialPlatformOf(name) {
  const key = platformKey(name);
  return Object.hasOwn(SOCIAL_PLATFORM_NAMES, key) ? SOCIAL_PLATFORM_NAMES[key] : null;
}

/** Lengths count the copy as it is published: the review-only [src_N] markers are
 *  stripped before anything leaves the app. */
const publishedLength = (text) => stripSourceMarkers(text).length;

/** Which platforms of a draft got NO length check, and why: `unknown_platform` (the
 *  name is not in the table) or `no_limits_on_record` (known, but the spec table has
 *  no copy limit for it). Never silent: the caller turns each into a warning. */
export function limitsNotChecked(draft, channel) {
  const ads = channel === 'ad_variants';
  const items = ads ? draft?.platformSets : channel === 'social_posts' ? draft?.posts : [];
  const tables = ads ? [PLATFORM_LIMITS, PLATFORM_RECOMMENDED] : [SOCIAL_LIMITS, SOCIAL_RECOMMENDED];
  const out = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const name = String(item?.platform ?? '').trim();
    const id = ads ? adPlatformOf(name) : socialPlatformOf(name);
    if (id && tables.some((t) => Object.hasOwn(t, id))) continue;
    const key = id ?? platformKey(name);
    if (!out.has(key)) out.set(key, { platform: name.slice(0, 80) || '(no platform)', reason: id ? 'no_limits_on_record' : 'unknown_platform' });
  }
  return [...out.values()];
}

/** Per-platform, per-field over-HARD-limit findings for an ad_variants draft.
 *  Each finding carries the platform SET index (`set`) so a fixer targets the
 *  exact offending set by INDEX — duplicate same-platform sets, or a raw
 *  platform name that only `adPlatformOf` maps, must never mis-target (QA-CODE-1). */
function adFindings(draft, table, cta_max = 0) {
  const findings = [];
  (Array.isArray(draft?.platformSets) ? draft.platformSets : []).forEach((set, si) => {
    const platform = adPlatformOf(set?.platform);
    const limits = platform ? table[platform] : undefined;
    // A platform with no limits is reported by `limitsNotChecked`, never silent. The
    // button text is capped on EVERY set, known platform or not (GEN-03): the cap is
    // the app's own field maximum, which the draft schema only asks a model to respect.
    (Array.isArray(set?.variants) ? set.variants : []).forEach((v, i) => {
      for (const field of limits ? ['headline', 'description'] : []) {
        const length = typeof v?.[field] === 'string' ? publishedLength(v[field]) : 0;
        if (typeof limits[field] === 'number' && length > limits[field]) {
          findings.push({ platform, set: si, index: i, field, length, limit: limits[field] });
        }
      }
      const cta = cta_max && typeof v?.cta === 'string' ? publishedLength(v.cta) : 0;
      if (cta > cta_max) findings.push({ platform: platform ?? (platformKey(set?.platform) || 'unknown'), set: si, index: i, field: 'cta', length: cta, limit: cta_max });
    });
  });
  return findings;
}

/** The hashtags of a post as they are published: one line under the text, each tag
 *  with its `#`. '' when there are none. The ONE place the line is built, so what is
 *  counted is what is published. */
export function hashtagLine(post) {
  const tags = Array.isArray(post?.hashtags) ? post.hashtags.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
  return tags.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ');
}

/** A link as it is written in a post: `http(s)://` up to the next space, without the
 *  sentence punctuation that follows it. A bare domain (example.com) is not matched;
 *  see `linkWeighted`. */
const LINK = /https?:\/\/[^\s<>"']+/g;
const linksIn = (text) => [...String(text ?? '').matchAll(LINK)].map((m) => m[0].replace(/[.,;:!?)\]]+$/, '')).filter((u) => /^https?:\/\/./.test(u));

/** The length of published text on a network that counts every link as a fixed
 *  number of characters (SOC-01): X counts a link as 23 whether it is 12 characters
 *  long or 200. A short link therefore costs MORE than it looks, and a post that
 *  passed a plain character count could still be refused by the network.
 *  `links` is how many were counted that way (0 on a network with no such rule).
 *  Only links written with http:// or https:// are recognised; a bare domain is
 *  counted as written, so a post made of many very short bare domains can still
 *  be under-counted. */
function linkWeighted(published, platform) {
  const fixed = platform ? SOCIAL_LINK_LENGTH[platform] : undefined;
  if (!fixed) return { length: published.length, links: 0 };
  const links = linksIn(published);
  return { length: links.reduce((n, u) => n + fixed - u.length, published.length), links: links.length };
}

/** How long a post is on the network: its text, then a line break and the hashtag
 *  line when it has one (GEN-03 — the tags used to be left out of the count). Links
 *  count the way the network counts them (SOC-01). */
function postLength(post, platform) {
  const body = typeof post?.content === 'string' ? linkWeighted(stripSourceMarkers(post.content.trim()), platform) : { length: 0, links: 0 };
  const tags = hashtagLine(post).length;
  return { length: body.length + (body.length && tags ? 1 : 0) + tags, tags, links: body.links };
}

/** A cut that lands inside a link leaves a broken link: drop the cut link whole. */
function withoutCutLink(cutText, original) {
  const m = /(?:^|\s)(https?:\/\/\S*)$/.exec(cutText);
  if (!m) return cutText;
  const whole = linksIn(stripSourceMarkers(original)).some((u) => u === m[1].replace(/[.,;:!?)\]]+$/, ''));
  return whole ? cutText : cutText.slice(0, cutText.length - m[1].length).trimEnd();
}

function postFindings(draft, table) {
  const findings = [];
  (Array.isArray(draft?.posts) ? draft.posts : []).forEach((p, i) => {
    const platform = socialPlatformOf(p?.platform);
    const limit = platform ? table[platform] : undefined;
    const { length, tags, links } = postLength(p, platform);
    // `hashtags` (the length of the tag line) is there only when tags are counted in;
    // `links` (how many were counted at the network's fixed length) only when some were.
    if (limit && length > limit) findings.push({ platform, index: i, field: 'content', length, limit, ...(tags ? { hashtags: tags } : {}), ...(links ? { links } : {}) });
  });
  return findings;
}

/** Make a post fit `limit` IN PLACE, the last resort after a regeneration. Hashtags
 *  go first, from the end, because the text is the message; only when no tag is left
 *  is the text cut. `platform` (a platform id) makes links count the way that network
 *  counts them, as the finding did. A cut never leaves part of a link behind.
 *  Returns what was done: 'hashtags' and/or 'content', [] if it fit. */
export function fitPost(post, limit, platform) {
  const done = [];
  if (!post || typeof post !== 'object') return done;
  if (Array.isArray(post.hashtags)) {
    const tags = post.hashtags.map((t) => String(t ?? '').trim()).filter(Boolean);
    let kept = tags.length;
    while (kept > 0 && postLength({ content: post.content, hashtags: tags.slice(0, kept) }, platform).length > limit) kept -= 1;
    if (kept < tags.length) {
      if (kept > 0) post.hashtags = tags.slice(0, kept); else delete post.hashtags;
      done.push('hashtags');
    }
  }
  if (typeof post.content === 'string' && postLength(post, platform).length > limit) {
    const original = post.content.trim();
    // The text budget in WRITTEN characters. Where links are counted at a fixed
    // length the written and counted lengths differ, so cut, recount, and cut again
    // by what is still over (bounded: each pass removes at least one character).
    let budget = publishedLength(original);
    let truncated = false;
    for (let pass = 0; pass < 60; pass += 1) {
      const over = postLength(post, platform).length - limit;
      if (over <= 0) break;
      budget = Math.max(0, Math.min(budget, publishedLength(post.content)) - over);
      const cut = truncateCited(original, budget);
      post.content = withoutCutLink(cut.text, original);
      truncated = true;
      if (budget === 0) break;
    }
    if (truncated) done.push('content');
  }
  return done;
}

export function validateAdVariants(draft) {
  return adFindings(draft, PLATFORM_LIMITS, AD_FIELD_SCHEMA_MAX.cta);
}

/** Per-platform over-limit findings for a social_posts draft (hard caps). */
export function validateSocialPosts(draft) {
  return postFindings(draft, SOCIAL_LIMITS);
}

/** Over-RECOMMENDED findings (warn only; never regenerate or truncate). */
export function adVariantRecommendations(draft) {
  return adFindings(draft, PLATFORM_RECOMMENDED);
}

export function socialPostRecommendations(draft) {
  return postFindings(draft, SOCIAL_RECOMMENDED);
}

/** Word-boundary truncation WITH a flag — the last resort after a regen. */
export function truncateAt(text, limit) {
  if (typeof text !== 'string' || text.length <= limit) return { text, truncated: false };
  const cut = text.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  return { text: (lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd(), truncated: true };
}

/** `truncateAt` for copy that may carry source markers. The published text is cut to
 *  the limit; every marker before the cut stays where it was, so each sentence keeps
 *  its own citation. The sentence the cut lands in keeps the markers it loses. */
export function truncateCited(text, limit) {
  if (typeof text !== 'string') return { text, truncated: false };
  const cut = truncateAt(stripSourceMarkers(text), limit);
  if (!cut.truncated) return { text, truncated: false };
  // Where the published cut ends in the marked text: after the last marker whose text
  // before it still fits, plus the rest of the cut.
  const published = (end) => stripSourceMarkers(text.slice(0, end)).trimEnd();
  const ends = [0];
  for (const m of sourceMarkersIn(text)) ends.push(text.indexOf(m, ends.at(-1)) + m.length);
  let lo = 0;
  for (let hi = ends.length - 1; lo < hi;) {
    const mid = Math.ceil((lo + hi) / 2);
    if (published(ends[mid]).length <= cut.text.length) lo = mid; else hi = mid - 1;
  }
  let end = ends[lo];
  const rest = cut.text.length - stripSourceMarkers(text.slice(0, end)).length;
  // A space beside a marker may or may not be published, so the exact end is near, not computed.
  for (let i = Math.min(text.length, end + rest + 3); i > end; i -= 1) {
    if (published(i) === cut.text) { end = i; break; }
    if (i < end + rest - 3) break;
  }
  // Markers at the very end are set apart by one space: a line break left before them
  // would be published, one character over the limit.
  let kept = text.slice(0, end).trimEnd();
  const tail = [];
  const inKept = sourceMarkersIn(kept);
  for (let m = inKept.pop(); m && kept.endsWith(m); m = inKept.pop()) {
    tail.push(m);
    kept = kept.slice(0, -m.length).trimEnd();
  }
  const lost = /[.!?]$/.test(cut.text) ? [] : sourceMarkersIn(claimSentences(text.slice(end))[0] ?? '');
  return { text: [kept, ...tail.reverse(), ...lost].join(' '), truncated: true };
}

/** Flesch-style reading-ease approximation banded to easy|standard|technical.
 *  Deterministic; syllables approximated by vowel groups. */
export function readabilityBand(text) {
  const t = String(text ?? '');
  const sentences = Math.max(1, (t.match(/[.!?]+/g) ?? []).length);
  const words = (t.match(/[a-zA-Z0-9']+/g) ?? []);
  if (words.length === 0) return { band: 'standard', score: 60 };
  const syllables = words.reduce((n, w) => n + Math.max(1, (w.toLowerCase().match(/[aeiouy]+/g) ?? []).length), 0);
  const score = Math.round(206.835 - 1.015 * (words.length / sentences) - 84.6 * (syllables / words.length));
  return { band: score >= 70 ? 'easy' : score >= 45 ? 'standard' : 'technical', score };
}

/** What makes a sentence a checkable claim: a percentage, a multiplier or a superlative. */
// `(?<!\d)`: a match starts at the first digit of a number, so a long run of digits is read once.
const CLAIM = /((?<!\d)\d+(?:\.\d+)?(?:%|x\b)|#1\b|number one|best[- ]in[- ]class)/i;

const claimSentences = (text) => citeBeforeStop(text).split(/(?<=[.!?])\s+/);

// ── Offers ──────────────────────────────────────────────────────────────────
// A discount, a price term or a promise is something the brand OFFERS, not a fact a
// source can support, so strict grounding does not ask for a source for it. The same
// words also state facts ("Save 20% this week" / "Retailers save 20% this year"), so an
// offer counts only where a person reads it as one: it opens the sentence, follows an
// instruction ("Order now and save 20%") or a label that announces an offer ("Spring
// sale:"), never a subject or another label ("Results:"), and nothing but the end, a time
// limit or a purchase follows. Anything else is a claim: a false alarm costs one repair, a
// missed claim gets published.
//
// The wording, what comes before it and what comes after it are three small matches, not one
// large one, and runs are collapsed first: the work per character is constant and nothing
// takes long to compile. A draft is model output, and one slow match blocks every tenant.
const END = String.raw`(?![\p{L}\p{N}-])`;
const PERCENT = String.raw`(?<![\d.,])\d{1,4}(?:\.\d{1,3})?\s?%`;
const any = (...forms) => `(?:${forms.join('|')})`;
const SEPARATOR = String.raw`(?:\s?[:–—|]|\s-(?=\s))`;
const SEASON = 'week|weekend|month|quarter|year|season|spring|summer|autumn|fall|winter|holiday';
const DAY = '(?:mon|tues|wednes|thurs|fri|satur|sun)day|black friday|cyber monday|christmas|new year|easter|halloween|thanksgiving';
const MONTH = 'jan(?:uary)?|feb(?:ruary)?|march|april|may|june|july|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
/** A date or a time of day: what "until", "through" and "before" must be followed by. */
const DATE = any('today', 'tonight', 'tomorrow', 'midnight', 'noon', DAY, `(?:the )?end of (?:the |this )?(?:${SEASON}|day|${MONTH})`, `(?:this|next) (?:${SEASON}|${DAY})`,
  String.raw`(?:the )?(?:\d{1,2}(?:st|nd|rd|th)? (?:of )?)?(?:${MONTH})(?: \d{1,2}(?:st|nd|rd|th)?)?(?:,? 20\d\d)?`, String.raw`(?:the )?\d{1,2}(?:st|nd|rd|th)`, String.raw`\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?`, String.raw`\d{1,2}(?::\d\d)? ?[ap]m`);

const QUOTES = String.raw`[^\p{L}\p{N}:–—|]{0,12}`;
/** Words that may come first without making it a statement: "Now", "This week only:". */
const LEAD = String.raw`(?:(?:now|right now|hurry|(?:today|tonight|this (?:${SEASON}))(?: only)?|(?:for a )?limited[- ]time(?: only| offer| deal)?|black friday|cyber monday|jetzt|(?:nur )?heute|(?:s[oó]lo )?hoy|ahora|aujourd['’]hui|maintenant|(?:s[oó] )?hoje|agora|(?:solo )?oggi|adesso|vandaag|nu)(?:${SEPARATOR}\s?|[,!]?\s)){0,3}`;
/** A label that announces an offer: "Black Friday:", "Our spring sale –". */
const LABEL = String.raw`(?:(?!(?:results?|stud(?:y|ies)|case|proof|reports?|stats?|after|before|during|since|how|why|what|who|that)${END})[\p{L}\p{N}'’&-]{1,20}\s){0,3}(?:sale|deals?|offers?|promo|promotion|specials?|discounts?|black friday|cyber monday)${SEPARATOR}\s?`;
/** "Order now and", "Book 10 nights,": an instruction to the reader, then the offer. The
 *  word after the verb is checked, because "Shop owners switch and" has a subject. */
const INSTRUCTION = String.raw`(?:order|pre-?order|book|buy|shop|sign up|subscribe|switch|join|start|try|call|register|upgrade|renew|reserve|enrol?l|visit|act|bundle)(?:\s(?:now|today|tonight|early|online|here|direct|with|in|by|before|this|your|our|an?|the|one|two|three|to|for|\d{1,4})${END}(?:\s(?!(?:who|that|which|whose)${END})[\p{L}\p{N}'’-]{1,30}){0,4})?(?:\s?[,&]|${SEPARATOR}|\s(?:and|then)${END})\s?(?:then\s)?`;
const CODE = String.raw`(?:use|enter|apply)\s(?:the\s)?(?:promo\s)?code\s[\p{L}\p{N}-]{1,30}\s(?:at checkout\s)?(?:and|to|for)\s`;
const OPENS = new RegExp(`^${QUOTES}${LEAD}(?:${INSTRUCTION}|${CODE}|${LABEL})?$`, 'iu');
const PROMISER = new RegExp(String.raw`(?:^${QUOTES}${LEAD}|(?<![\p{L}])(?:we(?:\sare|\sremain|['’]re)|our\s(?:team|staff|people)\s(?:is|are)|nous\ssommes|estamos|somos)\s)$`, 'iu');

/** What stands between the last sentence end, line break or bullet and an offer's wording. */
const BEFORE = 240;
function leadIn(text, at) {
  const from = Math.max(0, at - BEFORE);
  const near = text.slice(from, at);
  const start = Math.max(...['.', '!', '?', '\n', '•'].map((c) => near.lastIndexOf(c))) + 1;
  return start === 0 && from > 0 ? null : near.slice(start);
}

/** What may follow an offer: time limits and what is bought, then nothing else in that
 *  clause. "Save 20% through automation" and "Save 30% today with robots" are claims. */
const PURCHASE = '(?:orders?|purchases?|plans?|subscriptions?|bookings?|memberships?|tickets?|products?|items?)';
const LIMIT = any(
  'now', `${DATE}(?: only)?`, `this (?:${SEASON})(?: only)?`, `(?:until|till|through|thru|before|ends?) ${DATE}`, 'only', 'sitewide', 'storewide', 'at checkout',
  String.raw`with (?:the )?(?:promo )?code(?: [\p{L}\p{N}-]{1,30})?`, String.raw`when you (?:buy|order|book|subscribe|sign up)(?: (?:now|today|online|early))?`,
  String.raw`for (?:a limited time(?: only)?|(?:the first )?\d{1,3} (?:days|weeks|months|years)|new customers)`, '(?:on )?everything',
  `(?:on )?(?:your|our|all|any|every|selected?) (?:(?:first|next|new|annual|monthly|entire) )?${PURCHASE}`,
  // The same in the languages of the discount nouns below.
  'jetzt', 'heute', 'sichern', 'hoy', 'ahora', "aujourd['’]hui", 'maintenant', 'hoje', 'agora', 'oggi', 'vandaag', 'nu',
  'diese woche', 'diesen monat', 'esta semana', 'este m[eê]s', 'cette semaine', 'ce mois-ci', 'questa settimana', 'deze week',
  '(?:auf|en|sur|em|su|op) (?:(?:ihre|deine|die|tu|su|votre|ta|sua|tua|il|je|uw) )?(?:(?:erste|primera?|premi[eè]re|primeir[oa]|primo|eerste) )?(?:alles|alle (?:bestellungen|produkte)|todos?|tout|tudo|tutto|bestellung|bestelling|pedido|compra|commande|ordine|encomenda)',
);
const FREE = String.raw`(?:and|plus|&|\+)\s(?:get\s)?free${END}`;
/** The end, or a comma or dash with more of the offer behind it. */
const STOP = new RegExp(String.raw`^\s?(?:[^\p{L}\p{N}]{0,12}$|[.!?;)\n]|${FREE}|(?:,|[:–—|]|-\s)\s?(?:${FREE}|(?:free|no|use|enter|${LIMIT}|order|book|buy|shop|sign up|subscribe|join|call)${END}))`, 'iu');
const NEXT_LIMIT = new RegExp(String.raw`^\s${LIMIT}${END}`, 'iu');
function closes(text, at) {
  let rest = text.slice(at, at + BEFORE);
  for (let limits = 0; limits <= 4; limits += 1) {
    if (STOP.test(rest)) return true;
    const limit = NEXT_LIMIT.exec(rest);
    if (!limit) return false;
    rest = rest.slice(limit[0].length);
  }
  return false;
}

/** Discounts. They are offers only in a sentence that names nothing measured, so "Take
 *  20% off your picking time" and "40% de réduction des coûts" stay claims. */
const DISCOUNTS = [
  // "Save 20%" needs no noun. "Get 30%" says too little to be an offer.
  String.raw`save\s(?:an?\s)?(?:extra\s)?(?:up to\s)?${PERCENT}`,
  String.raw`(?:(?:save|get|take|enjoy|grab|claim|receive)\s(?:one\s)?)?(?:an?\s)?(?:(?:extra|additional|flat)\s)?(?:up to\s)?${PERCENT}\s?(?:off|discount)${END}`,
  String.raw`(?:(?:get\s)?an?\s)?discount\sof\s(?:up to\s)?${PERCENT}`,
  // Only the form that addresses the reader: "Obtén 20% de descuento", not "Los clientes obtienen …".
  String.raw`(?:(?:obt[eé]n|obtenga|consigue|consiga|disfrut[ae] de|obtenez|profitez d[e']|b[ée]n[ée]ficiez d[e']|recevez|ganhe|obtenha|aproveite|receba|sichern sie sich|sichere? dir|erhalten sie|ottieni|approfitta d[ei]l?|ricevi|krijg|ontvang)\s?)?(?:(?:hasta|jusqu['’][àa]|bis zu|at[ée]|fino al?|tot)\s)?(?:(?:une?|um|ein(?:en)?|el|het|il)\s)?${PERCENT}\s?(?:rabatt|nachlass|korting|(?:de|di)\s(?:descuento|rebaja|r[ée]duction|remise|rabais|desconto|sconto))${END}`,
  String.raw`(?:profitez d['’]|b[ée]n[ée]ficiez d['’]|(?:disfrut[ae] de|aproveite|ottieni)\s)?(?:(?:une?|um|ein)\s)?(?:descuento|r[ée]duction|remise|rabais|desconto|rabatt|sconto)\s(?:(?:del?|von|di)\s)?${PERCENT}`,
].map((wording) => new RegExp(wording, 'giu'));

/** Price terms: "0% interest", "0 % APR financing". "0% commission errors" is a measurement. */
const PRICE_TERM = new RegExp(String.raw`(?<![\d.,])0\s?%\s?(?:interest|apr|financing|finance|commission|deposit|zinsen|finanzierung|int[ée]r[êe]ts?|inter[ée]s(?:es)?|juros)${END}(?:\s(?:interest|apr|financing|finance)${END})?`, 'giu');
/** Promises: "We are 100% committed to you". "100% focused robots", "100% organic" and what
 *  other people are committed to are facts. */
const PROMISE = new RegExp(String.raw`100\s?%\s?(?:committed|dedicated|focused|devoted|behind you|on your side|engag[ée]e?s?|comprometid[oa]s?)(?=\s?(?:$|[.!?,;:–—]|(?:to|on|pour|avec|con|com)\s))`, 'giu');
const GUARANTEE = new RegExp(String.raw`(?<![\d.,])100\s?%\s?(?:satisfaction|money[- ]back)\sguaranteed?${END}`, 'giu');

/** A text with the matches that `isOffer` accepts replaced by a mark. They are not just
 *  removed: what follows an offer does not open a sentence. */
const setAside = (text, wording, isOffer) => text.replace(wording, (match, ...rest) => {
  const at = rest.find((x) => typeof x === 'number');
  return isOffer(at, at + match.length) ? '~' : match;
});

const MEASURED = /(?<![\p{L}])(?:times?|hours?|costs?|labou?r|energy|effort|fuel|waste|downtime|overheads?|expenses?|spend(?:ing)?|bills?|errors?|returns?|baseline|faster|slower|fewer|more|less|temps|co[ûu]ts?|erreurs?|tiempo|costes?|costos?|errores|tempo|custos?|erros|zeit|kosten|fehler)(?![\p{L}])/iu;

/** The same sentence with every run of spaces, or of one repeated sign, as a single one. */
const collapseRuns = (text) => text.replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : ' ')).replace(/([^\p{L}\p{N}\s])\1+/gu, '$1');

/** Whether a sentence states a checkable fact once its offers are set aside. An offer
 *  never hides a claim beside it ("20% off and 3x faster"). */
function statesFact(sentence) {
  return CLAIM.test(offersSetAside(sentence).replace(GUARANTEE, '~'));
}

/** The sentence with its offers (discounts, price terms, promises) set aside, as
 *  `statesFact` reads it. */
function offersSetAside(sentence) {
  const text = collapseRuns(stripSourceMarkers(sentence));
  let rest = text;
  if (!MEASURED.test(text.replace(/limited[- ]time/gi, ' '))) {
    for (const wording of DISCOUNTS) {
      const seen = rest;
      rest = setAside(seen, wording, (from, to) => OPENS.test(leadIn(seen, from) ?? 'x') && closes(seen, to));
    }
  }
  const priced = rest;
  rest = setAside(priced, PRICE_TERM, (_from, to) => closes(priced, to));
  const promised = rest;
  rest = setAside(promised, PROMISE, (from) => PROMISER.test(leadIn(promised, from) ?? 'x'));
  return rest;
}

/** The claims that fail a draft under strict grounding: cited but not supported, or
 *  stating a fact with no retrieved source at all. */
export function strictClaimFailures(claimTexts, contexts) {
  const judged = judgeClaims(claimTexts, contexts);
  const uncited = judged.filter((j) => j.verdict === 'uncited' && statesFact(j.sentence)).map((j) => j.claim);
  const unsupported = judged.filter((j) => j.verdict === 'unsupported').map((j) => j.claim);
  return { uncited, unsupported, count: uncited.length + unsupported.length };
}

/** Claim extraction (the vendor pack's proof-requirement patterns): sentences
 *  carrying %/multiplier/superlative claims MUST carry a [src_N] citation. */
export function findUnsupportedClaims(text) {
  const out = [];
  for (const s of claimSentences(String(text ?? ''))) {
    if (CLAIM.test(s) && sourceMarkersIn(s).length === 0) out.push(s.trim().slice(0, 160));
  }
  return out;
}

/** Salient-token containment floor for a superlative (non-numeric) claim —
 *  conservative (bias toward `supported`): only a claim whose salient words are
 *  largely absent from every chunk is `unsupported`. */
const CLAIM_SUPPORT_MIN_OVERLAP = 0.34;

/** Generic function words dropped before the containment overlap (superlative
 *  branch only). Claim-bearing words (best/class/number/one/faster…) are kept. */
const CLAIM_STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'we', 'our', 'us', 'you', 'your',
  'it', 'its', 'this', 'that', 'these', 'those', 'with', 'for', 'and', 'or', 'to', 'of',
  'in', 'on', 'at', 'by', 'from', 'as', 'than',
]);

/**
 * ADR 0355 decision 2 (Option A) — deterministic PER-CLAIM verdict verification
 * against the ALREADY-RETRIEVED grounding contexts (`kb.rag` SearchHit[]), NOT a
 * second retrieval. Token-overlap is the accepted pack-local stand-in for an
 * embedding-cosine match (packs are standalone .mjs with zero backend imports —
 * the same normalization idiom as `findNearDuplicates` above). Pure + deterministic
 * (no wall-clock, no I/O), so it is replay-safe.
 *
 * Conservative by design (bias toward `supported`): a cited claim is `unsupported`
 * only when its quantified proof (a `%` / `×` token) — the strongest un-grounded
 * signal — appears in NO retrieved chunk; a superlative-only claim falls back to
 * salient-token containment against the best chunk at a low threshold.
 *
 * A marker counts only when it names one of the N retrieved sources: `[src_99]` with
 * one source is no citation, and a sentence that has nothing else is `uncited`. A
 * sentence with one real and one invented marker is cited by the real one; it must
 * still be supported by the retrieved text.
 *
 * @param {Array<string>} claimTexts  per-field text (the same fields scoreQuality extracts)
 * @param {Array<{text?:string}>} contexts  kb.rag SearchHit[]; `[]` ⇒ nothing to support against
 * @returns {Array<{claim:string, verdict:'uncited'|'supported'|'unsupported'}>}
 */
export function verifyClaims(claimTexts, contexts) {
  return judgeClaims(claimTexts, contexts).map(({ claim, verdict }) => ({ claim, verdict }));
}

/** `verifyClaims` with the whole sentence: `claim` is cut to 160 characters for display. */
function judgeClaims(claimTexts, contexts) {
  const NUMERIC_CLAIM = /(?<!\d)\d+(?:\.\d+)?(?:%|x\b)/gi;
  const tokenize = (t) => String(t ?? '').toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const chunkSets = (Array.isArray(contexts) ? contexts : []).map((c) => new Set(tokenize(c && c.text)));
  const cites = (s) => sourceMarkersIn(s).some((m) => sourceNumbersOf(m).some((n) => n >= 1 && n <= chunkSets.length));
  const out = [];
  for (const field of Array.isArray(claimTexts) ? claimTexts : []) {
    if (typeof field !== 'string' || field.length === 0) continue;
    for (const raw of claimSentences(field)) {
      if (!CLAIM.test(raw)) continue; // only claim-bearing sentences are verified — the rest are ignored
      const claim = raw.trim().slice(0, 160);
      const sentence = raw;
      if (!cites(raw)) { out.push({ claim, sentence, verdict: 'uncited' }); continue; }
      // Cited: the quantified proof token(s) MUST appear in some retrieved chunk.
      // Both marker and chunk go through the same tokenizer, so a marker matches a
      // chunk only when EVERY one of its tokens is present (consistent by source).
      const numericMarkers = (raw.match(NUMERIC_CLAIM) ?? []).map(tokenize).filter((mt) => mt.length > 0);
      if (numericMarkers.length > 0) {
        const grounded = numericMarkers.some((mt) => chunkSets.some((cs) => mt.every((t) => cs.has(t))));
        out.push({ claim, sentence, verdict: grounded ? 'supported' : 'unsupported' });
        continue;
      }
      // Superlative-only claim (#1 / number one / best-in-class): salient-token
      // containment in the best chunk (containment, not Jaccard — a short claim in
      // a long chunk would drown a Jaccard score; containment is the honest measure).
      const claimTokens = new Set(tokenize(stripSourceMarkers(raw)).filter((t) => !CLAIM_STOPWORDS.has(t)));
      if (claimTokens.size === 0) { out.push({ claim, sentence, verdict: 'supported' }); continue; }
      let best = 0;
      for (const cs of chunkSets) {
        let inter = 0;
        for (const t of claimTokens) if (cs.has(t)) inter += 1;
        best = Math.max(best, inter / claimTokens.size);
      }
      out.push({ claim, sentence, verdict: best >= CLAIM_SUPPORT_MIN_OVERLAP ? 'supported' : 'unsupported' });
    }
  }
  return out;
}

/**
 * KNO-07 (ADR 0355 correction 2026-12-19) — the claim SENTENCES strict grounding
 * refuses, each with why and what evidence would let it stand. The same verdicts
 * as `strictClaimFailures`; `sentence` is the exact sentence `withoutSentences`
 * removes.
 */
export function strictClaimVerdicts(claimTexts, contexts) {
  const NUMBER = /(?<!\d)\d+(?:\.\d+)?(?:%|x\b)/gi;
  return judgeClaims(claimTexts, contexts)
    .filter((j) => j.verdict === 'unsupported' || (j.verdict === 'uncited' && statesFact(j.sentence)))
    .map((j) => {
      const figures = [...new Set((stripSourceMarkers(j.sentence).match(NUMBER) ?? []).map((f) => f.toLowerCase()))];
      const evidenceNeeded = j.verdict === 'uncited'
        ? 'A [src_N] citation to a retrieved knowledge-base passage that states it.'
        : figures.length > 0
          ? `A knowledge-base passage that states ${figures.map((f) => `"${f}"`).join(', ')}.`
          : 'A knowledge-base passage that supports this ranking or superlative.';
      return { sentence: j.sentence, claim: j.claim, reason: j.verdict, evidenceNeeded };
    });
}

/** The sentences of `text`, as claim checking splits them. */
export function sentencesOf(text) {
  return claimSentences(String(text ?? ''));
}

/** `text` without the given sentences (as `sentencesOf` splits it). A text that
 *  keeps every sentence is returned unchanged, so an untouched field is never
 *  re-spaced. */
export function withoutSentences(text, sentences) {
  const drop = new Set(sentences);
  const all = sentencesOf(text);
  if (!all.some((s) => drop.has(s))) return String(text ?? '');
  return all.filter((s) => !drop.has(s)).join(' ').trim();
}

/** The named iteration ops (ADR 0355 P3) — prompt transforms for a refine pass. */
export const ITERATION_OPS = {
  'more-like-this': 'Produce more variants in the same style and voice as the existing draft.',
  'add-urgency': 'Rework the copy to add time-bound urgency (deadlines, scarcity, momentum) without inventing offers.',
  'more-technical': 'Rework the copy for a technical evaluator: concrete specs, integration details, measurable outcomes.',
  'simplify': 'Rework the copy at a simpler reading level: shorter sentences, no jargon, one idea per sentence.',
  'shorten': 'Cut every piece to roughly half its length while keeping the claim and the call to action.',
  // GEN-06 — both stay inside what the brief already supports: no new facts.
  'add-proof': 'Rework the copy so each main claim is followed by supporting proof. Use ONLY the proof points in the messaging kernel and the knowledge sources provided. Do not invent statistics, quotes, customers, awards or results. Where no proof exists for a claim, leave the claim without proof rather than making one up.',
  'change-angle': 'Rework the copy around a different angle from the messaging kernel than the most obvious one: lead with another benefit, audience pain or proof point that the kernel already contains. Keep every claim within the kernel. Do not invent offers or facts.',
};

// ── KNO-06 (ADR 1286) — every factual claim, and the passage behind it ─────────

/** A figure a reader takes as a fact: a number of two or more digits, or one with a
 *  scale ("4 million", "3.5bn", "12k"). What is set aside first is not a fact a source
 *  states: offers (as strict grounding reads them), prices without a scale ("$49"),
 *  dates and times ("June 30", "9am"), and phone numbers. */
const FIGURE = /(?<![\p{L}\d.,])\d{2,}(?:[.,]\d+)*|(?<![\p{L}\d.,])\d+(?:[.,]\d+)?\s?(?:million|billion|bn|k|m)(?![\p{L}])/iu;
const NOT_A_FACT = [
  /[$€£¥]\s?\d[\d.,]*(?!\s?(?:million|billion|bn|k|m)(?![\p{L}]))/giu,
  new RegExp(DATE, 'giu'),
  /(?<![\p{L}\d])(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s?(?:am|pm)(?![\p{L}])/giu,
  /\+?\d[\d\s().-]{6,}\d/g,
  /(?<![\p{L}\d])(?:19|20)\d\d(?![\d])(?=\s?(?:[-–]|to)\s?(?:19|20)\d\d)/g,
];
function statesFigure(sentence) {
  let rest = offersSetAside(sentence);
  for (const re of NOT_A_FACT) rest = rest.replace(re, '~');
  return FIGURE.test(rest);
}

/** A short, stable fingerprint of a passage's text (FNV-1a, 32 bits, hex). The KB
 *  computes the same over the passage it serves, so a reader can tell when the passage
 *  changed after the draft cited it. Not a security hash. */
export function passageFingerprint(text) {
  let h = 0x811c9dc5;
  const t = String(text ?? '');
  for (let i = 0; i < t.length; i += 1) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * The sources a draft's `[src_N]` markers name: N is the Nth retrieved passage. Kept as
 * REFERENCES (document, chunk, heading, page, fingerprint), never the passage text or
 * the title: the passage is read again from the knowledge base, through its own access
 * check, when a person opens it. An entry the retrieval did not identify is left out,
 * and its number stays unused.
 */
export function groundingSources(contexts, collectionId) {
  const out = [];
  (Array.isArray(contexts) ? contexts : []).forEach((c, i) => {
    if (!c || typeof c.documentId !== 'string' || !Number.isSafeInteger(c.chunkIndex) || c.chunkIndex < 0) return;
    out.push({
      n: i + 1,
      collectionId: String(collectionId ?? ''),
      documentId: c.documentId,
      chunkIndex: c.chunkIndex,
      ...(Array.isArray(c.headingPath) && c.headingPath.length > 0 ? { headingPath: c.headingPath.filter((h) => typeof h === 'string').slice(0, 6) } : {}),
      ...(Number.isSafeInteger(c.pageNumber) ? { pageNumber: c.pageNumber } : {}),
      fingerprint: passageFingerprint(c.text),
    });
  });
  return out;
}

/**
 * KNO-06 — every factual claim in the draft, the sources it cites, and the sources that
 * state it. A sentence is a claim when it carries a percentage, a multiplier or a
 * superlative (as before), a figure (`statesFigure`), or a citation: a sentence the model
 * cited is one it presented as a fact.
 *
 * - `cited`: the retrieved sources its markers name (invented numbers are dropped).
 * - `matched`: the retrieved sources whose text states it. For a figure, every figure
 *   token must be in the source; otherwise its salient words must be (the superlative
 *   test, at the same threshold).
 * - `verdict`: `uncited` (no real marker), `supported` (a CITED source states it),
 *   `miscited` (only another source states it), `unsupported` (no source does).
 *
 * Report only: strict grounding still withholds by `strictClaimVerdicts`, unchanged.
 * Pure and deterministic, so it is replay-safe.
 */
export function claimEvidence(claimTexts, contexts) {
  const NUMBER = /(?<!\d)\d+(?:[.,]\d+)?(?:%|x\b)?/gi;
  const tokenize = (t) => String(t ?? '').toLowerCase().match(/[a-z0-9']+/g) ?? [];
  const chunkSets = (Array.isArray(contexts) ? contexts : []).map((c) => new Set(tokenize(c && c.text)));
  const inRange = (n) => n >= 1 && n <= chunkSets.length;
  const out = [];
  const seen = new Set();
  for (const field of Array.isArray(claimTexts) ? claimTexts : []) {
    if (typeof field !== 'string' || field.length === 0) continue;
    for (const raw of claimSentences(field)) {
      const cited = [...new Set(sourceMarkersIn(raw).flatMap((m) => sourceNumbersOf(m)).filter(inRange))].sort((a, b) => a - b);
      const markerCount = sourceMarkersIn(raw).length;
      if (!(CLAIM.test(raw) || statesFigure(raw) || markerCount > 0)) continue;
      const claim = raw.trim().slice(0, 160);
      if (seen.has(claim)) continue;
      seen.add(claim);
      const plain = stripSourceMarkers(raw);
      const figures = (plain.match(NUMBER) ?? []).map(tokenize).filter((t) => t.length > 0);
      let matched;
      if (figures.length > 0) {
        matched = chunkSets.map((cs, i) => (figures.every((ft) => ft.every((t) => cs.has(t))) ? i + 1 : 0)).filter((n) => n > 0);
      } else {
        const words = new Set(tokenize(plain).filter((t) => !CLAIM_STOPWORDS.has(t)));
        matched = words.size === 0 ? [] : chunkSets.map((cs, i) => {
          let inter = 0;
          for (const t of words) if (cs.has(t)) inter += 1;
          return inter / words.size >= CLAIM_SUPPORT_MIN_OVERLAP ? i + 1 : 0;
        }).filter((n) => n > 0);
      }
      const verdict = cited.length === 0 ? 'uncited'
        : matched.some((n) => cited.includes(n)) ? 'supported'
          : matched.length > 0 ? 'miscited' : 'unsupported';
      out.push({ claim, verdict, cited, matched });
      if (out.length >= 60) return out;
    }
  }
  return out;
}

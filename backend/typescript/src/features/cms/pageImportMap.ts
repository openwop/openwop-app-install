/**
 * ADR-1320 D3 — source blocks arranged as page sections.
 *
 * The model never writes page text. It answers with BLOCK NUMBERS, and the host puts the
 * words of those blocks into the section, so an invented sentence has no field to go in:
 * a text where a number belongs is refused, like any other unknown value. One error-fed
 * repair, then a typed failure. What the model leaves out is listed, never lost.
 *
 * With no AI (or a page too long for one call) the blocks become text sections in order.
 */
import { resolveHeadlessAi } from '../../host/headlessAi.js';
import { fenceUntrustedBlock } from '../../host/untrustedContent.js';
import { createLogger } from '../../observability/logger.js';
import type { ChatMessage } from '../../providers/dispatch.js';
import { OpenwopError } from '../../types.js';
import { CMS_FIELD_LIMITS as MAX, validateSection, type Section, type SectionType } from './cmsService.js';
import type { SourceBlock } from './pageImportParse.js';

const log = createLogger('feature.cms.pageImport');

/** What one AI call may be given; a longer page is arranged in order instead. */
export const IMPORT_AI_LIMITS = { blocks: 400, chars: 60_000, timeoutMs: 60_000, maxTokens: 6_000 } as const;
/** The least share of the page's text an arrangement must keep. */
const MIN_KEPT = 0.5;

type Part = { max: number; required: boolean };
interface KindRule {
  cms: SectionType;
  use: string;
  heading: Part;
  /** Block numbers joined into one text. */
  body?: Part;
  button?: { required: boolean };
  items?: { what: string; min: number; max: number; title: number; text: number };
}

/** The ONE table: the rules a model reads, the check on its answer and the assembly all come
 *  from it, and every length is the CMS's own. */
const KIND_RULES = {
  hero: { cms: 'hero', use: 'the opening; at most one, and first', heading: { max: MAX.heading, required: true }, body: { max: MAX.text, required: false }, button: { required: false } },
  text: { cms: 'richText', use: 'any other copy', heading: { max: MAX.heading, required: false }, body: { max: MAX.markdown, required: true } },
  cards: { cms: 'columns', use: 'parallel points, each with a short title', heading: { max: MAX.heading, required: false }, body: { max: MAX.lede, required: false }, items: { what: 'cards', min: 2, max: MAX.columns, title: MAX.label, text: MAX.text } },
  faq: { cms: 'faq', use: 'questions with their answers', heading: { max: MAX.heading, required: false }, body: { max: MAX.lede, required: false }, items: { what: 'questions (title) with answers (text)', min: 1, max: MAX.faqItems, title: MAX.heading, text: MAX.answer } },
  cta: { cms: 'cta', use: 'a closing call to action', heading: { max: MAX.heading, required: false }, body: { max: MAX.text, required: false }, button: { required: true } },
} as const satisfies Record<string, KindRule>;
type Kind = keyof typeof KIND_RULES;
const KINDS = Object.keys(KIND_RULES) as Kind[];
const ruleOf = (k: Kind): KindRule => KIND_RULES[k];
/** The section types an import can make from text. Pictures become `image` sections. */
export const IMPORT_SECTION_TYPES: ReadonlySet<SectionType> = new Set(KINDS.map((k) => KIND_RULES[k].cms));

const FIELDS = ['type', 'heading', 'body', 'button', 'items'];

export interface ArrangedSection { section: Section; blocks: number[] }

/** The instructions, generated from {@link KIND_RULES}. */
export function importRules(): string {
  const line = (k: Kind): string => {
    const r = ruleOf(k);
    const part = (name: string, p: Part): string => `${name} ${p.required ? 'required' : 'optional'}, up to ${p.max} characters`;
    return `- ${k}: ${r.use}. ${part('heading', r.heading)}`
      + (r.body ? `; ${part('body', r.body)} in all` : '; no body')
      + (r.button ? `; button ${r.button.required ? 'required' : 'optional'}, up to ${MAX.label} characters` : '; no button')
      + (r.items ? `; items required: ${r.items.min} to ${r.items.max} ${r.items.what}, title up to ${r.items.title} characters, text up to ${r.items.text} in all` : '; no items');
  };
  return 'You arrange the text of an existing web page into page sections. You do not write or change any words. '
    + 'The page is given as numbered blocks. Reply with ONLY a JSON object (no prose, no code fences): '
    + '{"sections":[{"type":"hero","heading":1,"body":[2,3],"button":4},{"type":"cards","heading":5,"items":[{"title":6,"text":[7]}]}]}. '
    + 'Every heading, title and button is ONE block number; every body and text is a list of block numbers in reading order. Never put words where a number belongs. '
    + `Use each block at most once, keep the page's order, and use every block that belongs to the page's message. Leave out only site furniture, such as cookie notices. At most ${MAX.sections} sections.\n`
    + `Section types:\n${KINDS.map(line).join('\n')}`;
}

/** The numbered blocks, fenced: the page is a stranger's text. */
export function importPrompt(blocks: readonly SourceBlock[]): string {
  return fenceUntrustedBlock(blocks.map((b, i) => `[${i + 1}] ${b.kind}: ${b.text}`).join('\n'), 'a web page being imported');
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function parseReply(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

/** Blocks as one text: list items on their own lines, everything else as paragraphs. */
function joined(blocks: readonly SourceBlock[], markdown: boolean): string {
  if (!markdown) return blocks.map((b) => b.text).join(' ');
  return blocks.map((b, i) => {
    const own = b.kind === 'item' ? `- ${b.text}` : b.kind === 'heading' || b.kind === 'question' ? `### ${b.text}` : b.text;
    return i === 0 ? own : `${b.kind === 'item' && blocks[i - 1]?.kind === 'item' ? '\n' : '\n\n'}${own}`;
  }).join('');
}

function sectionOf(kind: Kind, t: { heading: string; body: string; button: string; items: { title: string; text: string }[] }): Section {
  const heading = t.heading ? { heading: t.heading } : {};
  const lede = t.body ? { lede: t.body } : {};
  const sub = t.body ? { subheading: t.body } : {};
  const data: Record<Kind, () => Record<string, unknown>> = {
    hero: () => ({ ...heading, ...sub, ...(t.button ? { ctaLabel: t.button } : {}) }),
    text: () => ({ ...heading, text: t.body }),
    cards: () => ({ ...heading, ...lede, layout: 'cards', columns: t.items }),
    faq: () => ({ ...heading, ...lede, items: t.items.map((i) => ({ q: i.title, a: i.text })) }),
    cta: () => ({ ...heading, ...sub, label: t.button }),
  };
  return validateSection({ type: KIND_RULES[kind].cms, data: data[kind]() });
}

/**
 * Check an answer and build its sections. Closed-world: an unknown kind, field, value or
 * block number is a finding, never dropped. `findings` empty means `sections` is usable.
 */
export function arrange(reply: unknown, blocks: readonly SourceBlock[]): { sections: ArrangedSection[]; findings: string[] } {
  if (!isObj(reply) || !Array.isArray(reply.sections)) return { sections: [], findings: ['the reply must be a JSON object with a "sections" list'] };
  const findings: string[] = [];
  if (Object.keys(reply).length > 1) findings.push('the reply holds only "sections"');
  if (reply.sections.length === 0 || reply.sections.length > MAX.sections) findings.push(`sections has ${reply.sections.length} entries; it needs 1 to ${MAX.sections}`);
  const used = new Set<number>();
  const sections: ArrangedSection[] = [];

  const take = (v: unknown, at: string): SourceBlock | null => {
    const block = typeof v === 'number' && Number.isInteger(v) ? blocks[v - 1] : undefined;
    if (typeof v !== 'number' || !block) { findings.push(`${at} must be a block number from 1 to ${blocks.length}; it cannot hold words`); return null; }
    if (used.has(v)) { findings.push(`${at} uses block ${v} again`); return null; }
    used.add(v);
    return block;
  };
  const takeMany = (v: unknown, at: string): SourceBlock[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) { findings.push(`${at} must be a list of block numbers`); return []; }
    return v.flatMap((n, i) => take(n, `${at}[${i}]`) ?? []);
  };
  const fits = (text: string, max: number, at: string): string => {
    if (text.length > max) findings.push(`${at} is ${text.length} characters; the limit is ${max}`);
    return text;
  };

  reply.sections.slice(0, MAX.sections).forEach((raw: unknown, i) => {
    const at = `sections[${i}]`;
    if (!isObj(raw)) { findings.push(`${at} must be an object`); return; }
    const kind = KINDS.find((k) => k === raw.type);
    if (!kind) { findings.push(`${at}.type must be one of ${KINDS.join(', ')}`); return; }
    if (kind === 'hero' && i > 0) findings.push(`${at} is a hero; only the first section can be one`);
    const rule = ruleOf(kind);
    const before = new Set(used);
    const errorsBefore = findings.length;
    for (const k of Object.keys(raw)) {
      if (!FIELDS.includes(k) || (k === 'body' && !rule.body) || (k === 'button' && !rule.button) || (k === 'items' && !rule.items)) findings.push(`${at}.${k} is not a field of a ${kind} section`);
    }
    const has = (v: unknown): boolean => v !== undefined && v !== null;
    const heading = has(raw.heading) ? fits(take(raw.heading, `${at}.heading`)?.text ?? '', rule.heading.max, `${at}.heading`) : '';
    if (rule.heading.required && !has(raw.heading)) findings.push(`${at}.heading is missing`);
    const body = rule.body ? fits(joined(takeMany(raw.body, `${at}.body`), kind === 'text'), rule.body.max, `${at}.body`) : '';
    if (rule.body?.required && !body) findings.push(`${at}.body is missing or empty`);
    const button = rule.button && has(raw.button) ? fits(take(raw.button, `${at}.button`)?.text ?? '', MAX.label, `${at}.button`) : '';
    if (rule.button?.required && !has(raw.button)) findings.push(`${at}.button is missing`);
    const items: { title: string; text: string }[] = [];
    if (rule.items) {
      const list = rule.items;
      const given: unknown[] = Array.isArray(raw.items) ? raw.items : [];
      if (given.length < list.min || given.length > list.max) findings.push(`${at}.items has ${given.length} entries; a ${kind} section needs ${list.min} to ${list.max}`);
      given.slice(0, list.max).forEach((it, n) => {
        const path = `${at}.items[${n}]`;
        if (!isObj(it)) { findings.push(`${path} must be an object`); return; }
        for (const k of Object.keys(it)) if (k !== 'title' && k !== 'text') findings.push(`${path}.${k} is not a field of an item`);
        const title = fits(take(it.title, `${path}.title`)?.text ?? '', list.title, `${path}.title`);
        const text = fits(joined(takeMany(it.text, `${path}.text`), false), list.text, `${path}.text`);
        if (!text) findings.push(`${path}.text is missing or empty`);
        items.push({ title, text });
      });
    }
    if (findings.length === errorsBefore) sections.push({ section: sectionOf(kind, { heading, body, button, items }), blocks: [...used].filter((n) => !before.has(n)).map((n) => n - 1) });
  });

  if (findings.length === 0) {
    const size = (ns: Iterable<number>): number => [...ns].reduce((sum, n) => sum + (blocks[n - 1]?.text.length ?? 0), 0);
    if (size(used) < MIN_KEPT * size(blocks.map((_, n) => n + 1))) {
      const missing = blocks.flatMap((_, n) => (used.has(n + 1) ? [] : [n + 1])).slice(0, 60);
      findings.push(`more than half of the page's text was left out; place these blocks too: ${missing.join(', ')}`);
    }
  }
  return { sections, findings };
}

/** No AI: each heading starts a text section holding what follows it. */
export function arrangeInOrder(blocks: readonly SourceBlock[]): ArrangedSection[] {
  interface Group { heading: string; body: number[] }
  const textOf = (ns: readonly number[]): string => joined(ns.flatMap((n) => blocks[n] ?? []), true);
  const groups: (Group & { all: number[] })[] = [];
  blocks.forEach((b, n) => {
    const last = groups[groups.length - 1];
    const starts = b.kind === 'heading' && b.text.length <= MAX.heading;
    if (last && !starts && textOf([...last.body, n]).length <= MAX.markdown) { last.body.push(n); last.all.push(n); return; }
    // Two headings in a row: the first stays as a line of text, because a section needs a body.
    if (last && starts && last.body.length === 0 && last.heading) { last.body = [...last.all]; last.heading = ''; }
    groups.push(starts ? { heading: b.text, body: [], all: [n] } : { heading: '', body: [n], all: [n] });
  });
  const tail = groups[groups.length - 1];
  if (tail && tail.body.length === 0) { tail.body = [...tail.all]; tail.heading = ''; }
  // More groups than a page holds: neighbours share a section, headings kept as sub-headings.
  while (groups.length > MAX.sections) {
    let best = -1;
    let size = Infinity;
    for (let i = 0; i + 1 < groups.length; i += 1) {
      const joinedSize = textOf([...(groups[i]?.body ?? []), ...(groups[i + 1]?.all ?? [])]).length;
      if (joinedSize < size) { best = i; size = joinedSize; }
    }
    const a = groups[best];
    const b = groups[best + 1];
    if (!a || !b || size > MAX.markdown) break;
    a.body.push(...b.all);
    a.all.push(...b.all);
    groups.splice(best + 1, 1);
  }
  return groups.slice(0, MAX.sections).map((g) => ({ section: sectionOf('text', { heading: g.heading, body: textOf(g.body), button: '', items: [] }), blocks: g.all }));
}

export type Arrangement = { sections: ArrangedSection[]; arranged: 'by_ai' } | { sections: ArrangedSection[]; arranged: 'in_order'; reason: 'no_ai' | 'too_long' };

/** Arrange the blocks with one AI call and one repair, or in order when there is no AI. */
export async function mapBlocks(input: { tenantId: string; userId: string; blocks: readonly SourceBlock[] }): Promise<Arrangement> {
  const { blocks } = input;
  const inOrder = (reason: 'no_ai' | 'too_long'): Arrangement => ({ sections: arrangeInOrder(blocks), arranged: 'in_order', reason });
  if (blocks.length > IMPORT_AI_LIMITS.blocks || blocks.reduce((n, b) => n + b.text.length, 0) > IMPORT_AI_LIMITS.chars) return inOrder('too_long');
  const dispatch = await resolveHeadlessAi(input.tenantId, 'text', { featureId: 'cms', actingSubject: input.userId });
  if (!dispatch) return inOrder('no_ai');
  // Null when the provider failed: that is "no AI right now", and the page still comes in.
  const ask = async (messages: readonly ChatMessage[]): Promise<string | null> => {
    try {
      return await dispatch(messages, { maxTokens: IMPORT_AI_LIMITS.maxTokens, signal: AbortSignal.timeout(IMPORT_AI_LIMITS.timeoutMs) });
    } catch (err) {
      log.warn('page_import_ai_failed', { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  };
  const messages: ChatMessage[] = [{ role: 'system', content: importRules() }, { role: 'user', content: importPrompt(blocks) }];
  const first = await ask(messages);
  if (first === null) return inOrder('no_ai');
  let result = arrange(parseReply(first), blocks);
  if (result.findings.length > 0) {
    const second = await ask([...messages, { role: 'assistant', content: first }, {
      role: 'user', content: `Your reply cannot be used:\n- ${result.findings.slice(0, 20).join('\n- ')}\nReply again with ONLY the corrected JSON object. Use block numbers, never words.`,
    }]);
    if (second === null) return inOrder('no_ai');
    result = arrange(parseReply(second), blocks);
    if (result.findings.length > 0) {
      log.warn('page_import_unusable', { findings: result.findings.length });
      throw new OpenwopError('page_import_invalid', 'The page could not be arranged into sections. Try again.', 502, { repairAttempted: true });
    }
    log.info('page_import_repaired', { sections: result.sections.length });
  }
  return { sections: result.sections, arranged: 'by_ai' };
}

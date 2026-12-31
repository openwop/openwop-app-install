/**
 * ADR 1368 D3 — the assistant suggests changes to an open page; a person applies them.
 *
 * Suggesting checks every change against the stored page and the page's own rules, and
 * fails with the change it could not take: a suggestion is never stored with parts missing.
 * Accepting applies the chosen changes through `savePage`, which the route builds from the
 * same rules as any other save by that person.
 */
import { createHash, randomUUID } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { fieldAt, getField, setField, type SectionField } from './cmsSectionFields.js';
import { getContentLanguageSettings, getPage, MAX_PAGE_SECTIONS, SECTION_TYPES, validateSection, type Page, type Section, type SectionType } from './cmsService.js';
import { keeping } from './cmsText.js';
import { getProposal, keepProposal, openProposals, PROPOSAL_DAYS, proposals, type PageProposal, type ProposalChange, type ProposalItem } from './proposalStore.js';

export const MAX_CHANGES = 40;
export const MAX_SECTION_CHANGES = 10;
const MAX_SUMMARY = 400;

const bad = (message: string, details: Record<string, unknown>): OpenwopError => new OpenwopError('validation_error', message, 400, details);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const line = (v: unknown, max: number): string => str(v).replace(/\s+/g, ' ').trim().slice(0, max);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** A field as the assistant reads and writes it: text as it is, anything else as JSON, nothing as ''. */
export const asText = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));

/** The value a field takes, from the text the assistant sent. */
function valueFor(field: SectionField, text: string): unknown {
  if (text === '') return undefined;
  if (field.kind === 'flag') {
    if (text !== 'true' && text !== 'false') throw new Error('it takes "true" or "false"');
    return text === 'true';
  }
  if (field.kind === 'number' || field.kind === 'fraction' || field.kind === 'count') {
    const n = Number(text);
    if (!Number.isFinite(n)) throw new Error('it takes a number');
    return n;
  }
  if (field.kind === 'list' || field.kind === 'values' || field.kind === 'object' || field.kind === 'devices') {
    try { return JSON.parse(text) as unknown; } catch { throw new Error('it takes JSON'); }
  }
  return text;
}

/** The first part of `given` that the page's rules did not keep as written, or null. A
 *  picture or file must be one the page already uses: the assistant cannot know another. */
function lostAt(type: string, given: unknown, kept: unknown, path: string, pageText: string): string | null {
  if (Array.isArray(given)) {
    if (!Array.isArray(kept) || kept.length !== given.length) return path;
    for (const [i, g] of given.entries()) { const lost = lostAt(type, g, kept[i], `${path}/${i}`, pageText); if (lost) return lost; }
    return null;
  }
  if (typeof given === 'object' && given !== null) {
    if (typeof kept !== 'object' || kept === null) return path || '(section)';
    for (const [k, g] of Object.entries(given)) { const lost = lostAt(type, g, (kept as Record<string, unknown>)[k], path ? `${path}/${k}` : k, pageText); if (lost) return lost; }
    return null;
  }
  if (typeof given === 'string') {
    const kind = fieldAt(type, path)?.kind;
    if ((kind === 'image' || kind === 'media') && given && !pageText.includes(JSON.stringify(given))) return path;
    return given.trim() === asText(kept).trim() ? null : path;
  }
  return given === kept ? null : path;
}

export interface ProposeInput { summary?: unknown; changes?: unknown; sections?: unknown }
const rows = (v: unknown, max: number, field: string): Record<string, unknown>[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) throw bad(`\`${field}\` must be a list of at most ${max}.`, { field });
  return v.map((x: unknown, i) => {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) throw bad(`\`${field}[${i}]\` must be an object.`, { field: `${field}[${i}]` });
    return x as Record<string, unknown>;
  });
};

/** Check a suggestion against the page as it is stored. Throws at the first change that cannot be made. */
export function readProposal(page: Page, input: ProposeInput, baseLocale: string): ProposalChange[] {
  const byId = new Map(page.sections.map((s) => [s.sectionId, s] as const));
  const pageText = JSON.stringify(page.sections);
  const own = (raw: unknown, field: string): Section => {
    const s = byId.get(str(raw));
    if (!s) throw bad(`${field}: this page has no section with that \`sectionId\`. Read the page again.`, { field, reason: 'section_not_found' });
    return s;
  };
  const place = (raw: unknown, field: string): { afterSectionId?: string } => {
    if (raw === undefined || raw === null) return {};
    if (raw === '') return { afterSectionId: '' };
    return { afterSectionId: own(raw, field).sectionId };
  };

  const out: ProposalChange[] = rows(input.changes, MAX_CHANGES, 'changes').map((c, i) => {
    const field = `changes[${i}]`;
    const s = own(c.sectionId, field);
    if (s.ref) throw bad(`${field}: a shared section is changed in its own editor, not on this page.`, { field, reason: 'shared_section' });
    const path = str(c.path);
    const known = fieldAt(s.type, path);
    if (!known) throw bad(`${field}: \`${path.slice(0, 120)}\` is not a field of a ${s.type} section. List that section type's fields first.`, { field, reason: 'unknown_field' });
    if (typeof c.value !== 'string' || typeof c.expected !== 'string') throw bad(`${field}: \`expected\` and \`value\` are required strings.`, { field });
    const from = getField(s.data, path);
    if (asText(from).trim() !== c.expected.trim()) throw bad(`${field}: \`expected\` is not what the page says now. Read the page again.`, { field, reason: 'changed_since', current: asText(from).slice(0, 2000) });
    let to: unknown;
    try { to = valueFor(known, c.value); } catch (err) { throw bad(`${field}: ${err instanceof Error ? err.message : 'the value does not fit the field'}.`, { field, reason: 'wrong_kind' }); }
    const data = setField(s.data, path, to);
    if (!data) throw bad(`${field}: there is nothing at \`${path}\`. To change how many entries a list has, change the whole list.`, { field, reason: 'no_such_place' });
    let kept: unknown;
    try { kept = getField(keeping(() => validateSection(s, ''), () => validateSection({ ...s, data }, baseLocale, page.tenantId)).data, path); } catch (err) {
      if (err instanceof OpenwopError) throw bad(`${field}: ${err.message}`, { field, reason: 'refused' });
      throw err;
    }
    const lost = to === undefined ? null : lostAt(s.type, to, kept, path, pageText);
    if (lost) throw bad(`${field}: the page would not keep \`${lost}\` as written. Check its kind and its longest length.`, { field, reason: 'not_kept', path: lost });
    if (same(from, kept)) throw bad(`${field}: that is what the page already says.`, { field, reason: 'no_change' });
    return { kind: 'field', sectionId: s.sectionId, path, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to: kept } : {}) };
  });

  let count = page.sections.length;
  for (const [i, c] of rows(input.sections, MAX_SECTION_CHANGES, 'sections').entries()) {
    const field = `sections[${i}]`;
    if (c.op === 'add') {
      const type = str(c.type);
      if (!SECTION_TYPES.includes(type as SectionType)) throw bad(`${field}: \`type\` must be one of: ${SECTION_TYPES.join(', ')}.`, { field });
      if (typeof c.data !== 'object' || c.data === null || Array.isArray(c.data)) throw bad(`${field}: \`data\` must be an object.`, { field });
      let made: Section;
      try { made = validateSection({ type, data: c.data, sectionId: `sec:${randomUUID()}` }, baseLocale, page.tenantId); } catch (err) {
        if (err instanceof OpenwopError) throw bad(`${field}: ${err.message}`, { field, reason: 'refused' });
        throw err;
      }
      const lost = lostAt(type, c.data, made.data, '', pageText);
      if (lost) throw bad(`${field}: the page would not keep \`${lost}\` as written.`, { field, reason: 'not_kept', path: lost });
      count += 1;
      if (count > MAX_PAGE_SECTIONS) throw bad(`${field}: a page holds at most ${MAX_PAGE_SECTIONS} sections.`, { field, reason: 'page_full' });
      out.push({ kind: 'add', section: { sectionId: made.sectionId, type, data: made.data }, ...place(c.afterSectionId, field) });
    } else if (c.op === 'move') {
      const s = own(c.sectionId, field);
      const to = place(c.afterSectionId, field);
      if (to.afterSectionId === s.sectionId) throw bad(`${field}: a section cannot go after itself.`, { field });
      out.push({ kind: 'move', sectionId: s.sectionId, ...to });
    } else if (c.op === 'remove') {
      const s = own(c.sectionId, field);
      out.push({ kind: 'remove', sectionId: s.sectionId, from: s.data });
    } else throw bad(`${field}: \`op\` must be add, move or remove.`, { field });
  }
  if (out.length === 0) throw bad('Send at least one change.', { reason: 'empty' });
  return out;
}

export async function propose(page: Page, input: ProposeInput, by: { userId: string; agentId?: string }): Promise<PageProposal> {
  const summary = line(input.summary, MAX_SUMMARY);
  if (!summary) throw bad('`summary` is required: say in one sentence what the changes do.', { field: 'summary' });
  const { baseLocale } = await getContentLanguageSettings(page.tenantId, page.orgId);
  const changes = readProposal(page, input, baseLocale);
  const reasons = [...rows(input.changes, MAX_CHANGES, 'changes'), ...rows(input.sections, MAX_SECTION_CHANGES, 'sections')].map((c) => line(c.reason, 300));
  // The same suggestion sent twice is one: its id comes from what was asked for.
  const proposalId = `prop-${createHash('sha256').update(JSON.stringify([page.tenantId, page.pageId, page.version, by.userId, input])).digest('hex').slice(0, 32)}`;
  const now = Date.now();
  const row: PageProposal = {
    proposalId, tenantId: page.tenantId, orgId: page.orgId, pageId: page.pageId, userId: by.userId, ...(by.agentId ? { agentId: by.agentId } : {}), summary,
    items: changes.map((c, i) => ({ ...c, id: `c${i + 1}`, state: 'open', ...(reasons[i] ? { reason: reasons[i] } : {}) })),
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + PROPOSAL_DAYS * 86_400_000).toISOString(),
  };
  await keepProposal(row);
  return row;
}

/** Whether the page no longer says what this change was written against. */
export function outOfDate(sections: readonly Section[], c: ProposalChange): boolean {
  const at = (id: string): Section | undefined => sections.find((s) => s.sectionId === id);
  const placeGone = 'afterSectionId' in c && !!c.afterSectionId && !at(c.afterSectionId);
  if (c.kind === 'add') return placeGone || !!at(c.section.sectionId);
  const s = at(c.sectionId);
  if (!s) return true;
  if (c.kind === 'field') return !!s.ref || !same(getField(s.data, c.path), c.from);
  return c.kind === 'move' ? placeGone : !same(s.data, c.from);
}

const ORDER: readonly ProposalChange['kind'][] = ['field', 'add', 'move', 'remove'];
function apply(sections: readonly Section[], c: ProposalChange): Section[] {
  const put = (list: readonly Section[], s: Section, after: string | undefined): Section[] => {
    const at = after === undefined ? list.length : after === '' ? 0 : list.findIndex((x) => x.sectionId === after) + 1;
    return [...list.slice(0, at), s, ...list.slice(at)];
  };
  if (c.kind === 'add') return put(sections, c.section as Section, c.afterSectionId);
  if (c.kind === 'remove') return sections.filter((s) => s.sectionId !== c.sectionId);
  if (c.kind === 'move') {
    const s = sections.find((x) => x.sectionId === c.sectionId)!;
    return put(sections.filter((x) => x !== s), s, c.afterSectionId);
  }
  return sections.map((s) => {
    if (s.sectionId !== c.sectionId) return s;
    const data = setField(s.data, c.path, c.to);
    if (!data) throw new OpenwopError('conflict', 'Two of these changes cannot be made together. Accept them one at a time.', 409, { reason: 'overlap', changes: [c.path] });
    return { ...s, data };
  });
}

export type ProposalView = Omit<PageProposal, 'tenantId' | 'orgId' | 'userId' | 'items'> & { items: (ProposalItem & { outOfDate?: true })[] };
export function proposalView(p: PageProposal, page: Page): ProposalView {
  const { tenantId: _t, orgId: _o, userId: _u, items, ...rest } = p;
  return { ...rest, items: items.map((i) => (i.state === 'open' && outOfDate(page.sections, i) ? { ...i, outOfDate: true as const } : i)) };
}

export async function listProposals(tenantId: string, orgId: string, pageId: string, userId: string): Promise<ProposalView[]> {
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  return (await openProposals(tenantId, orgId, pageId, userId)).map((p) => proposalView(p, page));
}

/** Accept some changes and refuse others. Nothing is written if one of the accepted ones is
 *  out of date: the person sees which, and decides again. */
export async function decideProposal(
  who: { tenantId: string; orgId: string; userId: string }, pageId: string, proposalId: string,
  choice: { accept: readonly string[]; reject: readonly string[] },
  savePage: (page: Page, sections: Section[], proposal: PageProposal) => Promise<Page | null>,
): Promise<{ page: Page; proposal: ProposalView }> {
  const gone = (): OpenwopError => new OpenwopError('not_found', 'These suggestions are no longer here.', 404, { proposalId });
  const row = await getProposal(who.tenantId, who.orgId, pageId, who.userId, proposalId);
  let page = await getPage(who.tenantId, who.orgId, pageId);
  if (!row || !page) throw gone();
  const open = new Set(row.items.filter((i) => i.state === 'open').map((i) => i.id));
  const picked = [...choice.accept, ...choice.reject];
  if (picked.length === 0 || new Set(picked).size !== picked.length || picked.some((i) => !open.has(i))) {
    throw bad('Name each open change once, to accept or to reject.', { reason: 'unknown_change' });
  }
  if (choice.accept.length > 0) {
    const chosen = row.items.filter((i) => choice.accept.includes(i.id));
    // Against the page as it is, before any of them is applied: two changes may touch one list.
    const late = chosen.filter((c) => outOfDate(page!.sections, c)).map((c) => c.id);
    if (late.length > 0) throw new OpenwopError('conflict', 'The page changed since these were suggested, so they were not applied.', 409, { reason: 'out_of_date', changes: late });
    // Removals last, so a section that another change names is still there.
    const sections = [...chosen].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)).reduce<Section[]>(apply, [...page.sections]);
    const saved = await savePage(page, sections, row);
    if (!saved) throw gone();
    page = saved;
  }
  const next: PageProposal = { ...row, items: row.items.map((i) => (choice.accept.includes(i.id) ? { ...i, state: 'accepted' } : choice.reject.includes(i.id) ? { ...i, state: 'rejected' } : i)) };
  if (next.items.some((i) => i.state === 'open')) await proposals.put(next);
  else await proposals.delete(row.proposalId);
  return { page, proposal: proposalView(next, page) };
}

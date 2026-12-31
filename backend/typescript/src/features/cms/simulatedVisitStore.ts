/**
 * ADR 1377 item 20 — simulated visitors: a model plays a named kind of visitor, tries one
 * task on a page as it is now (a draft too), and says where it got to.
 *
 * What it is not: a visit. These rows live in their own store, are never read by Analytics,
 * and every answer that carries them says `simulated: true`. Nothing is clicked or sent: the
 * page is read as text (`host/visitorReadingPort.ts`) and a form is only described.
 *
 * The run is the chain `cms.try-as-visitors` over two nodes of `feature.cms.nodes`.
 * `cmsService.ts` imports this file for its page delete, so it imports nothing from there.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePlainClassExpiry } from '../../host/plainClassExpiry.js';
import { takeShared } from '../../host/sharedRateLimit.js';
import type { ReadingScreen, VisitorReading } from '../../host/visitorReadingPort.js';
import { OpenwopError } from '../../types.js';

export const SIMULATED_VISITORS_TOGGLE = 'cms-simulated-visitors';

/** The visitors a person can choose, and what the model is told about each. */
export const VISITOR_TYPES = {
  first_time: 'You have never heard of this company. You arrived from a search result and want to know quickly whether this is for you.',
  in_a_hurry: 'You are on a phone, between two other things. You skim headings and buttons, read very little text, and give up as soon as something is slow to find.',
  careful_buyer: 'You are deciding for your company. You want proof, exact terms and who is behind this before you leave any details.',
  price_checker: 'You compare several providers. You want to know what it costs and what is included. Vague prices make you leave.',
  screen_reader: 'You use a screen reader and a keyboard. You move by headings and links, so you rely on what they say. Pictures without a description tell you nothing.',
} as const;
export type VisitorType = keyof typeof VISITOR_TYPES;
/** What each one has in front of them: a section hidden on that screen is not there for them. */
export const SCREENS: Record<VisitorType, ReadingScreen> = { first_time: 'desktop', in_a_hurry: 'mobile', careful_buyer: 'desktop', price_checker: 'desktop', screen_reader: 'desktop' };
/** The bound on cost: visitors in a run, pages each may open, and one repair a page. */
export const MAX_VISITORS = 5;
export const MAX_PAGES_EACH = 3;
export const TASK_MAX = 300;
/** Tries a workspace may start in an hour. LOCKSTEP with `TRIES_PER_HOUR` in the frontend's
 *  `simulatedVisitClient.ts`, which says it to people. */
export const TRIES_PER_HOUR = 20;
const KEPT_PER_PAGE = 10;
const RETENTION_DAYS = 180;

/** Take one of the workspace's tries for this hour, counted over all its organisations and all
 *  servers. A counter that cannot be read refuses too: a try spends the workspace's AI money. */
export async function takeTry(tenantId: string): Promise<boolean> {
  return (await takeShared({ scope: 'cms.simulated-visits', key: tenantId, limit: TRIES_PER_HOUR, windowS: 3_600, failure: 'closed' })).allowed;
}

/** `done`: found what the task asked for. `stopped`: gave up, and where. `left`: went on to
 *  another website, where nothing is read. `limited`: one of our
 *  own limits ended or narrowed the try, so it is neither. `failed`: the model gave no usable
 *  answer, so nothing is known about this visitor. */
export type VisitOutcome = 'done' | 'stopped' | 'left' | 'limited' | 'failed';
export interface SimulatedPage {
  pageId: string; title: string;
  /** Where the visitor looked, in order, and what they thought there. */
  looked: Array<{ part: number; thought: string }>;
  /** The link they chose to go on to the next page. */
  opened?: string;
  /** The words of the page when it was read (`visitorPage.ts` `pageMark`), to say later that
   *  it has changed. Results from before this have none. */
  mark?: string;
  /** Reached by a link, and not published then: real visitors could not have opened it. */
  unpublished?: true;
}
export interface SimulatedTry {
  /** Which kind of visitor the AI played. */
  played: VisitorType;
  outcome: VisitOutcome;
  pages: SimulatedPage[];
  /** A page was too long to be read whole: its long texts were shortened. */
  cut?: true;
  /** The visitor wanted to open another page after the last one a try may open. */
  pageLimit?: true;
  /** The visitor wanted to follow a link that cannot be read here (`ReadingAction.notReadable`). */
  linkLimit?: true;
  /** `wouldUse` leads to a page that does not exist, so the visitor stopped there. */
  deadLink?: true;
  /** `wouldUse` leads to this other website. */
  leavesTo?: string;
  /** Why it ended, in the visitor's words; for `failed`, a code. */
  reason: string;
  /** The words on the page it ended at, exactly as they stand there. */
  quote?: string;
  /** The button, link or form that would have been used. Nothing was sent. */
  wouldUse?: string;
  /** `wouldUse` sends a form, so "done" means it would have been sent. */
  sendsForm?: true;
  /** The section the visitor looked at last, as it stands on the last page read. Empty: the
   *  menu, the footer, or a section that is gone since. */
  at?: { sectionId?: string; n?: number; heading?: string };
}
/** As a run hands it over: `section` is the id of the section looked at last. */
export type HandedTry = Omit<SimulatedTry, 'at' | 'sendsForm'> & { section?: string };
/** Fewer words are found on nearly any page, so they say nothing about where one stopped.
 *  Chinese, Japanese and Thai have no spaces between words: six letters there. The same rule
 *  is in the node pack's `tooShort`. */
const QUOTE_MIN_WORDS = 3;
const tooShort = (said: string): boolean => said.split(' ').length < QUOTE_MIN_WORDS && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]{6}/u.test(said);
export interface SimulatedVisit {
  visitId: string; tenantId: string; orgId: string; pageId: string;
  /** The page version that was read. */
  version: number;
  task: string;
  tries: SimulatedTry[];
  createdAt: string;
}

const id = { type: 'string', minLength: 1 };
const visits = new DurableCollection<SimulatedVisit>('cms:simulated-visit', (v) => v.visitId, undefined, (v) => v.tenantId);
declarePlainClassExpiry('cms:simulated-visit'); // a row points at nothing outside itself
declareCollection('cms:simulated-visit', {
  owner: 'cms', description: 'What simulated visitors did on one page when asked to try a task: made up by a model, about no real person, and never part of analytics', tenantKey: 'indexed',
  pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: RETENTION_DAYS },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['visitId', 'tenantId', 'orgId', 'pageId', 'version', 'task', 'tries', 'createdAt'],
    properties: { visitId: id, tenantId: id, orgId: id, pageId: id, version: { type: 'integer' }, task: id, tries: { type: 'array', items: { type: 'object' } }, createdAt: id },
  },
});

const bad = (message: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field: 'tries' });
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The tries of a run, checked again where they are stored: a step in between may be anyone's. */
export function cleanTries(raw: unknown): HandedTry[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_VISITORS) throw bad(`\`tries\` must be a list of 1 to ${MAX_VISITORS}.`);
  return raw.map((r: unknown): HandedTry => {
    const v = obj(r);
    const played = (Object.keys(VISITOR_TYPES) as VisitorType[]).find((t) => t === v.played);
    const outcome = (['done', 'stopped', 'left', 'limited', 'failed'] as const).find((o) => o === v.outcome);
    const reason = text(v.reason, 600);
    if (!played || !outcome || !reason) throw bad('Each try needs a known `played`, an `outcome` and a `reason`.');
    const pages = (Array.isArray(v.pages) ? v.pages : []).slice(0, MAX_PAGES_EACH).map((p: unknown): SimulatedPage => {
      const o = obj(p);
      return {
        pageId: text(o.pageId, 200), title: text(o.title, 200),
        looked: (Array.isArray(o.looked) ? o.looked : []).slice(0, 8).map((l: unknown) => ({ part: Number(obj(l).part) || 0, thought: text(obj(l).thought, 400) })),
        ...(text(o.opened, 200) ? { opened: text(o.opened, 200) } : {}),
        ...(o.unpublished === true ? { unpublished: true as const } : {}),
        ...(/^[0-9a-f]{32}$/.test(text(o.mark, 40)) ? { mark: text(o.mark, 40) } : {}),
      };
    });
    if (outcome !== 'failed' && pages.length === 0) throw bad('A visitor that read no page has no result.');
    const limits = { ...(v.cut === true ? { cut: true as const } : {}), ...(v.pageLimit === true ? { pageLimit: true as const } : {}), ...(v.linkLimit === true ? { linkLimit: true as const } : {}) };
    return { played, outcome: judged(outcome, limits), pages, reason, ...limits, ...(text(v.quote, 400) ? { quote: text(v.quote, 400) } : {}), ...(text(v.wouldUse, 200) ? { wouldUse: text(v.wouldUse, 200) } : {}), ...(text(v.leavesTo, 260) ? { leavesTo: text(v.leavesTo, 260) } : {}), ...(v.deadLink === true ? { deadLink: true as const } : {}), ...(typeof v.section === 'string' ? { section: text(v.section, 200) } : {}) };
  });
}

/** A try that met one of our limits says nothing sure about the page, however it ended. */
const judged = (outcome: VisitOutcome, limits: Pick<SimulatedTry, 'cut' | 'pageLimit' | 'linkLimit'>): VisitOutcome =>
  (outcome === 'failed' ? outcome : limits.cut || limits.pageLimit || limits.linkLimit ? 'limited' : outcome === 'limited' ? 'stopped' : outcome);

const squash = (s: string): string => s.replace(/\[([^\]]*)\]\(a\d+\)/g, '$1').replace(/\s+/g, ' ').trim().toLowerCase();
/** The screen shows `quote` and `wouldUse` as words of the page, so they are looked up on the
 *  page again before they are kept: the node checks its own model, but any workflow can call
 *  the surface. Words that are not there (or no longer, when the page changed meanwhile) are
 *  left out; the rest of the try stands. The heading of the last section, and whether the
 *  action sends a form, are read from the page and never taken from the run. A last page that
 *  was read shortened marks the try, whether the run says so or not. The page is read on the
 *  screen that visitor has. A visitor who would use a link to another website has left, and
 *  did not give up; without such a link on the page nobody is said to have left. One who would use
 *  a link to a page that does not exist has stopped, whatever else met a limit: that is the page's. */
export async function onlyWordsOnPage(tries: HandedTry[], read: (pageId: string, screen: ReadingScreen) => Promise<VisitorReading | null>): Promise<SimulatedTry[]> {
  const out: SimulatedTry[] = [];
  for (const { quote, wouldUse, leavesTo, deadLink, section, ...rest } of tries) {
    const page = rest.outcome !== 'failed' || quote || wouldUse || section !== undefined ? await read(rest.pages.at(-1)?.pageId ?? '', SCREENS[rest.played]) : null;
    const said = squash(quote ?? '');
    const used = page?.actions.filter((a) => a.label.trim().slice(0, 200) === wouldUse) ?? [];
    const leaves = leavesTo !== undefined && used.some((a) => a.leavesTo === leavesTo);
    const outcome = leaves && rest.outcome === 'stopped' ? 'left' : rest.outcome === 'left' && !leaves ? 'limited' : rest.outcome;
    const dead = deadLink === true && rest.outcome !== 'failed' && used.some((a) => a.missing);
    out.push({
      ...rest,
      outcome: dead ? 'stopped' : page?.cut ? judged(outcome, { cut: true }) : outcome,
      ...(page?.cut ? { cut: true as const } : {}),
      ...(leaves ? { leavesTo } : {}),
      ...(dead ? { deadLink: true as const } : {}),
      ...(quote && !tooShort(said) && page?.parts.some((p) => squash(p.text).includes(said)) ? { quote } : {}),
      ...(wouldUse && used.length > 0 ? { wouldUse, ...(used.every((a) => a.kind === 'form') ? { sendsForm: true as const } : {}) } : {}),
      ...(section === undefined ? {} : { at: page?.parts.find((p) => p.section?.sectionId === section)?.section ?? {} }),
    });
  }
  return out;
}

/** The pages of a try whose words are not what the visitors read any more, by name; or null
 *  for a result from before pages were marked, where only the first page's version is known. */
export function changedSince(tries: readonly SimulatedTry[], now: ReadonlyMap<string, string | null>): string[] | null {
  const pages = tries.flatMap((t) => t.pages);
  if (!pages.some((p) => p.mark)) return null;
  return [...new Map(pages.filter((p) => p.mark && p.mark !== now.get(p.pageId)).map((p) => [p.pageId, p.title])).values()];
}

/** Newest first. */
export async function listSimulatedVisits(tenantId: string, orgId: string, pageId: string): Promise<SimulatedVisit[]> {
  return (await visits.listForTenantIndexed(tenantId)).filter((v) => v.tenantId === tenantId && v.orgId === orgId && v.pageId === pageId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.visitId.localeCompare(b.visitId));
}
/** Keep one run's result. The id comes from the run, so a second delivery stores nothing new. */
export async function keepSimulatedVisit(row: Omit<SimulatedVisit, 'createdAt'>): Promise<SimulatedVisit> {
  const known = await visits.get(row.visitId);
  if (known) {
    if (known.tenantId !== row.tenantId || known.orgId !== row.orgId || known.pageId !== row.pageId) throw new OpenwopError('conflict', 'That result belongs to another page.', 409, {});
    return known;
  }
  const kept: SimulatedVisit = { ...row, createdAt: new Date().toISOString() };
  await visits.put(kept);
  for (const old of (await listSimulatedVisits(row.tenantId, row.orgId, row.pageId)).slice(KEPT_PER_PAGE)) await visits.delete(old.visitId);
  return kept;
}
export async function deleteSimulatedVisitsWhere(tenantId: string, gone: (v: SimulatedVisit) => boolean): Promise<number> {
  let n = 0;
  for (const v of await visits.listForTenantIndexed(tenantId)) if (gone(v) && (await visits.delete(v.visitId))) n += 1;
  return n;
}

/** ADR 1227 P5 (PRV-7) — the workspace's simulated visits, through the tenant
 *  index with the tenant re-checked on every row. Read only. */
export async function exportSimulatedVisits(tenantId: string): Promise<SimulatedVisit[]> {
  if (!tenantId) return [];
  return (await visits.listForTenantIndexed(tenantId)).filter((v) => v.tenantId === tenantId);
}


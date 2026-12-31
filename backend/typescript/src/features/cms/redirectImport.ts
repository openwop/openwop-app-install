/**
 * Many redirects at once, from a CSV file (ADR 1315 D2). Every row passes the same checks
 * as a redirect added by hand, against the rows before it, so the preview is what loading
 * the file does: a loop between two rows, or a chain, is found before anything is saved.
 */
import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { pageSlugOfPath } from './pagePath.js';
import { pastedPath } from './siteAddress.js';
import { isPathRedirect, redirects, type PathRedirect, type Redirect } from './redirectStore.js';
import {
  bookOf, fold, forgetServedRedirects, normalizeRedirectPath, planChangedRule, planNewRule, readSite, recordRedirectAction, repointed, rulesLeadingTo, siteAddress, viewOf,
  type RedirectProblem, type SiteState,
} from './redirectService.js';

export const MAX_IMPORT_ROWS = 500;
const MAX_IMPORT_BYTES = 512 * 1024;

export interface ImportRow {
  /** The line of the file, counted from 1. */
  line: number;
  from: string;
  /** The address it is saved for, when that is not what the line says. */
  savedAs?: string;
  to: string;
  /** `add` and `change` are written; `same` is already so; `refused` is left out. */
  outcome: 'add' | 'change' | 'same' | 'refused' | 'failed';
  /** Why it was refused: the reasons of a redirect added by hand, and `repeated_in_file`,
   *  `other_site_address`, `missing_cell`. */
  reason?: string;
  /** Where visitors end up, when that is not what the row says: a chain was shortened. */
  straightTo?: string;
  /** Where the address leads today, when the row changes that. */
  was?: string;
  /** 301 for good, 302 for now: as it will be saved. */
  status?: 301 | 302;
  /** What it is today, when the row changes that. */
  wasStatus?: 301 | 302;
  outside?: true;
  problem?: RedirectProblem;
}
export interface ImportPlan {
  rows: ImportRow[]; plan: string; applied: boolean;
  /** The first line, when it was read as column names and not as a redirect. */
  skipped?: string;
}

const tooBig = (reason: string, message: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field: 'csv', reason });

interface CsvLine { line: number; cells: string[] }
/** The cells of a CSV, with its line numbers. Tab, semicolon or comma, whichever gives an old
 *  and a new address on the most lines: an address may hold any of them, and the first line
 *  may be a title. Quotes may hold any of them too. Blank lines are left out. */
export function csvLines(text: string): CsvLine[] {
  const s = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const address = (cell = ''): boolean => /^(?:\/|https?:\/\/)/i.test(cell);
  const [best] = ['\t', ';', ','].map((comma) => {
    const read = cellsOf(s, comma);
    const both = read.lines.filter(({ cells }) => address(cells[0]) && address(cells[1])).length;
    return { ...read, both, two: read.lines.filter(({ cells }) => cells.length > 1).length };
  }).sort((a, b) => b.both - a.both || b.two - a.two);
  // Everything after it would be one cell, and the lines in it would be lost without a word.
  if (best!.open) throw new OpenwopError('validation_error', `Line ${best!.open} opens a quote that is never closed.`, 400, { field: 'csv', reason: 'unclosed_quote', line: best!.open });
  return best!.lines;
}

/** `open`: the line of a quote that is never closed. */
function cellsOf(s: string, comma: string): { lines: CsvLine[]; open?: number } {
  const out: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [], cell = '', quoted = false, line = 1, start = 1, opened = 1;
  const endRow = (): void => {
    cells.push(cell.trim());
    if (cells.some((c) => c !== '')) out.push({ line: start, cells });
    cells = []; cell = '';
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\n') line += 1;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
    } else if (c === '"' && cell.trim() === '') { quoted = true; opened = line; cell = ''; }
    else if (c === comma) { cells.push(cell.trim()); cell = ''; }
    else if (c === '\n') { endRow(); start = line; }
    else cell += c;
  }
  endRow();
  return { lines: out, ...(quoted ? { open: opened } : {}) };
}

/** A first line that names its columns and holds no address. */
const isHeader = (cells: readonly string[]): boolean => cells.every((c) => !c.includes('/'));

/** Where a line leads. An address of this site is its path, unless it holds a query or a
 *  fragment, which only a whole address can. */
function targetOf(to: string, site: SiteState): { path: string } | { url: string } {
  const path = pastedPath(to, site);
  return path !== null && path.startsWith('/') && (to.startsWith('/') || !/[?#]/.test(path)) ? { path } : { url: to };
}

/** Nothing said: 301 for a new one, and one that is there keeps what it has. */
const STATUS_WORDS: Record<string, 301 | 302 | undefined> = { '': undefined, '301': 301, permanent: 301, '302': 302, temporary: 302 };

function readRow(cells: readonly string[], site: SiteState): { from: string; target: { path: string } | { url: string }; status: number | undefined } | string {
  const [from = '', to = '', kind = ''] = cells;
  if (!from || !to) return 'missing_cell';
  return { from, target: targetOf(to, site), status: Object.hasOwn(STATUS_WORDS, kind.toLowerCase()) ? STATUS_WORDS[kind.toLowerCase()] : NaN };
}

const sameRule = (a: PathRedirect, b: PathRedirect): boolean => JSON.stringify([a.target, a.status]) === JSON.stringify([b.target, b.status]);

/** Every row's result, and the rules as they would then stand. `site.rules` is changed. */
function planRows(csv: string, site: SiteState, by: { tenantId: string; orgId: string; actor: string; approvalGateOn: boolean }): { rows: ImportRow[]; skipped?: string } {
  const lines = csvLines(csv);
  const skipped = lines[0] && isHeader(lines[0].cells) ? lines.shift()!.cells.join(', ').slice(0, 200) : undefined;
  if (lines.length === 0) throw tooBig('empty_file', 'There are no redirects in that file.');
  if (lines.length > MAX_IMPORT_ROWS) throw tooBig('too_many_rows', `Load at most ${MAX_IMPORT_ROWS} redirects at a time.`);
  const inFile = new Set<string>();
  const put = (rules: PathRedirect[]): void => {
    const ids = new Set(rules.map((r) => r.redirectId));
    site.rules = [...site.rules.filter((r) => !ids.has(r.redirectId)), ...rules];
  };
  const rows = lines.map(({ line, cells }): ImportRow => {
    const row: Pick<ImportRow, 'line' | 'from' | 'to' | 'savedAs'> = { line, from: (cells[0] ?? '').slice(0, 2100), to: (cells[1] ?? '').slice(0, 2100) };
    const read = readRow(cells, site);
    if (typeof read === 'string') return { ...row, outcome: 'refused', reason: read };
    try {
      const fromPath = siteAddress(read.from, site, 'fromPath');
      if (fromPath !== read.from && decodeURIComponent(fromPath) !== read.from) row.savedAs = fromPath;
      if (inFile.has(fromPath)) return { ...row, outcome: 'refused', reason: 'repeated_in_file' };
      inFile.add(fromPath);
      const book = bookOf(site.rules);
      const old = book.exact(fromPath);
      const slug = pageSlugOfPath(fromPath);
      if (!old && slug !== null && book.renamed(slug)) return { ...row, outcome: 'refused', reason: 'rename_redirect' };
      const input = { target: read.target, ...(read.status === undefined ? {} : { status: read.status }), approvalGateOn: by.approvalGateOn };
      // Saved already with other capital letters. Visitors meet one of the two, so there is one.
      const other = old ? undefined : book.folded(fold(fromPath));
      if (other) {
        return sameRule(other, planChangedRule(site, other, input)) ? { ...row, outcome: 'same', status: other.status } : { ...row, outcome: 'refused', reason: 'other_capitals' };
      }
      const rule = old ? planChangedRule(site, old, input)
        : planNewRule(site, { ...input, tenantId: by.tenantId, orgId: by.orgId, createdBy: by.actor, fromPath });
      const leading = rulesLeadingTo(rule, site);
      const was = old && JSON.stringify(old.target) !== JSON.stringify(rule.target) ? viewOf(old, site).to : undefined;
      put([rule, ...leading.flatMap((r) => repointed(r, rule, site) ?? [])]);
      return {
        ...row, outcome: !old ? 'add' : sameRule(old, rule) ? 'same' : 'change', status: rule.status,
        ...(was ? { was } : {}), ...(old && old.status !== rule.status ? { wasStatus: old.status } : {}),
      };
    } catch (err) {
      if (!(err instanceof OpenwopError)) throw err;
      return { ...row, outcome: 'refused', reason: String((err.details as { reason?: unknown } | undefined)?.reason ?? 'invalid_path') };
    }
  }).map((row) => {
    if (row.outcome === 'refused') return row;
    // Read once the whole file is in: a later row can move where an earlier one ends.
    const from = siteAddress(row.from, site, 'fromPath');
    const rule = bookOf(site.rules).exact(from);
    if (!rule) return row;
    const v = viewOf(rule, site);
    const to = targetOf(row.to, site);
    const said = 'path' in to ? normalizeRedirectPath(to.path, 'target.path') : new URL(to.url).href;
    const samePlace = said === v.to || (v.toTitle !== undefined && pageSlugOfPath(said) === pageSlugOfPath(v.to) && pageSlugOfPath(said) !== null);
    return { ...row, ...(samePlace ? {} : { straightTo: v.to }), ...(v.outside ? { outside: true as const } : {}), ...(v.problem ? { problem: v.problem } : {}) };
  });
  return { rows, ...(skipped ? { skipped } : {}) };
}

/**
 * Preview a file, or load it. Loading names the preview the person agreed to (`plan`); when
 * the site changed since, nothing is written and they are asked to look again.
 */
export async function importRedirects(input: {
  tenantId: string; orgId: string; actor: string; approvalGateOn: boolean; csv: unknown; plan?: unknown;
}): Promise<ImportPlan> {
  const { tenantId, orgId, csv } = input;
  if (typeof csv !== 'string') throw tooBig('empty_file', '`csv` must be the text of the file.');
  if (Buffer.byteLength(csv) > MAX_IMPORT_BYTES) throw tooBig('file_too_big', 'That file is too big.');
  // A letter that was lost when the file was read. Saved, it would never match what a visitor asks for.
  const lost = csv.indexOf('\uFFFD');
  if (lost >= 0) {
    const line = csv.slice(0, lost).split(/\r\n?|\n/).length;
    throw new OpenwopError('validation_error', `Line ${line} has letters that could not be read.`, 400, { field: 'csv', reason: 'unreadable_letters', line });
  }
  const site = await readSite(tenantId, orgId);
  const before = new Map(site.rules.map((r) => [r.redirectId, r]));
  const { rows, skipped } = planRows(csv, site, input);
  const first = skipped ? { skipped } : {};
  const plan = createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 32);
  if (input.plan === undefined) return { rows, plan, applied: false, ...first };
  if (input.plan !== plan) throw new OpenwopError('conflict', 'The site changed since this preview. Look at the new preview and load it again.', 409, { reason: 'plan_changed' });
  const failed = new Set<string>();
  try {
    for (const rule of site.rules.filter(isPathRedirect)) {
      const old: Redirect | undefined = before.get(rule.redirectId);
      if (old === rule || (old && JSON.stringify(old) === JSON.stringify(rule))) continue;
      if (await redirects.compareAndSwap(old ?? null, rule)) recordRedirectAction(old ? 'update' : 'create', rule, input.actor);
      else failed.add(rule.fromPath); // somebody else changed this one in the same second
    }
  } finally { forgetServedRedirects(tenantId, orgId); } // also when the store failed half-way: some are saved
  const failedRow = (r: ImportRow): boolean => r.outcome !== 'refused' && failed.has(siteAddress(r.from, site, 'fromPath'));
  return { rows: rows.map((r) => (failedRow(r) ? { ...r, outcome: 'failed' } : r)), plan, applied: true, ...first };
}

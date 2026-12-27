/**
 * ADR 1283 (Campaign Studio KNO-03) — what a document's stored text holds, by page:
 * its headings, its tables, and the statements that carry a figure (a percentage, an
 * amount of money, a date or year, or another number); and the one way a person
 * corrects that text.
 *
 * Pure: no store, no clock. The parsers already keep structure as markdown inside the
 * stored text (Document AI and DOCX emit `#` headings and `|` tables; PDF keeps page
 * offsets), and the chunker cites the same headings and pages, so what this reads is
 * exactly what retrieval cites.
 *
 * A "fact" here is a candidate, found by pattern, not by a model: a sentence with a
 * figure in it, outside a heading or a table. It is shown so a person can check the
 * figures a model will quote, and correct them at the source.
 *
 * A correction replaces exact passages. Each passage must occur exactly once in the
 * text as it stands when that edit applies, so an edit can never land somewhere the
 * person did not see. Page offsets move with the edits: a page boundary after an edit
 * shifts by the length change; one inside a replaced passage moves to its end, so
 * pages never reorder. A page whose whole text is removed merges into the page before.
 */

export interface StructureHeading { level: number; text: string; offset: number; page?: number }
export interface StructureTable { offset: number; page?: number; heading?: string; rows: string[][]; truncated: boolean }
export type FactKind = 'percent' | 'money' | 'date' | 'number';
export interface StructureFact { text: string; kinds: FactKind[]; offset: number; page?: number; heading?: string }
export interface DocumentStructure {
  pages: number;
  headings: StructureHeading[];
  tables: StructureTable[];
  facts: StructureFact[];
  /** A cap cut a list short; the counts say how many there were. */
  truncated: { headings: number; tables: number; facts: number } | null;
}

export const STRUCTURE_LIMITS = { headings: 300, tables: 50, tableRows: 60, tableCols: 20, cell: 300, facts: 300, factLength: 400 } as const;
export const CORRECTION_LIMITS = { edits: 50, find: 5_000, replace: 5_000 } as const;

const pageOf = (offsets: readonly number[] | undefined, at: number): number | undefined => {
  if (!offsets || offsets.length === 0) return undefined;
  let page = 1;
  for (let i = 0; i < offsets.length; i++) if (offsets[i]! <= at) page = i + 1;
  return page;
};

const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/;
const TABLE_LINE_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const PERCENT_RE = /\d(?:[\d.,]*\d)?\s?(?:%|percent\b|per cent\b)/i;
const MONEY_RE = /(?:[$€£¥₹]\s?\d|\d(?:[\d.,]*\d)?\s?(?:(?:thousand|million|billion|bn|k|m)\s?)?(?:USD|EUR|GBP|BRL|R\$|dollars?\b|euros?\b|pounds?\b|reais\b))/i;
const DATE_RE = /\b(?:(?:19|20)\d{2}\b|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b)/i;
const NUMBER_RE = /\d/;

function factKinds(s: string): FactKind[] {
  const kinds: FactKind[] = [];
  if (PERCENT_RE.test(s)) kinds.push('percent');
  if (MONEY_RE.test(s)) kinds.push('money');
  if (DATE_RE.test(s)) kinds.push('date');
  if (!kinds.length && NUMBER_RE.test(s)) kinds.push('number');
  return kinds;
}

const splitCells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim().slice(0, STRUCTURE_LIMITS.cell));

/** Sentences of one prose line, with their offsets in the text. A sentence ends at
 *  `.`, `!` or `?` followed by whitespace or the end of the line, so `3.5%` and `v2.1`
 *  never split one. */
function sentences(line: string, lineStart: number): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  let start = 0;
  const push = (end: number): void => {
    const raw = line.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text) out.push({ text, offset: lineStart + start + lead });
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if ((c === '.' || c === '!' || c === '?') && (i + 1 === line.length || /\s/.test(line[i + 1]!))) {
      push(i + 1);
      start = i + 1;
    }
  }
  push(line.length);
  return out;
}

export function extractStructure(text: string, pageOffsets?: readonly number[]): DocumentStructure {
  const headings: StructureHeading[] = [];
  const tables: StructureTable[] = [];
  const facts: StructureFact[] = [];
  const counts = { headings: 0, tables: 0, facts: 0 };
  const lines = text.split('\n');
  let at = 0;
  let current: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '');
    const lineStart = at;
    at += lines[i]!.length + 1;
    const h = HEADING_RE.exec(line);
    if (h) {
      current = h[2]!.trim();
      counts.headings++;
      if (headings.length < STRUCTURE_LIMITS.headings) headings.push({ level: h[1]!.length, text: current, offset: lineStart, ...pageField(pageOffsets, lineStart) });
      continue;
    }
    // A markdown table: a `|` row, then a separator row, then more `|` rows.
    if (TABLE_LINE_RE.test(line) && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!.replace(/\r$/, ''))) {
      const rows: string[][] = [splitCells(line).slice(0, STRUCTURE_LIMITS.tableCols)];
      let total = 1;
      let j = i + 2;
      at += lines[i + 1]!.length + 1;
      for (; j < lines.length && TABLE_LINE_RE.test(lines[j]!.replace(/\r$/, '')); j++) {
        total++;
        if (rows.length < STRUCTURE_LIMITS.tableRows) rows.push(splitCells(lines[j]!.replace(/\r$/, '')).slice(0, STRUCTURE_LIMITS.tableCols));
        at += lines[j]!.length + 1;
      }
      counts.tables++;
      if (tables.length < STRUCTURE_LIMITS.tables) tables.push({ offset: lineStart, ...pageField(pageOffsets, lineStart), ...(current ? { heading: current } : {}), rows, truncated: total > rows.length });
      i = j - 1;
      continue;
    }
    for (const s of sentences(line, lineStart)) {
      if (s.text.length < 12) continue;
      const kinds = factKinds(s.text);
      if (!kinds.length) continue;
      counts.facts++;
      if (facts.length < STRUCTURE_LIMITS.facts) {
        facts.push({ text: s.text.slice(0, STRUCTURE_LIMITS.factLength), kinds, offset: s.offset, ...pageField(pageOffsets, s.offset), ...(current ? { heading: current } : {}) });
      }
    }
  }
  const truncated = counts.headings > headings.length || counts.tables > tables.length || counts.facts > facts.length ? counts : null;
  return { pages: pageOffsets && pageOffsets.length ? pageOffsets.length : 0, headings, tables, facts, truncated };
}

function pageField(offsets: readonly number[] | undefined, at: number): { page?: number } {
  const page = pageOf(offsets, at);
  return page === undefined ? {} : { page };
}

export interface CorrectionEdit { find: string; replace: string }

export class CorrectionError extends Error {
  constructor(readonly reason: 'not_found' | 'ambiguous' | 'invalid', readonly index: number, message: string) { super(message); }
}

/** Validate the request body's edits; throws `CorrectionError('invalid')`. */
export function parseEdits(raw: unknown): CorrectionEdit[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new CorrectionError('invalid', -1, 'edits must be a non-empty list.');
  if (raw.length > CORRECTION_LIMITS.edits) throw new CorrectionError('invalid', -1, `At most ${CORRECTION_LIMITS.edits} edits at once.`);
  return raw.map((e, i) => {
    const o = (e ?? {}) as { find?: unknown; replace?: unknown };
    if (typeof o.find !== 'string' || !o.find || o.find.length > CORRECTION_LIMITS.find) throw new CorrectionError('invalid', i, `Edit ${i + 1}: the passage to replace is 1–${CORRECTION_LIMITS.find} characters.`);
    if (typeof o.replace !== 'string' || o.replace.length > CORRECTION_LIMITS.replace) throw new CorrectionError('invalid', i, `Edit ${i + 1}: the replacement is at most ${CORRECTION_LIMITS.replace} characters.`);
    if (o.find === o.replace) throw new CorrectionError('invalid', i, `Edit ${i + 1}: the replacement is the same as the passage.`);
    return { find: o.find, replace: o.replace };
  });
}

/** Apply edits in order; each `find` must occur exactly once in the text as it stands. */
export function applyCorrections(text: string, pageOffsets: readonly number[] | undefined, edits: readonly CorrectionEdit[]): { text: string; pageOffsets?: number[] } {
  let out = text;
  let offsets = pageOffsets ? [...pageOffsets] : undefined;
  edits.forEach((e, i) => {
    const first = out.indexOf(e.find);
    if (first < 0) throw new CorrectionError('not_found', i, `Edit ${i + 1}: the passage is not in the document (it may have changed). Reload and try again.`);
    if (out.indexOf(e.find, first + 1) >= 0) throw new CorrectionError('ambiguous', i, `Edit ${i + 1}: the passage appears more than once. Include more of the text around it.`);
    const end = first + e.find.length;
    const delta = e.replace.length - e.find.length;
    out = out.slice(0, first) + e.replace + out.slice(end);
    if (offsets) {
      offsets = offsets.map((o) => (o >= end ? o + delta : o > first ? first + e.replace.length : o));
    }
  });
  if (!offsets) return { text: out };
  // Strictly increasing, inside the text; page 1 always starts at 0.
  const kept: number[] = [];
  for (const o of offsets) {
    const v = Math.min(Math.max(o, 0), out.length);
    if (kept.length === 0 || v > kept[kept.length - 1]!) kept.push(v);
  }
  return kept.length ? { text: out, pageOffsets: kept } : { text: out };
}

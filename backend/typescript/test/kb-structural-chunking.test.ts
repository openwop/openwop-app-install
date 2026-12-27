/**
 * ADR 0398 Phase 1 — structural, heading-aware chunking.
 *
 * Pins: the chunker segments on markdown headings (never orphaning a heading from its
 * body, never straddling two sections), stays DETERMINISTIC (same text → same chunks, so
 * hydrate re-chunk matches ingest), carries the section's `headingPath` intrinsically, and
 * `chunkText` is a faithful projection of `chunkStructured`. Plus an end-to-end proof that
 * a search hit surfaces the populated `headingPath` (was hardcoded `[]`).
 *
 * SABOTAGE-WITNESSED (/grade-tests wave 6): dropping the heading-stack pop, the
 * `cur = [line]` heading carry, the CRLF normalization, the window cap, the root
 * `curPath`, or the hybrid hit's `headingPath` projection each reds its case.
 * "is deterministic" is an honest ceiling (a pure function; no sabotage short of
 * injecting randomness). `CHUNKER_VERSION`'s signature fold is NOT pinned here.
 *
 * ADR 1283 (KNO-03) — `extractStructure` reads the same markdown the chunker splits on
 * (headings, tables, pages) plus the statements that carry a figure; `applyCorrections`
 * replaces exact passages and moves page boundaries with the text.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { chunkStructured, chunkText, createCollection, ingestDocument, search } from '../src/features/kb/kbService.js';
import { CorrectionError, STRUCTURE_LIMITS, applyCorrections, extractStructure, parseEdits } from '../src/features/kb/documentStructure.js';

const HEADED = [
  '# Onboarding',
  'New hires complete setup in the first week.',
  '## First Week',
  'Account setup, security training, and a buddy assignment.',
  '# Time Off',
  'Paid time off accrues monthly and is requested two weeks ahead.',
].join('\n');

describe('chunkStructured (ADR 0398 P1)', () => {
  it('is deterministic — same text yields identical chunks', () => {
    expect(chunkStructured(HEADED)).toEqual(chunkStructured(HEADED));
  });

  it('chunkText is exactly the chunk texts of chunkStructured', () => {
    expect(chunkText(HEADED)).toEqual(chunkStructured(HEADED).map((c) => c.text));
  });

  it('carries the nested headingPath per section', () => {
    const chunks = chunkStructured(HEADED);
    const firstWeek = chunks.find((c) => c.text.includes('buddy assignment'));
    expect(firstWeek?.headingPath).toEqual(['Onboarding', 'First Week']); // nesting chain
    const timeOff = chunks.find((c) => c.text.includes('accrues monthly'));
    expect(timeOff?.headingPath).toEqual(['Time Off']); // a new level-1 pops the stack
  });

  it('never orphans a heading — the heading line rides with its section body', () => {
    const chunks = chunkStructured(HEADED);
    const onboarding = chunks.find((c) => c.headingPath[0] === 'Onboarding' && c.headingPath.length === 1);
    expect(onboarding?.text).toContain('# Onboarding');
    expect(onboarding?.text).toContain('first week');
  });

  it('a heading-less document is one section with an empty headingPath', () => {
    const chunks = chunkStructured('Just a paragraph with no headings at all.');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.headingPath).toEqual([]);
  });

  it('a section longer than the window sub-splits, all pieces sharing the headingPath', () => {
    const long = `# Big Section\n${'sentence. '.repeat(400)}`; // > chunkChars → multiple windows
    const chunks = chunkStructured(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.headingPath[0] === 'Big Section')).toBe(true);
  });

  it('normalizes CRLF before the ^-anchored heading regex', () => {
    const crlf = '# Title\r\nBody line one.\r\n## Sub\r\nBody two.';
    const chunks = chunkStructured(crlf);
    expect(chunks.some((c) => c.headingPath.includes('Title'))).toBe(true);
    expect(chunks.some((c) => c.headingPath.includes('Sub'))).toBe(true);
    // The heading regex's trailing `\s*$` tolerates a `\r`, so the headings alone cannot
    // see a missing normalization; the chunk TEXT can (stored + embedded verbatim).
    expect(chunks.every((c) => !c.text.includes('\r'))).toBe(true);
  });

});

describe('headingPath end-to-end (ADR 0398 P1)', () => {
  const tenantId = 'tenant-chunk';
  const orgId = 'org-chunk';
  beforeAll(async () => {
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kbchunk-')) });
    initHostExtPersistence(await openStorage('memory://'));
  });

  it('a search hit surfaces the section heading path (was hardcoded [])', async () => {
    const col = await createCollection(tenantId, orgId, 'actor', { name: 'Handbook' });
    await ingestDocument(tenantId, orgId, 'actor', col.collectionId, { title: 'Handbook', text: HEADED });
    const hits = await search(tenantId, orgId, col.collectionId, 'buddy assignment security training', 5, 'hybrid');
    const top = hits.find((h) => h.text.includes('buddy assignment'));
    expect(top).toBeTruthy();
    expect(top!.headingPath).toEqual(['Onboarding', 'First Week']);
  });
});

describe('KNO-03 — extractStructure', () => {
  const P1 = '# Plans\n## Starter\nThe starter plan costs $49 per month. It suits small teams.\n';
  const P2 = '## Results\n| Region | Growth |\n|---|---|\n| North | 12% |\n| South | 8% |\nAfter launch on 3 March, sign-ups doubled. We opened 40 stores in 2025.\n';
  it('headings, tables and figure-bearing statements, each with its page and the heading above it', () => {
    const out = extractStructure(P1 + P2, [0, P1.length]);
    expect(out.pages).toBe(2);
    expect(out.headings.map((h) => [h.level, h.text, h.page, h.offset])).toEqual([[1, 'Plans', 1, 0], [2, 'Starter', 1, 8], [2, 'Results', 2, P1.length]]);
    expect(out.tables).toEqual([{ offset: P1.length + 11, page: 2, heading: 'Results', rows: [['Region', 'Growth'], ['North', '12%'], ['South', '8%']], truncated: false }]);
    expect(out.facts.map((f) => [f.text, f.kinds, f.page, f.heading])).toEqual([
      ['The starter plan costs $49 per month.', ['money'], 1, 'Starter'],
      ['After launch on 3 March, sign-ups doubled.', ['date'], 2, 'Results'],
      ['We opened 40 stores in 2025.', ['date'], 2, 'Results'],
    ]);
    // Offsets point at the statement in the text, so the reader can open it there.
    for (const f of out.facts) expect((P1 + P2).slice(f.offset, f.offset + f.text.length)).toBe(f.text);
    expect(out.truncated).toBeNull();
  });
  it('no pages ⇒ no page fields; a decimal or a percent does not split a sentence; short or figure-free text is not a fact', () => {
    const out = extractStructure('Growth was 3.5% last year, up from 2.1%. Ok 5. Nothing to see here at all.\nRevenue: 4 million euros in Q3.');
    expect(out.pages).toBe(0);
    expect(out.facts.map((f) => [f.text, f.kinds, 'page' in f])).toEqual([
      ['Growth was 3.5% last year, up from 2.1%.', ['percent'], false],
      ['Revenue: 4 million euros in Q3.', ['money'], false],
    ]);
  });
  it('caps each list and says by how much', () => {
    const many = Array.from({ length: STRUCTURE_LIMITS.facts + 7 }, (_, i) => `Item ${i} costs ${i + 1} dollars.`).join(' ');
    const out = extractStructure(many);
    expect(out.facts).toHaveLength(STRUCTURE_LIMITS.facts);
    expect(out.truncated).toEqual({ headings: 0, tables: 0, facts: STRUCTURE_LIMITS.facts + 7 });
    const rows = Array.from({ length: STRUCTURE_LIMITS.tableRows + 3 }, (_, i) => `| r${i} |`).join('\n');
    const t = extractStructure(`| h |\n|---|\n${rows}\n`).tables[0]!;
    expect([t.rows.length, t.truncated]).toEqual([STRUCTURE_LIMITS.tableRows, true]);
  });
});

describe('KNO-03 — applyCorrections', () => {
  const TEXT = 'aaaa|bbbb|cccc'; // pages start at 0, 5, 10
  it('pages after an edit shift by its length change; a boundary inside a replaced passage moves to its end', () => {
    expect(applyCorrections(TEXT, [0, 5, 10], [{ find: 'bbbb', replace: 'BB' }])).toEqual({ text: 'aaaa|BB|cccc', pageOffsets: [0, 5, 8] });
    expect(applyCorrections(TEXT, [0, 5, 10], [{ find: 'aa|bb', replace: 'X' }])).toEqual({ text: 'aaXbb|cccc', pageOffsets: [0, 3, 6] });
    // A page whose whole text is removed merges into the page before.
    expect(applyCorrections(TEXT, [0, 5, 10], [{ find: '|bbbb|', replace: '' }])).toEqual({ text: 'aaaacccc', pageOffsets: [0, 4] });
    expect(applyCorrections('one two', undefined, [{ find: 'two', replace: '2' }])).toEqual({ text: 'one 2' });
  });
  it('edits apply in order; each passage must occur exactly once when it applies', () => {
    expect(applyCorrections('a1 b1', undefined, [{ find: 'a1', replace: 'b1x' }, { find: 'b1x', replace: 'c' }]).text).toBe('c b1');
    const reason = (f: () => unknown): [string, number] => { try { f(); } catch (e) { if (e instanceof CorrectionError) return [e.reason, e.index]; } return ['none', -9]; };
    expect(reason(() => applyCorrections('x y x', undefined, [{ find: 'x', replace: 'z' }]))).toEqual(['ambiguous', 0]);
    expect(reason(() => applyCorrections('x y', undefined, [{ find: 'y', replace: 'w' }, { find: 'q', replace: 'z' }]))).toEqual(['not_found', 1]);
    expect(reason(() => parseEdits([{ find: 'a', replace: 'a' }]))).toEqual(['invalid', 0]);
    expect(reason(() => parseEdits('nope'))).toEqual(['invalid', -1]);
    expect(reason(() => parseEdits(Array.from({ length: 51 }, () => ({ find: 'a', replace: 'b' }))))).toEqual(['invalid', -1]);
    expect(reason(() => parseEdits([{ find: 'a', replace: 3 }]))).toEqual(['invalid', 0]);
  });
});

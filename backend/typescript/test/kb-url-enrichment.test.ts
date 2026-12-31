/**
 * ADR 0351 Phase 4 — URL ingest + heading-path enrichment. Pins:
 *  - URL ingest validates the scheme, extracts readable text through the
 *    SSRF-guarded web surface (mocked fetch), and fences the doc UNTRUSTED;
 *  - enrichChunkText behavior via retrieval: with enrichment on, a chunk whose
 *    section heading matches the query ranks (the embedded text carries the
 *    heading path) while the stored hit text stays RAW;
 *  - config validation for the enrichment knob.
 *
 * SABOTAGE-WITNESSED (/grade-tests wave 6): dropping the http(s) scheme check, the
 * non-text ⇒ untrusted fence, the knob validation, `enrichmentOf` (forced `off`), or
 * storing the enriched text as the hit text each reds its case.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the web-research surface at the MODULE seam — the guarded fetch inside it
// does its own resolution (a globalThis.fetch stub leaks to the real network).
vi.mock('../src/host/webResearchSurface.js', () => ({
  createWebResearchSurface: () => ({
    search: async () => ({ results: [], engine: 'mock' }),
    fetchBatch: async ({ urls }: { urls: string[] }) => ({
      pages: urls.map((url) => ({ url, status: 200, title: 'FlashPick Spec', extractedText: 'Overview. Robotic picking speeds grocery fulfillment substantially.' })),
    }),
    research: async () => ({ citations: [] }),
  }),
}));
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import {
  createCollection, ingestDocument, getDocument, setRetrievalConfig, searchDetailed,
} from '../src/features/kb/kbService.js';

const T = 'kburl-tenant';
const ORG = 'o1';

beforeAll(() => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kburl-')) });
});
beforeEach(() => { initHostExtPersistence(openSqliteStorage(':memory:')); });

describe('URL ingest (ADR 0351 P4)', () => {
  it('rejects non-http(s) urls', async () => {
    const col = await createCollection(T, ORG, 'u1', { name: 'U' });
    await expect(ingestDocument(T, ORG, 'u1', col.collectionId, { url: 'ftp://evil' }))
      .rejects.toMatchObject({ httpStatus: 400 });
  });

  it('ingests readable text, derives the title, and fences UNTRUSTED', async () => {
    const col = await createCollection(T, ORG, 'u1', { name: 'U2' });
    const doc = await ingestDocument(T, ORG, 'u1', col.collectionId, { url: 'https://example.com/spec' });
    expect(doc.title).toBe('FlashPick Spec'); // derived from <title>
    expect(doc.contentTrust).toBe('untrusted'); // web content is never trusted
    // KNO-02 — the capture time rides the source (asserted exactly in kb-url-refresh).
    expect(doc.source).toEqual({ kind: 'url', url: 'https://example.com/spec', fetchedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    const full = await getDocument(T, ORG, col.collectionId, doc.documentId);
    expect(full?.text).toContain('Robotic picking');
  });
});

describe('heading-path enrichment (ADR 0351 P4)', () => {
  it('validates the knob; embedded text carries the heading path while hit text stays raw', async () => {
    const col = await createCollection(T, ORG, 'u1', { name: 'E' });
    // 'llm' was the invalid example here until ADR 0904 D7 made it a real value.
    await expect(setRetrievalConfig(T, ORG, col.collectionId, 'u1', { enrichment: 'bogus' }))
      .rejects.toMatchObject({ httpStatus: 400 });
    await setRetrievalConfig(T, ORG, col.collectionId, 'u1', { enrichment: 'heading-path' });

    // The SAME document in an enrichment-OFF control collection. Since ADR 0398 the
    // heading line rides in the chunk body, so only the document TITLE ("Contract") is
    // enrichment-only: the enriched EMBEDDING carries `[Contract > Pricing terms]`, so a
    // dense `contract` query scores it strictly higher than the plain twin. (A one-doc
    // `hits.length > 0` check passed with enrichment forced off — MEASURED, wave 6.)
    const plain = await createCollection(T, ORG, 'u1', { name: 'E-off' });
    const doc = { title: 'Contract', text: '# Pricing terms\nThe monthly fee is fixed for the first year and reviewed annually thereafter.' };
    await ingestDocument(T, ORG, 'u1', col.collectionId, doc);
    await ingestDocument(T, ORG, 'u1', plain.collectionId, doc);
    const enriched = await searchDetailed(T, ORG, col.collectionId, 'contract', 3, 'dense');
    const control = await searchDetailed(T, ORG, plain.collectionId, 'contract', 3, 'dense');
    expect(enriched.embedding.mode).toBe('local');
    expect(enriched.hits[0]!.score, 'the enriched embedding carries the title/heading path').toBeGreaterThan(control.hits[0]!.score);
    // …while the STORED hit text stays raw in both (no prefix leak).
    expect(enriched.hits[0]!.text).toBe(doc.text);
    expect(control.hits[0]!.text).toBe(doc.text);
  });
});

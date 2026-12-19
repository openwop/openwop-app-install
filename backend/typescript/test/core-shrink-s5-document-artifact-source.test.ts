/**
 * Core-shrink S5 (ADR 1241 Wave 0) — the artifact projection's DOCUMENT source is
 * a seam the documents feature registers into.
 *
 * Breaks if:
 *  - with documents registered, a `{documentId}` output stops linking its
 *    `document:` artifact, or the projection stops resolving / listing / diffing
 *    it (parity with documents present);
 *  - the executor's stored run outputs change because of the seam: every
 *    non-document output persists to the same row registered or not;
 *  - with documents absent, a `{documentId}` output is DROPPED instead of stored
 *    raw as an untyped run-event artifact (the fail-safe), or stores differently
 *    from today's "registered but the document does not exist" path;
 *  - with documents absent, a `document:` artifact resolves or lists (it must
 *    fail closed), or the emission witness claims a binder;
 *  - the boot path stops registering the source;
 *  - an executor-path module imports the documents feature again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { EffectiveAccess } from '../src/host/accessControlService.js';

vi.mock('../src/host/accessControlService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/accessControlService.js')>();
  return {
    ...actual,
    resolveEffectiveAccess: vi.fn<typeof actual.resolveEffectiveAccess>(async () => {
      const granted: EffectiveAccess = { roles: ['owner'], scopes: ['workspace:read'], basis: 'tenant-owner' };
      return granted;
    }),
  };
});

import { persistRunArtifact, getRunArtifact, __resetRunArtifactStore, type RunArtifactRecord } from '../src/host/runArtifactStore.js';
import { getArtifact, listArtifacts, listArtifactRevisions, diffArtifact } from '../src/host/artifactProjection.js';
import { createDocument, addVersion } from '../src/features/documents/documentsService.js';
import { documentsFeature, wireDocumentArtifactSource } from '../src/features/documents/feature.js';
import { __resetMedia } from '../src/features/media/mediaService.js';
import {
  __resetDocumentArtifactSource,
  documentEmissionTemplateBinder,
  hasDocumentArtifactSource,
} from '../src/host/documentArtifactSource.js';
import type { RouteDeps } from '../src/routes/registerAllRoutes.js';

const NOW = '2026-12-10T00:00:00Z';
const T = 'cs-s5';

beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  await __resetRunArtifactStore();
  await __resetMedia();
  __resetDocumentArtifactSource();
});
afterEach(() => __resetDocumentArtifactSource());

/** A row minus the fields derived from the run id (`artifactKey`, `runId`, and
 *  `createdBy`, which a run-output row sets to its run), for comparison. */
function shape(row: RunArtifactRecord | null): Omit<RunArtifactRecord, 'artifactKey' | 'runId' | 'createdBy'> | null {
  if (!row) return null;
  const { artifactKey: _k, runId: _r, createdBy: _c, ...rest } = row;
  return rest;
}

const NON_DOCUMENT_OUTPUTS: Array<[string, unknown]> = [
  ['markdown', '# Title\nbody'],
  ['plain text', 'plain text'],
  ['json object', { subject: 'Hi', body: 'congrats' }],
  ['lone output port', { output: 'hello' }],
  ['serve url', { url: '/assets/abc123' }],
];

describe('core-shrink S5 — the executor stores run outputs unchanged', () => {
  it.each(NON_DOCUMENT_OUTPUTS)('%s persists to the same row with and without documents registered', async (_label, output) => {
    __resetDocumentArtifactSource();
    await persistRunArtifact({ tenantId: T, runId: 'absent', nodeId: 'n', role: 'deliverable', output, now: NOW });
    const absent = await getRunArtifact('absent:n');
    wireDocumentArtifactSource();
    await persistRunArtifact({ tenantId: T, runId: 'present', nodeId: 'n', role: 'deliverable', output, now: NOW });
    const present = await getRunArtifact('present:n');
    expect(present).not.toBeNull();
    expect(shape(absent)).toEqual(shape(present));
  });
});

describe('core-shrink S5 — documents absent (unregistered default)', () => {
  it('a {documentId} output is stored raw as an untyped run-event artifact, never dropped', async () => {
    expect(hasDocumentArtifactSource()).toBe(false);
    const output = { document: { documentId: 'doc-missing' }, version: 1 };
    const r = await persistRunArtifact({ tenantId: T, runId: 'abs', nodeId: 'gen', role: 'deliverable', output, now: NOW });
    expect(r?.artifactId).toBe('run-event:abs:gen');
    const row = await getRunArtifact('abs:gen');
    expect(row?.linkedArtifactId).toBeUndefined();
    expect(row?.artifactTypeId).toBeUndefined();
    expect(row?.content).toContain('doc-missing');
  });

  it('stores it exactly as today\'s "documents present, document not found" path does', async () => {
    const output = { document: { documentId: 'doc-missing' }, version: 1 };
    await persistRunArtifact({ tenantId: T, runId: 'abs', nodeId: 'gen', role: 'deliverable', output, now: NOW });
    wireDocumentArtifactSource();
    await persistRunArtifact({ tenantId: T, runId: 'pres', nodeId: 'gen', role: 'deliverable', output, now: NOW });
    expect(shape(await getRunArtifact('abs:gen'))).toEqual(shape(await getRunArtifact('pres:gen')));
  });

  it('a document: artifact fails closed (404) and the Library lists no documents', async () => {
    // The document exists in the store, but no source is composed to read it.
    const doc = await createDocument({ tenantId: T, orgId: T, title: 'Hidden', kind: 'sow', provenance: { producedBy: { kind: 'user', id: 'u' } }, createdBy: 'u' });
    expect(await getArtifact(T, 'u', `document:${doc.documentId}`)).toBeNull();
    expect(await listArtifactRevisions(T, 'u', `document:${doc.documentId}`)).toBeNull();
    expect(await diffArtifact(T, 'u', `document:${doc.documentId}`, 'a', 'b')).toBeNull();
    expect((await listArtifacts(T, 'u')).filter((a) => a.source === 'document')).toEqual([]);
    expect(documentEmissionTemplateBinder()).toBeNull();
  });
});

describe('core-shrink S5 — documents registered (parity)', () => {
  it('boot wiring: the documents feature registers its source from registerRoutes', () => {
    expect(hasDocumentArtifactSource()).toBe(false);
    const noop = () => undefined;
    const app = { get: noop, post: noop, put: noop, patch: noop, delete: noop, use: noop, all: noop };
    documentsFeature.registerRoutes({ app } as unknown as RouteDeps);
    expect(hasDocumentArtifactSource()).toBe(true);
    expect(documentEmissionTemplateBinder()).not.toBeNull();
  });

  it('a {documentId} output links the document, and the projection resolves, lists and diffs it', async () => {
    wireDocumentArtifactSource();
    const doc = await createDocument({ tenantId: T, orgId: T, title: 'SOW', kind: 'sow', provenance: { producedBy: { kind: 'user', id: 'u' } }, createdBy: 'u' });
    const v1 = await addVersion(T, T, doc.documentId, { content: 'line one\nline two', producedBy: { kind: 'user', id: 'u' } });
    const v2 = await addVersion(T, T, doc.documentId, { content: 'line one\nline TWO', producedBy: { kind: 'user', id: 'u' } });
    const r = await persistRunArtifact({ tenantId: T, runId: 'docRun', nodeId: 'gen', role: 'deliverable', output: { document: { documentId: doc.documentId } }, now: NOW });
    expect(r?.artifactId).toBe(`document:${doc.documentId}`);
    expect((await getRunArtifact('docRun:gen'))?.linkedArtifactId).toBe(`document:${doc.documentId}`);
    const projected = await getArtifact(T, 'u', `document:${doc.documentId}`);
    expect(projected).toMatchObject({ source: 'document', title: 'SOW', kind: 'sow', latestRevisionId: v2.versionId });
    expect((await listArtifactRevisions(T, 'u', `document:${doc.documentId}`))?.map((x) => x.revisionId).sort()).toEqual([v1.versionId, v2.versionId].sort());
    expect(await diffArtifact(T, 'u', `document:${doc.documentId}`, v1.versionId, v2.versionId)).not.toBeNull();
    expect((await listArtifacts(T, 'u')).map((a) => a.artifactId)).toContain(`document:${doc.documentId}`);
  });
});

describe('core-shrink S5 — the executor path is closed over core', () => {
  const SRC = join(import.meta.dirname, '..', 'src');
  it.each(['host/runArtifactStore.ts', 'host/artifactProjection.ts', 'routes/artifactTypeSeam.ts', 'host/documentArtifactSource.ts'])(
    '%s does not import the documents feature',
    (file) => {
      expect(readFileSync(join(SRC, file), 'utf8')).not.toMatch(/(?:from|import)\s*\(?\s*['"][^'"]*features\/documents\//);
    },
  );
});

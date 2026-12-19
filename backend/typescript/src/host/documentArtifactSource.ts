/**
 * Core-shrink S5 (ADR 1241 Wave 0) — the DOCUMENT source of the artifact
 * projection, as a seam the documents feature registers into.
 *
 * Before this seam the executor path imported the documents feature directly:
 * `host/runArtifactStore.ts` (link a `{documentId}` output to its `document:`
 * artifact), `host/artifactProjection.ts` (the `document:` source of the
 * workbench + Library) and the RFC 0142 emission witness in
 * `routes/artifactTypeSeam.ts`. Documents is a Studio-bundle feature, so the
 * core executor pinned it into every build (core review SYNTHESIS #7/#45).
 *
 * Now core holds a source pointer. The documents feature registers its source
 * from `feature.ts`. Core never imports the feature (the `toolResultTransform`
 * / `setLaunchStudioDocumentResolver` inversion shape). With the documents
 * feature composed, every read and write is exactly what it was.
 *
 * The unregistered default is TOTAL and fails SAFE:
 *  - the run-artifact store finds no document for a `{documentId}` output, so it
 *    falls through to the classification it already applied to an unresolvable
 *    document: the output is stored as an inline `run-event` artifact. Run output
 *    is never dropped;
 *  - the projection resolves no `document:` artifact (→ 404, no existence leak)
 *    and lists none in the Library; media and run-event sources are unaffected;
 *  - the emission witness reports itself unavailable (404) rather than claiming
 *    an emission path this host does not compose.
 */

import type { Subject } from './subject.js';

/** The fields of a document the artifact projection reads. Structural, so the
 *  documents feature's own `DocumentRecord` satisfies it without core importing it. */
export interface ArtifactDocumentRecord {
  documentId: string;
  tenantId: string;
  orgId: string;
  ownerSubject?: Subject;
  kind: string;
  format: string;
  title: string;
  status: string;
  currentVersionId?: string;
  provenance: {
    producedBy: { kind: 'user' | 'agent' | 'run'; id: string };
    runId?: string;
    nodeId?: string;
    templateId?: string;
  };
  createdAt: string;
}

/** The fields of an immutable document version the projection reads. */
export interface ArtifactDocumentVersion {
  versionId: string;
  version: number;
  content: string;
  producedBy: { kind: 'user' | 'agent' | 'run'; id: string };
  createdAt: string;
}

/**
 * A registered document source. Declared with METHOD syntax on purpose: the
 * projection only ever hands a source back the records that same source
 * returned, so the documents feature can register functions typed on its own
 * richer `DocumentRecord` (method parameters are checked bivariantly).
 */
export interface DocumentArtifactSource {
  /** The document in this tenant, or null. Not access-checked (callers gate). */
  getById(tenantId: string, documentId: string): Promise<ArtifactDocumentRecord | null>;
  /** Every document in the tenant (the Library's candidate set). */
  listForTenant(tenantId: string): Promise<ArtifactDocumentRecord[]>;
  /** THE document read predicate beyond the org gate (project membership, ADR 0838 D3). */
  canRead(tenantId: string, doc: ArtifactDocumentRecord, subject: string | undefined): Promise<boolean>;
  listVersions(tenantId: string, orgId: string, documentId: string): Promise<ArtifactDocumentVersion[]>;
  getVersion(tenantId: string, orgId: string, documentId: string, versionId: string): Promise<ArtifactDocumentVersion | null>;
  /** RFC 0142 leg B (conformance seam only) — bind a template to `artifactTypeId`
   *  so the documents generate node can emit `artifact.created` for it. */
  createEmissionTemplate(input: { tenantId: string; orgId: string; name: string; artifactTypeId: string; createdBy: string }): Promise<{ templateId: string }>;
}

let current: DocumentArtifactSource | null = null;

/** Feature registration seam — called at boot by the documents feature. */
export function registerDocumentArtifactSource(source: DocumentArtifactSource): void {
  current = source;
}

/** True when a document source is composed (tests, the emission witness). */
export function hasDocumentArtifactSource(): boolean {
  return current !== null;
}

/** Test-only: back to the unregistered default. */
export function __resetDocumentArtifactSource(): void {
  current = null;
}

export async function getArtifactDocument(tenantId: string, documentId: string): Promise<ArtifactDocumentRecord | null> {
  return current ? current.getById(tenantId, documentId) : null;
}

export async function listArtifactDocumentsForTenant(tenantId: string): Promise<ArtifactDocumentRecord[]> {
  return current ? current.listForTenant(tenantId) : [];
}

/** Without a source there is no document to read, so nothing is readable (fail closed). */
export async function canReadArtifactDocument(tenantId: string, doc: ArtifactDocumentRecord, subject: string | undefined): Promise<boolean> {
  return current ? current.canRead(tenantId, doc, subject) : false;
}

export async function listArtifactDocumentVersions(tenantId: string, orgId: string, documentId: string): Promise<ArtifactDocumentVersion[]> {
  return current ? current.listVersions(tenantId, orgId, documentId) : [];
}

export async function getArtifactDocumentVersion(tenantId: string, orgId: string, documentId: string, versionId: string): Promise<ArtifactDocumentVersion | null> {
  return current ? current.getVersion(tenantId, orgId, documentId, versionId) : null;
}

/** The registered source's emission-template binder, or null when none is composed. */
export function documentEmissionTemplateBinder(): DocumentArtifactSource['createEmissionTemplate'] | null {
  if (!current) return null;
  const src = current;
  return (input) => src.createEmissionTemplate(input);
}

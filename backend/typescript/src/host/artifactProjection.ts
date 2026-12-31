/**
 * Chat artifact workbench projection (ADR 0069) — a type-neutral, READ-ONLY view
 * over durable artifacts so chat can preview / revise / diff / approve / audit
 * work without a second artifact store.
 *
 * Ownership is delegated to the existing owner: a `doc.*` artifact IS a Documents
 * record + immutable DocumentVersions (ADR 0053). This module maps those into a
 * stable `ArtifactProjection`/`ArtifactRevisionProjection` DTO and computes diffs
 * over two immutable revisions. It is NOT a `DurableCollection`; it creates no
 * rows. Media- and run-event-sourced artifacts slot in behind the same
 * `source` discriminant later (the `artifactId` prefix keeps the namespace open).
 *
 * Authorization mirrors the Documents feature: org is resolved FROM the record
 * (never trusted from the request) and checked with `resolveEffectiveAccess`
 * (`workspace:read`); a non-visible artifact returns null → the route maps it to
 * 404, never 403 (no existence leak).
 *
 * Non-normative; reached under `/v1/host/openwop-app/artifacts/*`. No new wire.
 *
 * @see docs/adr/0069-chat-artifact-workbench.md
 */

import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';
import { resolveEffectiveAccess } from './accessControlService.js';
import { isPersonalTenantId } from './requestSubject.js';
import { isRegisteredArtifactType } from './artifactTypes.js';
import { diffText, diffJson, type TextDiff, type JsonDiff } from './textDiff.js';
// Core-shrink S5 (ADR 1241) — the `document:` source is reached through the seam
// the documents feature registers into; core never imports the feature.
import {
  getArtifactDocument,
  canReadArtifactDocument,
  listArtifactDocumentVersions,
  getArtifactDocumentVersion,
  listArtifactDocumentsForTenant,
  type ArtifactDocumentRecord as DocumentRecord,
  type ArtifactDocumentVersion as DocumentVersion,
} from './documentArtifactSource.js';
import { assetReadFilter, filterReadableAssets, getAssetByIdForTenant, viewAsset, listAssetsForTenant, type MediaAsset } from '../features/media/mediaService.js';
import { getRunArtifact, listRunArtifactsForTenant, type RunArtifactRecord, listRunArtifactsForRun, displayRunArtifactTitle } from './runArtifactStore.js';
import type { Subject } from './subject.js';
import { mayReadGatePreview, type GateReadCtx } from './interruptAuthority.js';
import { canReadChatArtifact, chatArtifactRunId, type ChatArtifactLane } from './chatArtifactScope.js';
import { hostExtStorage } from './hostExtPersistence.js';
import { runProjectReader } from './runProjectAccess.js';

export type ArtifactSource = 'document' | 'media' | 'run-event';

/** Who produced an artifact or revision (the documents feature's `Provenance['producedBy']`). */
type ProducedBy = DocumentRecord['provenance']['producedBy'];

export interface ArtifactProjection {
  artifactId: string;
  tenantId: string;
  orgId: string;
  ownerSubject?: Subject;
  artifactTypeId?: string;
  source: ArtifactSource;
  sourceId: string;
  title: string;
  kind: string;
  format: string;
  status: string;
  latestRevisionId?: string;
  createdBy: { kind: 'user' | 'agent' | 'run'; id: string };
  createdAt: string;
  provenance: {
    runId?: string;
    nodeId?: string;
    templateId?: string;
    producedBy?: ProducedBy;
  };
}

export interface ArtifactRevisionProjection {
  revisionId: string;
  artifactId: string;
  version: number;
  summary?: string;
  /** The full revision body — included only on a SINGLE-revision fetch (the
   *  preview/raw tabs), omitted from the list to keep the timeline lightweight. */
  content?: string;
  createdBy: ProducedBy;
  createdAt: string;
}

/** The artifactId for a Media-backed artifact (ADR 0069). */
export function mediaArtifactId(assetId: string): string {
  return `media:${assetId}`;
}

/** A media artifact is an immutable single blob — one synthetic revision. */
function mediaRevisionId(assetId: string): string {
  return `${assetId}:1`;
}

/** Coarse artifact kind from a MIME type, for display. */
function mediaKind(contentType: string): string {
  if (contentType.startsWith('image/')) return 'image';
  if (contentType === 'application/pdf') return 'pdf';
  if (contentType.startsWith('audio/')) return 'audio';
  if (contentType.startsWith('video/')) return 'video';
  return 'file';
}

export function mediaToArtifact(asset: MediaAsset): ArtifactProjection {
  return {
    artifactId: mediaArtifactId(asset.assetId),
    tenantId: asset.tenantId,
    orgId: asset.orgId,
    source: 'media',
    sourceId: asset.assetId,
    title: asset.name,
    kind: mediaKind(asset.contentType),
    format: asset.contentType,
    status: 'final', // media bytes are immutable once uploaded
    latestRevisionId: mediaRevisionId(asset.assetId),
    createdBy: { kind: 'user', id: asset.uploadedBy },
    createdAt: asset.createdAt,
    provenance: {},
  };
}

/** The single revision of a media artifact. `content` (the serve URL) is included
 *  only on the single-revision fetch, so the workbench can render the bytes. */
function mediaToRevision(asset: MediaAsset, includeContent = false): ArtifactRevisionProjection {
  return {
    revisionId: mediaRevisionId(asset.assetId),
    artifactId: mediaArtifactId(asset.assetId),
    version: 1,
    summary: asset.name,
    ...(includeContent ? { content: viewAsset(asset).serveUrl } : {}),
    createdBy: { kind: 'user', id: asset.uploadedBy },
    createdAt: asset.createdAt,
  };
}

/** The artifactId for a Documents-backed artifact. The explicit `document:`
 *  source prefix discriminates the owner (split on the FIRST colon) and keeps the
 *  namespace open for `media:`/`run-event:` later. */
export function documentArtifactId(documentId: string): string {
  return `document:${documentId}`;
}

/** Parse an artifactId into its source + the owner's id. */
export function parseArtifactId(artifactId: string): { source: string; sourceId: string } | null {
  const sep = artifactId.indexOf(':');
  if (sep <= 0) return null;
  return { source: artifactId.slice(0, sep), sourceId: artifactId.slice(sep + 1) };
}

// ── mappers ──────────────────────────────────────────────────────────────

function firstLine(content: string): string | undefined {
  const line = content.split('\n').find((l) => l.trim().length > 0);
  return line ? (line.length > 120 ? `${line.slice(0, 120)}…` : line) : undefined;
}

export function documentToArtifact(doc: DocumentRecord): ArtifactProjection {
  // The seeded host artifact types are `doc.<kind>` (doc.sow, doc.prd, …); only
  // claim one when it is actually registered, so the field is honest.
  const candidateType = `doc.${doc.kind}`;
  return {
    artifactId: documentArtifactId(doc.documentId),
    tenantId: doc.tenantId,
    orgId: doc.orgId,
    ...(doc.ownerSubject ? { ownerSubject: doc.ownerSubject } : {}),
    ...(isRegisteredArtifactType(candidateType) ? { artifactTypeId: candidateType } : {}),
    source: 'document',
    sourceId: doc.documentId,
    title: doc.title,
    kind: doc.kind,
    format: doc.format,
    status: doc.status,
    ...(doc.currentVersionId ? { latestRevisionId: doc.currentVersionId } : {}),
    createdBy: doc.provenance.producedBy,
    createdAt: doc.createdAt,
    provenance: {
      ...(doc.provenance.runId ? { runId: doc.provenance.runId } : {}),
      ...(doc.provenance.nodeId ? { nodeId: doc.provenance.nodeId } : {}),
      ...(doc.provenance.templateId ? { templateId: doc.provenance.templateId } : {}),
      producedBy: doc.provenance.producedBy,
    },
  };
}

export function versionToRevision(artifactId: string, v: DocumentVersion, includeContent = false): ArtifactRevisionProjection {
  return {
    revisionId: v.versionId,
    artifactId,
    version: v.version,
    ...(firstLine(v.content) ? { summary: firstLine(v.content) } : {}),
    ...(includeContent ? { content: v.content } : {}),
    createdBy: v.producedBy,
    createdAt: v.createdAt,
  };
}

// ── run-event source (ADR 0083) — the run-output producer ────────────────

/** A run-artifact is an immutable single output — one synthetic revision. */
function runArtifactRevisionId(artifactKey: string): string {
  return `${artifactKey}:1`;
}

export function runArtifactToArtifact(row: RunArtifactRecord): ArtifactProjection {
  return {
    artifactId: `run-event:${row.artifactKey}`,
    tenantId: row.tenantId,
    orgId: row.orgId,
    // ADR 0055/0128 — surface the node-declared artifact type so the workbench
    // renderer (which dispatches on it, e.g. interactive.*) can pick it up.
    ...(row.artifactTypeId && isRegisteredArtifactType(row.artifactTypeId) ? { artifactTypeId: row.artifactTypeId } : {}),
    source: 'run-event',
    sourceId: row.artifactKey,
    // Read-time rename of a legacy `{` title (no migration; content is on the row).
    title: displayRunArtifactTitle(row),
    kind: row.kind,
    format: row.format,
    status: row.status,
    latestRevisionId: runArtifactRevisionId(row.artifactKey),
    createdBy: { kind: 'run', id: row.createdBy },
    createdAt: row.createdAt,
    provenance: { runId: row.runId, nodeId: row.nodeId, producedBy: { kind: 'run', id: row.runId } },
  };
}

function runArtifactToRevision(row: RunArtifactRecord, includeContent = false): ArtifactRevisionProjection {
  return {
    revisionId: runArtifactRevisionId(row.artifactKey),
    artifactId: `run-event:${row.artifactKey}`,
    version: 1,
    ...(firstLine(row.content) ? { summary: firstLine(row.content) } : {}),
    ...(includeContent ? { content: row.content } : {}),
    createdBy: { kind: 'run', id: row.createdBy },
    createdAt: row.createdAt,
  };
}

/** Resolve a run-event artifact, enforcing org access FROM the stored row. */
async function resolveRunArtifact(tenantId: string, subject: string | undefined, artifactId: string, gates?: GateReadCtx): Promise<RunArtifactRecord | null> {
  const parsed = parseArtifactId(artifactId);
  if (!parsed || parsed.source !== 'run-event') return null;
  const row = await getRunArtifact(parsed.sourceId);
  if (!row || row.tenantId !== tenantId) return null;
  // A link/bookkeeping row (ADR 0083 amendment) is NOT a run-event artifact — its canonical
  // artifact is the linked media:/document: owner; never project it as run-event.
  if (row.linkedArtifactId) return null;
  const access = await resolveEffectiveAccess(tenantId, { ...(subject ? { subject } : {}), orgId: row.orgId });
  if (!access.scopes.includes('workspace:read')) return null;
  // ADR 0996 — a chat-tool artifact is as private as its conversation.
  if (!(await canReadChatArtifact(row, subject))) return null;
  // #4543 — a gate's preview is what the gate asks.
  if (!(await canReadGateRow(row, subject, gates))) return null;
  // ADR 1133 — and a run's output is as private as the project the run worked on.
  return (await runOutputProjectReadable(tenantId, subject)(row)) ? row : null;
}

/** #4543 — every row but a gate's preview, and a preview for whoever may read its gate. A
 *  route passes its request's context; without one, `subject` is asked as a person. */
async function canReadGateRow(row: RunArtifactRecord, subject: string | undefined, gates: GateReadCtx | undefined): Promise<boolean> {
  return row.role !== 'gate-preview' || mayReadGatePreview(hostExtStorage(), row, gates ?? { subject });
}

/** ADR 1133 — the run-event lane's project check, the same reader the run doors
 *  use (`runProjectReader`). The run's metadata is read once per run; a row whose
 *  run is gone (or a chat tool's synthetic run) has no project attribution. */
function runOutputProjectReadable(tenantId: string, subject: string | undefined): (row: Pick<RunArtifactRecord, 'runId'>) => Promise<boolean> {
  const read = runProjectReader(tenantId, subject);
  const byRun = new Map<string, Promise<boolean>>();
  return (row) => {
    let p = byRun.get(row.runId);
    if (!p) {
      // No private project in the tenant: nothing can be refused, so the run is never loaded.
      p = read.mayRefuse().then(async (may) => {
        if (!may) return true;
        const run = await hostExtStorage().getRun(row.runId);
        return read(run && run.tenantId === tenantId ? (run.metadata as Record<string, unknown> | undefined) : undefined);
      });
      byRun.set(row.runId, p);
    }
    return p;
  };
}

// ── authorization + composition ─────────────────────────────────────────

/** Resolve a Documents-backed artifact for the caller, enforcing org access FROM
 *  the record. Returns the DocumentRecord when visible, else null (→ 404). */
async function authorizeDocument(tenantId: string, subject: string | undefined, documentId: string): Promise<DocumentRecord | null> {
  const doc = await getArtifactDocument(tenantId, documentId);
  if (!doc) return null;
  const access = await resolveEffectiveAccess(tenantId, { ...(subject ? { subject } : {}), orgId: doc.orgId });
  if (!access.scopes.includes('workspace:read')) return null;
  // ADR 0610 D3′ / CPC-15 — a project-owned document is membership-scoped; the
  // org gate is not sufficient (the artifact lane is a SECOND door over the same
  // rows the documents feature guards). Consult the ONE subjectAccess seam. Null
  // ⇒ not membership-scoped ⇒ org gate stands. → null (404) on refusal.
  if (!(await canReadArtifactDocument(tenantId, doc, subject))) return null;

  return doc;
}

/** Resolve `(tenantId, subject, artifactId)` to its DocumentRecord, or null when
 *  it is not a document artifact / not found / not visible. */
async function resolveDocumentArtifact(tenantId: string, subject: string | undefined, artifactId: string): Promise<DocumentRecord | null> {
  const parsed = parseArtifactId(artifactId);
  if (!parsed || parsed.source !== 'document') return null;
  return authorizeDocument(tenantId, subject, parsed.sourceId);
}

/** Resolve a Media-backed artifact, enforcing org access FROM the asset record
 *  (mirrors the document path). The third source, `run-event:<…>`, is now LIVE
 *  (ADR 0083 — `resolveRunArtifact` below) and is populated by the run-artifact
 *  producer (`host/runArtifactStore.ts`). A row a node ANNOUNCED on the wire
 *  (`artifact.created`) is also readable through the protocol `getArtifact`
 *  (ADR 0746, `host/runArtifactRead.ts`), which reuses this module's document gate. */
async function resolveMediaArtifact(tenantId: string, subject: string | undefined, artifactId: string): Promise<MediaAsset | null> {
  const parsed = parseArtifactId(artifactId);
  if (!parsed || parsed.source !== 'media') return null;
  const asset = await getAssetByIdForTenant(tenantId, parsed.sourceId);
  if (!asset || !(await assetReadFilter(tenantId, subject)(asset))) return null; // ADR 1211 D5.1 — its project
  const access = await resolveEffectiveAccess(tenantId, { ...(subject ? { subject } : {}), orgId: asset.orgId });
  return access.scopes.includes('workspace:read') ? asset : null;
}

/** ADR 1211 D5.1 — the Library's media rows, without a private project's for someone who
 *  cannot open that project: the media library's own rule, so the two lists agree. A row
 *  whose check fails is left out and logged (as ART-3), never listed. */
async function projectReadableAssets(tenantId: string, subject: string | undefined, rows: MediaAsset[]): Promise<MediaAsset[]> {
  const reads = assetReadFilter(tenantId, subject);
  return filterReadableAssets(rows, (a) => reads(a).catch((err: unknown) => {
    log.warn('artifact_library_project_access_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }));
}

export async function getArtifact(tenantId: string, subject: string | undefined, artifactId: string, gates?: GateReadCtx): Promise<ArtifactProjection | null> {
  const doc = await resolveDocumentArtifact(tenantId, subject, artifactId);
  if (doc) return documentToArtifact(doc);
  const asset = await resolveMediaArtifact(tenantId, subject, artifactId);
  if (asset) return mediaToArtifact(asset);
  const run = await resolveRunArtifact(tenantId, subject, artifactId, gates);
  return run ? runArtifactToArtifact(run) : null;
}

/**
 * ADR 0768 follow-up P2 — the artifacts ONE run produced, for the chat's "open in
 * the Workbench". A FILTER over what the Library already shows this caller, never
 * a wider view: every row resolves through `getArtifact`, the SAME per-artifact
 * gate as `GET /artifacts/:id` (org read for run-output rows; the document/media
 * gates — incl. project membership — for linked rows). Rows the caller may not
 * see are dropped silently (no existence leak). Each item carries `runNodeId` so
 * the chat can match the node the user clicked. Scoped prefix read (no scan).
 */
export async function listArtifactsForRun(
  tenantId: string,
  subject: string | undefined,
  runId: string,
  gates?: GateReadCtx,
): Promise<Array<ArtifactProjection & { runNodeId: string }>> {
  const rows = (await listRunArtifactsForRun(runId)).filter((r) => r.tenantId === tenantId && r.runId === runId);
  const seen = new Set<string>();
  const out: Array<ArtifactProjection & { runNodeId: string }> = [];
  for (const row of rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const id = row.linkedArtifactId ?? `run-event:${row.artifactKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const artifact = await getArtifact(tenantId, subject, id, gates);
    if (artifact) out.push({ ...artifact, runNodeId: row.nodeId });
  }
  return out;
}

/**
 * ADR 1017 D4 — may `subject` read this chat-tool row, for the interactive-artifacts
 * `get` tool (a model reading back what it rendered). Org read
 * on the row's org is the Library's membership answer, or the implicit owner of the
 * caller's OWN personal tenant (`personalTenant`, request- or run-stamped; the
 * `assertOrgScope` ADR 0622 D2 exit, keyed on ownership, never on the tenant's
 * shape). That owner has no member row, and outside demo mode the membership answer
 * alone refused them their own artifact (code grade B1). Then the conversation rule
 * (ADR 0996). It is wider than `resolveRunArtifact` (the Library and
 * `GET /artifacts/:id`) by exactly that owner exit, and only for chat-tool rows the
 * owner's own chat wrote: the Library refusing that owner outside demo mode is filed
 * as `IA67-8`, and when it is fixed both should be this predicate.
 */
export async function canReadChatToolArtifact(
  tenantId: string,
  subject: string,
  row: { tenantId: string; runId: string; orgId: string; linkedArtifactId?: string },
  ctx: { personalTenant?: string | undefined } = {},
): Promise<boolean> {
  if (row.tenantId !== tenantId || row.linkedArtifactId) return false;
  const ownPersonal = ctx.personalTenant === tenantId && isPersonalTenantId(tenantId);
  if (!ownPersonal) {
    const access = await resolveEffectiveAccess(tenantId, { subject, orgId: row.orgId });
    if (!access.scopes.includes('workspace:read')) return false;
  }
  return canReadChatArtifact(row, subject);
}

/** ADR 1017 D2 / ADR 1040 D7 F3 — the chat scope of a conversation run in this
 *  tenant (its chat session + acting user), or null for an unknown or foreign
 *  run. ONE derivation for every per-turn chat read (turn artifacts, tool
 *  summaries), so the two cannot disagree about whose turn it is. */
export async function chatTurnScope(
  tenantId: string,
  conversationRunId: string,
): Promise<{ tenantId: string; conversationId?: string; actingUserId?: string } | null> {
  const run = await hostExtStorage().getRun(conversationRunId);
  if (!run || run.tenantId !== tenantId) return null;
  const meta = (run.metadata ?? {}) as { chatSessionId?: unknown; actingUserId?: unknown };
  return {
    tenantId,
    ...(typeof meta.chatSessionId === 'string' && meta.chatSessionId ? { conversationId: meta.chatSessionId } : {}),
    ...(typeof meta.actingUserId === 'string' && meta.actingUserId ? { actingUserId: meta.actingUserId } : {}),
  };
}

/** ADR 1040 D7 F3 — may `subject` read per-turn chat data of this scope? EXACTLY
 *  the predicate a chat turn's artifacts are read under (`canReadChatToolArtifact`
 *  on that scope's chat lane: the `workspace:read` floor or the own-personal-tenant
 *  exit, then the conversation rule), for data that has no artifact row. */
export async function canReadChatTurn(
  tenantId: string,
  subject: string,
  scope: { tenantId: string; conversationId?: string; actingUserId?: string },
  ctx: { personalTenant?: string | undefined } = {},
): Promise<boolean> {
  // Chat-tool rows are stored with `orgId = tenantId` (chatArtifactScope.ts).
  return canReadChatToolArtifact(tenantId, subject, { tenantId, runId: chatArtifactRunId('chat-viz', scope), orgId: tenantId }, ctx);
}

/** The chat tools that save an artifact under the turn that ran them (ADR 1017 D2). */
const CHAT_TURN_LANES: readonly ChatArtifactLane[] = ['chat-viz', 'chat-code'];

/**
 * ADR 1017 D2 — the artifacts the chat tools saved during ONE chat turn, so the chat
 * can show them under that turn. The caller names the conversation's backing run and
 * the turn's wire message id; the lanes are derived from the RUN's own stamps
 * (`chatSessionId`, `actingUserId`) with the ONE builder the tools minted them with,
 * never from caller input. Every row then goes through `getArtifact`, the gate of
 * `GET /artifacts/:id` that a card's click opens, so a card is listed only when it
 * can open. A missing run, a run of another tenant and an unreadable row all answer
 * the same empty list: no existence oracle.
 */
export async function listArtifactsForChatTurn(
  tenantId: string,
  subject: string | undefined,
  conversationRunId: string,
  turnMessageId: string,
): Promise<Array<ArtifactProjection & { runNodeId: string }>> {
  const scope = await chatTurnScope(tenantId, conversationRunId);
  if (!scope) return [];
  const out: Array<ArtifactProjection & { runNodeId: string }> = [];
  for (const lane of CHAT_TURN_LANES) {
    const laneRunId = chatArtifactRunId(lane, scope);
    const rows = (await listRunArtifactsForRun(laneRunId))
      .filter((r) => r.tenantId === tenantId && r.runId === laneRunId && r.turnMessageId === turnMessageId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const row of rows) {
      const artifact = await getArtifact(tenantId, subject, `run-event:${row.artifactKey}`);
      if (artifact) out.push({ ...artifact, runNodeId: row.nodeId });
    }
  }
  return out;
}

export async function listArtifactRevisions(tenantId: string, subject: string | undefined, artifactId: string, gates?: GateReadCtx): Promise<ArtifactRevisionProjection[] | null> {
  const doc = await resolveDocumentArtifact(tenantId, subject, artifactId);
  if (doc) {
    const versions = await listArtifactDocumentVersions(tenantId, doc.orgId, doc.documentId);
    return versions.map((v) => versionToRevision(artifactId, v));
  }
  const asset = await resolveMediaArtifact(tenantId, subject, artifactId);
  if (asset) return [mediaToRevision(asset)]; // a media blob is a single immutable revision
  const run = await resolveRunArtifact(tenantId, subject, artifactId, gates);
  return run ? [runArtifactToRevision(run)] : null; // a run output is a single immutable revision
}

export async function getArtifactRevision(tenantId: string, subject: string | undefined, artifactId: string, revisionId: string, gates?: GateReadCtx): Promise<ArtifactRevisionProjection | null> {
  const doc = await resolveDocumentArtifact(tenantId, subject, artifactId);
  if (doc) {
    const v = await getArtifactDocumentVersion(tenantId, doc.orgId, doc.documentId, revisionId);
    return v ? versionToRevision(artifactId, v, true) : null;
  }
  const asset = await resolveMediaArtifact(tenantId, subject, artifactId);
  if (asset) return revisionId === mediaRevisionId(asset.assetId) ? mediaToRevision(asset, true) : null;
  const run = await resolveRunArtifact(tenantId, subject, artifactId, gates);
  if (!run) return null;
  return revisionId === runArtifactRevisionId(run.artifactKey) ? runArtifactToRevision(run, true) : null;
}

/**
 * The Library (ADR 0083 P3) — every artifact the caller can see in the tenant, across
 * sources (documents + media + run-event), newest first.
 *
 * Authorization is PER-ORG, resolved FROM each record's org (documents + media live in
 * sub-orgs where the caller's membership is — NOT necessarily the workspace-root org, so a
 * single root-org check would wrongly return an empty Library; review MED-2 fix). Resolved
 * ONCE per distinct org (batched), never per artifact, to avoid the N+1 fan-out
 * (CLAUDE.md rate-limit gotcha). Run-event artifacts are org === tenantId by construction.
 */
/**
 * ADR 0083 §Amendment 2026-07-05 — the Library is an ASSET library, not a run log.
 * Documents and media are assets by construction. A run-event is an asset only when
 * it is a typed artifact (`artifactTypeId` — a slide deck / CAD / campaign / app
 * design / drawing / chart / interactive / production plan / doc.*) or a concrete
 * file link (`kind:'file'`). The raw inline-output fallback (`deriveArtifact` mints
 * `kind:'data'|'text'|'markdown'` with no type) is a run OUTPUT, not a generated
 * asset — it produced the `{`-named rows and is filtered out here. The raw output
 * still exists and stays addressable from the run detail; it just isn't an asset.
 */
export function isLibraryAsset(a: ArtifactProjection): boolean {
  if (a.source !== 'run-event') return true;
  return Boolean(a.artifactTypeId) || a.kind === 'file';
}

export async function listArtifacts(tenantId: string, subject: string | undefined, gates?: GateReadCtx): Promise<ArtifactProjection[]> {
  const [docs, assets, runs] = await Promise.all([
    listArtifactDocumentsForTenant(tenantId),
    listAssetsForTenant(tenantId).then((rows) => projectReadableAssets(tenantId, subject, rows)),
    listRunArtifactsForTenant(tenantId),
  ]);
  // Batch: resolve workspace:read ONCE per distinct org across all candidate records.
  const orgIds = [...new Set<string>([...docs.map((d) => d.orgId), ...assets.map((a) => a.orgId), ...runs.map((r) => r.orgId)])];
  const canRead = new Map<string, boolean>();
  // ART-3 — fail-CLOSED + partial-result: `allSettled` (not `all`) so one org's access
  // resolver erroring deny-filters only that org's artifacts instead of 500-ing the whole
  // Library (an unset `canRead` entry is already a deny via the `.get(...)` filters below).
  // A rejection is LOGGED — fail-closed must not be SILENT (it under-populates the Library).
  const settled = await Promise.allSettled(orgIds.map(async (orgId) => {
    const access = await resolveEffectiveAccess(tenantId, { ...(subject ? { subject } : {}), orgId });
    canRead.set(orgId, access.scopes.includes('workspace:read'));
  }));
  settled.forEach((r, i) => {
    if (r.status === 'rejected') {
      log.warn('artifact_library_org_access_failed', {
        tenantId, orgId: orgIds[i], error: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
    }
  });
  // ADR 0610 D3′ / CPC-15 — the Library LIST is the SECOND half of the artifact
  // door-pair whose single-GET (`authorizeDocument`) is project-gated; without
  // this it enumerates a private project's docs to a non-member org viewer. A
  // project-owned doc is membership-scoped: consult the ONE subjectAccess seam
  // (null ⇒ org gate stands). Media rows were project-gated as they were read
  // (`projectReadableAssets`); run rows are project-gated below through the run their
  // output came from (ADR 1133).
  const visibleDocs = (await Promise.all(docs.map(async (d) => {
    if (!canRead.get(d.orgId)) return null;
    // ADR 0838 D3 — THE document read predicate (was a second copy).
    return (await canReadArtifactDocument(tenantId, d, subject)) ? d : null;
  }))).filter((d): d is NonNullable<typeof d> => d !== null);
  // ADR 0996 — a chat-tool artifact (`chat-code:` / `chat-viz:`) is as
  // private as the conversation it came from; every row is org-scoped to the
  // tenant, so the org gate alone listed a private chat's output to every member.
  // Each conversation is asked once. Fail-closed per row, logged (as ART-3).
  const chatMemo = new Map<string, Promise<boolean>>();
  const projectReadable = runOutputProjectReadable(tenantId, subject);
  const visibleRuns = (await Promise.all(runs.map(async (r) => {
    if (!canRead.get(r.orgId)) return null;
    try {
      if (!(await canReadChatArtifact(r, subject, chatMemo))) return null;
      // A row the Library would not list anyway needs no gate lookup.
      if (!isLibraryAsset(runArtifactToArtifact(r)) || !(await canReadGateRow(r, subject, gates))) return null;
      // ADR 1133 — the GET's project check, so the list cannot enumerate what the GET refuses.
      return (await projectReadable(r)) ? r : null;
    } catch (err) {
      log.warn('artifact_library_chat_access_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }))).filter((r): r is NonNullable<typeof r> => r !== null);
  const projections: ArtifactProjection[] = [
    ...visibleDocs.map(documentToArtifact),
    ...assets.filter((a) => canRead.get(a.orgId)).map(mediaToArtifact),
    ...visibleRuns.map(runArtifactToArtifact),
  ].filter(isLibraryAsset);
  // Stable newest-first ordering, tie-broken by id, so the ART-1 keyset cursor is well-defined.
  return projections.sort((a, b) => {
    const ca = artifactCursor(a), cb = artifactCursor(b);
    return ca < cb ? 1 : ca > cb ? -1 : 0;
  });
}

const log = createLogger('host.artifactProjection');
const DEFAULT_LIBRARY_LIMIT = 100;
const MAX_LIBRARY_LIMIT = 500;
// ART-4 — combined revision-size ceiling for the O(n·m) line/structural diff. Set BELOW the
// max possible combined size (2 × the 1 MB per-version document cap) so the guard is actually
// reachable for a pair of near-max documents — at 2 MB it was dead code (combined can't exceed it).
const MAX_DIFF_CHARS = 1_500_000;
/** Keyset cursor key: `${createdAt}\0${artifactId}` — matches the desc sort in `listArtifacts`. */
function artifactCursor(a: ArtifactProjection): string {
  return `${a.createdAt}\u0000${a.artifactId}`;
}

export interface ListArtifactsPage { artifacts: ArtifactProjection[]; nextCursor?: string }

/**
 * ART-1 — the Library route's BOUNDED view: a keyset page over `listArtifacts`. Caps the wire
 * payload + FE render at `limit` (default 100, max 500) with a `nextCursor` for "load more".
 * NOTE: the underlying store scan is still O(n) (the accepted reference-host posture, FEAT-1);
 * this bounds the PAYLOAD, which is the user-facing risk — full keyset-at-the-store is the
 * id-scheme migration tracked elsewhere.
 */
export async function listArtifactsPage(
  tenantId: string,
  subject: string | undefined,
  opts: { limit?: number; cursor?: string; gates?: GateReadCtx } = {},
): Promise<ListArtifactsPage> {
  const all = await listArtifacts(tenantId, subject, opts.gates);
  const limit = Math.max(1, Math.min(MAX_LIBRARY_LIMIT, Math.trunc(opts.limit ?? DEFAULT_LIBRARY_LIMIT)));
  const start = opts.cursor ? all.findIndex((a) => artifactCursor(a) < opts.cursor!) : 0;
  const from = start < 0 ? all.length : start; // cursor past the end ⇒ empty page
  const page = all.slice(from, from + limit);
  const more = from + page.length < all.length;
  return { artifacts: page, ...(more && page.length > 0 ? { nextCursor: artifactCursor(page[page.length - 1]!) } : {}) };
}

export interface ArtifactDiffResult {
  artifactId: string;
  from: string;
  to: string;
  diff: TextDiff | JsonDiff;
}

/**
 * Diff two IMMUTABLE revisions of an artifact. Both ids MUST be concrete
 * versionIds (never "latest" / a mutable pointer) — an absent revision is a 422,
 * not a silent fallback, so an audit of a diff always pins two fixed revisions.
 * JSON content is structurally diffed; everything else is line-diffed.
 */
export async function diffArtifact(
  tenantId: string,
  subject: string | undefined,
  artifactId: string,
  fromId: string,
  toId: string,
  gates?: GateReadCtx,
): Promise<ArtifactDiffResult | null> {
  const doc = await resolveDocumentArtifact(tenantId, subject, artifactId);
  if (!doc) {
    // Media + run-event artifacts are single immutable revisions — nothing to diff.
    const asset = await resolveMediaArtifact(tenantId, subject, artifactId);
    if (asset) throw new OpenwopError('validation_error', 'media artifacts have a single revision; there is nothing to diff.', 422, { artifactId });
    const run = await resolveRunArtifact(tenantId, subject, artifactId, gates);
    if (run) throw new OpenwopError('validation_error', 'run-output artifacts have a single revision; there is nothing to diff.', 422, { artifactId });
    return null;
  }
  if (!fromId || !toId) {
    throw new OpenwopError('validation_error', 'diff requires concrete from + to revision ids (no "latest").', 422, { artifactId });
  }
  const [a, b] = await Promise.all([
    getArtifactDocumentVersion(tenantId, doc.orgId, doc.documentId, fromId),
    getArtifactDocumentVersion(tenantId, doc.orgId, doc.documentId, toId),
  ]);
  if (!a || !b) {
    throw new OpenwopError('validation_error', 'one or both revisions do not exist for this artifact.', 422, { artifactId, from: fromId, to: toId });
  }
  // ART-4 — the line/structural diff is O(n·m); guard a pathological large-document diff with
  // a 422 rather than spiking CPU/memory. (Run-event/media inline content is 1 MB-capped
  // upstream, so this only bites an unusually large Documents-backed artifact.)
  if (a.content.length + b.content.length > MAX_DIFF_CHARS) {
    throw new OpenwopError('validation_error', `artifact revisions are too large to diff (> ${MAX_DIFF_CHARS} chars combined).`, 422, { artifactId, chars: a.content.length + b.content.length });
  }
  const diff = jsonOrNull(a.content) !== null && jsonOrNull(b.content) !== null
    ? diffJson(jsonOrNull(a.content), jsonOrNull(b.content))
    : diffText(a.content, b.content);
  return { artifactId, from: fromId, to: toId, diff };
}

/** Parse content as JSON, or null when it isn't JSON (so we pick the line-diff). */
function jsonOrNull(content: string): unknown {
  const t = content.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return null;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return null;
  }
}

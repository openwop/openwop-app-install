/**
 * Creative Briefs service (ADR 0353) — CRUD + lifecycle + versions-with-diffs
 * for the visual-brief entity, plus the three deterministic BUILD modes ported
 * from the retired `vendor.myndhyve.ads-studio-core` pilot pack (manual /
 * extraction / merge) and the mood-board assembly over media's deterministic
 * weighted selection (ADR 0352 P4).
 *
 * Tenant+org IDOR-guarded throughout; versions capped; transitions validated
 * (approval gates sharing — the documents precedent).
 */

import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { cleanString, optionalCleanString } from '../../host/boundedStrings.js';
import { createLogger } from '../../observability/logger.js';
import { assetReadFilter, clearUsageForRef, getAsset, selectAssets, syncUsageRefs } from '../media/mediaService.js';
import {
  CREATIVE_BRIEF_STATUSES, STATUS_TRANSITIONS,
  type CreativeBrief, type CreativeBriefStatus, type CreativeBriefVersion, type CreativeDirection, type MoodBoardItem, type PlatformSpec,
} from './types.js';

const MAX = {
  title: 200, str: 600, palette: 8, directions: 3, moodBoard: 12,
  versionsPerBrief: 50, perOrg: 500,
} as const;

const log = createLogger('creative-briefs');

const briefs = new DurableCollection<CreativeBrief>('creative-briefs:brief', (b) => `${b.tenantId}:${b.orgId}:${b.briefId}`);
declareCollection('creative-briefs:brief', { // ADR 1169 P2
  owner: 'creative-briefs', description: 'One visual creative brief of an org: scene, composition, palette, directions, mood board of media assets, platform spec, status and content revision', tenantKey: 'id-prefix', pii: ['createdBy', 'updatedBy'], erasure: 'eraser', eraser: 'eraseCreativeBriefsSubject', retention: { kind: 'permanent', reason: 'org creative record, kept until the brief is deleted' }, references: [{ field: 'campaignBriefId', target: 'campaign-brief:brief', onDelete: 'keep' }],
});
const versions = new DurableCollection<CreativeBriefVersion>('creative-briefs:version', (v) => `${v.tenantId}:${v.orgId}:${v.versionId}`);
declareCollection('creative-briefs:version', { // ADR 1169 P2
  owner: 'creative-briefs', description: 'An immutable snapshot of the content fields of one creative brief revision, with who captured it', tenantKey: 'id-prefix', pii: ['capturedBy'], erasure: 'eraser', eraser: 'eraseCreativeBriefsSubject', retention: { kind: 'permanent', reason: 'revision history, capped at the newest 50 per brief and deleted with the brief' }, references: [{ field: 'briefId', target: 'creative-briefs:brief', onDelete: 'cascade' }],
});

const nowIso = (): string => new Date().toISOString();
const str = (v: unknown, max: number = MAX.str): string | undefined => optionalCleanString(v, max);

function cleanDirections(raw: unknown): CreativeDirection[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
    .map((d) => ({ label: cleanString(d.label, MAX.str), ...(str(d.rationale) ? { rationale: str(d.rationale)! } : {}) }))
    .filter((d) => d.label.length > 0)
    .slice(0, MAX.directions);
}

function cleanMoodBoard(raw: unknown): MoodBoardItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && typeof m.mediaAssetId === 'string')
    .map((m) => ({ mediaAssetId: cleanString(m.mediaAssetId, MAX.str), ...(str(m.note) ? { note: str(m.note)! } : {}) }))
    .slice(0, MAX.moodBoard);
}

function cleanPalette(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const p = raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => cleanString(x, 40)).slice(0, MAX.palette);
  return p.length > 0 ? p : undefined;
}

/** CRV-01 — the smallest and largest side a brief may ask for, in pixels. */
export const SIZE_PX = { min: 16, max: 16384 } as const;

/** CRV-01 — an exact size is a whole number of pixels on BOTH sides. A half size
 *  (one side) or a side out of range is refused, never dropped: a designer handed
 *  "1080 wide" with no height would have to guess. */
function sizeFrom(o: Record<string, unknown>): { widthPx: number; heightPx: number } | undefined {
  const given = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
  const w = o.widthPx; const h = o.heightPx;
  if (!given(w) && !given(h)) return undefined;
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= SIZE_PX.min && v <= SIZE_PX.max;
  if (!ok(w) || !ok(h)) {
    throw new OpenwopError('validation_error', `An exact size needs both \`platformSpec.widthPx\` and \`platformSpec.heightPx\`, each a whole number of pixels from ${SIZE_PX.min} to ${SIZE_PX.max}.`, 400, { field: 'platformSpec' });
  }
  return { widthPx: w, heightPx: h };
}

function cleanPlatformSpec(raw: unknown): PlatformSpec | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const spec: PlatformSpec = {
    ...(str(o.platform, 60) ? { platform: str(o.platform, 60)! } : {}),
    ...(str(o.format, 60) ? { format: str(o.format, 60)! } : {}),
    ...(typeof o.textRulePct === 'number' && Number.isFinite(o.textRulePct) ? { textRulePct: Math.max(0, Math.min(100, o.textRulePct)) } : {}),
    ...(sizeFrom(o) ?? {}),
  };
  return Object.keys(spec).length > 0 ? spec : undefined;
}

export async function listBriefs(tenantId: string, orgId: string): Promise<CreativeBrief[]> {
  // CB-CODE-4 — keys are `${tenantId}:${orgId}:` prefixed, so a bounded prefix
  // scan replaces the full-collection scan (the exact filter stays as the
  // prefix-collision belt-and-braces).
  return (await briefs.listByPrefix(`${tenantId}:${orgId}:`))
    .filter((b) => b.tenantId === tenantId && b.orgId === orgId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getBrief(tenantId: string, orgId: string, briefId: string): Promise<CreativeBrief | null> {
  const b = await briefs.get(`${tenantId}:${orgId}:${briefId}`);
  return b ?? null;
}

async function mustGet(tenantId: string, orgId: string, briefId: string): Promise<CreativeBrief> {
  const b = await getBrief(tenantId, orgId, briefId);
  if (!b) throw new OpenwopError('not_found', 'Creative brief not found.', 404, { briefId });
  return b;
}

/** The optional content fields an update may clear by sending them empty. */
const CLEARABLE = ['subject', 'composition', 'cameraAngle', 'lighting', 'brandPalette', 'messagingIntent'] as const;

export interface BriefContentInput {
  title?: unknown; assetType?: unknown; sceneDescription?: unknown; subject?: unknown; composition?: unknown;
  cameraAngle?: unknown; lighting?: unknown; brandPalette?: unknown; messagingIntent?: unknown;
  platformSpec?: unknown; directions?: unknown; moodBoard?: unknown; campaignBriefId?: unknown;
}

function contentFrom(input: BriefContentInput): Omit<CreativeBriefVersion['snapshot'], never> {
  return {
    title: cleanString(input.title, MAX.title),
    assetType: cleanString(input.assetType, 80) || 'image',
    sceneDescription: cleanString(input.sceneDescription, MAX.str),
    ...(str(input.subject) ? { subject: str(input.subject)! } : {}),
    ...(str(input.composition) ? { composition: str(input.composition)! } : {}),
    ...(str(input.cameraAngle, 120) ? { cameraAngle: str(input.cameraAngle, 120)! } : {}),
    ...(str(input.lighting, 120) ? { lighting: str(input.lighting, 120)! } : {}),
    ...(cleanPalette(input.brandPalette) ? { brandPalette: cleanPalette(input.brandPalette)! } : {}),
    ...(str(input.messagingIntent) ? { messagingIntent: str(input.messagingIntent)! } : {}),
    ...(cleanPlatformSpec(input.platformSpec) ? { platformSpec: cleanPlatformSpec(input.platformSpec)! } : {}),
    directions: cleanDirections(input.directions),
    moodBoard: cleanMoodBoard(input.moodBoard),
  };
}

async function captureVersion(b: CreativeBrief, actor: string): Promise<void> {
  const v: CreativeBriefVersion = {
    versionId: `${b.briefId}:${b.version}`,
    briefId: b.briefId,
    tenantId: b.tenantId,
    orgId: b.orgId,
    version: b.version,
    snapshot: {
      title: b.title, assetType: b.assetType, sceneDescription: b.sceneDescription,
      ...(b.subject ? { subject: b.subject } : {}),
      ...(b.composition ? { composition: b.composition } : {}),
      ...(b.cameraAngle ? { cameraAngle: b.cameraAngle } : {}),
      ...(b.lighting ? { lighting: b.lighting } : {}),
      ...(b.brandPalette ? { brandPalette: b.brandPalette } : {}),
      ...(b.messagingIntent ? { messagingIntent: b.messagingIntent } : {}),
      ...(b.platformSpec ? { platformSpec: b.platformSpec } : {}),
      directions: b.directions,
      moodBoard: b.moodBoard,
    },
    capturedAt: nowIso(),
    capturedBy: actor,
  };
  await versions.put(v);
  const rows = (await versions.listByPrefix(`${b.tenantId}:${b.orgId}:${b.briefId}:`)).sort((a, c) => a.version - c.version);
  for (const stale of rows.slice(0, Math.max(0, rows.length - MAX.versionsPerBrief))) await versions.delete(`${stale.tenantId}:${stale.orgId}:${stale.versionId}`);
}

export async function createBrief(tenantId: string, orgId: string, actor: string, input: BriefContentInput): Promise<CreativeBrief> {
  // CB-CODE-4 — bounded prefix scan (see listBriefs).
  const count = (await briefs.listByPrefix(`${tenantId}:${orgId}:`)).filter((b) => b.tenantId === tenantId && b.orgId === orgId).length;
  if (count >= MAX.perOrg) throw new OpenwopError('validation_error', `Creative-brief cap reached (${MAX.perOrg}).`, 400, {});
  const content = contentFrom(input);
  if (!content.title) throw new OpenwopError('validation_error', 'Field `title` is required.', 400, { field: 'title' });
  if (!content.sceneDescription) throw new OpenwopError('validation_error', 'Field `sceneDescription` is required.', 400, { field: 'sceneDescription' });
  const ts = nowIso();
  const b: CreativeBrief = {
    briefId: `cbrief:${randomUUID()}`,
    tenantId, orgId,
    ...(str(input.campaignBriefId, 120) ? { campaignBriefId: str(input.campaignBriefId, 120)! } : {}),
    ...content,
    status: 'draft',
    version: 1,
    createdBy: actor, updatedBy: actor, createdAt: ts, updatedAt: ts,
  };
  await briefs.put(b);
  await captureVersion(b, actor);
  await stampMoodBoardUsage(b);
  return b;
}

/**
 * CB-CODE-3 / CS-DATA-4 — the SINGLE guarded writer for a version-bumping brief
 * mutation (the priority-matrix `mutateSessionRow` precedent). `mutate` is a
 * PURE function applied to the FRESHLY-READ row and committed via the storage
 * compare-and-swap; a lost race re-reads + re-applies (3 attempts), then 409s.
 * The version snapshot is captured only AFTER the CAS commit, so a snapshot can
 * never record a version the row never held (the read-modify-write overwrite
 * this replaced).
 */
async function mutateBrief(tenantId: string, orgId: string, briefId: string, actor: string, mutate: (current: CreativeBrief) => CreativeBrief, opts?: { snapshot?: boolean }): Promise<CreativeBrief> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await mustGet(tenantId, orgId, briefId);
    const next = mutate(current);
    if (await briefs.compareAndSwap(current, next)) {
      if (opts?.snapshot !== false) {
        await captureVersion(next, actor);
        await stampMoodBoardUsage(next);
      }
      return next;
    }
  }
  throw new OpenwopError('conflict', 'The brief was modified concurrently — retry.', 409, { briefId });
}

export async function updateBrief(tenantId: string, orgId: string, briefId: string, actor: string, input: BriefContentInput): Promise<CreativeBrief> {
  return mutateBrief(tenantId, orgId, briefId, actor, (existing) => {
    const content = contentFrom({
      title: input.title ?? existing.title,
      assetType: input.assetType ?? existing.assetType,
      sceneDescription: input.sceneDescription ?? existing.sceneDescription,
      subject: input.subject ?? existing.subject,
      composition: input.composition ?? existing.composition,
      cameraAngle: input.cameraAngle ?? existing.cameraAngle,
      lighting: input.lighting ?? existing.lighting,
      brandPalette: input.brandPalette ?? existing.brandPalette,
      messagingIntent: input.messagingIntent ?? existing.messagingIntent,
      platformSpec: input.platformSpec ?? existing.platformSpec,
      directions: input.directions ?? existing.directions,
      moodBoard: input.moodBoard ?? existing.moodBoard,
    });
    if (!content.title) throw new OpenwopError('validation_error', 'Field `title` is required.', 400, { field: 'title' });
    // R2 CRB-SP-10 — symmetric with createBrief: a PATCH could blank the
    // required sceneDescription ('' ?? existing keeps '').
    if (!content.sceneDescription) throw new OpenwopError('validation_error', 'Field `sceneDescription` is required.', 400, { field: 'sceneDescription' });
    const next: CreativeBrief = {
      ...existing, ...content,
      // A content edit on an approved brief demotes to draft (the campaign-brief
      // re-approval discipline); the sharing route purges links on demotion.
      status: existing.status === 'approved' ? 'draft' : existing.status,
      version: existing.version + 1,
      updatedBy: actor, updatedAt: nowIso(),
    };
    // R2 CRB-SP-7 (review fold-in) — `platformSpec: null` is an explicit CLEAR.
    // Absent-key means keep, and a cleaned-to-empty spec is omitted from
    // `content`, so the spread above resurrects the stored value: no payload
    // shape could clear the field (the Save button then re-armed forever).
    if (input.platformSpec === null) delete next.platformSpec;
    // CRV-01 — the same resurrection hit every optional field: a field the caller
    // SENT and that cleaned to nothing (an emptied text box, an emptied palette) is
    // absent from `content`, so the spread kept the stored value and it could never
    // be cleared. Sent-and-empty now clears; absent still keeps.
    for (const key of CLEARABLE) {
      if (input[key] !== undefined && content[key] === undefined) delete next[key];
    }
    return next;
  });
}

export async function transitionBrief(tenantId: string, orgId: string, briefId: string, actor: string, statusRaw: unknown): Promise<CreativeBrief> {
  const status = statusRaw as CreativeBriefStatus;
  if (!CREATIVE_BRIEF_STATUSES.includes(status)) {
    throw new OpenwopError('validation_error', `\`status\` MUST be one of: ${CREATIVE_BRIEF_STATUSES.join(', ')}.`, 400, { field: 'status' });
  }
  // R2 CRB-SP-2 — this was a non-CAS read-then-put: a transition racing a
  // concurrent PATCH could erase the edit, approve content the approver never
  // saw, and REGRESS `version` (corrupting render `briefVersion` semantics).
  // Same CAS writer as every other mutation; transitions still don't bump
  // version or snapshot (round-1 semantics), so the legality check runs
  // against the FRESH row inside the mutate.
  return mutateBrief(tenantId, orgId, briefId, actor, (existing) => {
    if (existing.status === status) return existing; // idempotent no-op (CAS on identical row succeeds)
    if (!STATUS_TRANSITIONS[existing.status].includes(status)) {
      throw new OpenwopError('conflict', `Invalid transition: ${existing.status} → ${status}.`, 409, { from: existing.status, to: status });
    }
    // R2 CRB-SP-10 — approval is what unlocks EXTERNAL sharing, and the UI copy
    // says error-severity issues "must be fixed": the gate now agrees.
    if (status === 'approved') {
      const issues = validateBriefContent(existing).filter((i) => i.severity === 'error');
      if (issues.length > 0) {
        throw new OpenwopError('validation_error', `Cannot approve: ${issues.length} blocking issue(s) — ${issues.map((i) => i.message).join(' ')}`, 409, { issues });
      }
    }
    return { ...existing, status, updatedBy: actor, updatedAt: nowIso() };
  }, { snapshot: false });
}

export async function deleteBrief(tenantId: string, orgId: string, briefId: string): Promise<boolean> {
  const existing = await getBrief(tenantId, orgId, briefId);
  if (!existing) return false;
  // ADR 1039 D6 (CB82WF-6) — this function owns EVERY child cascade, and the
  // brief row goes LAST. Children first is the "a mid-way failure leaves no
  // orphans reachable from a parent" rule the versions loop always followed,
  // extended to every child: a failed cascade throws while the brief still
  // exists, so the delete fails visibly and a retry finishes it. (Before, the
  // render and comment cascades lived on the DELETE route only, so the demo
  // clear in `features/campaign-orchestration/campaignShowcaseSeed.ts` orphaned both; WF-SHARE-3 moved the
  // share-link cascade here for the same reason.)
  //
  // Dynamic imports: `sharing/sharingService.ts`, `render/renderService.ts` and
  // `comments/commentsService.ts` all import THIS module, so a static edge back
  // would cycle. Every step is idempotent, so a retried delete is safe.
  for (const v of await versions.listByPrefix(`${tenantId}:${orgId}:${briefId}:`)) await versions.delete(`${v.tenantId}:${v.orgId}:${v.versionId}`);
  const { deleteRendersForBrief } = await import('./render/renderService.js');
  await deleteRendersForBrief(tenantId, orgId, briefId);
  const { pruneThreadsForResourceAndComposites } = await import('../comments/commentsService.js');
  await pruneThreadsForResourceAndComposites(tenantId, 'creative_brief', briefId);
  const { purgeLinksForResource } = await import('../sharing/sharingService.js');
  await purgeLinksForResource(tenantId, 'creative_brief', briefId);
  // CB-CODE-2 / CS-DATA-2 — the mood board's media usage-refs are bookkeeping
  // media owns: best-effort like the stamping that wrote them, never blocking.
  try {
    await clearUsageForRef(tenantId, orgId, 'creative-brief', briefId);
  } catch (err) {
    log.warn('usage-ref cascade failed on brief delete', { briefId, error: err instanceof Error ? err.message : String(err) });
  }
  await briefs.delete(`${tenantId}:${orgId}:${briefId}`);
  return true;
}

/** One compare-and-swap rewrite of a row's actor fields (ADR 1039 D7). `fix`
 *  returns null when the FRESH row no longer names the subject; a lost race
 *  re-reads, and three lost races throw. Never through `mutateBrief`: an erasure is not a content edit, so it
 *  must not bump `version`, snapshot, or demote an approved brief. */
export async function casRewrite<T extends object>(col: DurableCollection<T>, key: string, fix: (row: T) => T | null): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await col.get(key);
    if (!current) return false;
    const next = fix(current);
    if (!next) return false;
    if (await col.compareAndSwap(current, next)) return true;
  }
  // CB-P2-M1 — a row the eraser could not rewrite still names the subject: that
  // is an incomplete erasure, so it fails the eraser (counted, retryable) rather
  // than being reported as a smaller success.
  throw new Error(`erasure could not rewrite ${key} after three compare-and-swap attempts`);
}

/** ADR 1039 D7 — tombstone the subject in briefs (`createdBy`, `updatedBy`) and
 *  version snapshots (`capturedBy`). Rows are kept: they are the org's creative
 *  record. Returns the rows rewritten. */
export async function tombstoneBriefActors(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  let n = 0;
  for (const b of await briefs.listByPrefix(`${tenantId}:`)) {
    if (b.tenantId !== tenantId || !(forms.has(b.createdBy) || forms.has(b.updatedBy))) continue;
    const ok = await casRewrite(briefs, `${b.tenantId}:${b.orgId}:${b.briefId}`, (row) => (forms.has(row.createdBy) || forms.has(row.updatedBy)
      ? { ...row, ...(forms.has(row.createdBy) ? { createdBy: tombstone } : {}), ...(forms.has(row.updatedBy) ? { updatedBy: tombstone } : {}) }
      : null));
    if (ok) n += 1;
  }
  for (const v of await versions.listByPrefix(`${tenantId}:`)) {
    if (v.tenantId !== tenantId || !forms.has(v.capturedBy)) continue;
    if (await casRewrite(versions, `${v.tenantId}:${v.orgId}:${v.versionId}`, (row) => (forms.has(row.capturedBy) ? { ...row, capturedBy: tombstone } : null))) n += 1;
  }
  return n;
}

export async function listVersions(tenantId: string, orgId: string, briefId: string): Promise<CreativeBriefVersion[]> {
  await mustGet(tenantId, orgId, briefId);
  return (await versions.listByPrefix(`${tenantId}:${orgId}:${briefId}:`)).sort((a, b) => b.version - a.version);
}

/** Field-level diff between two versions (the spec's diff view; computed, not stored). */
export function diffVersions(a: CreativeBriefVersion, b: CreativeBriefVersion): Array<{ field: string; from: unknown; to: unknown }> {
  const fields = new Set([...Object.keys(a.snapshot), ...Object.keys(b.snapshot)]);
  const out: Array<{ field: string; from: unknown; to: unknown }> = [];
  for (const f of fields) {
    const av = (a.snapshot as Record<string, unknown>)[f];
    const bv = (b.snapshot as Record<string, unknown>)[f];
    if (JSON.stringify(av) !== JSON.stringify(bv)) out.push({ field: f, from: av, to: bv });
  }
  return out;
}

// ── Mood board (ADR 0353 P3) ─────────────────────────────────────────────────

/** Assemble a mood-board PROPOSAL from the media library's deterministic
 *  weighted selection; when nothing matches, the needsAsset gap lands on the
 *  brief as the "go shoot this" note. ADR 1211 D5.1 — `subject` (the person asking)
 *  is offered only files they can open in Media. */
export async function assembleMoodBoard(tenantId: string, orgId: string, briefId: string, actor: string, criteria: { product?: string; industry?: string; useCase?: string; personaIds?: string[]; limit?: number }, subject: string | undefined): Promise<CreativeBrief> {
  await mustGet(tenantId, orgId, briefId); // 404 before the (side-effect-free) selection
  const result = await selectAssets(tenantId, orgId, { ...criteria, limit: criteria.limit ?? 6 }, assetReadFilter(tenantId, subject));
  const moodBoard: MoodBoardItem[] = result.assets.map((s) => ({ mediaAssetId: s.asset.assetId, note: s.matched.length > 0 ? `matched: ${s.matched.join(', ')}` : 'library fallback' }));
  return mutateBrief(tenantId, orgId, briefId, actor, (existing) => {
    const next: CreativeBrief = {
      ...existing,
      moodBoard,
      // CB-CODE-1 — assembling onto an APPROVED brief is a content edit exactly
      // like PATCH: demote to draft (the re-approval discipline); the route
      // purges share links on the demotion, same as the PATCH flow.
      status: existing.status === 'approved' ? 'draft' : existing.status,
      ...(result.needsAsset ? { needsAssetNote: `No library asset matches ${JSON.stringify(result.needsAsset.criteria)} — plan a shoot or generate a concept.` } : {}),
      version: existing.version + 1,
      updatedBy: actor, updatedAt: nowIso(),
    };
    if (!result.needsAsset) delete (next as Partial<CreativeBrief>).needsAssetNote;
    return next;
  });
}

/** Stamp `creative-brief` usage-refs for the mood board's assets (ADR 0352 P6
 *  — the "used in N campaigns" graph). Serve tokens are media-internal, so the
 *  ref sync resolves by assetId → token via the media service's own rows. */
async function stampMoodBoardUsage(b: CreativeBrief): Promise<void> {
  try {
    const tokens: string[] = [];
    for (const item of b.moodBoard) {
      const a = await getAsset(b.tenantId, b.orgId, item.mediaAssetId);
      if (a) tokens.push(a.serveToken);
    }
    await syncUsageRefs(b.tenantId, b.orgId, { kind: 'creative-brief', id: b.briefId, label: b.title }, tokens);
  } catch (err) {
    // Best-effort — usage stamping never fails a brief write, but the failure
    // is logged rather than swallowed (CB-CODE-7).
    log.warn('mood-board usage stamping failed', { briefId: b.briefId, error: err instanceof Error ? err.message : String(err) });
  }
}

// ── The ported BUILD modes (ADR 0353 P2 — from vendor.myndhyve.ads-studio-core) ──

/** CRV-02 — the fewest creative directions a brief may be approved with. */
export const MIN_DIRECTIONS = 2;

export interface BuildIssue { field: string; severity: 'error' | 'warning'; message: string }

/** Deterministic completeness validation (the pilot pack's `validateBrief`,
 *  re-expressed for the visual-brief shape). */
export function validateBriefContent(b: Pick<CreativeBrief, 'title' | 'sceneDescription' | 'directions' | 'messagingIntent' | 'platformSpec'>): BuildIssue[] {
  const issues: BuildIssue[] = [];
  if (!b.title?.trim()) issues.push({ field: 'title', severity: 'error', message: 'A title is required' });
  if (!b.sceneDescription?.trim()) issues.push({ field: 'sceneDescription', severity: 'error', message: 'A scene description is required' });
  // CRV-02 — one direction is not a choice, and a direction with no reason cannot be
  // weighed against another. Both block approval (approval is what unlocks sharing).
  const directions = b.directions ?? [];
  if (directions.length < MIN_DIRECTIONS) {
    issues.push({ field: 'directions', severity: 'error', message: `At least ${MIN_DIRECTIONS} creative directions are required (this brief has ${directions.length}).` });
  }
  const unreasoned = directions.filter((d) => !d.rationale?.trim());
  if (unreasoned.length > 0) {
    issues.push({ field: 'directions', severity: 'error', message: `Every creative direction needs a reason. Missing for: ${unreasoned.map((d) => `"${d.label}"`).join(', ')}.` });
  }
  if (!b.messagingIntent?.trim()) issues.push({ field: 'messagingIntent', severity: 'warning', message: 'Messaging intent helps the designer land the point' });
  if (!b.platformSpec?.platform) issues.push({ field: 'platformSpec', severity: 'warning', message: 'No platform target selected' });
  return issues;
}

/** MERGE mode: overlay sparse `patch` fields onto `base` (arrays replace,
 *  scalars overlay-if-present) — the pilot pack's merge semantics. */
export function mergeBriefContent(base: BriefContentInput, patch: BriefContentInput): BriefContentInput {
  const out: BriefContentInput = { ...base };
  for (const k of Object.keys(patch) as Array<keyof BriefContentInput>) {
    const v = patch[k];
    if (v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')) out[k] = v;
  }
  return out;
}

/** EXTRACTION mode: derive a visual-brief draft from a campaign messaging
 *  kernel + channel context (deterministic projection — the AI variant rides
 *  the Creative Director agent, not this builder). */
export function extractBriefContent(input: { title?: string; assetType?: string; kernel?: { headline?: string; supportingStatement?: string; primaryCta?: string; tone?: string }; industry?: string; platform?: string }): BriefContentInput {
  const k = input.kernel ?? {};
  return {
    title: input.title ?? (k.headline ? `Visual: ${k.headline}` : 'Untitled visual brief'),
    assetType: input.assetType ?? 'image',
    sceneDescription: [k.headline, k.supportingStatement].filter(Boolean).join(' — ') || 'Scene to be defined.',
    messagingIntent: [k.headline, k.primaryCta ? `CTA: ${k.primaryCta}` : ''].filter(Boolean).join(' · '),
    ...(input.platform ? { platformSpec: { platform: input.platform } } : {}),
    directions: [
      { label: 'Product in use', rationale: 'Show the outcome the buyer wants' },
      { label: 'Before / after', rationale: 'Contrast the pain with the solution' },
    ],
    moodBoard: [],
  };
}

// Test-only.
export async function __clearCreativeBriefs(): Promise<void> {
  for (const b of await briefs.list()) await briefs.delete(`${b.tenantId}:${b.orgId}:${b.briefId}`);
  for (const v of await versions.list()) await versions.delete(`${v.tenantId}:${v.orgId}:${v.versionId}`);
}

/** ADR 1170 P2 — the read twin of `tombstoneBriefActors`: the tenant's briefs and
 *  version snapshots, over the same prefixes and tenant check. Read only. */
export async function listBriefRowsForSubjectExport(tenantId: string): Promise<{ briefs: CreativeBrief[]; versions: CreativeBriefVersion[] }> {
  return {
    briefs: (await briefs.listByPrefix(`${tenantId}:`)).filter((b) => b.tenantId === tenantId),
    versions: (await versions.listByPrefix(`${tenantId}:`)).filter((v) => v.tenantId === tenantId),
  };
}

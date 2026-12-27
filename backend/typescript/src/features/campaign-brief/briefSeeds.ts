/**
 * ADR 1272 D2–D3 (CMP-03) — start a brief from a web page or a document.
 *
 * A person gives the brief a source (a web address or a file). The source is stored
 * in the brief's own sources collection, and the `campaign-studio.brief-seeds` chain
 * (`extract-seeds`, ADR 0356 P3) proposes personas, a product summary and competitors
 * from it, with sources. Nothing reaches the brief until a person applies the
 * proposals they chose: `applyBriefSeeds` re-reads them from the run's stored output,
 * never from the caller (the CLAUDE.md human-gate rule).
 *
 * One start for both doors: the brief page's route and the Strategist's
 * `seeds.run` tool both call `startBriefSeedsRun` (the ADR 1270 copy-bank pattern).
 */

import { createHash } from 'node:crypto';
import type { RunRecord } from '../../types.js';
import type { Storage } from '../../storage/index.js';
import { OpenwopError } from '../../types.js';
import { runAiDefaultFor } from '../../host/runAiDefault.js';
import { getProviderConfig } from '../../providers/catalog.js';
import { startWorkflowRun, type StartRunDeps } from '../../host/runStarter.js';
import { claimIgnition, recordIgnitionRun, releaseIgnition, ignitionKey } from '../../host/ignitionGuard.js';
import { createLogger } from '../../observability/logger.js';
import { createCollection, getCollection, ingestDocument } from '../kb/kbService.js';
import { getBrief, recordBriefSeedsApplied, updateBrief } from './briefService.js';
import { createPersona, deletePersona } from './personaService.js';
import { briefRunTag } from './copyBankStart.js';
import { BRIEF_SEEDS_WORKFLOW_ID } from './intelWorkflows.js';
import type { CampaignBrief, Persona } from './types.js';

const log = createLogger('campaign-brief.seeds');

/** How many of the workspace's newest seeds runs the last-run read looks through. */
export const BRIEF_SEEDS_RECENT_RUNS = 50;
/** The brief keeps at most this many competitors (`parseCompetitors`). */
const COMPETITORS_MAX = 10;
const URL_MAX = 2048;
const TITLE_MAX = 200;

/** The brief's own sources collection: one per brief, in the brief's org, found by
 *  point lookup (an in-process caller may name a collection id, ADR 0100). */
export function briefSourcesCollectionId(briefId: string): string {
  return `brief-sources-${briefId}`;
}

export type BriefSeedsSource =
  | { kind: 'url'; url: string; title?: string }
  | { kind: 'file'; contentBase64: string; contentType: string; title: string };

export type BriefSeedsRefusal = { ok: false; code: 'validation_error' | 'not_found'; message: string; field?: string };

export type BriefSeedsStartResult =
  | { ok: true; runId: string; reused: false; collectionId: string }
  | { ok: true; runId: string | null; reused: true; collectionId: string }
  | BriefSeedsRefusal
  /** The KB refused the source, or the run starter refused or threw: the caller
   *  maps `error` (a KB refusal keeps its own status and code). */
  | { ok: false; code: 'ingest_failed' | 'start_failed'; message: string; error: unknown };

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A web address or a file, never both; `http(s)` only. The KB applies its own
 *  fetch, size and type checks on top. */
export function parseBriefSeedsSource(input: Record<string, unknown>): { ok: true; source: BriefSeedsSource } | BriefSeedsRefusal {
  const url = str(input.url);
  const contentBase64 = typeof input.contentBase64 === 'string' ? input.contentBase64 : '';
  const title = str(input.title).slice(0, TITLE_MAX);
  if (url && contentBase64) return { ok: false, code: 'validation_error', message: 'Give a web address or a file, not both.' };
  if (url) {
    if (url.length > URL_MAX) return { ok: false, code: 'validation_error', message: 'That web address is too long.', field: 'url' };
    let parsed: URL;
    try { parsed = new URL(url); } catch { return { ok: false, code: 'validation_error', message: 'That is not a web address.', field: 'url' }; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, code: 'validation_error', message: 'Use a web address that starts with https:// or http://.', field: 'url' };
    }
    return { ok: true, source: { kind: 'url', url: parsed.toString(), ...(title ? { title } : {}) } };
  }
  if (contentBase64) {
    const contentType = str(input.contentType);
    if (!contentType) return { ok: false, code: 'validation_error', message: 'Say what kind of file this is.', field: 'contentType' };
    return { ok: true, source: { kind: 'file', contentBase64, contentType, title: title || 'Uploaded document' } };
  }
  return { ok: false, code: 'validation_error', message: 'Give a web address or a file to start from.', field: 'url' };
}

/** The duplicate-start key: the same source on the same brief within the window. */
function sourceFingerprint(source: BriefSeedsSource): string {
  const h = createHash('sha256');
  if (source.kind === 'url') h.update(`url\0${source.url}`);
  else h.update(`file\0${source.contentType}\0${source.contentBase64}`);
  return h.digest('hex').slice(0, 32);
}

/** The brief's sources collection, created on first use in the brief's org. */
async function ensureSourcesCollection(brief: CampaignBrief, actingUserId: string): Promise<string> {
  const collectionId = briefSourcesCollectionId(brief.id);
  const caller = { subject: actingUserId };
  if (await getCollection(brief.tenantId, brief.orgId, collectionId, caller)) return collectionId;
  await createCollection(brief.tenantId, brief.orgId, actingUserId, {
    name: `Sources: ${brief.name}`.slice(0, 120),
    description: 'Web pages and documents a campaign brief was started from (ADR 1272).',
  }, { collectionId });
  return collectionId;
}

export async function startBriefSeedsRun(deps: StartRunDeps, req: {
  tenantId: string;
  briefId: string;
  actingUserId: string;
  input: Record<string, unknown>;
  runExtras?: Record<string, unknown>;
  metadataExtras?: Record<string, unknown>;
}): Promise<BriefSeedsStartResult> {
  const parsed = parseBriefSeedsSource(req.input);
  if (!parsed.ok) return parsed;
  const { source } = parsed;
  const brief = await getBrief(req.tenantId, req.briefId);
  if (!brief) return { ok: false, code: 'not_found', message: 'That brief was not found.' };
  const collectionId = briefSourcesCollectionId(brief.id);
  // Claim BEFORE storing the source, so a double click stores it once.
  const key = ignitionKey('campaign-brief.seeds', brief.id, sourceFingerprint(source));
  const claim = await claimIgnition(req.tenantId, key);
  if (!claim.claimed) return { ok: true, runId: claim.existingRunId ?? null, reused: true, collectionId };
  try {
    await ensureSourcesCollection(brief, req.actingUserId);
    await ingestDocument(req.tenantId, brief.orgId, req.actingUserId, collectionId,
      source.kind === 'url'
        ? { url: source.url, ...(source.title ? { title: source.title } : {}) }
        : { contentBase64: source.contentBase64, contentType: source.contentType, title: source.title },
      {}, { subject: req.actingUserId });
  } catch (err) {
    await releaseIgnition(req.tenantId, key);
    log.warn('brief_seeds_ingest_failed', { tenantId: req.tenantId, briefId: brief.id, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, code: 'ingest_failed', message: 'The source could not be stored.', error: err };
  }
  let startError: unknown;
  const runId = await startWorkflowRun(deps, {
    tenantId: req.tenantId,
    workflowId: BRIEF_SEEDS_WORKFLOW_ID,
    ...(req.runExtras ?? {}),
    inputs: { orgId: brief.orgId, collectionId },
    metadata: {
      actingUserId: req.actingUserId,
      ...(req.metadataExtras ?? {}),
      campaignBrief: { briefId: brief.id, kind: 'seeds' },
      ...(await briefRunTag(req.tenantId, brief.id)),
    },
  }).catch((err) => {
    log.warn('brief_seeds_dispatch_threw', { tenantId: req.tenantId, briefId: brief.id, error: err instanceof Error ? err.message : String(err) });
    startError = err;
    return null;
  });
  if (!runId) {
    await releaseIgnition(req.tenantId, key);
    return { ok: false, code: 'start_failed', message: 'The workflow that reads the source could not start.', error: startError };
  }
  await recordIgnitionRun(req.tenantId, key, runId);
  log.info('brief_seeds_dispatched', { tenantId: req.tenantId, briefId: brief.id, runId });
  return { ok: true, runId, reused: false, collectionId };
}

// ── The last run and its proposals ───────────────────────────────────────────

export interface SeedPersonaProposal {
  name: string;
  role: string;
  buyerStage: string;
  painPoints: string[];
  objections: string[];
  sourceDocIds: string[];
}

export interface BriefSeedsProposals {
  personas: SeedPersonaProposal[];
  productSummary: string;
  competitors: string[];
  /** The documents the proposals were drawn from, as the KB retrieval named them. */
  sources: Array<{ documentId: string; title: string }>;
}

export interface BriefSeedsLastRun {
  runId: string;
  status: RunRecord['status'];
  createdAt: string;
  /** Present once the seeds step completed. */
  proposals?: BriefSeedsProposals;
  /** A failed run's typed error (`grounding_insufficient`, `generation_empty`, …). */
  error?: { code: string; message: string; /** The AI provider's name, when it was the provider that failed. */ provider?: string };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strList = (v: unknown, max = 20): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 500)).slice(0, max) : [];

/** The node's stored output, re-shaped and bounded. Anything malformed is dropped. */
export function proposalsOf(outputs: Record<string, unknown>): BriefSeedsProposals | undefined {
  const p = outputs.proposals;
  if (!isObj(p)) return undefined;
  const personas: SeedPersonaProposal[] = (Array.isArray(p.personas) ? p.personas : [])
    .filter(isObj)
    .filter((x) => str(x.name).length > 0)
    .slice(0, 12)
    .map((x) => ({
      name: str(x.name).slice(0, 120),
      role: str(x.role).slice(0, 120),
      buyerStage: str(x.buyerStage).slice(0, 60),
      painPoints: strList(x.painPoints),
      objections: strList(x.objections),
      sourceDocIds: strList(x.sourceDocIds, 20),
    }));
  const sources = (Array.isArray(outputs.citations) ? outputs.citations : [])
    .filter(isObj)
    .filter((c) => str(c.documentId).length > 0)
    .slice(0, 20)
    .map((c) => ({ documentId: str(c.documentId), title: str(c.title).slice(0, 200) }));
  return {
    personas,
    productSummary: str(p.productSummary).slice(0, 4000),
    competitors: strList(p.competitors, COMPETITORS_MAX * 2).map((c) => c.slice(0, 80)),
    sources,
  };
}

/** The brief's newest seeds run among the workspace's newest, and its proposals.
 *  A run counts only when it is the seeds workflow in this tenant (the query) and
 *  stamped for this brief by `startBriefSeedsRun`. */
export async function lastBriefSeedsRun(storage: Storage, tenantId: string, briefId: string): Promise<BriefSeedsLastRun | null> {
  const runs = await storage.listRuns({ tenantId, workflowId: BRIEF_SEEDS_WORKFLOW_ID, limit: BRIEF_SEEDS_RECENT_RUNS });
  const run = runs.find((r) => { const tag = r.metadata?.campaignBrief; return isObj(tag) && tag.briefId === briefId && tag.kind === 'seeds'; });
  if (!run) return null;
  const last: BriefSeedsLastRun = { runId: run.runId, status: run.status, createdAt: run.createdAt };
  if (run.error) {
    last.error = { code: run.error.code, message: run.error.message };
    const used = run.error.code.startsWith('provider_') ? runAiDefaultFor(run.configurable, run.metadata) : null;
    const entry = used ? getProviderConfig(used.provider) : null;
    // A managed tier's label is an offer ("Try it free"), not a provider's name.
    const provider = entry?.managed ? undefined : entry?.label;
    if (provider) last.error.provider = provider;
  }
  let outputs: Record<string, unknown> | null = null;
  for (const e of await storage.listEvents(run.runId)) {
    if (e.type !== 'node.completed' || !e.nodeId || !(e.nodeId === 'extract_seeds' || e.nodeId.endsWith('_extract_seeds'))) continue;
    const o = (e.payload as { outputs?: unknown } | undefined)?.outputs;
    if (isObj(o)) outputs = o;
  }
  const proposals = outputs ? proposalsOf(outputs) : undefined;
  if (proposals) last.proposals = proposals;
  return last;
}

// ── Apply (the human gate) ───────────────────────────────────────────────────

export interface BriefSeedsChoice {
  runId: string;
  /** The brief version the person was looking at. */
  version: number;
  /** Indexes into the run's personas. */
  personas: number[];
  productSummary: boolean;
  /** Indexes into the run's competitors. */
  competitors: number[];
}

/** The body's choice, or a 400 naming the field. */
export function parseBriefSeedsChoice(body: Record<string, unknown>): BriefSeedsChoice {
  const runId = str(body.runId);
  if (!runId) throw new OpenwopError('validation_error', '`runId` is required.', 400, { field: 'runId' });
  if (typeof body.version !== 'number' || !Number.isInteger(body.version)) {
    throw new OpenwopError('validation_error', '`version` (the brief version you applied from) is required.', 400, { field: 'version' });
  }
  const indexes = (v: unknown, field: string): number[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) {
      throw new OpenwopError('validation_error', `\`${field}\` must be a list of proposal positions.`, 400, { field });
    }
    return [...new Set(v as number[])];
  };
  return {
    runId,
    version: body.version,
    personas: indexes(body.personas, 'personas'),
    productSummary: body.productSummary === true,
    competitors: indexes(body.competitors, 'competitors'),
  };
}

/**
 * Apply what a person chose. The proposals are re-read from the brief's LATEST
 * seeds run (a stale run or brief version is a 409); every position must exist
 * there. Personas are created in the brief's org and attached; the summary
 * replaces the product description; competitors are merged without duplicates.
 * If the brief write fails, the personas created for it are removed again.
 */
export async function applyBriefSeeds(storage: Storage, req: {
  tenantId: string;
  brief: CampaignBrief;
  actingUserId: string;
  choice: BriefSeedsChoice;
}): Promise<{ brief: CampaignBrief; personas: Persona[] }> {
  const { tenantId, brief, actingUserId, choice } = req;
  if ((brief.version ?? 1) !== choice.version) {
    throw new OpenwopError('conflict', 'The brief changed after these proposals were shown. Reload and apply again.', 409, { reason: 'brief_changed' });
  }
  const last = await lastBriefSeedsRun(storage, tenantId, brief.id);
  if (!last || last.runId !== choice.runId) {
    throw new OpenwopError('conflict', 'These proposals are not the brief\'s latest. Reload and apply again.', 409, { reason: 'seeds_superseded' });
  }
  const proposals = last.proposals;
  if (!proposals) throw new OpenwopError('conflict', 'That run has no proposals to apply.', 409, { reason: 'seeds_not_ready' });
  const outOfRange = (list: number[], len: number): boolean => list.some((i) => i >= len);
  if (outOfRange(choice.personas, proposals.personas.length)) {
    throw new OpenwopError('validation_error', 'A chosen persona is not in these proposals.', 400, { field: 'personas' });
  }
  if (outOfRange(choice.competitors, proposals.competitors.length)) {
    throw new OpenwopError('validation_error', 'A chosen competitor is not in these proposals.', 400, { field: 'competitors' });
  }
  const summary = choice.productSummary ? proposals.productSummary : '';
  if (choice.productSummary && !summary) {
    throw new OpenwopError('validation_error', 'These proposals have no product summary.', 400, { field: 'productSummary' });
  }
  if (choice.personas.length === 0 && !summary && choice.competitors.length === 0) {
    throw new OpenwopError('validation_error', 'Choose at least one proposal to apply.', 400, {});
  }

  const created: Persona[] = [];
  try {
    for (const i of choice.personas) {
      const p = proposals.personas[i]!;
      created.push(await createPersona(tenantId, brief.orgId, actingUserId, {
        name: p.name, role: p.role, buyerStage: p.buyerStage, painPoints: p.painPoints, objections: p.objections,
      }));
    }
    const existingCompetitors = brief.competitors ?? [];
    const seen = new Set(existingCompetitors.map((c) => c.toLowerCase()));
    const added = choice.competitors.map((i) => proposals.competitors[i]!).filter((c) => { const k = c.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    const updated = await updateBrief(tenantId, brief.id, {
      ...(created.length > 0 ? { personaIds: [...brief.personaIds, ...created.map((p) => p.id)] } : {}),
      ...(summary ? { productDescription: summary } : {}),
      ...(added.length > 0 ? { competitors: [...existingCompetitors, ...added].slice(0, COMPETITORS_MAX) } : {}),
      // The sources the proposals came from become the brief's knowledge, unless it
      // already has a collection of its own.
      ...(brief.kbCollectionId ? {} : { kbCollectionId: briefSourcesCollectionId(brief.id) }),
      // Built from `brief` as read above, so the write holds only while the brief is
      // still that version: an edit in between is refused, and the personas removed.
    }, actingUserId, { expectedVersion: choice.version });
    if (!updated) throw new OpenwopError('not_found', 'That brief was not found.', 404, {});
    recordBriefSeedsApplied(updated, actingUserId, { runId: last.runId, personas: created.length, productSummary: !!summary, competitors: added.length });
    return { brief: updated, personas: created };
  } catch (err) {
    for (const p of created) await deletePersona(tenantId, p.id).catch(() => false);
    throw err;
  }
}

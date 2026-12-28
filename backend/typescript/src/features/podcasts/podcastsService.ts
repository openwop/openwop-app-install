/**
 * Multi-speaker AI podcasts (ADR 0086) — a NotebookLM-style audio-overview studio
 * built by COMPOSING existing seams, never forking them (MEMORY.md
 * no-parallel-architecture law):
 *   - the generation job   → an executor RUN of the `podcasts.generate` workflow
 *                            (ADR 0014/0025) — NOT a new job queue; status/retry/
 *                            cancel/HITL all ride the run.
 *   - the source content   → a NOTEBOOK's KB sources/notes (ADR 0084) via
 *                            ctx.features.notebooks — no new content store.
 *   - outline + transcript → versioned DOCUMENTS (ADR 0053) owned by the notebook
 *                            subject — reviewable before TTS.
 *   - the per-turn audio   → MEDIA assets (ADR 0007); each `ctx.callSpeechSynthesizer`
 *                            turn (RFC 0105) already stores a tenant-scoped asset and
 *                            returns its URL, so the episode tracks an ORDERED CLIP
 *                            LIST (the v1 mix — see the §"mix" correction in ADR 0086).
 *   - the TTS provider key → the Connections broker (ADR 0024) on the wire (BYOK).
 *
 * This feature OWNS only: two reusable CONFIG entities (EpisodeProfile +
 * SpeakerProfile) and a thin PodcastEpisode tracking record (the run is the real
 * state machine — the episode never duplicates run state, it links `runId` and the
 * route projects status from `storage.getRun`).
 *
 * Tenant + org isolation rides the DurableCollection keys (CTI-1); the routes layer
 * adds the RBAC scope + uniform-404 IDOR guard (see routes.ts).
 *
 * @see docs/adr/0086-multi-speaker-podcasts.md
 */

import { createHash, randomUUID } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { slugify, uniqueSlug } from '../../host/slug.js';
import { cleanContent, optionalCleanContent, optionalCleanString } from '../../host/boundedStrings.js';
// PODU-1 (ADR 0603 §4) — a DIRECT cross-feature read of the documents service, the
// precedent set by `notebooks/notebooksService.ts:41-44` (and sharing / chat-export /
// priority-matrix / strategy). The transcript the public page needs IS an ADR 0053
// document; re-storing a copy under podcasts would be the parallel-store defect.
// The `getDocument` half is `L5`'s KIND re-check; the toggle read beside it is the
// `documents` gate this direct import would otherwise bypass (see
// `getPublicEpisodeTranscript`).
import { listVersions as listDocumentVersions, getDocument as getDocumentRecord } from '../documents/documentsService.js';
import { parseTranscriptTurns, alignTranscriptTimings, parseOutlineSegments, buildChapters, type TimedSegment, type Chapter } from './podcastTranscriptFormats.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import { registerSubjectEraser, subjectEraserRowGuard, type SubjectEraseReport, type SubjectEraserRowGuard } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms, mentionsSubject, ERASED, freeTextMentionForms } from '../../host/subjectErasureRedaction.js';
import { rewriteRowsWithCas } from '../../host/subjectActorReattribution.js';
import { isAssetServePath } from '../../host/assetServePath.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';

/** One cast member — an opaque host-resolved `voiceId` (RFC 0105 does NOT enumerate
 *  voices) + persona text injected into the transcript prompt. */
export interface Speaker {
  name: string;
  voiceId: string;
  backstory?: string;
  personality?: string;
}

/** Reusable CAST config (1–4 speakers) + the TTS provider/model that voices them. */
export interface SpeakerProfile {
  id: string;
  tenantId: string;
  orgId: string;
  name: string;
  provider: string;
  model?: string;
  speakers: Speaker[];
  createdAt: string;
  updatedAt: string;
}

/** Reusable "show format" config — which LLMs draft the outline/transcript, how many
 *  dialogue segments, the language, and standing briefing instructions. */
export interface EpisodeProfile {
  id: string;
  tenantId: string;
  orgId: string;
  name: string;
  /** ADR 1115 D9 — absent = the host fills provider + model from the run's choice
   *  (ADR 0903). Rows stored before D9 keep the value they were created with. */
  outlineModel?: string;
  transcriptModel?: string;
  segmentCount: number;
  languageCode?: string;
  defaultBriefing?: string;
  speakerProfileId: string;
  createdAt: string;
  updatedAt: string;
}

/** One synthesized dialogue turn — the bytes already live in Media (the synth host
 *  impl stored them); the episode keeps the asset URL + who spoke (v1 mix). */
export interface EpisodeClip {
  speaker: string;
  voiceId: string;
  url: string;
  mimeType: string;
  /** ADR 0562 P1 — this clip's measured length in seconds (ms precision), set at
   *  publish from the stored clip audio, never by a run (the run-lane surface
   *  rebuilds clips without it). Feeds the timed transcript formats. Absent =
   *  never measured or unmeasurable; a new clip list drops it with the clips. */
  durationSeconds?: number;
  /** ADR 0562 P2 — the 0-based outline segment of this clip's turn, when the
   *  transcript node could number it (validated by the run-lane surface: an
   *  integer 0–999). Feeds chapters. Absent = no chapters for this episode. */
  segmentIndex?: number;
}

/** Tracks ONE generation run. The executor run is the source of truth for STATUS
 *  (the route projects it from `storage.getRun(runId)`); this record links `runId`
 *  and accumulates the durable result refs as the run's nodes write them back.
 *
 *  ADR 0390 (public distribution) EXTENDS this record additively (no SQL
 *  migration — the KV-blob read path tolerates missing optional keys, the 0383
 *  pattern): `showId` binds an episode to a PodcastShow channel, `slug` is its
 *  stable per-show public identity, and `published`/`publishedAt` are the
 *  editorial public gate (an episode is public iff its show + itself are
 *  published AND the org-tenant's `podcasts` toggle is on). */
export interface PodcastEpisode {
  id: string;
  tenantId: string;
  orgId: string;
  notebookId: string;
  episodeProfileId: string;
  title: string;
  runId?: string;
  outlineDocRef?: string;
  transcriptDocRef?: string;
  /** R2 PR2-1 — measured at publish time from the stored audio (audioDuration.ts);
   *  feeds `itunes:duration` + the public pages. Absent = never measured. */
  durationSeconds?: number;
  audioMediaRef?: string;
  clips: EpisodeClip[];
  briefing?: string;
  error?: string;
  /** ADR 1115 D6 — the typed failure code of the run that wrote `error` (a
   *  node-chosen `podcast_*` code, never free text), so the Studio can say what
   *  happened in the reader's language. Cleared with `error`. */
  errorCode?: string;
  // ── ADR 0390 public-distribution fields (additive) ──
  showId?: string;
  slug?: string;
  published?: boolean;
  publishedAt?: string;
  descriptionOverride?: string;
  explicitOverride?: boolean;
  /** ADR 0562 P3 — `'ingest'`: the episode came in as uploaded audio through the AI
   *  ingest lane, not from the generation pipeline. It has no show format
   *  (`episodeProfileId` is `''`), one clip (the upload) and that upload as its
   *  audio. Absent = generated. */
  source?: 'ingest';
  createdAt: string;
  updatedAt: string;
}

/** A subscribable podcast channel (ADR 0390) — one feed = one show, carrying the
 *  iTunes `<channel>` metadata Apple Podcasts / Spotify require. Introduced here:
 *  no channel entity existed (episodes bind to a `notebookId` + reusable
 *  `EpisodeProfile` format config, neither of which is a channel). Org-scoped,
 *  KV-blob (no SQL migration). `slug` is the stable feed identity — renaming the
 *  title never breaks a subscribed URL. */
export interface PodcastShow {
  id: string;
  tenantId: string;
  orgId: string;
  slug: string;
  title: string;
  author: string;
  description: string;
  languageCode: string;
  imageMediaRef?: string;
  category?: string;
  subcategory?: string;
  explicit: boolean;
  ownerName?: string;
  ownerEmail?: string;
  type: 'episodic' | 'serial';
  /** R2 PR2-4 — operator-entered directory listing URLs (the Buzzsprout
   *  "Listen On" model: a show's Apple/Spotify/Amazon pages exist only after
   *  directory approval and carry directory-minted ids, so they are DATA the
   *  operator pastes back, never derivable from the feed). http(s) only. */
  appleUrl?: string;
  spotifyUrl?: string;
  amazonUrl?: string;
  /** R3 XP-R2-4 — the Podcasting 2.0 channel GUID (`<podcast:guid>`): minted
   *  ONCE (UUIDv5 of the scheme-stripped feed URL, the podcastindex.org
   *  namespace) on the show's first feed render, then persisted — the id must
   *  survive feed-URL moves, so it is DATA, never re-derived. */
  guid?: string;
  published: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

const MIN_SPEAKERS = 1;
const MAX_SPEAKERS = 4;
const MIN_SEGMENTS = 3;
const MAX_SEGMENTS = 20;

const speakerProfiles = new DurableCollection<SpeakerProfile>('podcast-speaker-profile', (r) => `${r.tenantId}:${r.id}`);
const episodeProfiles = new DurableCollection<EpisodeProfile>('podcast-episode-profile', (r) => `${r.tenantId}:${r.id}`);
const episodes = new DurableCollection<PodcastEpisode>('podcast-episode', (r) => `${r.tenantId}:${r.id}`);
const shows = new DurableCollection<PodcastShow>('podcasts:show', (r) => `${r.tenantId}:${r.id}`);
declareCollection('podcast-speaker-profile', { // ADR 1169 P2
  owner: 'podcasts', description: 'A reusable podcast cast of an org: one to four speakers with names, voices, backstories and personalities, and the voicing provider and model', tenantKey: 'id-prefix', rowKey: { kind: 'tenant-id', separator: ':' }, pii: ['speakers'], erasure: 'eraser', eraser: 'erasePodcastsSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the profile' },
});
declareCollection('podcast-episode-profile', { // ADR 1169 P2
  owner: 'podcasts', description: 'A reusable podcast show format of an org: outline and transcript models, segment count, language, standing briefing and the cast it uses', tenantKey: 'id-prefix', rowKey: { kind: 'tenant-id', separator: ':' }, pii: ['defaultBriefing'], erasure: 'eraser', eraser: 'erasePodcastsSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the profile' }, references: [{ field: 'speakerProfileId', target: 'podcast-speaker-profile', onDelete: 'keep' }],
});
declareCollection('podcast-episode', { // ADR 1169 P2
  owner: 'podcasts', description: 'One podcast episode, generated or brought in as uploaded audio: notebook, show format, title, briefing, description, run, outline, transcript and audio refs, clips (with their measured durations and outline segments), error, source, and its show, slug and publish state', tenantKey: 'id-prefix', pii: ['briefing', 'title', 'descriptionOverride'], erasure: 'eraser', eraser: 'erasePodcastsSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the episode' }, references: [{ field: 'showId', target: 'podcasts:show', onDelete: 'unlink' }, { field: 'notebookId', target: 'projects:project', onDelete: 'keep' }, { field: 'episodeProfileId', target: 'podcast-episode-profile', onDelete: 'keep' }, { field: 'outlineDocRef', target: 'documents:doc', onDelete: 'keep' }, { field: 'transcriptDocRef', target: 'documents:doc', onDelete: 'keep' }, { field: 'audioMediaRef', target: 'media:asset', onDelete: 'keep' }],
});
declareCollection('podcasts:show', { // ADR 1169 P2
  owner: 'podcasts', description: 'A public podcast channel of an org: slug, title, author, description, language, image, category, owner name and email, directory links, feed guid, publish state and the creating user', tenantKey: 'id-prefix', rowKey: { kind: 'tenant-id', separator: ':' }, pii: ['createdBy', 'ownerEmail', 'ownerName', 'author'], erasure: 'eraser', eraser: 'erasePodcastsSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the show; erasure scrubs the person and keeps the channel' }, references: [{ field: 'imageMediaRef', target: 'media:asset', onDelete: 'keep' }],
});

const TITLE_MAX = 200;
const TEXT_MAX = 4000;
const SHORT_MAX = 120;

const now = (): string => new Date().toISOString();

function reqStr(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new OpenwopError('validation_error', `${field} must be a non-empty string.`, 400, { field });
  }
  return v.trim();
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'number' ? Math.floor(v) : NaN;
  if (Number.isNaN(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

/** Validate + normalize a 1–4-speaker cast (ADR 0086 — the differentiator vs
 *  NotebookLM's fixed two-host format). */
function normalizeSpeakers(raw: unknown): Speaker[] {
  if (!Array.isArray(raw) || raw.length < MIN_SPEAKERS || raw.length > MAX_SPEAKERS) {
    throw new OpenwopError('validation_error', `speakers must be a list of ${MIN_SPEAKERS}–${MAX_SPEAKERS}.`, 400, { min: MIN_SPEAKERS, max: MAX_SPEAKERS });
  }
  return raw.map((s, i) => {
    const o = (s ?? {}) as Record<string, unknown>;
    return {
      name: reqStr(o.name, `speakers[${i}].name`),
      voiceId: reqStr(o.voiceId, `speakers[${i}].voiceId`),
      ...(typeof o.backstory === 'string' && o.backstory.trim() ? { backstory: o.backstory.trim() } : {}),
      ...(typeof o.personality === 'string' && o.personality.trim() ? { personality: o.personality.trim() } : {}),
    };
  });
}

// ── SpeakerProfile CRUD ───────────────────────────────────────────────────────

export async function createSpeakerProfile(
  tenantId: string,
  orgId: string,
  input: { name?: unknown; provider?: unknown; model?: unknown; speakers?: unknown },
): Promise<SpeakerProfile> {
  const profile: SpeakerProfile = {
    id: randomUUID(),
    tenantId,
    orgId,
    name: reqStr(input.name, 'name'),
    provider: typeof input.provider === 'string' && input.provider.trim() ? input.provider.trim() : 'minimax',
    ...(typeof input.model === 'string' && input.model.trim() ? { model: input.model.trim() } : {}),
    speakers: normalizeSpeakers(input.speakers),
    createdAt: now(),
    updatedAt: now(),
  };
  await speakerProfiles.put(profile);
  return profile;
}

export async function listSpeakerProfiles(tenantId: string, orgId: string): Promise<SpeakerProfile[]> {
  return (await speakerProfiles.listByPrefix(`${tenantId}:`)).filter((p) => p.orgId === orgId);
}

export async function getSpeakerProfile(tenantId: string, id: string): Promise<SpeakerProfile | null> {
  return (await speakerProfiles.get(`${tenantId}:${id}`)) ?? null;
}

export async function deleteSpeakerProfile(tenantId: string, id: string): Promise<{ deleted: boolean }> {
  const existing = await speakerProfiles.get(`${tenantId}:${id}`);
  if (!existing) return { deleted: false };
  await speakerProfiles.delete(`${tenantId}:${id}`);
  return { deleted: true };
}

// ── EpisodeProfile CRUD ───────────────────────────────────────────────────────

export async function createEpisodeProfile(
  tenantId: string,
  orgId: string,
  input: {
    name?: unknown; outlineModel?: unknown; transcriptModel?: unknown;
    segmentCount?: unknown; languageCode?: unknown; defaultBriefing?: unknown; speakerProfileId?: unknown;
  },
): Promise<EpisodeProfile> {
  const speakerProfileId = reqStr(input.speakerProfileId, 'speakerProfileId');
  // The referenced cast must exist in the same tenant+org (no dangling reference).
  const cast = await getSpeakerProfile(tenantId, speakerProfileId);
  if (!cast || cast.orgId !== orgId) {
    throw new OpenwopError('validation_error', 'speakerProfileId does not resolve to a speaker profile in this org.', 400, { speakerProfileId });
  }
  const profile: EpisodeProfile = {
    id: randomUUID(),
    tenantId,
    orgId,
    name: reqStr(input.name, 'name'),
    // ADR 1115 D9 (`PODC93-9`) — no hard-coded vendor model. This used to default both
    // to 'claude-sonnet-4-6', which made the pack's "with none, the host fills"
    // branch (ADR 0903) unreachable.
    ...(typeof input.outlineModel === 'string' && input.outlineModel.trim() ? { outlineModel: input.outlineModel.trim() } : {}),
    ...(typeof input.transcriptModel === 'string' && input.transcriptModel.trim() ? { transcriptModel: input.transcriptModel.trim() } : {}),
    segmentCount: clampInt(input.segmentCount, MIN_SEGMENTS, MAX_SEGMENTS, 5),
    ...(typeof input.languageCode === 'string' && input.languageCode.trim() ? { languageCode: input.languageCode.trim() } : {}),
    ...(typeof input.defaultBriefing === 'string' && input.defaultBriefing.trim() ? { defaultBriefing: input.defaultBriefing.trim() } : {}),
    speakerProfileId,
    createdAt: now(),
    updatedAt: now(),
  };
  await episodeProfiles.put(profile);
  return profile;
}

export async function listEpisodeProfiles(tenantId: string, orgId: string): Promise<EpisodeProfile[]> {
  return (await episodeProfiles.listByPrefix(`${tenantId}:`)).filter((p) => p.orgId === orgId);
}

export async function getEpisodeProfile(tenantId: string, id: string): Promise<EpisodeProfile | null> {
  return (await episodeProfiles.get(`${tenantId}:${id}`)) ?? null;
}

export async function deleteEpisodeProfile(tenantId: string, id: string): Promise<{ deleted: boolean }> {
  const existing = await episodeProfiles.get(`${tenantId}:${id}`);
  if (!existing) return { deleted: false };
  await episodeProfiles.delete(`${tenantId}:${id}`);
  return { deleted: true };
}

// ── PodcastEpisode (tracking record) ──────────────────────────────────────────

/** Create the tracking record for a new generation (status lives on the run). */
export async function createEpisode(
  tenantId: string,
  orgId: string,
  input: { notebookId: string; episodeProfileId: string; title: string; briefing?: string },
): Promise<PodcastEpisode> {
  const episode: PodcastEpisode = {
    id: randomUUID(),
    tenantId,
    orgId,
    notebookId: input.notebookId,
    episodeProfileId: input.episodeProfileId,
    title: input.title,
    clips: [],
    ...(input.briefing ? { briefing: input.briefing } : {}),
    createdAt: now(),
    updatedAt: now(),
  };
  await episodes.put(episode);
  return episode;
}

/**
 * ADR 0562 P3 — the tracking record for an episode brought in as UPLOADED audio (the
 * AI ingest lane; uploads only, so no fetch of any outside URL). The upload is the
 * episode's one clip and its audio; the run transcribes it and drafts the title,
 * description and chapters, and nothing of that reaches this row until a person
 * approves the draft (`applyIngestDraft`). The caller has already checked that the
 * asset is the tenant's own audio.
 */
export async function createIngestEpisode(
  tenantId: string,
  orgId: string,
  input: { notebookId: string; title: string; audio: { url: string; mimeType: string } },
): Promise<PodcastEpisode> {
  // Only a root-relative host serve path is ever stored (it is rendered by the Studio
  // player and the public feed): callers pass `ingestAudioAccess`'s canonical URL.
  if (!isAssetServePath(input.audio.url)) throw new Error('createIngestEpisode: audio must be a host asset serve path');
  const episode: PodcastEpisode = {
    id: randomUUID(),
    tenantId,
    orgId,
    notebookId: input.notebookId,
    episodeProfileId: '',
    title: cleanContent(input.title, TITLE_MAX, 'title', 'Untitled episode'),
    clips: [{ speaker: '', voiceId: '', url: input.audio.url, mimeType: input.audio.mimeType }],
    audioMediaRef: input.audio.url,
    source: 'ingest',
    createdAt: now(),
    updatedAt: now(),
  };
  await episodes.put(episode);
  return episode;
}

/** ADR 0562 P3 — what `applyIngestDraft` did. `not_ingest` = the row is a generated
 *  episode (this write is only for the ingest lane); `invalid` = the title was empty
 *  after cleaning. */
export type IngestDraftWrite =
  | { applied: true }
  | { applied: false; reason: 'not_found' | 'not_ingest' | 'invalid' };

/**
 * ADR 0562 P3 — write an APPROVED ingest draft onto the episode: the title, the
 * description (as `descriptionOverride`, what the feed and pages already read) and the
 * transcript and outline Document refs. The run calls it only after the person's approval (inside `ingest-apply`),
 * and the node re-validates the draft first; this re-bounds every string, so nothing
 * longer than the fields the operator could type ever lands here.
 */
export async function applyIngestDraft(
  tenantId: string,
  id: string,
  draft: { title: string; description: string; transcriptDocRef?: string; outlineDocRef?: string },
): Promise<IngestDraftWrite> {
  const e = await episodes.get(`${tenantId}:${id}`);
  if (!e) return { applied: false, reason: 'not_found' };
  if (e.source !== 'ingest') return { applied: false, reason: 'not_ingest' };
  const title = cleanContent(draft.title, TITLE_MAX, 'title');
  if (!title) return { applied: false, reason: 'invalid' };
  const description = cleanContent(draft.description, TEXT_MAX, 'descriptionOverride');
  const next: PodcastEpisode = {
    ...e,
    title,
    ...(description ? { descriptionOverride: description } : {}),
    ...(draft.transcriptDocRef ? { transcriptDocRef: draft.transcriptDocRef } : {}),
    ...(draft.outlineDocRef ? { outlineDocRef: draft.outlineDocRef } : {}),
    updatedAt: now(),
  };
  await episodes.put(next);
  return { applied: true };
}

export async function getEpisode(tenantId: string, id: string): Promise<PodcastEpisode | null> {
  return (await episodes.get(`${tenantId}:${id}`)) ?? null;
}

export async function listEpisodes(tenantId: string, orgId: string): Promise<PodcastEpisode[]> {
  return (await episodes.listByPrefix(`${tenantId}:`))
    .filter((e) => e.orgId === orgId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** Write-back from the generation run's nodes (via the ctx.podcasts WRITE surface):
 *  record the outline/transcript Document refs + the ordered synthesized clips as
 *  they are produced. Merges (never clears) so each node can append its own result.
 *
 *  PODC-1 (ADR 0603) — "merges (never clears)" was TRUE for every string field and
 *  FALSE for `clips`, and the docblock asserted it anyway. The guard idiom
 *  `...(x ? { x } : {})` drops an ABSENT value because `''`/`undefined` are falsy —
 *  but `[]` is TRUTHY, so an empty `clips` array OVERWROTE the stored list. Four
 *  fields were right and one was wrong inside one expression list. The clips guard
 *  is now explicitly length-gated, so the semantics match the sentence above:
 *
 *    an EMPTY `clips` array is a NO-OP, exactly as `''` is for the string fields.
 *
 *  Nothing clears clips today (`retry` re-enqueues without resetting, and the mix
 *  node is the only writer). A caller that genuinely needs to clear must add an
 *  EXPLICIT field and say so at the call site — it must never ride on `[]`, which
 *  is indistinguishable from "this node produced nothing".
 *
 *  `M2` (ADR 0603 R1) — the guard above was correct and its REPORT was not. It
 *  returned `{ recorded: true }` for a write it had just decided to drop, so the
 *  §1 fix closed a destructive write by opening a success-with-empty one layer up:
 *  the surface's per-clip validation can reduce a NON-EMPTY caller input to `[]`
 *  (any clip lacking a string `url`/`voiceId` is dropped), the service then drops
 *  the write, and the caller was told it succeeded. The `mix` node acted on that
 *  and wrote a NEW `audioMediaRef` computed from its own unvalidated list — old
 *  clips beside new audio, the PODC-1 inconsistency in reverse, reported as
 *  `status:'success'` with a `clipCount` for clips that were never stored.
 *
 *  So the result now says what actually happened. `found` and `recorded` are
 *  separate facts (a deleted episode is not the same as a fully-dropped patch),
 *  `applied`/`dropped` name the fields, and `clipsRecorded` is the length actually
 *  stored — never the length requested. A caller that asked for something and did
 *  not get it can now see that it did not get it. */
export type EpisodeResultField = 'outlineDocRef' | 'transcriptDocRef' | 'clips' | 'audioMediaRef' | 'error' | 'errorCode';

export type EpisodeResultWrite = {
  /** The episode row exists. `false` = there was nothing to write to (deleted
   *  mid-run) — deliberately distinct from "the patch was dropped". */
  found: boolean;
  /** At least one requested field was actually written. */
  recorded: boolean;
  /** The fields written. */
  applied: EpisodeResultField[];
  /** Fields the caller ASKED to write and did not get, because the value was empty
   *  (or was reduced to empty by validation before it arrived here). */
  dropped: EpisodeResultField[];
  /** The number of clips actually stored — present only when `clips` was applied. */
  clipsRecorded?: number;
  /** ADR 1115 D2 — set by the run-lane surface (never by this service) when the run's
   *  person may not write this episode; nothing was read or written. */
  refused?: string;
};

export async function recordEpisodeResult(
  tenantId: string,
  id: string,
  patch: { outlineDocRef?: string; transcriptDocRef?: string; clips?: EpisodeClip[]; audioMediaRef?: string; error?: string; errorCode?: string },
): Promise<EpisodeResultWrite> {
  const e = await episodes.get(`${tenantId}:${id}`);
  if (!e) return { found: false, recorded: false, applied: [], dropped: [] };

  // One table, so the guard and the report cannot drift apart: each row is the
  // field, whether the caller asked for it, and whether the value survives the
  // same emptiness test the merge below applies.
  const asked: Array<{ field: EpisodeResultField; requested: boolean; keep: boolean }> = [
    { field: 'outlineDocRef', requested: patch.outlineDocRef !== undefined, keep: Boolean(patch.outlineDocRef) },
    { field: 'transcriptDocRef', requested: patch.transcriptDocRef !== undefined, keep: Boolean(patch.transcriptDocRef) },
    { field: 'clips', requested: patch.clips !== undefined, keep: Boolean(patch.clips && patch.clips.length > 0) },
    { field: 'audioMediaRef', requested: patch.audioMediaRef !== undefined, keep: Boolean(patch.audioMediaRef) },
    { field: 'error', requested: patch.error !== undefined, keep: Boolean(patch.error) },
    { field: 'errorCode', requested: patch.errorCode !== undefined, keep: Boolean(patch.errorCode) },
  ];
  const applied = asked.filter((a) => a.keep).map((a) => a.field);
  const dropped = asked.filter((a) => a.requested && !a.keep).map((a) => a.field);
  if (applied.length === 0) {
    // Nothing to write. Bumping `updatedAt` for a no-op would also be a small lie
    // (the episode did not change), so the row is left exactly as it was.
    return { found: true, recorded: false, applied, dropped };
  }

  const next: PodcastEpisode = {
    ...e,
    ...(patch.outlineDocRef ? { outlineDocRef: patch.outlineDocRef } : {}),
    ...(patch.transcriptDocRef ? { transcriptDocRef: patch.transcriptDocRef } : {}),
    ...(patch.clips && patch.clips.length > 0 ? { clips: patch.clips } : {}),
    ...(patch.audioMediaRef ? { audioMediaRef: patch.audioMediaRef } : {}),
    ...(patch.error ? { error: patch.error } : {}),
    ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
    updatedAt: now(),
  };
  // R2 review note — a REPLACED audio must not keep the old measurement: a
  // stale duration is a confidently wrong public claim. It re-measures on the
  // next publish flip.
  if (patch.audioMediaRef && patch.audioMediaRef !== e.audioMediaRef) delete next.durationSeconds;
  // ADR 0562 P1 (review) — the clips' publish-measured durations are offsets into the
  // audio they were measured against and line up with the transcript they were
  // measured beside. New audio or a new transcript makes them stale, so they go
  // with it: the timed transcript is then absent until the next publish re-measures,
  // never old times served against new audio.
  const audioChanged = Boolean(patch.audioMediaRef) && patch.audioMediaRef !== e.audioMediaRef;
  const transcriptChanged = Boolean(patch.transcriptDocRef) && patch.transcriptDocRef !== e.transcriptDocRef;
  if ((audioChanged || transcriptChanged) && next.clips.some((c) => c.durationSeconds !== undefined)) {
    next.clips = next.clips.map(({ durationSeconds: _stale, ...c }) => c);
  }
  // ADR 1115 D2 (audio provenance, architect finding 6) — new clips WITHOUT new audio
  // in the same patch mean the previous run's mix no longer matches what is stored. The
  // `mix` node writes clips, then the muxed audio; a mux that degrades (mixed codecs)
  // never writes audio, and the old asset used to survive beside the new transcript,
  // where publish readiness (D5) would have passed it. Clear it; the next mux restores.
  if (patch.clips && patch.clips.length > 0 && !patch.audioMediaRef && e.audioMediaRef) {
    delete next.audioMediaRef;
    delete next.durationSeconds;
  }
  await episodes.put(next);
  return {
    found: true,
    recorded: true,
    applied,
    dropped,
    ...(applied.includes('clips') ? { clipsRecorded: next.clips.length } : {}),
  };
}

/**
 * PODC-3 (ADR 0603 §3) — the EXPLICIT clear for the episode's failure testimony,
 * called from `enqueueGeneration` (shared by create + retry) so a re-run never shows
 * the PREVIOUS run's error.
 *
 * It is a separate named function on purpose. `recordEpisodeResult` merges and never
 * clears — deliberately, since `''` is falsy there and an empty string is
 * indistinguishable from "this node had nothing to say" (the exact confusion that made
 * `PODC-1` destructive for `clips`). A clear must be something a caller ASKS for by
 * name, at a site where the intent is legible.
 */
export async function clearEpisodeError(tenantId: string, id: string): Promise<{ cleared: boolean }> {
  const e = await episodes.get(`${tenantId}:${id}`);
  if (!e) return { cleared: false };
  // ADR 1115 D6 — the code is cleared with the message; a lone code is still testimony.
  if (e.error === undefined && e.errorCode === undefined) return { cleared: false };
  const next = { ...e, updatedAt: now() };
  delete next.error;
  delete next.errorCode;
  await episodes.put(next);
  return { cleared: true };
}

/**
 * ADR 1115 D5 — claim the episode for a NEW generation run, atomically. The door mints
 * the run id, then swaps the episode from the row it read (whose `runId` it judged not
 * live) to one naming the new id, with the last run's `error`/`errorCode` cleared in the
 * SAME write. Losing the swap means another retry (or a write) got there first, and the
 * caller answers `generation_in_progress`. Only the winner starts the run, with this id.
 *
 * This replaces the separate `clearEpisodeError` call on the generate path: the clear is
 * now strictly before any write the new run can make (its id is not dispatched until
 * the swap lands), which is what the `L4` ordering comment used to arrange by hand.
 */
export async function claimEpisodeGeneration(
  tenantId: string,
  read: PodcastEpisode,
  newRunId: string,
): Promise<PodcastEpisode | null> {
  // A row from another tenant is never claimed: the caller lost nothing to retry.
  if (read.tenantId !== tenantId) return null;
  const next: PodcastEpisode = { ...read, runId: newRunId, updatedAt: now() };
  delete next.error;
  delete next.errorCode;
  return (await episodes.compareAndSwap(read, next)) ? next : null;
}

/** ADR 1115 D5 — the start failed after a won claim: point the episode back at the run
 *  it named before, best-effort. If this swap loses too, the episode names a run that
 *  does not exist, which is not live, so a retry stays possible. */
export async function releaseEpisodeGeneration(
  tenantId: string,
  claimed: PodcastEpisode,
  original: PodcastEpisode,
): Promise<void> {
  if (claimed.tenantId !== tenantId) return;
  // `PODCD93-4` — the claim cleared the last run's testimony; a start that never
  // happened must give it back, or a refused retry turns "failed: <why>" into "failed".
  const back: PodcastEpisode = { ...claimed, updatedAt: now() };
  if (original.runId) back.runId = original.runId; else delete back.runId;
  if (original.error !== undefined) back.error = original.error;
  if (original.errorCode !== undefined) back.errorCode = original.errorCode;
  await episodes.compareAndSwap(claimed, back);
}

/** ADR 1115 D5 — a run is LIVE when its row exists and is not terminal. An absent row
 *  (purged, never dispatched) is NOT live — `projectStatus` maps absence to `queued`
 *  for display, which must never be read as "a run is in progress" (architect finding
 *  1: that read would lock an episode forever). */
export function isLiveRunStatus(status: string | undefined): boolean {
  if (status === undefined) return false;
  return status !== 'completed' && status !== 'failed' && status !== 'cancelled';
}

export async function deleteEpisode(tenantId: string, id: string): Promise<{ deleted: boolean }> {
  const existing = await episodes.get(`${tenantId}:${id}`);
  if (!existing) return { deleted: false };
  await episodes.delete(`${tenantId}:${id}`);
  return { deleted: true };
}

// ── PodcastShow (channel) CRUD + publish — ADR 0390 ───────────────────────────

const SHOW_TYPES = new Set(['episodic', 'serial']);

/** Normalize the writable iTunes-channel fields from a request body (shared by
 *  create + update). `strict` requires the Apple-mandatory text on create. */
/** R2 PR2-4 — a directory URL must be http(s) and bounded; anything else is
 *  dropped (never stored), so a stored value is always renderable as a link. */
function safeDirectoryUrl(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim() || v.length > 512) return undefined;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch { return undefined; }
}

function readShowInput(input: Record<string, unknown>, existing?: PodcastShow): {
  title: string; author: string; description: string; languageCode: string;
  imageMediaRef?: string; category?: string; subcategory?: string; explicit: boolean;
  ownerName?: string; ownerEmail?: string; type: 'episodic' | 'serial';
  appleUrl?: string; spotifyUrl?: string; amazonUrl?: string;
} {
  const title = input.title !== undefined || !existing ? reqStr(input.title, 'title') : existing.title;
  const author = input.author !== undefined || !existing ? reqStr(input.author, 'author') : existing.author;
  const type = typeof input.type === 'string' && SHOW_TYPES.has(input.type)
    ? (input.type as 'episodic' | 'serial')
    : existing?.type ?? 'episodic';
  return {
    title: cleanContent(title, TITLE_MAX, 'title', existing?.title ?? title),
    author: cleanContent(author, SHORT_MAX, 'author', existing?.author ?? author),
    description: input.description !== undefined
      ? cleanContent(input.description, TEXT_MAX, 'description')
      : existing?.description ?? '',
    languageCode: (optionalCleanString(input.languageCode, 16) ?? existing?.languageCode ?? 'en').trim(),
    ...(optionalCleanString(input.imageMediaRef, 512) ? { imageMediaRef: optionalCleanString(input.imageMediaRef, 512)! } : existing?.imageMediaRef ? { imageMediaRef: existing.imageMediaRef } : {}),
    ...(optionalCleanContent(input.category, SHORT_MAX, 'category') ? { category: optionalCleanContent(input.category, SHORT_MAX, 'category')! } : existing?.category ? { category: existing.category } : {}),
    ...(optionalCleanContent(input.subcategory, SHORT_MAX, 'subcategory') ? { subcategory: optionalCleanContent(input.subcategory, SHORT_MAX, 'subcategory')! } : existing?.subcategory ? { subcategory: existing.subcategory } : {}),
    explicit: typeof input.explicit === 'boolean' ? input.explicit : existing?.explicit ?? false,
    ...(optionalCleanContent(input.ownerName, SHORT_MAX, 'ownerName') ? { ownerName: optionalCleanContent(input.ownerName, SHORT_MAX, 'ownerName')! } : existing?.ownerName ? { ownerName: existing.ownerName } : {}),
    ...(optionalCleanContent(input.ownerEmail, SHORT_MAX, 'ownerEmail') ? { ownerEmail: optionalCleanContent(input.ownerEmail, SHORT_MAX, 'ownerEmail')! } : existing?.ownerEmail ? { ownerEmail: existing.ownerEmail } : {}),
    // Review F6 — an explicit '' CLEARS a directory URL (these are the first
    // merge-only fields on a PUBLIC surface; a wrong Apple link must be
    // removable, not just replaceable).
    ...(input.appleUrl === '' ? {} : safeDirectoryUrl(input.appleUrl) ? { appleUrl: safeDirectoryUrl(input.appleUrl)! } : existing?.appleUrl ? { appleUrl: existing.appleUrl } : {}),
    ...(input.spotifyUrl === '' ? {} : safeDirectoryUrl(input.spotifyUrl) ? { spotifyUrl: safeDirectoryUrl(input.spotifyUrl)! } : existing?.spotifyUrl ? { spotifyUrl: existing.spotifyUrl } : {}),
    ...(input.amazonUrl === '' ? {} : safeDirectoryUrl(input.amazonUrl) ? { amazonUrl: safeDirectoryUrl(input.amazonUrl)! } : existing?.amazonUrl ? { amazonUrl: existing.amazonUrl } : {}),
    type,
  };
}

/** Slug taken by any OTHER show in the org (uniqueness scope = org). */
async function orgShowSlugs(tenantId: string, orgId: string, exceptId?: string): Promise<Set<string>> {
  const list = (await shows.listByPrefix(`${tenantId}:`)).filter((s) => s.orgId === orgId && s.id !== exceptId);
  return new Set(list.map((s) => s.slug));
}

export async function createShow(
  tenantId: string,
  orgId: string,
  createdBy: string,
  input: Record<string, unknown>,
): Promise<PodcastShow> {
  const fields = readShowInput(input);
  const slug = uniqueSlug(
    optionalCleanString(input.slug, 64) ?? fields.title,
    await orgShowSlugs(tenantId, orgId),
    'show',
  );
  const show: PodcastShow = {
    id: randomUUID(),
    tenantId,
    orgId,
    slug,
    ...fields,
    published: false,
    createdBy,
    createdAt: now(),
    updatedAt: now(),
  };
  await shows.put(show);
  return show;
}

export async function listShows(tenantId: string, orgId: string): Promise<PodcastShow[]> {
  return (await shows.listByPrefix(`${tenantId}:`))
    .filter((s) => s.orgId === orgId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export async function getShow(tenantId: string, id: string): Promise<PodcastShow | null> {
  return (await shows.get(`${tenantId}:${id}`)) ?? null;
}

export async function updateShow(
  tenantId: string,
  id: string,
  input: Record<string, unknown>,
): Promise<PodcastShow | null> {
  const existing = await shows.get(`${tenantId}:${id}`);
  if (!existing) return null;
  const fields = readShowInput(input, existing);
  const slug = input.slug !== undefined
    ? uniqueSlug(reqStr(input.slug, 'slug'), await orgShowSlugs(tenantId, existing.orgId, id), 'show')
    : existing.slug;
  const updated: PodcastShow = { ...existing, ...fields, slug, updatedAt: now() };
  await shows.put(updated);
  return updated;
}

/** Podcasting 2.0 `podcast:guid` namespace (fixed by the spec — every platform
 *  derives channel GUIDs against this UUID). */
const PODCAST_GUID_NS = 'ead4c236-bf58-58c6-a2c6-a6b28d128cb6';

/** RFC 4122 UUIDv5 (SHA-1, name-based) — hand-rolled because node:crypto ships
 *  v4 only; the shape (version + variant bits over the hash) is the whole spec. */
function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Mint-once channel GUID: return the persisted value when present; otherwise
 *  derive it from the CURRENT feed URL (scheme + trailing slashes stripped, the
 *  Podcasting 2.0 recipe) and persist it. Later feed-URL changes do NOT re-mint
 *  — stability across moves is the tag's entire purpose. */
export async function ensureShowGuid(tenantId: string, id: string, feedUrl: string): Promise<string | null> {
  const existing = await shows.get(`${tenantId}:${id}`);
  if (!existing) return null;
  if (existing.guid) return existing.guid;
  const name = feedUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');
  const guid = uuidV5(name, PODCAST_GUID_NS);
  // CAS, not get→put: this write rides a PUBLIC read, so a blind put could
  // clobber a concurrent operator update (lost title/artwork). A failed swap
  // means the row moved — return the peer's mint when one landed; otherwise
  // serve the derived value unpersisted and let the NEXT render persist it
  // (derivation is deterministic while the URL is stable, so the tag stays
  // consistent across the retry window).
  const swapped = await shows.compareAndSwap(existing, { ...existing, guid, updatedAt: now() });
  if (!swapped) {
    const current = await shows.get(`${tenantId}:${id}`);
    if (current?.guid) return current.guid;
  }
  return guid;
}

/** Flip the channel's editorial public gate. */
export async function setShowPublished(tenantId: string, id: string, published: boolean): Promise<PodcastShow | null> {
  const existing = await shows.get(`${tenantId}:${id}`);
  if (!existing) return null;
  const updated: PodcastShow = { ...existing, published, updatedAt: now() };
  await shows.put(updated);
  return updated;
}

/** Delete a show + orphan its episodes back to draft (clear `showId`, force
 *  unpublish) so a deleted channel can never leave an episode in the public
 *  surface (ADR 0390 cascade). */
export async function deleteShow(tenantId: string, id: string): Promise<{ deleted: boolean }> {
  const existing = await shows.get(`${tenantId}:${id}`);
  if (!existing) return { deleted: false };
  const orphans = (await episodes.listByPrefix(`${tenantId}:`)).filter((e) => e.showId === id);
  for (const e of orphans) {
    const { showId: _drop, ...rest } = e;
    await episodes.put({ ...rest, published: false, updatedAt: now() });
  }
  await shows.delete(`${tenantId}:${id}`);
  return { deleted: true };
}

// ── Subject erasure — ADR 1115 D8 ─────────────────────────────────────────────

/** The `createdBy` tombstone (the scheduled-chats spelling). */
const ERASED_SUBJECT = 'erased:subject';

/**
 * ADR 1115 D8 (`PODC93-10`) — the owner decision `subject-erasure-feature-stores.test.ts`
 * recorded as debt: **scrub the person, keep the show.** A show is an org's public
 * channel; one person who once created it, or whose address is its feed contact, asking
 * to be forgotten must not take the channel down.
 *
 * - `createdBy` naming the subject (any `subjectKeyForms` form) → the tombstone. The
 *   literal `'unknown'` (a show created with no actor) is no one's and is left.
 * - an EMAIL key (`includes('@')`, the `crm/erasure.ts` convention; the seam expands a
 *   userId erasure one hop to the user's address) equal case-insensitively to
 *   `ownerEmail` → `ownerEmail` AND `ownerName` removed. The feed then omits
 *   `<itunes:owner>` (`podcastFeed.ts`) until the operator enters a new contact.
 *
 * Residual, stated rather than hidden: the public feed (`max-age=600`) and the bot
 * prerender cache keep the old contact until they expire. Episodes and profiles carry no
 * person field; their free text that mentions the subject is blanked by
 * `erasePodcastTextMentions` (CAT-11). CAS per row, so a concurrent operator edit is never overwritten; a lost
 * swap is re-read once. Idempotent; a bounded tenant-prefixed scan.
 */
export async function erasePodcastsSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  let rowsTouched = 0;
  if (!tenantId || !subjectKey) return { rowsTouched }; // fail-closed — never a tenant-wide sweep
  const { forms } = subjectKeyForms(subjectKey);
  const email = subjectKey.includes('@') ? subjectKey.trim().toLowerCase() : null;
  const scrub = (row: PodcastShow): PodcastShow | null => {
    const byCreator = forms.has(row.createdBy);
    const byOwner = email !== null && typeof row.ownerEmail === 'string' && row.ownerEmail.trim().toLowerCase() === email;
    if (!byCreator && !byOwner) return null;
    const next: PodcastShow = { ...row, updatedAt: now() };
    if (byCreator) next.createdBy = ERASED_SUBJECT;
    if (byOwner) { delete next.ownerEmail; delete next.ownerName; }
    return next;
  };
  // ADR 1237 P5 — one malformed row is a failed row, never the end of this erasure.
  const guard = subjectEraserRowGuard('erasePodcastsSubject');
  for (const row of await shows.listByPrefix(`${tenantId}:`)) {
    if (row.tenantId !== tenantId) continue; // defensive: a foreign-tenant prefix collision
    await guard.row(async () => {
      let current: PodcastShow | null = row;
      let settled = false;
      for (let attempt = 0; attempt < 3 && current; attempt++) {
        const next = scrub(current);
        if (!next) { settled = true; break; }
        if (await shows.compareAndSwap(current, next)) { rowsTouched += 1; settled = true; break; }
        current = (await shows.get(`${tenantId}:${row.id}`)) ?? null;
        if (!current) settled = true; // deleted under us: nothing left to scrub
      }
      // `PODCD93-8` — never report a clean erasure over a row it could not scrub: the
      // guard fails the eraser at the end, which the DSAR fan-out counts as a failure.
      if (!settled) guard.fail(row.id, `podcasts erasure lost the write race on show ${row.id} three times`);
    }, row.id);
  }
  rowsTouched += await erasePodcastTextMentions(tenantId, forms, guard);
  guard.done();
  return { rowsTouched };
}
registerSubjectEraser(erasePodcastsSubject);

/**
 * CAT-11 (ADR 1169/1170) — the free text an operator typed into episodes and
 * profiles: an episode `briefing`, a show format's `defaultBriefing`, and a
 * cast member's `backstory` / `personality` (and `name`). None of those rows
 * names a person in a field, but the text can: "interview alice@example.com
 * about…". A text that MENTIONS a form of the subject (`freeTextMentionForms`:
 * an email or a tagged id, case-insensitive) becomes `[erased]`; a text that
 * names nobody is never touched, so one person's erasure cannot blank another
 * operator's brief. The rows are kept (they are the org's shows).
 */
async function erasePodcastTextMentions(tenantId: string, forms: ReadonlySet<string>, guard: SubjectEraserRowGuard): Promise<number> {
  const mention = freeTextMentionForms(forms);
  if (mention.length === 0) return 0;
  const hits = (v: string | undefined): boolean => typeof v === 'string' && mentionsSubject(v, mention);
  let touched = 0;
  touched += await rewriteRowsWithCas(episodes, (r) => `${r.tenantId}:${r.id}`,
    (await episodes.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId),
    (r) => {
      // ADR 0562 P3 — an ingested episode's title and description are drafted from
      // someone's recorded audio, so they are subject text like the briefing (a
      // generated episode's are operator text, and the same rule is right for them).
      if (!hits(r.briefing) && !hits(r.title) && !hits(r.descriptionOverride)) return null;
      return {
        ...r,
        ...(hits(r.briefing) ? { briefing: ERASED } : {}),
        ...(hits(r.title) ? { title: ERASED } : {}),
        ...(hits(r.descriptionOverride) ? { descriptionOverride: ERASED } : {}),
      };
    }, 'podcast-episode', guard);
  touched += await rewriteRowsWithCas(episodeProfiles, (r) => `${r.tenantId}:${r.id}`,
    (await episodeProfiles.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId),
    (r) => (hits(r.defaultBriefing) ? { ...r, defaultBriefing: ERASED } : null), 'podcast-episode-profile', guard);
  touched += await rewriteRowsWithCas(speakerProfiles, (r) => `${r.tenantId}:${r.id}`,
    (await speakerProfiles.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId),
    (r) => {
      if (!r.speakers.some((sp) => hits(sp.name) || hits(sp.backstory) || hits(sp.personality))) return null;
      return {
        ...r,
        speakers: r.speakers.map((sp) => ({
          ...sp,
          ...(hits(sp.name) ? { name: ERASED } : {}),
          ...(hits(sp.backstory) ? { backstory: ERASED } : {}),
          ...(hits(sp.personality) ? { personality: ERASED } : {}),
        })),
      };
    }, 'podcast-speaker-profile', guard);
  return touched;
}

// ── Episode publish/assign — ADR 0390 ─────────────────────────────────────────

/** Assign an episode to a show (validated same-org by the route) + set its
 *  publish state. Generates a stable per-show `slug` on first publish. Optional
 *  episode-level overrides ride the same call. */
export async function setEpisodePublish(
  tenantId: string,
  id: string,
  // Review F3 — `null` is an explicit CLEAR (restore inheritance / drop the
  // description); `undefined` means "leave as stored". Without the null shape,
  // an unpublish→republish with "Inherit" selected silently kept the old
  // override while the UI claimed inheritance.
  patch: { published: boolean; showId?: string; descriptionOverride?: string | null; explicitOverride?: boolean | null; durationSeconds?: number; clipDurations?: ReadonlyArray<number | undefined> },
): Promise<PodcastEpisode | null> {
  const e = await episodes.get(`${tenantId}:${id}`);
  if (!e) return null;
  const showId = patch.showId ?? e.showId;
  const movingShow = !!showId && showId !== e.showId;
  let slug = e.slug;
  // Generate a slug on first publish, AND re-uniquify an existing slug when the
  // episode moves to a DIFFERENT show whose catalog already has that slug —
  // otherwise two episodes in the destination show would share a slug and one
  // would shadow the other on the public `(:showSlug/:episodeSlug)` read (P0PUB-3).
  if (patch.published && showId && (!slug || movingShow)) {
    const taken = new Set(
      (await episodes.listByPrefix(`${tenantId}:`))
        .filter((o) => o.showId === showId && o.id !== id && o.slug)
        .map((o) => o.slug!),
    );
    if (!slug) slug = uniqueSlug(e.title, taken, 'episode');
    else if (movingShow && taken.has(slug)) slug = uniqueSlug(slug, taken, 'episode');
  }
  const base: PodcastEpisode = {
    ...e,
    ...(showId ? { showId } : {}),
    ...(slug ? { slug } : {}),
    published: patch.published,
    ...(patch.published ? { publishedAt: e.publishedAt ?? now() } : {}),
    ...(typeof patch.descriptionOverride === 'string' ? { descriptionOverride: cleanContent(patch.descriptionOverride, TEXT_MAX, 'descriptionOverride') } : {}),
    ...(typeof patch.explicitOverride === 'boolean' ? { explicitOverride: patch.explicitOverride } : {}),
    ...(typeof patch.durationSeconds === 'number' && patch.durationSeconds > 0 ? { durationSeconds: Math.round(patch.durationSeconds) } : {}),
    updatedAt: now(),
  };
  // Review F3 — null CLEARS: strip the field so inheritance genuinely resumes.
  if (patch.descriptionOverride === null) delete base.descriptionOverride;
  if (patch.explicitOverride === null) delete base.explicitOverride;
  // ADR 0562 P1 — clip durations measured by the publish route, index-aligned to
  // the clips it read. Applied only when the list still has that length (a run
  // that replaced the clips mid-publish leaves the new clips unmeasured, which is
  // honest), and only finite positive values.
  if (patch.clipDurations && patch.clipDurations.length === e.clips.length) {
    base.clips = e.clips.map((c, i) => {
      const d = patch.clipDurations![i];
      return typeof d === 'number' && Number.isFinite(d) && d > 0 ? { ...c, durationSeconds: Math.round(d * 1000) / 1000 } : c;
    });
  }
  const updated = base;
  await episodes.put(updated);
  return updated;
}

// ── Public read helpers — ADR 0390 (org→tenant resolved by the route) ─────────

/** Published shows in an org (the public index). */
export async function listPublishedShows(tenantId: string, orgId: string): Promise<PodcastShow[]> {
  return (await shows.listByPrefix(`${tenantId}:`))
    .filter((s) => s.orgId === orgId && s.published)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** A published show by its public slug, or null. */
export async function getPublishedShowBySlug(tenantId: string, orgId: string, slug: string): Promise<PodcastShow | null> {
  return (await shows.listByPrefix(`${tenantId}:`))
    .find((s) => s.orgId === orgId && s.published && s.slug === slug) ?? null;
}

/** A show's published episodes, newest published first (feed + show-page order). */
export async function listPublishedEpisodes(tenantId: string, showId: string): Promise<PodcastEpisode[]> {
  return (await episodes.listByPrefix(`${tenantId}:`))
    .filter((e) => e.showId === showId && e.published)
    .sort((a, b) => ((a.publishedAt ?? a.createdAt) < (b.publishedAt ?? b.createdAt) ? 1 : -1));
}

/** A single published episode by (published show slug, episode slug). Returns
 *  the episode + its show, or null if either is unpublished / not found. */
export async function getPublishedEpisode(
  tenantId: string,
  orgId: string,
  showSlug: string,
  episodeSlug: string,
): Promise<{ show: PodcastShow; episode: PodcastEpisode } | null> {
  const show = await getPublishedShowBySlug(tenantId, orgId, showSlug);
  if (!show) return null;
  const episode = (await episodes.listByPrefix(`${tenantId}:`))
    .find((e) => e.showId === show.id && e.published && e.slug === episodeSlug);
  return episode ? { show, episode } : null;
}

/** Resolve one published episode by id (the audio route's lookup — the enclosure
 *  URL is id-addressed, not slug-addressed). Enforces show+episode published +
 *  org match. */
export async function getPublishedEpisodeById(
  tenantId: string,
  orgId: string,
  episodeId: string,
): Promise<{ show: PodcastShow; episode: PodcastEpisode } | null> {
  const episode = await episodes.get(`${tenantId}:${episodeId}`);
  if (!episode || episode.orgId !== orgId || !episode.published || !episode.showId) return null;
  const show = await shows.get(`${tenantId}:${episode.showId}`);
  if (!show || !show.published) return null;
  return { show, episode };
}

/**
 * PODU-1 (ADR 0603 §4) — the PUBLIC transcript projection. WCAG 2.1 SC 1.2.1
 * (Level A) requires a text alternative for prerecorded audio-only content; the
 * public episode page shipped a bare `<audio>` and nothing else.
 *
 * The gap had been deferred twice on a premise that was FALSE: the transcript was
 * said not to exist. It does — `feature.podcasts.nodes.transcript` writes a Document
 * and records `transcriptDocRef`, and the public route's own comment at
 * `publicRoutes.ts:275-279` says so ("the data exists for generated episodes"). What
 * that comment correctly refused was leaking the internal `transcriptDocRef` id onto
 * the public wire, since a public consumer cannot fetch an authed ADR 0053 document.
 * This is the projection it named as the fix: the CONTENT, resolved server-side.
 *
 * Bounded because a transcript is model-produced text of unbounded length and this
 * rides an unauthed, cacheable route. Returns `null` when the episode has no
 * transcript — an episode INGESTED rather than generated (ADR 0562) legitimately has
 * none, so absence is a real state the caller must render honestly, not an error.
 *
 * Tenancy: the caller has already resolved `tenantId` from the `:orgId` RESOURCE and
 * proved show+episode `published`; this re-checks tenant AND org on the document read
 * (`listVersions` filters on both), so a mis-referenced doc from another org cannot be
 * projected.
 *
 * ── `M1`-elevated + `L5` (ADR 0603 R1) — two checks this projection was missing ──
 *
 * This function is the ONE composition owner for the public transcript: both the
 * JSON route and the bot/no-JS PRERENDER call it and nothing else resolves a
 * document for a public consumer. So both checks belong here, once, rather than
 * at each caller.
 *
 * 1. **The `documents` TOGGLE.** The first cut imported `documentsService` directly,
 *    which bypasses the `featureSurfaces` gate whose entire purpose is that "a node
 *    must not read a feature's data for a tenant that disabled it" — so a tenant
 *    that had switched `documents` OFF still had its document content served on an
 *    UNAUTHENTICATED, `public`-cached route. ADR 0603 §4 promised this edge
 *    "degrades rather than breaks, IN BOTH DIRECTIONS"; only one direction was
 *    honoured. It now genuinely is: with `documents` off the projection returns
 *    `null` and the page states "No transcript is available for this episode" —
 *    the SAME honest absence a never-generated episode produces, and the same one
 *    direction (a) already produced. Deliberately NOT a distinct public state:
 *    telling an anonymous visitor which internal features their host has disabled
 *    is a config leak, and the tenant's operator is the one who chose it.
 *    Precedented at `features/strategy/routes.ts` (`resolveOne('documents', …)`
 *    before a decision record is written).
 * 2. **The document KIND.** `transcriptDocRef` is a plain id on a mutable episode
 *    row; nothing downstream re-checked what it POINTS AT, so a mis-set or
 *    hand-edited ref could project any document in the same tenant+org — a
 *    contract briefing, a decision record — onto a public 300s-cached page.
 *    Tenant and org were re-checked; the kind was not. It must be the kind the
 *    transcript node actually writes.
 */
export const PUBLIC_TRANSCRIPT_MAX = 200_000;

/** The ONLY document kind the public transcript projection will serve — the kind
 *  `feature.podcasts.nodes.transcript` writes (`packs/feature.podcasts.nodes`). */
const PUBLIC_TRANSCRIPT_KIND = 'podcast-transcript';

export async function getPublicEpisodeTranscript(
  tenantId: string,
  episode: PodcastEpisode,
): Promise<{ text: string; truncated: boolean } | null> {
  return readPublicEpisodeDocument(tenantId, episode, episode.transcriptDocRef, PUBLIC_TRANSCRIPT_KIND);
}

/** The ONLY document kind the public chapter titles are read from — the kind
 *  `feature.podcasts.nodes.outline` writes (ADR 0562 P2). */
const PUBLIC_OUTLINE_KIND = 'podcast-outline';

/**
 * The one public read of an episode's Document (transcript or, ADR 0562 P2, the
 * outline whose segment bullets title the chapters). The `M1` documents-toggle
 * check, the `L5` kind check and the tenant + org re-check (both on the record and
 * on `listVersions`) apply to every kind, so a deleted, erased or switched-off
 * Document drops from every public lane at once. Bounded at PUBLIC_TRANSCRIPT_MAX.
 */
async function readPublicEpisodeDocument(
  tenantId: string,
  episode: PodcastEpisode,
  ref: string | undefined,
  kind: string,
): Promise<{ text: string; truncated: boolean } | null> {
  if (!ref) return null;
  // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
  const docsOn = await resolveToggle('documents', { tenantId });
  if (!docsOn?.enabled) return null;
  const doc = await getDocumentRecord(tenantId, episode.orgId, ref);
  if (!doc || doc.kind !== kind) return null;
  const list = await listDocumentVersions(tenantId, episode.orgId, ref);
  const latest = list[0]; // listVersions is newest-first
  const content = typeof latest?.content === 'string' ? latest.content.trim() : '';
  if (content.length === 0) return null;
  return content.length > PUBLIC_TRANSCRIPT_MAX
    ? { text: content.slice(0, PUBLIC_TRANSCRIPT_MAX), truncated: true }
    : { text: content, truncated: false };
}

/**
 * ADR 0562 P2 — the public CHAPTERS (`chapters.json` + `<podcast:chapters>`).
 * Titles are the outline Document's segment bullets, read only through
 * `readPublicEpisodeDocument` (toggle, kind, tenant + org, erasure); start times
 * are the cumulative measured durations of the clips, grouped by the segment the
 * transcript node numbered each turn with. Null unless everything lines up
 * (`buildChapters`); a truncated outline is never used. Requires the enclosure
 * audio, since the times are offsets into it. Cheap preconditions first, so the
 * feed reads no Document for an episode that could never have chapters.
 */
export async function getPublicEpisodeChapters(
  tenantId: string,
  episode: PodcastEpisode,
): Promise<Chapter[] | null> {
  if (!episode.outlineDocRef || !episode.audioMediaRef) return null;
  if (!(typeof episode.durationSeconds === 'number' && episode.durationSeconds > 0)) return null;
  const clips = episode.clips ?? [];
  if (clips.length === 0 || clips.some((c) => typeof c.segmentIndex !== 'number' || !(typeof c.durationSeconds === 'number' && c.durationSeconds > 0))) return null;
  const outline = await readPublicEpisodeDocument(tenantId, episode, episode.outlineDocRef, PUBLIC_OUTLINE_KIND);
  if (!outline || outline.truncated) return null;
  return buildChapters(parseOutlineSegments(outline.text), clips, episode.durationSeconds);
}

/**
 * ADR 0562 P1 — the TIMED public transcript (`transcript.vtt` / `transcript.json`
 * and the `<podcast:transcript>` feed tag). Reads the text ONLY through
 * `getPublicEpisodeTranscript` (documents toggle, document kind, tenant + org,
 * erasure all inherited), then aligns it to the clips measured at publish. Null
 * unless everything lines up exactly (`alignTranscriptTimings`); a truncated
 * transcript is never timed. Requires the episode's enclosure audio: the times
 * are offsets into it.
 *
 * The cheap preconditions run first, so the feed's per-item call reads no
 * Document for an episode that could never align.
 */
export async function getPublicEpisodeTimedTranscript(
  tenantId: string,
  episode: PodcastEpisode,
): Promise<TimedSegment[] | null> {
  if (!episode.transcriptDocRef || !episode.audioMediaRef) return null;
  // The enclosure's own measured length is what anchors the clips' times to it.
  if (!(typeof episode.durationSeconds === 'number' && episode.durationSeconds > 0)) return null;
  const clips = episode.clips ?? [];
  if (clips.length === 0 || clips.some((c) => !(typeof c.durationSeconds === 'number' && c.durationSeconds > 0))) return null;
  const transcript = await getPublicEpisodeTranscript(tenantId, episode);
  if (!transcript || transcript.truncated) return null;
  const turns = parseTranscriptTurns(transcript.text);
  if (!turns) return null;
  return alignTranscriptTimings(turns, clips, episode.durationSeconds);
}

/** The public episode slug ↔ derived fallback (used when a legacy episode has no
 *  stored slug). Kept deterministic for stable URLs. */
export function episodeSlugOf(e: PodcastEpisode): string {
  return e.slug ?? slugify(e.title, e.id);
}

/** Project a coarse status from the executor run status (the SoT). Used by the
 *  routes for list/get so the episode never duplicates run state. */
export function projectStatus(runStatus: string | undefined): 'queued' | 'running' | 'awaiting-approval' | 'done' | 'failed' {
  if (!runStatus) return 'queued';
  if (runStatus === 'completed') return 'done';
  if (runStatus === 'failed' || runStatus === 'cancelled') return 'failed';
  if (runStatus.startsWith('waiting-')) return 'awaiting-approval';
  if (runStatus === 'pending') return 'queued';
  return 'running';
}

export const PODCAST_LIMITS = { MIN_SPEAKERS, MAX_SPEAKERS, MIN_SEGMENTS, MAX_SEGMENTS };

// ── Subject access export — ADR 1170 P2 ───────────────────────────────────────

/**
 * ADR 1170 P2 — the access-export mirror of `erasePodcastsSubject`, matched the
 * SAME way (`subjectKeyForms` against `createdBy`; an EMAIL key equal
 * case-insensitively to `ownerEmail`). A show is the org's public channel, so:
 *  - `podcastShowsCreated`: shows the person created: id, org, slug, title,
 *    author line, language, type, published flag and times;
 *  - `podcastShowsOwnerContact`: shows whose feed owner contact is the person's
 *    address: id, org, title, and the owner name and address they hold.
 * On a show they only created, an owner contact that is someone else's is left
 * out. Left out: description, artwork media ref, directory listing URLs, the
 * channel GUID. Episodes and profiles carry no person field; their operator
 * text that mentions the person is `podcastTextMentions` (CAT-11). Read only.
 */
export async function exportPodcastsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const email = subjectKey.includes('@') ? subjectKey.trim().toLowerCase() : null;
  const created: unknown[] = [];
  const contact: unknown[] = [];
  for (const row of await shows.listByPrefix(`${tenantId}:`)) {
    if (row.tenantId !== tenantId) continue;
    if (forms.has(row.createdBy)) {
      created.push({
        showId: row.id, orgId: row.orgId, slug: row.slug, title: row.title, author: row.author, languageCode: row.languageCode,
        type: row.type, published: row.published, createdBy: row.createdBy, createdAt: row.createdAt, updatedAt: row.updatedAt,
      });
    }
    if (email !== null && typeof row.ownerEmail === 'string' && row.ownerEmail.trim().toLowerCase() === email) {
      contact.push({ showId: row.id, orgId: row.orgId, title: row.title, ownerEmail: row.ownerEmail, ...(row.ownerName ? { ownerName: row.ownerName } : {}) });
    }
  }
  // CAT-11 — the operator text the eraser blanks because it mentions the person.
  const mention = freeTextMentionForms(forms);
  const hits = (v: string | undefined): boolean => typeof v === 'string' && mentionsSubject(v, mention);
  const mentions: unknown[] = [];
  if (mention.length > 0) {
    for (const r of await episodes.listByPrefix(`${tenantId}:`)) {
      // ADR 0562 P3 — the title and description too (the eraser blanks them).
      if (r.tenantId === tenantId && (hits(r.briefing) || hits(r.title) || hits(r.descriptionOverride))) {
        mentions.push({
          kind: 'episode', id: r.id, orgId: r.orgId, title: r.title,
          ...(r.briefing ? { briefing: r.briefing } : {}),
          ...(r.descriptionOverride ? { description: r.descriptionOverride } : {}),
        });
      }
    }
    for (const r of await episodeProfiles.listByPrefix(`${tenantId}:`)) {
      if (r.tenantId === tenantId && hits(r.defaultBriefing)) mentions.push({ kind: 'episode-profile', id: r.id, orgId: r.orgId, name: r.name, defaultBriefing: r.defaultBriefing });
    }
    for (const r of await speakerProfiles.listByPrefix(`${tenantId}:`)) {
      if (r.tenantId !== tenantId) continue;
      const sp = r.speakers.filter((x) => hits(x.name) || hits(x.backstory) || hits(x.personality));
      if (sp.length) mentions.push({ kind: 'speaker-profile', id: r.id, orgId: r.orgId, name: r.name, speakers: sp.map((x) => ({ name: x.name, backstory: x.backstory, personality: x.personality })) });
    }
  }
  return {
    ...(created.length ? { podcastShowsCreated: created } : {}),
    ...(contact.length ? { podcastShowsOwnerContact: contact } : {}),
    ...(mentions.length ? { podcastTextMentions: mentions } : {}),
  };
}
registerSubjectExporter(exportPodcastsSubject, { mirrors: ['erasePodcastsSubject'] });

/** ADR 1227 P5 (ADR 0820 §7) — the workspace's podcast shows, episodes and profiles, read
 *  only. Rows are keyed `<tenant>:<id>`; the tenant is re-checked on each row. */
export async function exportPodcastsData(tenantId: string): Promise<FeatureDataSections> {
  const mine = async <T extends { tenantId: string }>(c: DurableCollection<T>): Promise<T[]> =>
    (await c.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId);
  return {
    shows: await mine(shows),
    episodes: await mine(episodes),
    episodeProfiles: await mine(episodeProfiles),
    speakerProfiles: await mine(speakerProfiles),
  };
}

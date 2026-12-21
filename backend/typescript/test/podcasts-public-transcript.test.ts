/**
 * ADR 0603 §4 / `PODU-1` — WCAG 2.1 SC 1.2.1 (Level A): prerecorded audio-only
 * content needs a text alternative. The public episode page shipped a bare
 * `<audio>` and nothing else.
 *
 * The gap was DEFERRED TWICE on a premise that was false — the transcript was said
 * not to exist. It does: `feature.podcasts.nodes.transcript` writes an ADR 0053
 * Document and records `transcriptDocRef`, and the public route's own comment said
 * so. What it correctly refused was leaking that internal ref onto the public wire
 * (a public consumer cannot fetch an authed document). These tests pin the
 * projection it named as the fix.
 *
 * They cover BOTH public consumers: the JSON the SPA reads, and the PRERENDER — the
 * document a bot, a reader-mode client, and any no-JS visitor actually receive, i.e.
 * exactly the consumers least able to play audio.
 *
 * Sabotage witnesses (w21 g2): the JSON route drops (or fabricates) `transcript`, or
 * leaks `transcriptDocRef`; the bound is doubled; the show list carries a transcript;
 * the prerender skips the projection, omits the absence notice, or stops escaping;
 * `getPublicEpisodeTranscript` drops the `documents` toggle check (`M1`) or the
 * document-KIND check (`L5`).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getOrg } from '../src/host/accessControlService.js';
import { storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { createEpisode, getEpisode, recordEpisodeResult, PUBLIC_TRANSCRIPT_MAX } from '../src/features/podcasts/podcastsService.js';
import { createDocument, addVersion, deleteDocument } from '../src/features/documents/documentsService.js';
import { muxAudioClips } from '../src/features/podcasts/audioMux.js';
import {
  parseTranscriptTurns, alignTranscriptTimings, buildWebVtt, buildTranscriptJson,
  buildChapters, buildChaptersJson,
} from '../src/features/podcasts/podcastTranscriptFormats.js';

let BASE: string; let PORT = 0; let server: http.Server; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; BASE = `http://127.0.0.1:${PORT}`; res(); }); });
  for (const id of ['podcasts', 'users', 'documents']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

// ── Wire shapes this file reads (declared, never `any`) ──
interface OrgBody { orgId: string }
interface ShowBody { show: { id: string; slug: string } }
interface EpisodePublishBody { episode: { slug: string } }
interface PublicEpisodeBody { episode: { slug: string; audioUrl?: string; transcript?: string; transcriptTruncated?: boolean } }
interface PublicShowBody { episodes: Array<{ slug: string; transcript?: string }> }

interface Res<T> { status: number; body: T }
interface Client { get: <T>(p: string) => Promise<Res<T>>; post: <T = unknown>(p: string, b?: unknown) => Promise<Res<T>> }
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
    // The one boundary where JSON becomes a declared shape; every reader names it.
    return { status: res.status, body: (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b) };
}

const rawGet = async (path: string): Promise<{ status: number; body: string }> => {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.text() };
};

const P = '/host/openwop-app/podcasts';
const PUB = (orgId: string): string => `/host/openwop-app/public/${encodeURIComponent(orgId)}/podcasts`;

const TRANSCRIPT = '**Host:** Welcome to the show.\n\n**Guest:** Glad to be here.';

/** A canonical 44-byte-header WAV of `seconds` silence (16 kHz, 16-bit mono):
 *  exactly measurable, and muxable by `muxAudioClips` (header strip + rewrap). */
function wav(seconds: number): Buffer {
  const byteRate = 32_000;
  const dataSize = Math.round(seconds * byteRate);
  const b = Buffer.alloc(44 + dataSize);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + dataSize, 4); b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24); b.writeUInt32LE(byteRate, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(dataSize, 40);
  return b;
}

/** One synthesized clip per voiced turn, as the pipeline stores them. */
interface ClipSpec { speaker: string; seconds: number; tenant?: string; segment?: number }

/** Publish a show + episode; attach a transcript Document when `transcript` is given.
 *  With `clips`, the episode's audio is those WAV clips muxed (what the `mix` node
 *  stores), so publish measures real per-clip durations (ADR 0562 P1). A clip's
 *  `tenant: 'other'` stores its bytes under ANOTHER tenant. */
async function publish(transcript: string | null, clips?: ClipSpec[], opts: { outline?: string; outlineKind?: string; unreadableEnclosure?: boolean } = {}): Promise<{ orgId: string; showSlug: string; episodeSlug: string; tenantId: string; episodeId: string }> {
  const c = client();
  await c.post('/host/openwop-app/test/login', { email: `pt-${Date.now()}-${n++}@acme.test` });
  const org = await c.post<OrgBody>('/host/openwop-app/orgs', { name: 'Acme Media' });
  const orgId = org.body.orgId;
  const tenantId = (await getOrg(orgId))!.tenantId;
  const created = await c.post<ShowBody>(`${P}/shows`, {
    orgId, title: 'The Acme Hour', author: 'Acme Studios', description: 'Weekly acme talk',
    category: 'Technology', explicit: false, ownerName: 'Acme', ownerEmail: 'pod@acme.test', languageCode: 'en',
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const showId = created.body.show.id;
  expect((await c.post(`${P}/shows/${showId}/publish`)).status).toBe(200);

  const ep = await createEpisode(tenantId, orgId, { notebookId: 'nb-1', episodeProfileId: 'ep-1', title: 'Episode One' });
  if (clips) {
    const parts = clips.map((c) => ({ contentBase64: wav(c.seconds).toString('base64'), contentType: 'audio/wav' }));
    const stored = await Promise.all(clips.map((c, i) => {
      const owner = c.tenant === 'other' ? 'tenant-elsewhere' : tenantId;
      return storeMediaAsset(owner, { owner: { orgId: owner }, contentBase64: parts[i]!.contentBase64, contentType: 'audio/wav' });
    }));
    const mixed = muxAudioClips(parts)!;
    const audio = opts.unreadableEnclosure
      ? await storeMediaAsset(tenantId, { owner: { orgId: tenantId }, contentBase64: Buffer.alloc(256, 7).toString('base64'), contentType: 'audio/mpeg' })
      : await storeMediaAsset(tenantId, { owner: { orgId: tenantId }, contentBase64: mixed.contentBase64, contentType: mixed.contentType });
    await recordEpisodeResult(tenantId, ep.id, {
      clips: clips.map((c, i) => ({ speaker: c.speaker, voiceId: `v-${c.speaker}`, url: stored[i]!.url, mimeType: 'audio/wav', ...(c.segment !== undefined ? { segmentIndex: c.segment } : {}) })),
      audioMediaRef: audio.url,
    });
  } else {
    const asset = await storeMediaAsset(tenantId, { owner: { orgId: tenantId }, contentBase64: Buffer.alloc(256, 7).toString('base64'), contentType: 'audio/mpeg' });
    await recordEpisodeResult(tenantId, ep.id, { audioMediaRef: asset.url });
  }
  if (transcript !== null) {
    // What the `transcript` node does: an ADR 0053 Document, then the ref recorded
    // onto the episode. (`ownerSubject` is omitted — the node binds the notebook
    // project, which would need a real project row here; the transcript PROJECTION
    // reads tenant+org+documentId and is indifferent to the owner subject.)
    const doc = await createDocument({
      tenantId, orgId, title: 'Episode One — transcript', kind: 'podcast-transcript',
      format: 'markdown', createdBy: 'run',
      provenance: { producedBy: { kind: 'run', id: 'run-pt' } },
    });
    await addVersion(tenantId, orgId, doc.documentId, { content: transcript, producedBy: { kind: 'run', id: 'run-pt' } });
    await recordEpisodeResult(tenantId, ep.id, { transcriptDocRef: doc.documentId });
  }
  if (opts.outline !== undefined) {
    // What the `outline` node does (ADR 0562 P2 reads its segment bullets as chapter titles).
    const doc = await createDocument({
      tenantId, orgId, title: 'Episode One — outline', kind: opts.outlineKind ?? 'podcast-outline',
      format: 'markdown', createdBy: 'run',
      provenance: { producedBy: { kind: 'run', id: 'run-pt' } },
    });
    await addVersion(tenantId, orgId, doc.documentId, { content: opts.outline, producedBy: { kind: 'run', id: 'run-pt' } });
    await recordEpisodeResult(tenantId, ep.id, { outlineDocRef: doc.documentId });
  }
  const pub = await c.post<EpisodePublishBody>(`${P}/episodes/${ep.id}/publish`, { showId, descriptionOverride: 'A fine first episode.' });
  expect(pub.status, JSON.stringify(pub.body)).toBe(200);
  return { orgId, showSlug: created.body.show.slug, episodeSlug: pub.body.episode.slug, tenantId, episodeId: ep.id };
}

describe('PODU-1 — the public episode carries its transcript (WCAG 2.1 SC 1.2.1)', () => {
  it('the single-episode JSON serves the transcript CONTENT (never the internal ref)', async () => {
    const { orgId, showSlug, episodeSlug } = await publish(TRANSCRIPT);
    const res = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body.episode.transcript).toBe(TRANSCRIPT);
    expect(res.body.episode.transcriptTruncated).toBe(false);
    // R2 SP-8 still holds: the AUTHED document id must never ride the public wire.
    expect(JSON.stringify(res.body)).not.toContain('transcriptDocRef');
  });

  it('an episode with NO transcript omits the field (absence is a real state)', async () => {
    // An INGESTED episode (ADR 0562) legitimately has no generated transcript. The
    // route must not fabricate one, and the page states the absence in words.
    const { orgId, showSlug, episodeSlug } = await publish(null);
    const res = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body.episode.transcript).toBeUndefined();
    expect(res.body.episode.audioUrl).toBeTruthy(); // floor: the episode really did publish
  });

  it('an oversized transcript is bounded and SAYS SO (never silently clipped)', async () => {
    const huge = 'x'.repeat(PUBLIC_TRANSCRIPT_MAX + 5_000);
    const { orgId, showSlug, episodeSlug } = await publish(huge);
    const res = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body.episode.transcript).toHaveLength(PUBLIC_TRANSCRIPT_MAX);
    expect(res.body.episode.transcriptTruncated).toBe(true);
  });

  it('the transcript does NOT ride the show list (up to 20 episodes of model prose)', async () => {
    const { orgId, showSlug } = await publish(TRANSCRIPT);
    const res = await client().get<PublicShowBody>(`${PUB(orgId)}/${showSlug}`);
    expect(res.status).toBe(200);
    expect(res.body.episodes).toHaveLength(1); // floor: the list is not empty
    expect(res.body.episodes[0].transcript).toBeUndefined();
  });

  it('the PRERENDER carries it too — the no-JS/bot document is the a11y-critical one', async () => {
    const { orgId, showSlug, episodeSlug } = await publish(TRANSCRIPT);
    const res = await rawGet(`${PUB(orgId)}/${showSlug}/prerender/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body).toContain('<h2>Transcript</h2>');
    expect(res.body).toContain('Welcome to the show.');
    expect(res.body).toContain('Glad to be here.');
  });

  it('the prerender STATES the absence rather than omitting the section', async () => {
    const { orgId, showSlug, episodeSlug } = await publish(null);
    const res = await rawGet(`${PUB(orgId)}/${showSlug}/prerender/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body).toContain('<h2>Transcript</h2>');
    expect(res.body).toContain('No transcript is available for this episode.');
  });

  it('`M1`-elevated — a tenant with `documents` OFF does not have its document served publicly', async () => {
    // The direct `documentsService` import bypasses the `featureSurfaces` toggle
    // gate, whose whole purpose is that a feature's data is not read for a tenant
    // that disabled it. So a switched-off `documents` still had its content served
    // on an UNAUTHENTICATED, `public`-cached route. ADR 0603 §4 claimed this edge
    // "degrades rather than breaks, IN BOTH DIRECTIONS"; only one direction was
    // honoured. Both are now.
    const { orgId, showSlug, episodeSlug } = await publish(TRANSCRIPT);
    const before = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
    expect(before.body.episode.transcript, 'floor: it really is served while documents is ON').toBe(TRANSCRIPT);

    const d = getToggleDefault('documents')!;
    try {
      await saveConfig({ ...d, status: 'off' }, 'test');
      const res = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
      expect(res.status, 'the episode itself still publishes — podcasts is still on').toBe(200);
      expect(res.body.episode.transcript).toBeUndefined();
      // The PRERENDER is the a11y-critical consumer and a separate call site, so it
      // is asserted separately — and it states the absence rather than omitting it.
      const pre = await rawGet(`${PUB(orgId)}/${showSlug}/prerender/${episodeSlug}`);
      expect(pre.body).toContain('No transcript is available for this episode.');
      expect(pre.body).not.toContain('Welcome to the show.');
    } finally {
      await saveConfig({ ...d, status: 'on' }, 'test');
    }
  });

  it('`L5` — the ref must point at a TRANSCRIPT: any other document kind is refused', async () => {
    // `transcriptDocRef` is a plain id on a mutable episode row and tenant+org were
    // the only things re-checked, so a mis-set ref could project ANY document in
    // the same tenant+org — a briefing, a decision record — onto a public,
    // 300s-cached, unauthenticated page.
    const { orgId, showSlug, episodeSlug, tenantId, episodeId } = await publish(TRANSCRIPT);
    const secret = await createDocument({
      tenantId, orgId, title: 'Board briefing', kind: 'strategy-decision',
      format: 'markdown', createdBy: 'human',
      provenance: { producedBy: { kind: 'run', id: 'run-x' } },
    });
    await addVersion(tenantId, orgId, secret.documentId, { content: 'CONFIDENTIAL board briefing.', producedBy: { kind: 'run', id: 'run-x' } });
    await recordEpisodeResult(tenantId, episodeId, { transcriptDocRef: secret.documentId });

    const res = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body.episode.transcript).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('CONFIDENTIAL');
    const pre = await rawGet(`${PUB(orgId)}/${showSlug}/prerender/${episodeSlug}`);
    expect(pre.body).not.toContain('CONFIDENTIAL');
  });

  it('transcript text is HTML-ESCAPED in the prerender', async () => {
    const { orgId, showSlug, episodeSlug } = await publish('<script>alert(1)</script>\n\nsecond para');
    const res = await rawGet(`${PUB(orgId)}/${showSlug}/prerender/${episodeSlug}`);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain('<script>alert(1)</script>');
    expect(res.body).toContain('&lt;script&gt;');
    expect(res.body).toContain('second para'); // floor: the escaping did not eat the content
  });
});

// ── ADR 0562 P1 — timed transcripts: transcript.vtt / transcript.json + <podcast:transcript> ──
//
// Sabotage witnesses: alignment that ignores a count or speaker mismatch, an
// unmeasured clip, or a clip total that disagrees with the enclosure; VTT that does
// not escape `<`/`>` (a `-->` in model prose then splits a cue); the routes skipping
// the published / org gates; the feed emitting the tag without alignment; the
// publish measurement dropping its tenant check (another tenant's clip bytes then
// time this tenant's transcript); the routes reading the Document directly instead
// of through `getPublicEpisodeTranscript` (documents OFF or a deleted Document then
// still serves).

describe('ADR 0562 P1 — timed transcript formats (pure)', () => {
  const turns = [{ speaker: 'Host', text: 'Hi.' }, { speaker: 'Guest', text: 'Hello.' }];

  it('parses the transcript node render, and refuses any block in another shape', () => {
    expect(parseTranscriptTurns(TRANSCRIPT)).toEqual([
      { speaker: 'Host', text: 'Welcome to the show.' }, { speaker: 'Guest', text: 'Glad to be here.' },
    ]);
    expect(parseTranscriptTurns(`${TRANSCRIPT}\n\nAn operator's free paragraph.`)).toBeNull();
    expect(parseTranscriptTurns('')).toBeNull();
  });

  it('aligns cumulatively, and refuses every way the turns and clips can disagree', () => {
    const clips = [{ speaker: 'host', durationSeconds: 1.5 }, { speaker: 'Guest', durationSeconds: 2.25 }];
    expect(alignTranscriptTimings(turns, clips, 4)).toEqual([
      { speaker: 'Host', startTime: 0, endTime: 1.5, body: 'Hi.' },
      { speaker: 'Guest', startTime: 1.5, endTime: 3.75, body: 'Hello.' },
    ]);
    expect(alignTranscriptTimings(turns, clips.slice(0, 1)), 'count mismatch').toBeNull();
    expect(alignTranscriptTimings(turns, [clips[1]!, clips[0]!]), 'speaker mismatch').toBeNull();
    expect(alignTranscriptTimings(turns, [clips[0]!, { speaker: 'Guest' }]), 'unmeasured clip').toBeNull();
    expect(alignTranscriptTimings(turns, clips, 60), 'clip total disagrees with the enclosure').toBeNull();
    expect(alignTranscriptTimings(turns, clips), 'no measured enclosure length: nothing anchors the times').toBeNull();
    expect(alignTranscriptTimings(turns, clips, 0), 'a zero length is not a measurement').toBeNull();
  });

  it('WebVTT: hh:mm:ss.ttt cues with voice tags, and model prose cannot inject markup or a cue break', () => {
    const vtt = buildWebVtt([
      { speaker: 'Host', startTime: 0, endTime: 1.5, body: 'a <b>bold</b> --> claim & more' },
      { speaker: 'Guest', startTime: 3661.25, endTime: 3662, body: 'later' },
    ]);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vtt).toContain('00:00:00.000 --> 00:00:01.500\n<v Host>a &lt;b&gt;bold&lt;/b&gt; --&gt; claim &amp; more');
    expect(vtt).toContain('01:01:01.250 --> 01:01:02.000\n<v Guest>later');
    expect(vtt.match(/-->/g)).toHaveLength(2); // only the two cue timings
    expect(buildTranscriptJson([{ speaker: 'Host', startTime: 0, endTime: 1.5, body: 'x' }]))
      .toEqual({ version: '1.0.0', segments: [{ speaker: 'Host', startTime: 0, endTime: 1.5, body: 'x' }] });
  });
});

describe('ADR 0562 P1 — public transcript.vtt / transcript.json + the feed tag', () => {
  const CAST: ClipSpec[] = [{ speaker: 'Host', seconds: 1.5 }, { speaker: 'Guest', seconds: 2.25 }];
  const files = (orgId: string, showSlug: string, episodeSlug: string): { vtt: string; json: string } => ({
    vtt: `${PUB(orgId)}/${showSlug}/${episodeSlug}/transcript.vtt`,
    json: `${PUB(orgId)}/${showSlug}/${episodeSlug}/transcript.json`,
  });

  it('an aligned episode serves both files with publish-measured times, and the feed points at them', async () => {
    const { orgId, showSlug, episodeSlug } = await publish(TRANSCRIPT, CAST);
    const f = files(orgId, showSlug, episodeSlug);
    const vtt = await fetch(`${BASE}${f.vtt}`);
    expect(vtt.status).toBe(200);
    expect(vtt.headers.get('content-type')).toContain('text/vtt');
    expect(vtt.headers.get('cache-control')).toBe('public, max-age=600');
    expect(vtt.headers.get('x-content-type-options')).toBe('nosniff');
    const body = await vtt.text();
    expect(body).toContain('00:00:00.000 --> 00:00:01.500\n<v Host>Welcome to the show.');
    expect(body).toContain('00:00:01.500 --> 00:00:03.750\n<v Guest>Glad to be here.');

    const json = await client().get<{ version: string; segments: Array<{ speaker: string; startTime: number; endTime: number }> }>(f.json);
    expect(json.status).toBe(200);
    expect(json.body.version).toBe('1.0.0');
    expect(json.body.segments.map((x) => [x.speaker, x.startTime, x.endTime])).toEqual([['Host', 0, 1.5], ['Guest', 1.5, 3.75]]);

    const feed = await rawGet(`${PUB(orgId)}/${showSlug}/feed.xml`);
    expect(feed.status).toBe(200);
    expect(feed.body).toContain(`${f.vtt}" type="text/vtt" language="en" rel="captions"/>`);
    expect(feed.body).toContain(`${f.json}" type="application/json" language="en"/>`);
    expect(JSON.stringify(feed.body)).not.toContain('transcriptDocRef');
  });

  it('a transcript that does not line up with its clips is a 404 and NO feed tag (never guessed times)', async () => {
    // Three turns, two clips: the shape a turn skipped for having no voice leaves.
    const { orgId, showSlug, episodeSlug } = await publish(`${TRANSCRIPT}\n\n**Host:** Bye.`, CAST);
    const f = files(orgId, showSlug, episodeSlug);
    expect((await rawGet(f.vtt)).status).toBe(404);
    expect((await rawGet(f.json)).status).toBe(404);
    const feed = await rawGet(`${PUB(orgId)}/${showSlug}/feed.xml`);
    expect(feed.body).toContain('<enclosure'); // floor: the item is in the feed
    expect(feed.body).not.toContain('podcast:transcript');
    // The untimed text still rides the episode JSON (PODU-1) — absence is only of TIMES.
    const ep = await client().get<PublicEpisodeBody>(`${PUB(orgId)}/${showSlug}/${episodeSlug}`);
    expect(ep.body.episode.transcript).toContain('Bye.');
  });

  it('an episode without measured clips (the legacy shape), an unknown org and an unknown format are uniform 404s', async () => {
    const legacy = await publish(TRANSCRIPT);
    expect((await rawGet(files(legacy.orgId, legacy.showSlug, legacy.episodeSlug).vtt)).status).toBe(404);
    const ok = await publish(TRANSCRIPT, CAST);
    expect((await rawGet(files(ok.orgId, ok.showSlug, ok.episodeSlug).vtt)).status).toBe(200); // floor
    expect((await rawGet(files('org-does-not-exist', ok.showSlug, ok.episodeSlug).vtt)).status).toBe(404);
    expect((await rawGet(`${PUB(ok.orgId)}/${ok.showSlug}/${ok.episodeSlug}/transcript.srt`)).status, 'only vtt and json').toBe(404);
  });

  it('replaced audio on a published episode drops the times: no timed transcript until a re-publish measures again', async () => {
    const { orgId, showSlug, episodeSlug, tenantId, episodeId } = await publish(TRANSCRIPT, CAST);
    const f = files(orgId, showSlug, episodeSlug);
    expect((await rawGet(f.vtt)).status).toBe(200); // floor
    const other = await storeMediaAsset(tenantId, { owner: { orgId: tenantId }, contentBase64: wav(9).toString('base64'), contentType: 'audio/wav' });
    const measured = (await getEpisode(tenantId, episodeId))!.clips.map((c) => c.durationSeconds);
    expect(measured.every((d) => typeof d === 'number' && d > 0), 'floor: publish measured the clips').toBe(true);
    await recordEpisodeResult(tenantId, episodeId, { audioMediaRef: other.url });
    expect((await getEpisode(tenantId, episodeId))!.clips.map((c) => c.durationSeconds), 'new audio drops the old clip times').toEqual([undefined, undefined]);
    expect((await rawGet(f.vtt)).status).toBe(404);
    expect((await rawGet(f.json)).status).toBe(404);
    expect((await rawGet(`${PUB(orgId)}/${showSlug}/feed.xml`)).body).not.toContain('podcast:transcript');
  });

  it('a new transcript on a published episode drops the clips\' measured times too', async () => {
    const { tenantId, episodeId } = await publish(TRANSCRIPT, CAST);
    expect((await getEpisode(tenantId, episodeId))!.clips.every((c) => typeof c.durationSeconds === 'number'), 'floor').toBe(true);
    await recordEpisodeResult(tenantId, episodeId, { transcriptDocRef: 'doc-replaced' });
    expect((await getEpisode(tenantId, episodeId))!.clips.map((c) => c.durationSeconds)).toEqual([undefined, undefined]);
  });

  it('an enclosure whose length could not be measured gets no timed transcript, even with measured clips', async () => {
    const { orgId, showSlug, episodeSlug } = await publish(TRANSCRIPT, CAST, { unreadableEnclosure: true });
    const f = files(orgId, showSlug, episodeSlug);
    expect((await rawGet(f.vtt)).status).toBe(404);
    expect((await rawGet(f.json)).status).toBe(404);
    const feed = await rawGet(`${PUB(orgId)}/${showSlug}/feed.xml`);
    expect(feed.body).toContain('<enclosure'); // floor: the item is in the feed
    expect(feed.body).not.toContain('podcast:transcript');
  });

  it('an UNPUBLISHED episode 404s on both files', async () => {
    const { orgId, showSlug, episodeSlug, episodeId } = await publish(TRANSCRIPT, CAST);
    const f = files(orgId, showSlug, episodeSlug);
    expect((await rawGet(f.vtt)).status).toBe(200); // floor
    const { setEpisodePublish } = await import('../src/features/podcasts/podcastsService.js');
    const tenantId = (await getOrg(orgId))!.tenantId;
    await setEpisodePublish(tenantId, episodeId, { published: false });
    expect((await rawGet(f.vtt)).status).toBe(404);
    expect((await rawGet(f.json)).status).toBe(404);
  });

  it('erasure reaches the files: documents OFF, then the Document deleted, each 404s and drops the tag', async () => {
    const { orgId, showSlug, episodeSlug, tenantId, episodeId } = await publish(TRANSCRIPT, CAST);
    const f = files(orgId, showSlug, episodeSlug);
    expect((await rawGet(f.vtt)).status).toBe(200); // floor
    const d = getToggleDefault('documents')!;
    try {
      await saveConfig({ ...d, status: 'off' }, 'test');
      expect((await rawGet(f.vtt)).status).toBe(404);
      expect((await rawGet(`${PUB(orgId)}/${showSlug}/feed.xml`)).body).not.toContain('podcast:transcript');
    } finally {
      await saveConfig({ ...d, status: 'on' }, 'test');
    }
    expect((await rawGet(f.json)).status).toBe(200); // floor: back on, served again
    const { getEpisode } = await import('../src/features/podcasts/podcastsService.js');
    const ep = (await getEpisode(tenantId, episodeId))!;
    expect(await deleteDocument(tenantId, orgId, ep.transcriptDocRef!)).toBe(true);
    expect((await rawGet(f.vtt)).status).toBe(404);
    expect((await rawGet(f.json)).status).toBe(404);
    expect((await rawGet(`${PUB(orgId)}/${showSlug}/feed.xml`)).body).not.toContain('podcast:transcript');
  });

  it('publish never measures another tenant\'s clip bytes (bytes never cross tenants)', async () => {
    const { orgId, showSlug, episodeSlug, tenantId, episodeId } = await publish(TRANSCRIPT, [CAST[0]!, { ...CAST[1]!, tenant: 'other' }]);
    const { getEpisode } = await import('../src/features/podcasts/podcastsService.js');
    const clips = (await getEpisode(tenantId, episodeId))!.clips;
    expect(clips[0]!.durationSeconds).toBe(1.5); // floor: own clip measured
    expect(clips[1]!.durationSeconds).toBeUndefined();
    expect((await rawGet(files(orgId, showSlug, episodeSlug).vtt)).status).toBe(404);
  });
});

// ── ADR 0562 P2 — chapters.json + <podcast:chapters> ──────────────────────────
//
// Sabotage witnesses: buildChapters accepting a skipped segment, a backwards
// number, an unmeasured or unnumbered clip, or a total that disagrees with the
// enclosure; the route or feed serving chapters without them lining up; the
// outline read skipping the documents toggle or the document KIND (any document
// in the org would then title public chapters).

describe('ADR 0562 P2 — chapters (pure)', () => {
  const T = ['Intro', 'Main', 'Close'];
  /** `null` = the field is absent (a default parameter would swallow `undefined`). */
  const c = (segmentIndex: number | null, durationSeconds: number | null = 1): { segmentIndex?: number; durationSeconds?: number } => ({
    ...(segmentIndex !== null ? { segmentIndex } : {}), ...(durationSeconds !== null ? { durationSeconds } : {}),
  });
  it('starts each chapter at its segment\'s first clip', () => {
    expect(buildChapters(T, [c(0, 1.5), c(0, 1), c(1, 2.25), c(2, 3)], 8)).toEqual([
      { startTime: 0, title: 'Intro' }, { startTime: 2.5, title: 'Main' }, { startTime: 4.75, title: 'Close' },
    ]);
    expect(buildChaptersJson([{ startTime: 0, title: 'x' }])).toEqual({ version: '1.2.0', chapters: [{ startTime: 0, title: 'x' }] });
  });
  it('refuses every way the clips and the outline can disagree', () => {
    expect(buildChapters(T, [c(0), c(2)], 2), 'a skipped segment').toBeNull();
    expect(buildChapters(T, [c(0), c(1), c(2), c(1)], 4), 'backwards').toBeNull();
    expect(buildChapters(T, [c(1), c(2)], 2), 'does not start at 0').toBeNull();
    expect(buildChapters(T, [c(0), c(1)], 2), 'a segment never reached').toBeNull();
    expect(buildChapters(T, [c(0), c(null), c(2)], 3), 'an unnumbered clip').toBeNull();
    expect(buildChapters(T, [c(0), c(1, null), c(2)], 2), 'an unmeasured clip').toBeNull();
    expect(buildChapters(T, [c(0), c(1), c(2)], 60), 'the total disagrees with the enclosure').toBeNull();
    expect(buildChapters(T, [c(0), c(1), c(2)], 3), 'floor: the same clips with their measured enclosure').not.toBeNull();
    expect(buildChapters(T, [c(0), c(1), c(2)]), 'no measured enclosure length: nothing anchors the times').toBeNull();
    expect(buildChapters(['Only'], [c(0)], 1), 'one segment is not a chapter list').toBeNull();
  });
});

describe('ADR 0562 P2 — public chapters.json + the feed tag', () => {
  const CAST: ClipSpec[] = [{ speaker: 'Host', seconds: 1.5, segment: 0 }, { speaker: 'Guest', seconds: 2.25, segment: 1 }];
  const OUTLINE = '- Intro\n- The main story';
  const chaptersPath = (h: { orgId: string; showSlug: string; episodeSlug: string }): string => `${PUB(h.orgId)}/${h.showSlug}/${h.episodeSlug}/chapters.json`;

  it('a lined-up episode serves chapters.json, and the feed points at it beside the transcript tags', async () => {
    const h = await publish(TRANSCRIPT, CAST, { outline: OUTLINE });
    const res = await fetch(`${BASE}${chaptersPath(h)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json+chapters');
    expect(res.headers.get('cache-control')).toBe('public, max-age=600');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({ version: '1.2.0', chapters: [{ startTime: 0, title: 'Intro' }, { startTime: 1.5, title: 'The main story' }] });
    const feed = await rawGet(`${PUB(h.orgId)}/${h.showSlug}/feed.xml`);
    expect(feed.body).toContain(`${chaptersPath(h)}" type="application/json+chapters"/>`);
    expect(feed.body).toContain('type="text/vtt"'); // the same route still serves the transcript files
    expect((await rawGet(`${PUB(h.orgId)}/${h.showSlug}/${h.episodeSlug}/transcript.vtt`)).status).toBe(200);
  });

  it('chapters that do not line up are a 404 and NO feed tag (never a guessed chapter)', async () => {
    const h = await publish(TRANSCRIPT, CAST, { outline: `${OUTLINE}\n- A third segment no clip reached` });
    expect((await rawGet(chaptersPath(h))).status).toBe(404);
    const feed = await rawGet(`${PUB(h.orgId)}/${h.showSlug}/feed.xml`);
    expect(feed.body).toContain('podcast:transcript'); // floor: the transcript still lines up
    expect(feed.body).not.toContain('podcast:chapters');
    const unnumbered = await publish(TRANSCRIPT, [{ speaker: 'Host', seconds: 1.5 }, { speaker: 'Guest', seconds: 2.25 }], { outline: OUTLINE });
    expect((await rawGet(chaptersPath(unnumbered))).status, 'clips from before P2 carry no segment').toBe(404);
  });

  it('`L5` for the outline — only a podcast-outline Document titles public chapters', async () => {
    const h = await publish(TRANSCRIPT, CAST, { outline: '- CONFIDENTIAL board item\n- Another', outlineKind: 'strategy-decision' });
    const res = await rawGet(chaptersPath(h));
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('CONFIDENTIAL');
  });

  it('erasure reaches chapters: documents OFF, then the outline deleted, each 404s and drops the tag', async () => {
    const h = await publish(TRANSCRIPT, CAST, { outline: OUTLINE });
    expect((await rawGet(chaptersPath(h))).status).toBe(200); // floor
    const d = getToggleDefault('documents')!;
    try {
      await saveConfig({ ...d, status: 'off' }, 'test');
      expect((await rawGet(chaptersPath(h))).status).toBe(404);
      expect((await rawGet(`${PUB(h.orgId)}/${h.showSlug}/feed.xml`)).body).not.toContain('podcast:chapters');
    } finally {
      await saveConfig({ ...d, status: 'on' }, 'test');
    }
    expect((await rawGet(chaptersPath(h))).status).toBe(200); // floor: back on
    const { getEpisode } = await import('../src/features/podcasts/podcastsService.js');
    const ep = (await getEpisode(h.tenantId, h.episodeId))!;
    expect(await deleteDocument(h.tenantId, h.orgId, ep.outlineDocRef!)).toBe(true);
    expect((await rawGet(chaptersPath(h))).status).toBe(404);
    expect((await rawGet(`${PUB(h.orgId)}/${h.showSlug}/feed.xml`)).body).not.toContain('podcast:chapters');
  });

  it('an UNPUBLISHED episode and an unknown org 404 on chapters.json', async () => {
    const h = await publish(TRANSCRIPT, CAST, { outline: OUTLINE });
    expect((await rawGet(chaptersPath(h))).status).toBe(200); // floor
    expect((await rawGet(chaptersPath({ ...h, orgId: 'org-does-not-exist' }))).status).toBe(404);
    const { setEpisodePublish } = await import('../src/features/podcasts/podcastsService.js');
    await setEpisodePublish(h.tenantId, h.episodeId, { published: false });
    expect((await rawGet(chaptersPath(h))).status).toBe(404);
  });
});

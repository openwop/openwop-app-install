/**
 * ADR 0562 P1 — the timed public transcript formats (`<podcast:transcript>`):
 * WebVTT with speaker voice tags, and the Podcasting 2.0 JSON transcript.
 *
 * Both formats carry a start and end time on every cue. The transcript Document
 * has none: it is `**Speaker:** text` turns (the `transcript` node's render). The
 * times come from the episode's CLIPS, one synthesized clip per voiced turn, each
 * measured at publish (`EpisodeClip.durationSeconds`, ADR 0562 correction
 * 2026-12-19). The cumulative clip durations ARE the turn boundaries in the muxed
 * enclosure, because the mux concatenates the stored clips in order.
 *
 * A timed format is produced ONLY when the turns and the clips line up exactly:
 * the same count, the same speaker at every index, every clip measured, and the
 * clip total agreeing with the enclosure's own measured duration. Anything else
 * (a turn skipped for having no voice, an operator-edited transcript, a clip that
 * could not be measured, a truncated transcript) returns `null`, and the route
 * 404s and the feed omits the tag. A guessed time is a confidently wrong public
 * claim; an absent transcript file is honest (the untimed text still rides the
 * episode JSON and page, PODU-1).
 *
 * Pure: no I/O. The one reader of the text is `getPublicEpisodeTranscript`
 * (podcastsService), which owns the documents toggle, kind, tenant and erasure
 * checks; this module never reads a Document.
 *
 * @see docs/adr/0562-podcast-ingest-lane.md
 */

/** One timed transcript segment (seconds, from the start of the enclosure). */
export interface TimedSegment {
  speaker: string;
  startTime: number;
  endTime: number;
  body: string;
}

/** The clip facts alignment needs (a subset of `EpisodeClip`). */
export interface AlignClip {
  speaker: string;
  durationSeconds?: number;
}

/** How far the clip total may differ from the enclosure's measured duration and
 *  still be the same audio: the episode duration is rounded to whole seconds at
 *  publish, and MP3 frame concatenation may add a frame per joint. */
const TOTAL_TOLERANCE_SECONDS = 2;
const TOTAL_TOLERANCE_RATIO = 0.02;

const TURN = /^\*\*([^*\n]+?):\*\*[ \t]*([\s\S]*)$/;

/** Parse the `transcript` node's render (`**Speaker:** text`, blank-line
 *  separated). Returns `null` when ANY block is not a turn: an edited document in
 *  another shape cannot be aligned, and is never half-aligned. */
export function parseTranscriptTurns(text: string): Array<{ speaker: string; text: string }> | null {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).map((b) => b.trim()).filter((b) => b.length > 0);
  if (blocks.length === 0) return null;
  const turns: Array<{ speaker: string; text: string }> = [];
  for (const block of blocks) {
    const m = TURN.exec(block);
    if (!m) return null;
    const speaker = m[1]!.trim();
    const body = m[2]!.trim();
    if (speaker.length === 0 || body.length === 0) return null;
    turns.push({ speaker, text: body });
  }
  return turns;
}

const sameSpeaker = (a: string, b: string): boolean =>
  a.normalize('NFKC').trim().toLowerCase() === b.normalize('NFKC').trim().toLowerCase();

/** Align turns to measured clips. `null` unless they line up exactly (see the
 *  module comment). `episodeDurationSeconds` is REQUIRED and must agree with the
 *  clip total: without the enclosure's own measured length nothing proves the
 *  clips' times are offsets into THIS audio (a replaced, oversized or unreadable
 *  enclosure has none), so the answer is `null`, never the clips' sum. */
export function alignTranscriptTimings(
  turns: ReadonlyArray<{ speaker: string; text: string }>,
  clips: readonly AlignClip[],
  episodeDurationSeconds?: number,
): TimedSegment[] | null {
  if (turns.length === 0 || turns.length !== clips.length) return null;
  if (typeof episodeDurationSeconds !== 'number' || !Number.isFinite(episodeDurationSeconds) || episodeDurationSeconds <= 0) return null;
  const segments: TimedSegment[] = [];
  let t = 0;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const clip = clips[i]!;
    const d = clip.durationSeconds;
    if (typeof d !== 'number' || !Number.isFinite(d) || d <= 0) return null;
    if (!sameSpeaker(turn.speaker, clip.speaker)) return null;
    const start = round3(t);
    t += d;
    segments.push({ speaker: turn.speaker, startTime: start, endTime: round3(t), body: turn.text });
  }
  const tolerance = Math.max(TOTAL_TOLERANCE_SECONDS, episodeDurationSeconds * TOTAL_TOLERANCE_RATIO);
  if (Math.abs(t - episodeDurationSeconds) > tolerance) return null;
  return segments;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** `hh:mm:ss.ttt` — the WebVTT timestamp form (hours always present). */
function vttTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const hh = Math.floor(ms / 3_600_000);
  const mm = Math.floor((ms % 3_600_000) / 60_000);
  const ss = Math.floor((ms % 60_000) / 1000);
  const t = ms % 1000;
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(hh)}:${p(mm)}:${p(ss)}.${p(t, 3)}`;
}

/** WebVTT cue-text escaping: `&`, `<` and `>` are the only characters with
 *  meaning in cue text (escaping `>` also makes a `-->` in model prose inert).
 *  Blank lines would end the cue, so line breaks inside a turn collapse. */
function vttText(s: string): string {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\s*\n\s*/g, '\n');
}

/** WebVTT with one `<v Speaker>` cue per turn. */
export function buildWebVtt(segments: readonly TimedSegment[]): string {
  const cues = segments.map((s, i) =>
    `${i + 1}\n${vttTime(s.startTime)} --> ${vttTime(s.endTime)}\n<v ${vttText(s.speaker).replace(/\n/g, ' ')}>${vttText(s.body)}`);
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

/** The Podcasting 2.0 JSON transcript (`application/json`, version 1.0.0). */
export function buildTranscriptJson(segments: readonly TimedSegment[]): { version: '1.0.0'; segments: TimedSegment[] } {
  return { version: '1.0.0', segments: segments.map((s) => ({ speaker: s.speaker, startTime: s.startTime, endTime: s.endTime, body: s.body })) };
}

// ── ADR 0562 P2 — chapters (`<podcast:chapters>`, Podcasting 2.0 JSON) ──────────

/** One chapter: where it starts in the enclosure, and its title. */
export interface Chapter {
  startTime: number;
  title: string;
}

/** Cap on outline segments; MUST equal the node pack's `MAX_OUTLINE_SEGMENTS`. */
const MAX_OUTLINE_SEGMENTS = 50;
/** A chapter title is a short label, not prose. */
const MAX_CHAPTER_TITLE = 200;

/**
 * The outline's segments: every TOP-LEVEL bullet line (`-`, `*`, `•`, or `1.` /
 * `1)` at column 0); other lines are ignored. MUST match `parseOutlineSegments` in
 * `packs/feature.podcasts.nodes/index.mjs` exactly: the transcript node numbers
 * the segments the model sees with that copy, and this one titles the chapters.
 * Pinned by the parity test in podcasts-generation-pipeline.test.ts.
 */
export function parseOutlineSegments(text: string): string[] {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^(?:[-*\u2022]|\d{1,3}[.)])[ \t]+(\S.*)$/.exec(line);
    if (!m) continue;
    const title = m[1]!.replace(/\*\*/g, '').trim();
    if (title.length === 0) continue;
    out.push(title);
    if (out.length > MAX_OUTLINE_SEGMENTS) return [];
  }
  return out;
}

/** The clip facts chapters need (a subset of `EpisodeClip`). */
export interface ChapterClip {
  durationSeconds?: number;
  segmentIndex?: number;
}

/**
 * Chapters from the outline's segment titles and the clips' segment numbers and
 * measured durations. `null` unless everything lines up exactly: at least two
 * segments, every clip measured and numbered, numbers never going backwards,
 * starting at 0 and covering every segment, and the clip total agreeing with the
 * enclosure's measured length, which is required (the same rule as the transcript). A chapter starts at its
 * segment's first clip, the cumulative offset of the clips before it.
 */
export function buildChapters(
  titles: readonly string[],
  clips: readonly ChapterClip[],
  episodeDurationSeconds?: number,
): Chapter[] | null {
  if (titles.length < 2 || clips.length === 0) return null;
  // ADR 0562 P1 review: without the enclosure's measured length nothing anchors the
  // clips' times to THIS audio, so there are no chapters (as for the transcript).
  if (typeof episodeDurationSeconds !== 'number' || !Number.isFinite(episodeDurationSeconds) || episodeDurationSeconds <= 0) return null;
  const chapters: Chapter[] = [];
  let t = 0;
  let prev = -1;
  for (const clip of clips) {
    const d = clip.durationSeconds;
    const seg = clip.segmentIndex;
    if (typeof d !== 'number' || !Number.isFinite(d) || d <= 0) return null;
    if (typeof seg !== 'number' || !Number.isInteger(seg) || seg < 0 || seg >= titles.length) return null;
    if (seg < prev || seg > prev + 1) return null; // backwards, or a segment skipped
    if (seg === prev + 1) {
      const title = titles[seg]!;
      chapters.push({ startTime: round3(t), title: title.length > MAX_CHAPTER_TITLE ? `${title.slice(0, MAX_CHAPTER_TITLE - 1)}…` : title });
      prev = seg;
    }
    t += d;
  }
  if (chapters.length !== titles.length) return null;
  const tolerance = Math.max(TOTAL_TOLERANCE_SECONDS, episodeDurationSeconds * TOTAL_TOLERANCE_RATIO);
  if (Math.abs(t - episodeDurationSeconds) > tolerance) return null;
  return chapters;
}

/** The Podcasting 2.0 chapters document (`application/json+chapters`, 1.2.0). */
export function buildChaptersJson(chapters: readonly Chapter[]): { version: '1.2.0'; chapters: Chapter[] } {
  return { version: '1.2.0', chapters: chapters.map((c) => ({ startTime: c.startTime, title: c.title })) };
}

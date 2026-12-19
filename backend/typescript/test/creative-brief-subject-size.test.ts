/**
 * Campaign Studio CRV-01 — a visual brief carries its subject and an exact size, and
 * its optional fields can be cleared.
 *  - `subject` is stored, versioned (it shows in a version diff), exported in the
 *    Markdown and fed to the reel prompt.
 *  - `platformSpec.widthPx` × `heightPx` is a whole number of pixels on BOTH sides,
 *    16–16384. One side alone, a fraction or an out-of-range side is REFUSED (never
 *    dropped), on create and on update, and the stored brief is left as it was.
 *  - An optional field SENT empty is cleared (subject, composition, camera, lighting,
 *    message, palette). A field NOT sent is kept. Before this, the stored value came
 *    back on every save, so the palette could not be edited down to nothing.
 *
 * Sabotage witness (creativeBriefsService.ts): dropping the `CLEARABLE` loop reds the
 * clearing case; making `sizeFrom` return undefined on a bad size reds the three
 * refusal cases; dropping `subject` from `captureVersion` reds the diff assertion.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { OpenwopError } from '../src/types.js';
import { createBrief, updateBrief, getBrief, listVersions, diffVersions, SIZE_PX, __clearCreativeBriefs } from '../src/features/creative-briefs/creativeBriefsService.js';
import { briefToMarkdown } from '../src/features/creative-briefs/routes.js';
import { reelPromptForBrief } from '../src/features/creative-briefs/render/renderService.js';

const T = 'org:crv01'; const ORG = 'org-1'; const ACTOR = 'user:author';
let storage: Awaited<ReturnType<typeof openStorage>>;
beforeAll(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });
afterAll(async () => { await storage.close(); });
beforeEach(async () => { await __clearCreativeBriefs(); });

const BASE = { title: 'Hero shot', assetType: 'image', sceneDescription: 'A bright warehouse at dawn.' };
async function refusal(run: () => Promise<unknown>): Promise<{ code: string; status: number; field: unknown }> {
  try { await run(); } catch (e) {
    if (e instanceof OpenwopError) return { code: e.code, status: e.httpStatus, field: (e.details as { field?: unknown }).field };
    throw e;
  }
  throw new Error('expected a refusal, and the call succeeded');
}

describe('CRV-01 — subject', () => {
  it('is stored, shows in a version diff, is exported and reaches the reel prompt', async () => {
    const b = await createBrief(T, ORG, ACTOR, { ...BASE, subject: '  A picker robot lifting a crate of lemons.  ' });
    expect(b.subject).toBe('A picker robot lifting a crate of lemons.');
    const next = await updateBrief(T, ORG, b.briefId, ACTOR, { subject: 'Two picker robots passing a crate.' });
    expect(next).toMatchObject({ subject: 'Two picker robots passing a crate.', version: 2, sceneDescription: BASE.sceneDescription });

    const [v2, v1] = await listVersions(T, ORG, b.briefId);
    expect(diffVersions(v1!, v2!)).toEqual([{ field: 'subject', from: 'A picker robot lifting a crate of lemons.', to: 'Two picker robots passing a crate.' }]);

    const md = briefToMarkdown(next, { moodBoardNames: new Map(), audience: 'shared' });
    expect(md).toContain('## Scene\nA bright warehouse at dawn.\n\n## Subject\nTwo picker robots passing a crate.');
    expect(reelPromptForBrief(next)).toBe('Hero shot. A bright warehouse at dawn.. Subject: Two picker robots passing a crate.');
  });

  it('a brief with no subject has no subject heading and no subject in the prompt', async () => {
    const b = await createBrief(T, ORG, ACTOR, BASE);
    expect('subject' in b).toBe(false);
    expect(briefToMarkdown(b, { moodBoardNames: new Map(), audience: 'shared' })).not.toContain('Subject');
    expect(reelPromptForBrief(b)).not.toContain('Subject');
  });
});

describe('CRV-01 — exact size', () => {
  it('both sides, whole pixels, at the limits: stored and exported', async () => {
    const b = await createBrief(T, ORG, ACTOR, { ...BASE, platformSpec: { platform: 'meta', format: 'feed', widthPx: 1080, heightPx: 1350 } });
    expect(b.platformSpec).toEqual({ platform: 'meta', format: 'feed', widthPx: 1080, heightPx: 1350 });
    expect(briefToMarkdown(b, { moodBoardNames: new Map(), audience: 'shared' })).toContain('## Platform spec\nmeta · feed · 1080 × 1350 px');
    const edge = await updateBrief(T, ORG, b.briefId, ACTOR, { platformSpec: { widthPx: SIZE_PX.min, heightPx: SIZE_PX.max } });
    expect(edge.platformSpec).toEqual({ widthPx: 16, heightPx: 16384 });
  });

  it.each([
    ['one side only', { widthPx: 1080 }],
    ['the other side only', { heightPx: 1350 }],
    ['a fraction', { widthPx: 1080.5, heightPx: 1350 }],
    ['one pixel under the minimum', { widthPx: SIZE_PX.min - 1, heightPx: 1350 }],
    ['one pixel over the maximum', { widthPx: 1080, heightPx: SIZE_PX.max + 1 }],
    ['a number sent as text', { widthPx: '1080', heightPx: 1350 }],
  ])('refuses %s on create', async (_name, size) => {
    expect(await refusal(() => createBrief(T, ORG, ACTOR, { ...BASE, platformSpec: { platform: 'meta', ...size } }))).toEqual({ code: 'validation_error', status: 400, field: 'platformSpec' });
  });

  it('refuses a half size on update and leaves the stored brief as it was', async () => {
    const b = await createBrief(T, ORG, ACTOR, { ...BASE, platformSpec: { platform: 'meta', widthPx: 1080, heightPx: 1350 } });
    expect(await refusal(() => updateBrief(T, ORG, b.briefId, ACTOR, { title: 'Renamed', platformSpec: { platform: 'meta', widthPx: 1200 } }))).toEqual({ code: 'validation_error', status: 400, field: 'platformSpec' });
    expect(await getBrief(T, ORG, b.briefId)).toEqual(b);
  });

  it('a spec without a size is still accepted, and saving one drops the old size', async () => {
    const b = await createBrief(T, ORG, ACTOR, { ...BASE, platformSpec: { platform: 'meta', widthPx: 1080, heightPx: 1350 } });
    const next = await updateBrief(T, ORG, b.briefId, ACTOR, { platformSpec: { platform: 'meta' } });
    expect(next.platformSpec).toEqual({ platform: 'meta' });
  });
});

describe('CRV-01 — an optional field sent empty is cleared; one not sent is kept', () => {
  const FULL = { ...BASE, subject: 'A robot', composition: 'Rule of thirds', cameraAngle: 'Low', lighting: 'Dawn', messagingIntent: 'Faster picking', brandPalette: ['#102030', 'navy'] };

  it('clears each one, and only that one', async () => {
    const b = await createBrief(T, ORG, ACTOR, FULL);
    expect(b.brandPalette).toEqual(['#102030', 'navy']);
    let cur = b;
    for (const [key, empty] of [['subject', ''], ['composition', '   '], ['cameraAngle', ''], ['lighting', ''], ['messagingIntent', ''], ['brandPalette', []]] as const) {
      const before = cur;
      cur = await updateBrief(T, ORG, b.briefId, ACTOR, { [key]: empty });
      expect(key in cur, `${key} is gone`).toBe(false);
      const { [key]: _gone, version: _v, updatedAt: _u, ...restBefore } = before;
      const { version: _v2, updatedAt: _u2, ...restAfter } = cur;
      expect(restAfter, `only ${key} changed`).toEqual(restBefore);
    }
    expect(cur).toMatchObject({ title: 'Hero shot', sceneDescription: BASE.sceneDescription, version: 7 });
  });

  it('a field that was not sent is kept', async () => {
    const b = await createBrief(T, ORG, ACTOR, FULL);
    const next = await updateBrief(T, ORG, b.briefId, ACTOR, { title: 'Renamed' });
    expect(next).toMatchObject({ ...FULL, title: 'Renamed' });
  });

  it('the palette can be replaced and is capped at eight', async () => {
    const b = await createBrief(T, ORG, ACTOR, FULL);
    const next = await updateBrief(T, ORG, b.briefId, ACTOR, { brandPalette: ['#aabbcc', ' #ddeeff ', '', '#1', '#2', '#3', '#4', '#5', '#6', '#7'] });
    expect(next.brandPalette).toEqual(['#aabbcc', '#ddeeff', '#1', '#2', '#3', '#4', '#5', '#6']);
  });
});

// Campaign Studio PRO-05 (part) — one brief, three readers.
// Red when: a contractor copy carries the messaging strategy or a direction's reason;
// an agency copy loses them; either outside copy carries a selection note or the
// "go shoot this" note; the team's copy loses any of it; an outside copy does not
// name its reader, or does not say an unapproved brief is unapproved; an approved
// one still says so; the team's or the public copy gains the reader line.
describe('PRO-05 — a brief is written for its reader', () => {
  const names = new Map([['masset:1', 'Warehouse hero.png']]);
  async function full(): Promise<Awaited<ReturnType<typeof createBrief>>> {
    const b = await createBrief(T, ORG, ACTOR, {
      ...BASE, subject: 'A picker robot.', composition: 'Low and wide.', messagingIntent: 'Speed without stress.',
      directions: [{ label: 'Calm speed', rationale: 'Buyers fear chaos.' }, { label: 'Night shift', rationale: 'Shows it never stops.' }],
      moodBoard: [{ mediaAssetId: 'masset:1', note: 'matched: product' }],
    });
    return { ...b, needsAssetNote: 'Nothing matched: plan a shoot.' };
  }
  const md = (b: Parameters<typeof briefToMarkdown>[0], audience: Parameters<typeof briefToMarkdown>[1]['audience']): string => briefToMarkdown(b, { moodBoardNames: names, audience });

  it('the contractor copy is what is needed to make the asset, and nothing of the strategy', async () => {
    const out = md(await full(), 'contractor');
    for (const kept of ['## Scene\nA bright warehouse at dawn.', '## Subject\nA picker robot.', '## Composition\nLow and wide.', '- **Calm speed**\n- **Night shift**', '## Mood board\n- Warehouse hero.png']) expect(out).toContain(kept);
    for (const gone of ['Messaging intent', 'Speed without stress.', 'Buyers fear chaos.', 'Shows it never stops.', 'matched: product', 'plan a shoot', 'masset:']) expect(out, gone).not.toContain(gone);
  });

  it('the agency copy is the whole brief without the team’s working notes; the team’s copy has everything', async () => {
    const b = await full();
    const agency = md(b, 'agency');
    for (const kept of ['## Messaging intent\nSpeed without stress.', '- **Calm speed** — Buyers fear chaos.', '- Warehouse hero.png']) expect(agency).toContain(kept);
    for (const gone of ['matched: product', 'plan a shoot']) expect(agency, gone).not.toContain(gone);
    const team = md(b, 'internal');
    for (const kept of ['## Messaging intent\nSpeed without stress.', '- **Calm speed** — Buyers fear chaos.', '- Warehouse hero.png — matched: product', '> Nothing matched: plan a shoot.']) expect(team).toContain(kept);
  });

  it('an outside copy names its reader and says when nobody approved it; the team’s and the public copy do not', async () => {
    const b = await full();
    expect(md(b, 'contractor')).toContain('\n\n**Prepared for:** Contractor · **Not approved yet.** Do not start work from this copy.\n');
    expect(md(b, 'agency')).toContain('\n\n**Prepared for:** Agency · **Not approved yet.** Do not start work from this copy.\n');
    const approved = { ...b, status: 'approved' as const };
    expect(md(approved, 'contractor')).toContain('\n\n**Prepared for:** Contractor\n');
    expect(md(approved, 'agency')).toContain('\n\n**Prepared for:** Agency\n');
    for (const a of ['contractor', 'agency'] as const) expect(md(approved, a)).not.toContain('Not approved');
    for (const a of ['internal', 'shared'] as const) expect(md(b, a)).not.toContain('Prepared for');
    // The public copy is unchanged by all this: strategy in, notes out.
    expect(md(b, 'shared')).toContain('- **Calm speed** — Buyers fear chaos.');
    expect(md(b, 'shared')).not.toContain('matched: product');
  });
});


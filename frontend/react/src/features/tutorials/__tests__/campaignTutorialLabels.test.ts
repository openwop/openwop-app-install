/**
 * Campaign Studio PLT-18 — the "Review, Launch and Measure" tutorial quotes the
 * campaign page's own labels. A tutorial that names a button the page no longer has
 * sends the reader looking for something that is not there, so every “quoted” label
 * in it must be a string the campaign page (or Campaign Studio) actually renders.
 *
 * Red when a label is renamed in `campaign-orchestration/i18n/en.ts` and not here,
 * or the tutorial quotes something the page never says.
 * Sabotage: quoting “Publish everything” in a step reds the first case; removing
 * the tutorial from the registry reds the second.
 */
import { describe, it, expect } from 'vitest';
import { campaignStudioReviewToResults as tutorial } from '../content/campaign-studio-review-to-results.js';
import { TUTORIALS, getTutorial } from '../registry.js';
import { messages as campaignMessages } from '../../campaign-orchestration/i18n/en.js';
import { messages as campaignsHome } from '../../campaigns/i18n/en.js';
import { messages as brief } from '../../campaign-brief/i18n/en.js';
import { messages as autopilot } from '../../campaign-autopilot/i18n/en.js';
import { messages as planEditor } from '../../campaign-studio/i18n/en.js';
import { messages as ops } from '../../campaign-ops/i18n/en.js';
import { messages as connectors } from '../../campaign-connectors/i18n/en.js';
import { messages as intel } from '../../campaign-intel/i18n/en.js';
import { messages as playbooks } from '../../campaign-playbooks/i18n/en.js';
import { messages as brand } from '../../brand/i18n/en.js';
import { messages as documents } from '../../documents/i18n/en.js';
import { messages as canvas } from '../../../canvas/i18n/en.js';
import { messages as chat } from '../../../chat/i18n/en.js';
import { messages as common } from '../../../i18n/locales/en/common.js';
import { messages as uiStrings } from '../../../i18n/locales/en/ui.js';

/** Quoted in the tutorial but not a campaign-page label: another tutorial's title. */
const NOT_PAGE_LABELS = new Set(['Campaign Studio: Your First Brief']);

function texts(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) texts(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) texts(x, out);
  return out;
}

/**
 * The per-page Campaign Studio tutorials: one per page (home, brand, briefs, each
 * campaign step, plan editor, operations, performance, intelligence, playbooks).
 * Each quotes the labels of the page it teaches, so each is held to the tables that
 * page renders from. Red when a page renames a button and its tutorial does not.
 * Sabotage: quoting “Publish everything” in any of them.
 */
const PAGE_TUTORIALS: Array<{ id: string; tables: Array<Record<string, unknown>>; min: number }> = [
  { id: 'campaign-studio-home', tables: [campaignsHome, campaignMessages, common], min: 30 },
  { id: 'campaign-studio-brand', tables: [brand, campaignsHome, common], min: 40 },
  { id: 'campaign-studio-briefs', tables: [brief, campaignMessages, campaignsHome, common], min: 80 },
  { id: 'campaign-studio-personas-and-research', tables: [brief, campaignsHome, common], min: 40 },
  { id: 'campaign-studio-campaign-plan', tables: [campaignMessages, autopilot, intel, common], min: 30 },
  { id: 'campaign-studio-campaign-create', tables: [campaignMessages, common], min: 30 },
  { id: 'campaign-studio-campaign-review', tables: [campaignMessages, chat, common], min: 15 },
  { id: 'campaign-studio-campaign-launch', tables: [campaignMessages, autopilot, common], min: 20 },
  { id: 'campaign-studio-campaign-measure', tables: [campaignMessages, intel, common], min: 15 },
  { id: 'campaign-studio-plan-editor', tables: [planEditor, canvas, documents, chat, campaignMessages], min: 35 },
  { id: 'campaign-studio-operations', tables: [ops, campaignsHome, uiStrings], min: 45 },
  { id: 'campaign-studio-client-approvals-and-reports', tables: [ops, campaignsHome, chat], min: 50 },
  { id: 'campaign-studio-performance', tables: [connectors, campaignsHome, common], min: 30 },
  { id: 'campaign-studio-intelligence', tables: [intel, campaignsHome], min: 60 },
  { id: 'campaign-studio-tagged-links', tables: [intel, campaignsHome, brief, common], min: 20 },
  { id: 'campaign-studio-playbooks', tables: [playbooks, campaignsHome, chat], min: 30 },
];

/**
 * Feature names a tutorial may quote: the labels an admin sees on the feature
 * switches. They are backend strings, so this list is checked on that side too
 * (`backend/typescript/test/tutorial-seed-drift.test.ts` reads this line and
 * requires each to be a switch label in the backend source).
 */
const FEATURE_NAMES = ['Campaign Studio — orchestration', 'Personas & Campaign Brief', 'E-Commerce', 'Campaign autonomy policy', 'Campaign operations', 'Campaign plans (canvas)', 'Campaign Connectors & Performance', 'Campaign Intelligence', 'Campaign Channels', 'Campaign playbooks', 'Client approval portal', 'External collaborators', 'Client reports', 'Multi-touch attribution', 'Campaign autopilot'];

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

describe('the per-page Campaign Studio tutorials quote real labels', () => {
  const titles = new Set(TUTORIALS.map((t) => t.title));

  it.each(PAGE_TUTORIALS)('$id quotes only labels its page renders', ({ id, tables, min }) => {
    const tut = getTutorial(id);
    expect(tut, 'registered').not.toBeNull();
    const page = new Set(tables.flatMap((table) => strings(table)));
    // Prerequisites are held to the same rule as the steps: they name feature
    // switches and pages a reader will go looking for.
    const quoted = [...new Set(texts([tut!.phases, tut!.prerequisites ?? []]).flatMap((s) => [...s.matchAll(/“([^”]+)”/g)].map((m) => m[1]!)))];
    expect(quoted.length, 'the tutorial quotes labels at all').toBeGreaterThanOrEqual(min);
    // A quoted tutorial title is a cross-reference and a feature name is a switch
    // label; neither is a page label.
    const known = (q: string): boolean => titles.has(q) || FEATURE_NAMES.includes(q) || page.has(q);
    expect(quoted.filter((q) => !known(q)), 'quoted, not rendered by the page').toEqual([]);
  });

  it('every one is on a page of its own, has no "Show me", and keeps phases short', () => {
    for (const { id } of PAGE_TUTORIALS) {
      const tut = getTutorial(id)!;
      expect(tut.surfaces?.length, `${id} names the page it teaches`).toBeGreaterThan(0);
      for (const p of tut.phases) {
        expect(p.chainId, `${id} phase ${p.number}`).toBeUndefined();
        expect(p.steps.length, `${id} phase ${p.number} (ADR 0488 D5: at most 5 steps)`).toBeLessThanOrEqual(5);
        for (const st of p.steps) { expect(st.run).toBeUndefined(); expect(st.walkthroughId).toBeUndefined(); }
      }
    }
  });

  it('covers every tutorial titled "Campaign Studio:" except the two overviews', () => {
    const covered = new Set(PAGE_TUTORIALS.map((t) => t.id));
    const overviews = new Set(['campaign-studio-first-brief', 'campaign-studio-review-to-results']);
    const missing = TUTORIALS.filter((t) => t.title.startsWith('Campaign Studio:') && !overviews.has(t.id) && !covered.has(t.id));
    expect(missing.map((t) => t.id), 'a Campaign Studio tutorial with no label check').toEqual([]);
  });
});

describe('PLT-18 — the campaign tutorial quotes real labels', () => {
  it('every quoted label is a string the campaign page renders', () => {
    // The campaign page renders the launch button from the autopilot table.
    const page = new Set([...Object.values(campaignMessages as Record<string, string>), ...Object.values(autopilot as Record<string, string>)]);
    const quoted = [...new Set(texts(tutorial.phases).flatMap((s) => [...s.matchAll(/“([^”]+)”/g)].map((m) => m[1]!)))];
    expect(quoted.length, 'the tutorial quotes labels at all').toBeGreaterThanOrEqual(20);
    const unknown = quoted.filter((q) => !NOT_PAGE_LABELS.has(q) && !page.has(q));
    expect(unknown, 'quoted in the tutorial, not rendered by the campaign page').toEqual([]);
  });

  it('is registered, sits after the first-brief tutorial, and has no "Show me"', () => {
    expect(getTutorial('campaign-studio-review-to-results')).toBe(tutorial);
    const ids = TUTORIALS.map((t) => t.id);
    expect(ids.indexOf('campaign-studio-review-to-results')).toBe(ids.indexOf('campaign-studio-first-brief') + 1);
    for (const p of tutorial.phases) {
      expect(p.chainId, `phase ${p.number}`).toBeUndefined();
      expect(p.steps.length, `phase ${p.number} (ADR 0488 D5: at most 5 steps)`).toBeLessThanOrEqual(5);
      for (const s of p.steps) { expect(s.run).toBeUndefined(); expect(s.walkthroughId).toBeUndefined(); }
    }
  });
});

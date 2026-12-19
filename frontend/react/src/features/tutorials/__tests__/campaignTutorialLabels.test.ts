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

/** Quoted in the tutorial but not a campaign-page label: another tutorial's title. */
const NOT_PAGE_LABELS = new Set(['Campaign Studio: Your First Brief']);

function texts(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) texts(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) texts(x, out);
  return out;
}

describe('PLT-18 — the campaign tutorial quotes real labels', () => {
  it('every quoted label is a string the campaign page renders', () => {
    const page = new Set(Object.values(campaignMessages as Record<string, string>));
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

/**
 * unique-kill: backend/typescript/src/features/cms/pageTemplates.ts — a page template shipping an invented quote or an unbracketed claim, or the industry filter ignored
 *
 * Campaign Studio PAG-06 — the page template library.
 *
 * Sabotages (each run, each red): a template with an empty FAQ reds 1; a quotes
 * section in a template reds 2; an unbracketed invented claim reds 2; the filter
 * ignoring `industry` reds 3.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { createPage, publishBlockers } from '../src/features/cms/cmsService.js';
import { listPageTemplates, PAGE_TEMPLATES, PAGE_TEMPLATE_GOALS, PAGE_TEMPLATE_INDUSTRIES } from '../src/features/cms/pageTemplates.js';
import { PAGE_TEMPLATE_WORDS } from '../src/features/cms/pageTemplateWords.js';
import { SECTION_LOOKS, type SectionLook } from '../src/features/cms/sectionLooks.js';
import { SITE_ART, siteArtOf, siteArtSrc } from '../src/features/cms/siteArt.js';

const T = 'tenant-pt'; const ORG = 'org:pt'; const USER = 'user:pt';

/** Every string in a section's data, at any depth. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

describe('PAG-06 — page templates', () => {
  beforeEach(() => initHostExtPersistence(openSqliteStorage(':memory:')));

  it('1. every template creates a draft page, and nothing it holds is dropped or changed', async () => {
    expect(PAGE_TEMPLATES.length).toBeGreaterThanOrEqual(8);
    expect(new Set(PAGE_TEMPLATES.map((t) => t.templateId)).size).toBe(PAGE_TEMPLATES.length);
    for (const t of PAGE_TEMPLATES) {
      const page = await createPage({ tenantId: T, orgId: ORG, title: t.name, sections: t.sections, createdBy: USER });
      expect(page.status, t.templateId).toBe('draft');
      expect(page.sections.map((s) => s.type), t.templateId).toEqual(t.sections.map((s) => s.type));
      // The validator kept every string the template wrote (none cut, none scrubbed).
      // It may add defaults of its own (a layout name), so this is a subset check.
      const kept = strings(page.sections.map((s) => s.data));
      for (const s of strings(t.sections.map((x) => x.data))) expect(kept, `${t.templateId}: "${s}"`).toContain(s);
    }
  });

  it('2. a template never invents proof: no quotes section, and every claim-bearing line is a bracketed placeholder', () => {
    const ALLOWED_PLAIN = new Set(['Questions', 'Book a demo', 'Book a call', 'Get a quote', 'Buy now', 'Start free trial', '']);
    for (const t of PAGE_TEMPLATES) {
      expect(t.sections.some((s) => s.type === 'quotes'), t.templateId).toBe(false);
      const looks = t.sections.map(({ type, data }) => (({ visual: _v, tone: _t, layout: _l, ...words }) => ({ type, words, visual: _v }))(data));
      for (const h of looks) if (h.type === 'hero') expect(h.visual, t.templateId).toBe('none'); // never the host's own artwork
      for (const s of strings(looks.map((x) => x.words))) {
        if (ALLOWED_PLAIN.has(s)) continue;
        expect(/\[[^\]]+\]/.test(s), `${t.templateId}: "${s}"`).toBe(true);
        // Every placeholder is a to-do, so a page with one left in it cannot go live.
        for (const piece of s.match(/\[[^\]]*/g) ?? []) expect(piece, `${t.templateId}: "${s}"`).toMatch(/^\[TODO: /);
        expect(publishBlockers({ sections: [{ sectionId: 's', type: 'richText', data: { text: s } }] })).toHaveLength(1);
        expect(/\d+\s?%|\$\s?\d/.test(s), `${t.templateId}: "${s}"`).toBe(false); // no made-up figures
      }
    }
  });

  it('3. the filter narrows by goal and by industry, and every value is a known one', () => {
    for (const t of PAGE_TEMPLATES) {
      expect(PAGE_TEMPLATE_GOALS).toContain(t.goal);
      expect(PAGE_TEMPLATE_INDUSTRIES).toContain(t.industry);
    }
    expect(listPageTemplates().length).toBe(PAGE_TEMPLATES.length);
    expect(listPageTemplates({ goal: 'lead' }).map((t) => t.templateId).sort()).toEqual(['consultation', 'demo-request', 'lead-magnet', 'local-quote']);
    expect(listPageTemplates({ industry: 'saas' }).map((t) => t.templateId).sort()).toEqual(['demo-request', 'free-trial']);
    expect(listPageTemplates({ goal: 'lead', industry: 'saas' }).map((t) => t.templateId)).toEqual(['demo-request']);
    expect(listPageTemplates({ goal: 'waitlist', industry: 'saas' })).toEqual([]);
    for (const g of PAGE_TEMPLATE_GOALS) expect(listPageTemplates({ goal: g }).length, g).toBeGreaterThan(0);
    for (const i of PAGE_TEMPLATE_INDUSTRIES) expect(listPageTemplates({ industry: i }).length, i).toBeGreaterThan(0);
  });
});

// ADR 1377 item 3 — what the page templates and the section looks are made of.
describe('the words, drawings and looks of the page templates', () => {
  // Sabotage: empty one translation; drop the number from one row; name a drawing that is not there.
  it('every text has three translations of its own, with a number where the English has one', () => {
    const rows = Object.entries(PAGE_TEMPLATE_WORDS);
    expect(rows.length).toBeGreaterThan(500);
    const count = (x: string): number => x.split('#').length;
    expect(rows.filter(([en, words]) => words.length !== 3 || words.some((w) => w.trim() === '' || /TODO/.test(w) || count(w) !== count(en))).map(([en]) => en)).toEqual([]);
  });

  it('every look names drawings that exist, and every drawing is a picture of its own', () => {
    const looks = Object.values(SECTION_LOOKS).flatMap((g) => Object.values(g) as SectionLook[]);
    expect(looks.length).toBeGreaterThanOrEqual(39);
    const tokens = strings(looks).filter((x) => x.startsWith('art:'));
    expect(tokens.length).toBeGreaterThan(20);
    expect(tokens.filter((x) => siteArtOf(x) === null)).toEqual([]);
    expect(new Set(SITE_ART.map(siteArtSrc)).size).toBe(SITE_ART.length);
    for (const name of SITE_ART) expect(siteArtSrc(name), name).toMatch(/^data:image\/svg\+xml,.*#art:[a-z-]+$/);
  });
});

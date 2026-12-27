/**
 * UX_UPGRADE-docs R2-D12 — the section→markdown projection's drift gate.
 *
 * Same discipline as `adr0384-section-html.test.ts`: every entry in the closed
 * SECTION_TYPES vocabulary MUST render (a new CMS type without a markdown
 * branch is a red build), unknown type ⇒ null (the route then 404s — never a
 * partial document), and the shapes that carry structure (comparison table,
 * faq headings, quote attribution) are pinned.
 *
 * What breaks it: a CMS type with no markdown branch (or one that renders
 * nothing), a partial document for an unknown type, or a structural shape that
 * stops being markdown. Sabotage witnesses (grade-tests 8f w2): md-default,
 * md-page-null, md-coverage, md-table, md-quote-byline, md-freshness.
 * Not claimed here: the ADR 0836 D7 CTA href re-check (grade-code lead
 * MD-CTA-HREF-1).
 */
import { describe, expect, it } from 'vitest';
import { SECTION_TYPES, type Section } from '../src/features/cms/cmsService.js';
import { pageMarkdown, sectionMarkdown } from '../src/features/publishing/sectionMarkdown.js';

const BASE = 'https://app.example.test';

/** A minimal renderable section per type (mirrors the sectionHtml fixtures). */
function fixture(type: Section['type']): Section {
  const base = { sectionId: `sec-${type}`, type } as const;
  switch (type) {
    case 'statusTable': return { ...base, data: { heading: 'Orders', columns: ['Tag', 'Item'], rows: [{ cells: ['UP-07', 'Sofa'], status: 'CFA overdue', tone: 'bad' }] } };
    case 'dateCalc': return { ...base, data: { heading: 'Work back', note: 'Lead times are estimates.', needDate: '2027-03-12', leadWeeks: 10, floatDays: 10, approveDays: 5 } };
    case 'conversation': return { ...base, data: { heading: 'Ask', exchanges: [{ q: 'Why late?', a: 'The CFA is overdue.' }] } };
    case 'featureIndex': return { ...base, data: { heading: 'Index', groups: [{ name: 'Leads', items: [{ label: 'Inquiry capture' }] }] } };
    case 'decisionTree': return { ...base, data: { heading: 'Decide', trees: [{ title: 'Go', nodes: [{ id: 'a', text: 'In scope?', options: [{ label: 'No', outcome: 'Refer out.' }] }] }] } };
    case 'scheduleSim': return { ...base, data: { heading: 'Timeline', milestones: [{ id: 'm', label: 'Plumbing rough', startWeek: 0, weeks: 2, floatDays: 3, rework: 'Open tile' }], decisions: [{ title: 'Valve', milestone: 'm', kind: 'selection', options: [{ label: 'On time', delayDays: 0 }] }] } };
    case 'films': return { ...base, data: { heading: 'Examples', films: [{ src: 'https://cdn.example.com/a.mp4', poster: 'https://cdn.example.com/a.jpg', title: 'Onboard', description: 'A first run.', length: '0:45' }] } };
    case 'marginCalc': return { ...base, data: { heading: 'Price it', cost: 4000, markup: 25, target: 30, currency: 'USD' } };
    case 'allowanceGap': return { ...base, data: { heading: 'Allowances', currency: 'USD', lines: [{ name: 'Tile', allowance: 8000, specified: 9500 }, { name: 'Lighting', allowance: 6000, specified: 5200 }, { name: 'Plumbing fixtures', allowance: 4000 }] } };
    case 'partyViews': return { ...base, data: { heading: 'Who sees what', parties: [{ label: 'Builder', needs: ['Dates that hold'], viewTitle: 'Builder view', rows: [{ title: 'Tile order', status: 'Late', tone: 'bad' }] }, { label: 'Client', needs: ['Fewer surprises'] }] } };
    case 'stageChart': return { ...base, data: { heading: 'When decisions lock', unit: 'decisions', groups: [{ key: 'early', label: 'Before walls' }], stages: [{ label: 'Rough-in', count: 120, group: 'early' }, { label: 'Finishes', count: 30 }] } };
    case 'embed': return { ...base, data: { heading: 'Try it', title: 'Calculator', src: 'https://calc.example.com/' } };
    case 'downtimeCalc': return { ...base, data: { heading: 'Downtime', introQuestion: 'What does an hour cost?', industries: [{ label: 'Grocery', ecom: 100, retail: 1000, wholesale: 3000 }], laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5, supportLevels: [{ label: 'Standard', min: 5, max: 8 }], aboutText: 'Estimates only.' } };
    case 'hero': return { ...base, data: { heading: 'Hero', subheading: 'Sub', ctaLabel: 'Go', ctaUrl: '/p/next' } };
    case 'richText': return { ...base, data: { heading: 'Rich', text: 'Para one.' } };
    case 'image': return { ...base, data: { token: 'tok-abc', alt: 'An alt', caption: 'A caption' } };
    case 'cta': return { ...base, data: { heading: 'Act', label: 'Start', url: 'https://example.com/s' } };
    case 'columns': return { ...base, data: { heading: 'Cols', layout: 'steps', columns: [{ title: 'A', text: 'a' }, { title: 'B', text: 'b' }] } };
    case 'productGrid': return { ...base, data: { heading: 'Shop', storeOrgId: 'org-1', productIds: ['p1'] } };
    case 'form': return { ...base, data: { heading: 'Contact', formId: 'form-1' } };
    case 'pricing': return { ...base, data: { heading: 'Plans', blurb: 'Essentials', ctaLabel: 'See', ctaUrl: '/pricing' } };
    case 'entityList': return { ...base, data: { heading: 'Team', tenantId: 't', typeName: 'x', titleField: 'name', limit: 6 } };
    case 'entityDetail': return { ...base, data: { heading: 'Spotlight', tenantId: 't', typeName: 'x', entityId: 'e1', titleField: 'name' } };
    case 'comparison': return { ...base, data: { heading: 'Compare', columns: ['Us', 'Them'], rows: [{ label: 'Replay', cells: ['Y', 'N'] }] } };
    case 'component': return { ...base, data: { heading: 'Team', ref: 'c', version: 1, items: [{ texts: [{ key: 'n', text: 'Ana' }] }], design: { tree: { id: 'a', part: 'stack', children: [{ id: 'b', part: 'heading', field: 'n' }] }, fields: [{ key: 'n', label: 'Name', kind: 'text' }], variants: [] } } };
    case 'faq': return { ...base, data: { heading: 'FAQ', items: [{ q: 'Why?', a: 'Because.' }] } };
    case 'quotes': return { ...base, data: { items: [{ quote: 'Great.', name: 'Ana', role: 'CTO' }, { quote: 'Anon.' }] } };
    case 'fields': return { ...base, data: { heading: 'Plain', seats: 3 } };
    case 'video': return { ...base, data: { heading: 'Watch', title: 'The film', description: 'What it shows.', length: '1:57', src: 'https://media.example.test/f.mp4', poster: 'https://media.example.test/f.jpg' } };
  }
}

describe('sectionMarkdown — coverage (drift gate)', () => {
  it('renders EVERY SECTION_TYPES entry (add a markdown branch with the CMS type)', () => {
    for (const type of SECTION_TYPES) {
      const md = sectionMarkdown(fixture(type), BASE);
      expect(md, `sectionMarkdown must handle section type "${type}"`).not.toBeNull();
      // Handled is not enough: a branch that returns '' serves an empty section.
      // Every fixture above authors a heading or content, so each must render text.
      expect(md?.trim().length ?? 0, `section type "${type}" rendered an empty section`).toBeGreaterThan(0);
    }
  });

  it('returns null for an unknown/future type → the route 404s', () => {
    // The file's ONE cast, and deliberate: a stored row from a FUTURE build whose
    // type is outside today's `Section` union is exactly what this runtime guard
    // exists for, and no typed literal can express it.
    const bogus = { sectionId: 's', type: 'holo-deck', data: {} } as unknown as Section;
    expect(sectionMarkdown(bogus, BASE)).toBeNull();
    expect(pageMarkdown({ title: 'T', updatedAt: '2026-08-01T00:00:00.000Z', sections: [bogus] }, BASE)).toBeNull();
  });
});

describe('sectionMarkdown — structural shapes', () => {
  it('comparison renders a real markdown table', () => {
    const md = sectionMarkdown(fixture('comparison'), BASE)!;
    expect(md).toContain('| | Us | Them |');
    expect(md).toContain('| Replay | Y | N |');
  });

  it('faq renders one heading per question; quotes attribute ONLY when authored', () => {
    expect(sectionMarkdown(fixture('faq'), BASE)).toContain('### Why?\n\nBecause.');
    const q = sectionMarkdown(fixture('quotes'), BASE)!;
    expect(q).toContain('> Great.\n>\n> — Ana, CTO');
    expect(q).toContain('> Anon.');
    expect(q).not.toContain('> Anon.\n>\n> —');
  });

  it('pageMarkdown stitches title + freshness + sections into one document', () => {
    const md = pageMarkdown({
      title: 'The Guide', updatedAt: '2026-08-01T12:00:00.000Z',
      sections: [fixture('richText')],
    }, BASE)!;
    expect(md.startsWith('# The Guide\n')).toBe(true);
    expect(md).toContain('*Updated 2026-08-01*');
    expect(md).toContain('## Rich');
    expect(md).toContain('Para one.');
  });
});

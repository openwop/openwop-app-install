/**
 * ADR 0951 P1 — every public section type puts its stored id on exactly one element,
 * its root, so the heat map can measure it. `SectionAnchor` stamps plain roots; a
 * section drawn by its own component must spread `useSectionAnchor()`, and this is
 * what fails when a new one forgets. An unsafe id gets no attribute.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection } from '../SectionRenderer.js';
import type { Section, SectionType } from '../cmsClient.js';

let demoMode = false;
vi.mock('../../../client/useDemoMode.js', () => ({ useDemoMode: () => demoMode }));

const DATA: Record<SectionType, Array<Record<string, unknown>>> = {
  hero: [
    { heading: 'Hero', visual: 'none' }, { heading: 'Hero', visual: 'run' }, { heading: 'Hero', visual: 'film' }, { heading: 'Hero', visual: 'workflow' },
  ],
  richText: [{ text: 'Words' }, { text: 'Words', lede: 'An editorial lede' }],
  image: [{ token: 'tok', alt: 'Alt' }],
  cta: [{ heading: 'Act', label: 'Go', url: '/p/next' }],
  columns: [
    { columns: [{ title: 'A', text: 'a' }] },
    { layout: 'steps', columns: [{ title: 'A', text: 'a' }] },
    { layout: 'tiles', filter: true, columns: [{ title: 'A', text: 'a', badge: 'One' }, { title: 'B', text: 'b', badge: 'Two' }] },
  ],
  productGrid: [{ storeOrgId: 'org-1', productIds: ['p1'] }],
  form: [{}, { heading: 'Contact', formId: 'form-1' }],
  pricing: [{ tiers: ['free'] }, { plans: [{ name: 'Team' }] }],
  entityList: [{ tenantId: 't', typeName: 'team-member', titleField: 'name' }],
  entityDetail: [{ tenantId: 't', typeName: 'team-member', entityId: 'e', titleField: 'name' }],
  comparison: [{}, { columns: ['A', 'B'], rows: [{ label: 'R', cells: ['Y', 'N'] }] }],
  faq: [{}, { items: [{ q: 'Q?', a: 'A.' }] }],
  quotes: [{}, { items: [{ quote: 'Good.', name: 'Ana' }] }],
  fields: [{}, { seats: 3 }],
  video: [
    { src: 'https://media.example.test/f.mp4', poster: 'https://media.example.test/f.jpg', title: 'Film' },
    { src: 'https://media.example.test/f.mp4', poster: 'https://media.example.test/f.jpg', title: 'Film', heading: 'Beside', layout: 'split' },
  ],
  films: [{ films: [{ src: 'https://cdn.example.com/a.mp4', poster: 'https://cdn.example.com/a.jpg', title: 'Onboard', length: '0:45' }] }],
  component: [
    { heading: 'Our cards' },
    { ref: 'card', version: 1, design: { tree: { id: 'root', part: 'box', children: [{ id: 'title', part: 'heading', field: 'title' }] }, fields: [{ key: 'title', label: 'Title', kind: 'text' }], variants: [] }, items: [{ texts: [{ key: 'title', text: 'One' }] }, { texts: [{ key: 'title', text: 'Two' }] }] },
  ],
  statusTable: [{ columns: ['Tag'], rows: [{ cells: ['UP-07'], status: 'Late', tone: 'bad' }] }],
  dateCalc: [{ needDate: '2027-03-12', leadWeeks: 10, floatDays: 10, approveDays: 5 }],
  conversation: [{ exchanges: [{ q: 'Why?', a: 'Because.' }] }],
  featureIndex: [{ groups: [{ name: 'Leads', items: [{ label: 'Capture' }] }] }],
  decisionTree: [{ trees: [{ title: 'Go', nodes: [{ id: 'a', text: 'In scope?', options: [{ label: 'No', outcome: 'Refer out.' }] }] }] }],
  scheduleSim: [{ milestones: [{ id: 'm', label: 'Rough', startWeek: 0, weeks: 2, floatDays: 3, rework: 'Open' }], decisions: [{ title: 'Valve', milestone: 'm', kind: 'selection', options: [{ label: 'On time', delayDays: 0 }] }] }],
  marginCalc: [{ cost: 4000, markup: 25, target: 30, currency: 'USD' }],
  allowanceGap: [{ currency: 'USD', lines: [{ name: 'Tile', allowance: 8000, specified: 9500 }] }],
  partyViews: [{ parties: [{ label: 'Builder', needs: ['Dates'], viewTitle: 'View', rows: [{ title: 'Tile', status: 'Late', tone: 'bad' }] }] }],
  stageChart: [{ unit: 'decisions', groups: [{ key: 'early', label: 'Before' }], stages: [{ label: 'Rough', count: 12, group: 'early' }] }],
  downtimeCalc: [{ introQuestion: 'Cost?', industries: [{ label: 'Grocery', ecom: 100, retail: 1000, wholesale: 3000 }], laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5, supportLevels: [{ label: 'Standard', min: 5, max: 8 }] }],
  embed: [{ title: 'Calculator', src: 'https://calc.example.com/' }],
};
const CASES = Object.entries(DATA).flatMap(([type, list]) => list.map((data, i) => [`${type} #${i + 1}`, type as SectionType, data] as const));

beforeEach(() => { demoMode = false; vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const show = (section: Section): HTMLElement => render(<MemoryRouter><RenderSection section={section} mode="public" /></MemoryRouter>).container;

describe('every public section carries its stored id on its root', () => {
  it.each(CASES)('%s', (_name, type, data) => {
    const container = show({ sectionId: 'sec:proto.one_1', type, data });
    const stamped = [...container.querySelectorAll('[data-owx-section]')];
    expect(stamped.map((el) => el.getAttribute('data-owx-section'))).toEqual(['sec:proto.one_1']);
    expect(stamped[0]!.parentElement).toBe(container); // the root, so the whole section is measured
  });

  it('the film hero, which only a demo host shows', () => {
    demoMode = true;
    expect(show({ sectionId: 'sec:film', type: 'hero', data: { heading: 'Hero', visual: 'film' } }).firstElementChild?.getAttribute('data-owx-section')).toBe('sec:film');
  });

  it('an id that is not safe in markup or as a key is left off', () => {
    for (const sectionId of ['sec:has space', 'sec:"><img>', `sec:${'x'.repeat(200)}`, '']) {
      expect(show({ sectionId, type: 'cta', data: { heading: 'Act', label: 'Go', url: '/p/next' } }).querySelector('[data-owx-section]')).toBeNull();
      cleanup();
    }
  });
});

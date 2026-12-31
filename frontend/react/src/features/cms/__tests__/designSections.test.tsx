/**
 * ADR 1080 — the design-led site sections in the browser. Pins the date and
 * schedule arithmetic, "no date when unknown", worded status chips, a question
 * swapping its answer, a tree reaching its outcome, and a late answer moving
 * the finish date. Sabotage: let float absorb nothing, show a date with a
 * missing value, or drop the status word for color alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection } from '../SectionRenderer.js';
import { computeDates, parseCount } from '../DesignSections.js';
import type { Section } from '../cmsClient.js';
import { useState } from 'react';
import type { TFunction } from 'i18next';
import { SectionFields } from '../SectionsEditor.js';
import { DesignLock, keepingDesign } from '../designPolicy.js';
import { CMS_SECTION_FIELDS, type DescribedSection, type SectionField, type SectionShape } from '../cmsSectionFields.js';
import { fieldName } from '../../cms-fields/fieldNames.js';
import { messages as en } from '../../cms-fields/i18n/en.js';
import { messages as es } from '../../cms-fields/i18n/es.js';
import { messages as fr } from '../../cms-fields/i18n/fr.js';
import { messages as ptBR } from '../../cms-fields/i18n/pt-BR.js';

import { Components, type ComponentsState } from '../componentClient.js';
import { cleanDesign, sampleItem, type ComponentDesign } from '../componentDesign.js';
import { addPart, movePart, nodesOf, removePart, setField, setLook, starterDesign, STARTERS } from '../componentEdit.js';
import { ComponentDetail, DesignEditor } from '../ComponentsPage.js';
import InlineRichEditor from '../InlineRichEditor.js';
import { SectionPicker } from '../SectionPicker.js';
import { resolveSharedRefs } from '../resolveSharedRefs.js';

const toastApi = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toastApi }));
// The shared stand-in is a person with no rights (`test/shared-read-seams.ts`); these screens are a writer's.
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getEffectiveAccess: async () => ({ roles: [], basis: 'member', scopes: ['workspace:read', 'workspace:write'] }) }));

const NAMES: Record<string, Record<string, string>> = { en, es, fr, 'pt-BR': ptBR };

afterEach(cleanup);
const show = (section: Section) => render(<MemoryRouter><RenderSection section={section} mode="public" /></MemoryRouter>);

describe('arithmetic', () => {
  it('works back from the need date, and gives no date for an unknown value', () => {
    const r = computeDates('2027-03-12', 10, 10, 5);
    expect(r?.orderBy.toISOString().slice(0, 10)).toBe('2026-12-22');
    expect(r?.decideBy.toISOString().slice(0, 10)).toBe('2026-12-17');
    expect(computeDates('2027-03-12', parseCount(''), 10, 5)).toBeNull();
  });

});

describe('public sections', () => {
  it('status table keeps the word with the color', () => {
    show({ sectionId: 't', type: 'statusTable', data: { columns: ['Tag', 'Item'], rows: [{ cells: ['UP-07', 'Sofa'], status: 'CFA overdue', tone: 'bad' }] } });
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByText('CFA overdue').className).toContain('fp-status--bad');
  });
  it('status table puts a split head and its points beside the table, and is unchanged without them (#5765)', () => {
    const data = { columns: ['Tag'], rows: [{ cells: ['UP-07'] }] };
    const { container } = show({ sectionId: 't', type: 'statusTable', data: { ...data, heading: 'Lock readiness', head: 'split', points: ['Every order', 'Every date'] } });
    const intro = container.querySelector('.fp-stable__intro');
    expect(intro?.querySelector('h2')?.textContent).toContain('Lock readiness');
    expect([...(intro?.querySelectorAll('.fp-stable__points li') ?? [])].map((li) => li.textContent)).toEqual(['Every order', 'Every date']);
    expect(container.querySelector('section')?.className).toContain('fp-split');
    cleanup();
    const plain = show({ sectionId: 't', type: 'statusTable', data });
    expect(plain.container.querySelector('.fp-stable__intro, .fp-stable__points')).toBeNull();
  });

  it('conversation swaps the answer', () => {
    show({ sectionId: 'q', type: 'conversation', data: { exchanges: [{ q: 'One?', a: 'First.' }, { q: 'Two?', a: 'Second.' }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Two?' }));
    expect(screen.getByText('Second.')).toBeTruthy();
    expect(screen.queryByText('First.')).toBeNull();
  });
  it('decision tree walks to its outcome and back', () => {
    show({ sectionId: 'd', type: 'decisionTree', data: { trees: [{ title: 'Go', nodes: [{ id: 'a', text: 'In scope?', options: [{ label: 'Yes', next: 'b' }, { label: 'No', outcome: 'Refer out.' }] }, { id: 'b', text: 'Budget fits?', options: [{ label: 'Yes', outcome: 'Take it.' }] }] }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(screen.getByText('Budget fits?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(screen.getByText('Take it.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Budget fits?')).toBeTruthy();
  });

  it('feature index shows the chosen group', () => {
    show({ sectionId: 'f', type: 'featureIndex', data: { groups: [{ name: 'Leads', items: [{ label: 'Inquiry capture' }] }, { name: 'Decisions', items: [{ label: 'Decision catalog' }] }] } });
    fireEvent.click(screen.getByRole('button', { name: /Decisions/ }));
    expect(screen.getByText('Decision catalog').closest('[hidden]')).toBeNull();
  });
});

/**
 * ADR 1364 D5 — every section type has a form. Sabotage: drop a name from the
 * `cms-fields` catalog; hide a field kind in `SectionForm`; write a list item's words to
 * the base when editing a translation.
 */
// ADR 1367 D3. Red when a list saved with the older single filter loses it on the first
// change, or more than three details can be chosen.
describe('the settings of a collection list', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('keeps an older filter beside a new one, and offers at most three details', async () => {
    const field = (key: string, type: string): { key: string; label: string; type: string } => ({ key, label: key.toUpperCase(), type });
    const types = [{ name: 'talk', displayName: 'Talk', tenantId: 't', status: 'published', publicRead: true, fields: [field('name', 'string'), field('day', 'date'), field('kind', 'enum'), field('seats', 'number'), field('photo', 'media'), field('notes', 'longText')] }];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.includes('/entities/types') ? { types } : { taxonomies: [] }))));
    let saved: Record<string, unknown> = { tenantId: 't', typeName: 'talk', titleField: 'name', filterKey: 'kind', filterValue: 'talk' };
    const Host = ({ type = 'entityList' }: { type?: 'entityList' | 'entityDetail' }): JSX.Element => {
      const [data, setData] = useState(saved);
      return <SectionFields section={{ sectionId: 's', type, data }} assets={[]} onChange={(d) => { saved = d; setData(d); }} />;
    };
    render(<Host />);
    const second = await screen.findByRole('combobox', { name: 'Filter field 2' });
    expect(screen.getByRole('link', { name: 'Edit these records' }).getAttribute('href')).toBe('/entities?type=talk');
    await waitFor(() => expect(Array.from((second as HTMLSelectElement).options).map((o) => o.value)).toEqual(['', 'name', 'day', 'kind', 'seats', 'photo']));
    fireEvent.change(second, { target: { value: 'seats' } });
    expect(saved).toMatchObject({ filterKey: '', filters: [{ key: 'kind', value: 'talk' }, { key: 'seats', value: '' }] });
    for (const name of ['NAME', 'DAY', 'KIND']) fireEvent.click(screen.getByRole('checkbox', { name }));
    expect(saved.metaFields).toEqual(['name', 'day', 'kind']);
    expect(screen.getByRole('checkbox', { name: 'SEATS' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('checkbox', { name: 'PHOTO' })).toBeNull();
    cleanup();
    // One record on its own offers the same picture and details, and no list settings.
    saved = { tenantId: 't', typeName: 'talk', titleField: 'name' };
    render(<Host type="entityDetail" />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'DAY' }));
    expect(saved.metaFields).toEqual(['day']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Picture field' }), { target: { value: 'photo' } });
    expect(saved.imageField).toBe('photo');
    expect(screen.queryByRole('combobox', { name: /Filter/ })).toBeNull();
  });
  it('keeps look, motion and screen settings folded until one is in use', () => {
    const fold = (data: Record<string, unknown>): boolean => {
      const { container, unmount } = render(<SectionFields section={{ sectionId: 's', type: 'richText', data }} assets={[]} onChange={() => undefined} />);
      const open = screen.getByText('Look, motion and screens').closest('details')?.open;
      expect(container.querySelector('details select')).not.toBeNull();
      unmount();
      return open === true;
    };
    expect(fold({ heading: 'A', text: 'b' })).toBe(false);
    expect(fold({ heading: 'A', text: 'b', tone: 'inverse' })).toBe(true);
  });
});

describe('the form drawn from the field list (ADR 1364 D5)', () => {
  const DRAWN = ['statusTable', 'dateCalc', 'conversation', 'featureIndex', 'decisionTree', 'scheduleSim', 'films', 'marginCalc', 'allowanceGap', 'partyViews', 'stageChart', 'downtimeCalc', 'embed'] as const;
  const Editor = ({ type, start, base, seen }: { type: DescribedSection; start: Record<string, unknown>; base?: Record<string, unknown>; seen?: (d: Record<string, unknown>) => void }): JSX.Element => {
    const [data, setData] = useState(start);
    return <SectionFields section={{ sectionId: 's', type, data }} assets={[]} onChange={(d) => { setData(d); seen?.(d); }} baseData={base} />;
  };

  it('every field and choice has a name in each language', () => {
    const missing: string[] = [];
    const walk = (shape: SectionShape, at: string): void => {
      for (const [k, f] of Object.entries(shape as Record<string, SectionField>)) {
        if (f.kind === 'devices' || ['motion', 'tone', 'responsive'].includes(k) && at.split('/').length === 1) continue;
        for (const [locale, table] of Object.entries(NAMES)) {
          const t = ((key: string, o?: { name?: string; defaultValue?: string }) => (table[key.replace('cms-fields:', '')] ?? o?.defaultValue ?? key).replace('{{name}}', o?.name ?? '')) as unknown as TFunction;
          if (fieldName(t, k) === k) missing.push(`${locale} ${at}/${k}`);
          if (f.kind === 'enum') for (const v of f.values) if (!/^\d/.test(v) && !table[`opt_${v}`]) missing.push(`${locale} ${at}/${k}=${v}`);
        }
        if (f.kind === 'object') walk(f.shape, `${at}/${k}`);
        if (f.kind === 'list') walk(f.item, `${at}/${k}`);
      }
    };
    for (const type of DRAWN) walk(CMS_SECTION_FIELDS[type], type);
    expect(missing).toEqual([]);
  });

  it.each(DRAWN.map((x) => [x] as const))('%s shows a control for each of its fields, and no data box', (type) => {
    render(<Editor type={type} start={{}} />);
    const names = Object.entries(CMS_SECTION_FIELDS[type] as Record<string, SectionField>)
      .filter(([k, f]) => !['eyebrow', 'heading', 'tone', 'motion', 'responsive'].includes(k) && f.kind !== 'list' && f.kind !== 'values' && f.kind !== 'object')
      .map(([k]) => document.getElementById(`prop-${k}`) ? null : k).filter(Boolean);
    expect(names).toEqual([]);
    for (const [k, f] of Object.entries(CMS_SECTION_FIELDS[type] as Record<string, SectionField>)) {
      if (f.kind === 'list' || f.kind === 'values') expect(screen.getAllByRole('button', { name: /^Add to / }).length, k).toBeGreaterThan(0);
    }
    expect(screen.queryByLabelText('Section content, as JSON')).toBeNull();
  });

  it('adds, fills, moves and removes a row, and stops at the limit', async () => {
    let data: Record<string, unknown> = {};
    render(<Editor type="stageChart" start={{}} seen={(d) => { data = d; }} />);
    const add = screen.getByRole('button', { name: 'Add to Stages' });
    fireEvent.click(add);
    fireEvent.change(document.getElementById('prop-stages/0/label')!, { target: { value: 'Asked' } });
    fireEvent.change(document.getElementById('prop-stages/0/count')!, { target: { value: '12' } });
    fireEvent.click(add);
    fireEvent.change(document.getElementById('prop-stages/1/label')!, { target: { value: 'Built' } });
    expect(data).toEqual({ stages: [{ label: 'Asked', count: 12 }, { label: 'Built' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Move 2. Built up in Stages' }));
    expect((data.stages as { label: string }[]).map((x) => x.label)).toEqual(['Built', 'Asked']);
    // A group is chosen by its name; the stored value is its short name.
    fireEvent.click(screen.getByRole('button', { name: 'Add to Groups' }));
    fireEvent.change(document.getElementById('prop-groups/0/label')!, { target: { value: 'Before' } });
    fireEvent.click(screen.getByText('1. Built'));
    const group = await waitFor(() => { const el = document.getElementById('prop-stages/0/group'); if (!el) throw new Error('not open'); return el as HTMLSelectElement; });
    expect([...group.options].map((o) => o.text)).toEqual(['—', 'Before']);
    fireEvent.change(group, { target: { value: 'item-1' } });
    expect((data.stages as { group?: string }[])[0]!.group).toBe('item-1');
    fireEvent.click(screen.getByRole('button', { name: 'Remove 1. Built from Stages' }));
    expect(data.stages).toEqual([{ label: 'Asked', count: 12 }]);
    for (let i = 1; i < 4; i += 1) fireEvent.click(screen.getByRole('button', { name: 'Add to Groups' }));
    expect(screen.queryByRole('button', { name: 'Add to Groups' })).toBeNull();
    expect(screen.getByText('4 is the most this list holds.')).toBeTruthy();
  });

  it('a translation shows the words only, and leaves the base alone', async () => {
    let data: Record<string, unknown> = {};
    const base = { unit: 'days', stages: [{ label: 'Asked', count: 12 }] };
    render(<Editor type="stageChart" start={{}} base={base} seen={(d) => { data = d; }} />);
    expect(screen.queryByRole('button', { name: /^Add to / })).toBeNull();
    fireEvent.click(screen.getByText('1. Asked'));
    const words = await waitFor(() => { const el = document.getElementById('prop-stages/0/label'); if (!el) throw new Error('not open'); return el; });
    expect(document.getElementById('prop-stages/0/count')).toBeNull();
    fireEvent.change(words, { target: { value: 'Pedido' } });
    expect(data).toEqual({ stages: [{ label: 'Pedido', count: 12 }] });
    expect(base.stages[0]!.label).toBe('Asked');
  });

  // ADR 1365 D5. Sabotage: draw one control outside `DesignOnly`; return `next` unchanged
  // from `keepingDesign`. Not covered: that `SectionFields` calls it. No control left on
  // screen changes a look as a side effect, so it is a second net there.
  it('where design is locked, looks cannot be chosen and words still can', () => {
    let data: Record<string, unknown> = {};
    const looks = /^(Layout|Motion|Section tone|Hero visual|Visual|Emphasis|Frame)/i;
    const draw = (locked: boolean, type: DescribedSection, start: Record<string, unknown>) => render(
      <DesignLock.Provider value={locked}><Editor type={type} start={start} seen={(d) => { data = d; }} /></DesignLock.Provider>);
    for (const [type, start] of [['hero', { heading: 'H', visual: 'image' }], ['columns', { heading: 'H', layout: 'logos' }], ['image', { alt: 'a' }], ['video', { title: 'V', layout: 'split' }], ['embed', { title: 'E' }]] as const) {
      const open = draw(false, type, start);
      const free = open.container.querySelectorAll('select').length;
      open.unmount();
      const shut = draw(true, type, start);
      expect(shut.container.querySelectorAll('select').length, type).toBeLessThan(free);
      expect([...shut.container.querySelectorAll('label')].map((l) => l.textContent ?? '').filter((x) => looks.test(x)), type).toEqual([]);
      shut.unmount();
    }
    draw(true, 'cta', { heading: 'Go now', label: 'Buy', tone: 'inverse' });
    fireEvent.change(screen.getByDisplayValue('Buy'), { target: { value: 'Order' } });
    expect(data).toMatchObject({ label: 'Order', tone: 'inverse' });
  });
  it('a collection list offers its layout only where design is open', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ types: [], taxonomies: [] }))));
    for (const locked of [false, true]) {
      const { container, unmount } = render(<DesignLock.Provider value={locked}><Editor type="entityList" start={{ typeName: 'talk' }} /></DesignLock.Provider>);
      await act(async () => undefined);
      expect(container.querySelectorAll('option[value="table"]'), String(locked)).toHaveLength(locked ? 0 : 1);
      unmount();
    }
    vi.unstubAllGlobals();
  });
  it('a change that would also restyle keeps the look and the words', () => {
    expect(keepingDesign('hero', { heading: 'A', visual: 'image' }, { heading: 'B', visual: 'flow', placement: 'cover' })).toEqual({ heading: 'B', visual: 'image' });
  });
});

// ADR 1365. Sabotage: let `removePart` keep the field; drop `variant` from `setLook`'s test;
// offer a retired component in the picker; ignore `designs` in `resolveSharedRefs`.
describe('a component a person arranges (ADR 1365)', () => {
  const card = starterDesign('card', (k) => k);
  const v2: ComponentDesign = { ...card, tree: { ...card.tree, children: card.tree.children!.filter((c) => c.field !== 'link') }, fields: card.fields.filter((f) => f.key !== 'link') };
  const row = { componentId: 'c1', orgId: 'o', name: 'Card', version: 2, revision: 3, design: v2, updatedAt: '2026-12-23T00:00:00Z' };
  const set: ComponentsState = {
    components: [row, { ...row, componentId: 'c2', name: 'Old one', retired: true }, { ...row, componentId: 'c3', name: 'Unpublished', version: 0 }],
    designs: { 'c1@1': card, 'c1@2': v2 }, state: 'ready', retry: () => undefined,
  };

  it('every starting point is a design the server accepts', () => {
    for (const s of STARTERS) expect(cleanDesign(starterDesign(s, (k) => k)), s).not.toHaveProperty('problem');
  });

  it('a part brings its field, takes it away again, and stays inside its neighbours', () => {
    const made = addPart(card, 'box', 'text', 'Price');
    expect(made.design.fields.at(-1)).toEqual({ key: 'text2', kind: 'text', label: 'Price' });
    expect(cleanDesign(made.design)).not.toHaveProperty('problem');
    expect(removePart(made.design, made.id).fields).toEqual(card.fields);
    expect(removePart(card, 'box')).toBe(card); // the outer part stays
    expect(nodesOf(movePart(made.design, made.id, -1)!.tree).map((x) => x.node.id).slice(-2)).toEqual([made.id, 'link']);
    expect(movePart(made.design, made.id, 1)).toBeNull();
    expect(setField(setField(card, 'title', { needed: false }), 'title', { label: 'Name' }).fields[1]).not.toHaveProperty('needed');
    const dark = setLook(card, 'dark', 'title', 'size', 'l');
    expect(dark.tree).toEqual(card.tree); // a look of its own leaves the standard one alone
    expect(dark.variants[0]!.set.title).toEqual({ size: 'l' });
  });

  it('the editor adds, chooses and removes a part from plain controls', () => {
    let design = card;
    const Host = (): JSX.Element => { const [d, setD] = useState(card); design = d; return <MemoryRouter><DesignEditor design={d} onChange={setD} /></MemoryRouter>; };
    render(<Host />);
    fireEvent.change(screen.getByLabelText('Part to add'), { target: { value: 'list' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add inside' }));
    expect(design.fields.at(-1)).toMatchObject({ key: 'list', kind: 'lines' });
    fireEvent.change(screen.getByLabelText(/^What editors see/), { target: { value: 'Points' } });
    expect(screen.getByRole('button', { name: 'List: Points' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Remove part' }));
    expect(design.fields).toEqual(card.fields);
  });

  it('on a page: the words can be written, and moving to a newer version says what it drops', () => {
    let data: Record<string, unknown> = {};
    const Host = (): JSX.Element => {
      const [d, setD] = useState<Record<string, unknown>>({ ref: 'c1', version: 1, items: [sampleItem(card)] });
      data = d;
      return <Components.Provider value={set}><SectionFields section={{ sectionId: 's', type: 'component', data: d }} assets={[]} onChange={setD} /></Components.Provider>;
    };
    render(<Host />);
    fireEvent.change(screen.getByDisplayValue('componentSample_title'), { target: { value: 'Oak table' } });
    expect((data.items as { texts: unknown[] }[])[0]!.texts).toContainEqual({ key: 'title', text: 'Oak table' });
    expect(screen.getByText(/no place for: componentField_link/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use the newer version' }));
    expect(data.version).toBe(2);
    expect(screen.queryByDisplayValue('componentSample_link')).toBeNull();
  });

  // Red when a re-read takes the newer revision and keeps the older design, sends more than
  // 100 pages at once, or says "Done" when every page was left alone.
  describe('its own page, when somebody else works on it too', () => {
    afterEach(() => { vi.unstubAllGlobals(); toastApi.success.mockClear(); });
    type Sent = { method: string; path: string; body: { expectedRevision?: number; name?: string; pageIds?: string[] } };
    /** A one-component server: a save or publish at an old revision is refused. */
    const serve = (pages: number, left: (id: string) => boolean = () => false) => {
      const at = { row: { ...row, design: card, version: 2, changedSincePublish: true }, sent: [] as Sent[], publishFails: false };
      const uses = Array.from({ length: pages }, (_, i) => ({ kind: 'page', id: `p${i}`, title: `Page ${i}`, version: 1 }));
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Sent['body'];
        if (!url.includes('/components/c1')) return new Response(JSON.stringify({ designersOnly: false, lockStructure: false, mayDesign: true, mayManage: true }));
        if (method === 'GET') return new Response(JSON.stringify({ ...at.row, uses }));
        at.sent.push({ method, path: url.split('/c1')[1] ?? '', body });
        if (url.endsWith('/update-pages')) {
          const [skip, move] = [body.pageIds!.filter(left), body.pageIds!.filter((x) => !left(x))];
          return new Response(JSON.stringify({ updated: move.map((pageId) => ({ pageId, title: pageId })), skipped: skip.map((pageId) => ({ pageId, title: pageId, reason: 'in_review' })) }));
        }
        if (url.endsWith('/publish') && at.publishFails) return new Response('{}', { status: 500 });
        if (body.expectedRevision !== at.row.revision) return new Response(JSON.stringify({ error: 'conflict', message: 'moved' }), { status: 409 });
        const { expectedRevision: _r, ...patch } = body;
        at.row = { ...at.row, ...patch, revision: at.row.revision + 1, changedSincePublish: method === 'PATCH' };
        const { changedSincePublish: _c, ...answer } = at.row; // only the read says so
        return new Response(JSON.stringify(answer));
      }));
      return at;
    };
    const open = async (): Promise<HTMLInputElement> => {
      render(<MemoryRouter><ComponentDetail orgId="o" componentId="c1" /></MemoryRouter>);
      return await screen.findByLabelText<HTMLInputElement>(/^Component name/);
    };
    const press = (name: RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

    it('shows their newer save where I had no edits, and never saves my old copy over it', async () => {
      const server = serve(1);
      const name = await open();
      server.row = { ...server.row, name: 'Theirs', revision: 9 };
      await press(/^Update 1 page/);
      await waitFor(() => expect(name.value).toBe('Theirs'));
      expect(screen.queryByText('Unsaved changes')).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    });

    it('keeps what I typed during an update, and the save is refused instead of replacing theirs', async () => {
      const server = serve(1);
      const name = await open();
      server.row = { ...server.row, name: 'Theirs', revision: 9 };
      let reread: () => void = () => undefined;
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/c1') && init?.method === 'GET') await new Promise<void>((r) => { reread = r; });
        return real(url, init);
      }));
      await press(/^Update 1 page/);
      fireEvent.change(name, { target: { value: 'Mine' } });
      await act(async () => { reread(); });
      expect(name.value).toBe('Mine');
      await press(/^Save$/);
      expect(server.sent.at(-1)).toMatchObject({ method: 'PATCH', body: { expectedRevision: 3 } });
      expect(server.row.name).toBe('Theirs');
    });

    it('a re-read that answers after a newer save changes nothing', async () => {
      const server = serve(1);
      const name = await open();
      const real = globalThis.fetch;
      const gate = () => { let go: () => void = () => undefined; const wait = new Promise<void>((r) => { go = r; }); return { wait, go }; };
      const [read, publish] = [gate(), gate()];
      let reads = 0;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        // The first re-read is answered from the row as it was, and arrives late.
        if (url.endsWith('/c1') && init?.method === 'GET' && (reads += 1) === 1) { const old = await real(url, init); await read.wait; return old; }
        if (url.endsWith('/publish')) await publish.wait;
        return real(url, init);
      }));
      await press(/^Update 1 page/);
      fireEvent.change(name, { target: { value: 'Mine' } });
      await press(/^Publish/);
      expect(server.row.name).toBe('Mine');
      await act(async () => { read.go(); });
      expect(name.value).toBe('Mine');
      await act(async () => { publish.go(); });
      await waitFor(() => expect(reads).toBe(2));
      expect(name.value).toBe('Mine');
      expect(screen.queryByText('Unsaved changes')).toBeNull();
    });

    it('Publish can be tried again after its save was stored and it failed', async () => {
      const server = serve(0);
      server.row.changedSincePublish = false;
      server.publishFails = true;
      const name = await open();
      const publish = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: /^Publish/ });
      expect(publish().disabled).toBe(true);
      fireEvent.change(name, { target: { value: 'Mine' } });
      await press(/^Publish/);
      await waitFor(() => expect(publish().disabled).toBe(false));
      server.publishFails = false;
      await press(/^Publish/);
      expect(server.sent.at(-1)).toMatchObject({ path: '/publish', body: { expectedRevision: 4 } });
      expect(toastApi.success).toHaveBeenCalledTimes(1);
    });

    it('updates more than 100 pages in several calls, and does not say done when none moved', async () => {
      const server = serve(101, () => true);
      await open();
      await press(/^Update 101 pages/);
      expect(server.sent.map((x) => x.body.pageIds?.length)).toEqual([100, 1]);
      const list = screen.getByText(/Some pages were left as they are/);
      expect(within(list.closest('.notice, [role], div') as HTMLElement).getAllByRole('listitem')).toHaveLength(101);
      expect(toastApi.success).not.toHaveBeenCalled();
    });
  });

  // Safari leaves focus alone when a button is clicked, so an unprevented press closes the box.
  it('pressing a formatting button never takes focus from the text; the link address still can', () => {
    render(<InlineRichEditor value="Some words" max={200} label="Body" onFull={() => undefined} onClose={() => undefined} />);
    const pressed = (el: Element): boolean => { const e = createEvent.mouseDown(el); fireEvent(el, e); return e.defaultPrevented; };
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    for (const b of within(screen.getByRole('toolbar')).getAllByRole('button')) expect(pressed(b), b.textContent ?? '').toBe(true);
    expect(pressed(screen.getByRole('textbox', { name: 'Link address' }))).toBe(false);
  });

  it('the picker offers published components only, and the preview draws them', () => {
    let picked: Section | undefined;
    render(<Components.Provider value={set}><SectionPicker onPick={(s) => { picked = s; }} onClose={() => undefined} /></Components.Provider>);
    expect(screen.queryAllByText(/^(Old one|Unpublished)$/)).toHaveLength(0);
    fireEvent.click(screen.getByText('Card'));
    expect(picked).toMatchObject({ type: 'component', data: { ref: 'c1', version: 2 } });
    cleanup();
    const [drawn] = resolveSharedRefs([picked!], [], false, set.designs);
    show(drawn!);
    expect(screen.getByText('componentSample_title')).toBeTruthy();
    expect(picked!.data).not.toHaveProperty('design'); // the page keeps the reference, not a copy
  });
});

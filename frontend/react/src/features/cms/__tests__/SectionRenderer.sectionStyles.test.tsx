/**
 * ADR 0920 — CMS section styles. Guards:
 * - additive: a section with none of the new fields keeps its exact markup;
 * - tone / split head reach the section as stylesheet hooks, unknown values add nothing;
 * - the hero `plan` card is real text in a figure named "Example plan" with the
 *   friend's note folded into the name (heard once), its action and chips are
 *   inert text, and its progress is stated in words beside the decorative bar;
 * - the new column layouts render their item fields (eyebrow, badge, future, list rows, note);
 * - the richText `chat` picture is a named figure with inert proposal actions;
 * - a same-page fragment CTA renders as a plain anchor, an unsafe one not at all.
 *
 * Ceiling: layout and colour are CSS; jsdom sees only the hook classes, so those
 * class assertions are the claim, not incidental shape.
 * Sabotage-witnessed: w55g1-ss-* (round 1), w55g1-ss-*-r2 (round 2).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection, RenderSections } from '../SectionRenderer.js';
import { DeviceSettingsField, PreviewDeviceContext } from '../DeviceSettingsField.js';
import type { Device } from '../sectionDevices.js';
import type { Section } from '../cmsClient.js';

afterEach(cleanup);

function view(type: Section['type'], data: Record<string, unknown>) {
  return render(<MemoryRouter><RenderSection section={{ sectionId: 's', type, data }} mode="public" /></MemoryRouter>);
}

const PLAN = {
  eyebrow: 'EXAMPLE PLAN · DAY 5 OF 7', title: 'An hour a week for: guitar', meta: 'Sunday, 9:00',
  progress: 0.7, progressNote: '21 minutes made this week', stepTitle: 'Five minutes on guitar',
  lines: [{ label: 'Done when', text: 'your 5 minutes are in.' }], action: 'Did it', chips: ['Later today', 'Swap'],
  initial: 'S', note: 'Day 5 update sent to Sam.', bubble: 'Sam: Look at you.',
};

describe('ADR 0920 — additive guarantee', () => {
  it('a stock columns section keeps its exact class list and markup', () => {
    const base = { heading: 'Why', layout: 'cards', columns: [{ title: 'A', text: 'B' }] };
    const before = view('columns', base).container.innerHTML;
    cleanup();
    const junk = view('columns', { ...base, tone: 'neon', head: 'sideways' }).container.innerHTML;
    expect(junk).toBe(before);
    expect(before).toContain('class="cms-public-section fp-section fp-cards"');
  });
});

describe('ADR 0920 — tone and split head', () => {
  it('adds the tone and split hooks only for known values', () => {
    const { container } = view('columns', { heading: 'H', lede: 'L', layout: 'cards', tone: 'inverse', head: 'split', columns: [] });
    const section = container.querySelector('section');
    expect(section?.className).toContain('fp-tone fp-tone--inverse');
    expect(section?.className).toContain('fp-split');
  });

  it('gives a toned faq the section rhythm it needs to paint a band', () => {
    const { container } = view('faq', { heading: 'Q', tone: 'muted', items: [{ q: 'Why?', a: 'Because.' }] });
    expect(container.querySelector('section')?.className).toBe('cms-public-section fp-section fp-faq-section fp-tone fp-tone--muted');
  });
});

describe('ADR 0920 — hero plan card', () => {
  it('is a figure named Example plan with the note folded in and heard once', () => {
    view('hero', { heading: 'Big dreams', visual: 'plan', plan: PLAN });
    const fig = screen.getByRole('figure', { name: 'Example plan. Sam: Look at you.' });
    expect(within(fig).getByText('An hour a week for: guitar')).toBeTruthy();
    expect(fig.querySelector('.fp-plan__bubble')?.getAttribute('aria-hidden')).toBe('true');
    expect(fig.getAttribute('aria-hidden')).toBeNull();
  });

  it('keeps the action and chips inert and states progress in words', () => {
    view('hero', { heading: 'Big dreams', visual: 'plan', plan: PLAN });
    const fig = screen.getByRole('figure');
    expect(within(fig).queryAllByRole('button')).toHaveLength(0);
    expect(within(fig).queryAllByRole('link')).toHaveLength(0);
    expect(within(fig).getByText('Later today · Swap')).toBeTruthy();
    expect(fig.querySelector('.fp-progress')?.getAttribute('aria-hidden')).toBe('true');
    expect(within(fig).getByText('21 minutes made this week')).toBeTruthy();
  });

  it('renders the hero note and the play-icon second CTA as a same-page anchor', () => {
    view('hero', { heading: 'Big dreams', visual: 'plan', plan: PLAN, ctaLabel2: 'Watch the film', ctaUrl2: '#the-film', ctaIcon2: 'play', note: 'Early access: free.' });
    const link = screen.getByRole('link', { name: 'Watch the film' });
    expect(link.getAttribute('href')).toBe('#the-film');
    // A plain same-page anchor, not the external-link branch.
    expect(link.getAttribute('rel')).toBeNull();
    expect(link.getAttribute('target')).toBeNull();
    expect(link.querySelector('.fp-btn__icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByText('Early access: free.')).toBeTruthy();
  });

  it('renders no CTA for an unsafe fragment', () => {
    view('hero', { heading: 'Big dreams', ctaLabel2: 'Bad', ctaUrl2: '#javascript:alert(1)' });
    expect(screen.queryByRole('link', { name: 'Bad' })).toBeNull();
  });

  it('draws no card without a title', () => {
    view('hero', { heading: 'Big dreams', visual: 'plan', plan: { eyebrow: 'only' } });
    expect(screen.queryByRole('figure')).toBeNull();
  });
});

describe('ADR 0920 — column layouts', () => {
  it('tiles carry a badge inside the heading and mark a future card', () => {
    const { container } = view('columns', { layout: 'tiles', columns: [{ title: 'A coach', text: 'Not yet.', badge: 'Coming soon', future: true }] });
    expect(screen.getByRole('heading', { level: 3, name: 'A coach Coming soon' })).toBeTruthy();
    expect(container.querySelector('.fp-cols--tiles .fp-col--future')).toBeTruthy();
  });

  it('progress cards show the eyebrow and a decorative bar', () => {
    const { container } = view('columns', { layout: 'progress', columns: [{ eyebrow: 'WEEK 3 OF 8', title: 'Runs', text: 'Easy.', progress: 0.375 }] });
    expect(screen.getByText('WEEK 3 OF 8')).toBeTruthy();
    expect(container.querySelector<HTMLElement>('.fp-progress__fill')?.style.inlineSize).toBe('38%');
    // Decorative: the bar is hidden from assistive tech (the card's text carries the meaning).
    expect(container.querySelector('.fp-progress')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('lists render each row with its meta, and the section note', () => {
    view('columns', { layout: 'list', note: 'Real days.', columns: [{ title: 'Make time', items: [{ label: 'Make Room', meta: '7 days' }, { label: '' }] }] });
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toBe('Make Room7 days');
    expect(screen.getByText('Real days.')).toBeTruthy();
  });

  it('panels draw only known art, decoratively', () => {
    const { container } = view('columns', { layout: 'panels', columns: [{ title: 'A', text: 'x', art: 'feed' }, { title: 'B', text: 'y', art: 'unknown' }] });
    const art = container.querySelectorAll('.fp-panel__art');
    expect(art).toHaveLength(1);
    expect(art[0]?.getAttribute('aria-hidden')).toBe('true');
  });

  it('circled steps number plainly', () => {
    const { container } = view('columns', { layout: 'steps', numbers: 'circle', columns: [{ title: 'One', text: 'x' }] });
    expect(container.querySelector('.fp-steps--circle .fp-step__num')?.textContent).toBe('1');
  });
});

describe('ADR 0920 — richText chat picture', () => {
  it('is a named figure; the proposal actions are text, not controls', () => {
    view('richText', {
      heading: 'It suggests.', text: 'Copy.', visual: 'chat',
      chat: { title: 'KickBot', messages: [{ from: 'person', text: 'Late again.' }, { from: 'guide', text: 'Move it?' }], proposal: { text: 'Wed → Thu', accept: 'Approve', decline: 'Keep my plan' } },
    });
    const fig = screen.getByRole('figure', { name: 'KickBot' });
    expect(within(fig).getByText('Wed → Thu')).toBeTruthy();
    // The actions ARE rendered — as text — and are neither buttons nor links.
    expect(within(fig).getByText('Approve')).toBeTruthy();
    expect(within(fig).getByText('Keep my plan')).toBeTruthy();
    expect(within(fig).queryAllByRole('button')).toHaveLength(0);
    expect(within(fig).queryAllByRole('link')).toHaveLength(0);
    expect(screen.getByText('Copy.')).toBeTruthy();
  });
});

// Campaign Studio PAG-04 (ADR 1287) — settings per kind of screen.
// Red when: the anchor stops stamping the device attributes (on a plain root or a
// root drawn by its own component); the sections lose their reorderable container,
// or gain it with nothing placed; the field writes to another device than the one
// chosen, or starts on another device than the preview's; clearing the last setting
// leaves an empty `responsive` behind; the hidden-everywhere warning goes missing.
describe('PAG-04 — per-device settings', () => {
  const cta = (sectionId: string, responsive?: unknown): Section => ({ sectionId, type: 'cta', data: { heading: `H ${sectionId}`, label: 'Go', url: '/go', ...(responsive ? { responsive } : {}) } });
  it('a mobile-only setting reaches the section root as mobile attributes only', () => {
    const { container } = render(<MemoryRouter><RenderSection section={cta('sec:a', { mobile: { hidden: true, spacing: 'compact' } })} mode="public" /></MemoryRouter>);
    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute('data-owp-hide')).toBe('mobile');
    expect(root.getAttribute('data-owp-pad-m')).toBe('compact');
    expect([...root.attributes].map((a) => a.name).filter((n) => /^data-owp-.*-[dt]$/.test(n))).toEqual([]);
  });
  it('a fields section keeps its own "responsive" key as content, not settings', () => {
    const { container } = render(<MemoryRouter><RenderSections sections={[{ sectionId: 'sec:f', type: 'fields', data: { responsive: { mobile: { hidden: true, order: 1 } } } }]} mode="public" /></MemoryRouter>);
    expect(container.querySelector('[data-owp-hide]')).toBeNull();
    expect(container.querySelector('[data-owp-ordered]')).toBeNull();
  });
  it('a section drawn by its own component carries them too', () => {
    // statusTable's root is drawn by `StatusTable`, which spreads `useSectionAnchor()`.
    const { container } = render(<MemoryRouter><RenderSection section={{ sectionId: 'sec:g', type: 'statusTable', data: { heading: 'G', columns: ['A'], rows: [{ cells: ['x'] }], responsive: { tablet: { oneColumn: true } } } }} mode="public" /></MemoryRouter>);
    const root = container.querySelector('[data-owp-cols-t="one"]');
    expect(root).not.toBeNull();
    expect(root?.getAttribute('data-owx-section')).toBeTruthy();
  });
  it('sections are reorderable only when one is placed on a screen', () => {
    const plain = render(<MemoryRouter><RenderSections sections={[cta('sec:a'), cta('sec:b')]} mode="public" /></MemoryRouter>);
    expect(plain.container.querySelector('[data-owp-ordered]')).toBeNull();
    cleanup();
    const placed = render(<MemoryRouter><RenderSections sections={[cta('sec:a'), cta('sec:b', { mobile: { order: 1 } })]} mode="public" /></MemoryRouter>);
    const box = placed.container.querySelector('[data-owp-ordered]');
    expect(box).not.toBeNull();
    expect(box?.querySelector('[data-owp-order-m="1"]')?.textContent).toContain('H sec:b');
  });

  function Harness({ initial, device = 'desktop' }: { initial: Record<string, unknown>; device?: Device }): JSX.Element {
    const [d, setD] = useState(initial);
    return (
      <PreviewDeviceContext.Provider value={device}>
        <DeviceSettingsField d={d} onChange={setD} />
        <output data-testid="data">{JSON.stringify(d)}</output>
      </PreviewDeviceContext.Provider>
    );
  }
  const stored = (): Record<string, unknown> => JSON.parse(screen.getByTestId('data').textContent ?? '{}') as Record<string, unknown>;

  it('starts on the previewed screen and changes only that screen', () => {
    render(<Harness initial={{ heading: 'H', responsive: { desktop: { align: 'end' } } }} device="mobile" />);
    expect((screen.getByRole('radio', { name: /Mobile/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide on Mobile' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Space around' }), { target: { value: 'compact' } });
    expect(stored()).toEqual({ heading: 'H', responsive: { desktop: { align: 'end' }, mobile: { hidden: true, spacing: 'compact' } } });
    expect(screen.getByTestId('device-settings-summary').textContent).toBe('Different on: Desktop, Mobile.');
  });
  it('follows the preview when it switches screen, after the author picked another', () => {
    const { rerender } = render(<Harness initial={{ heading: 'H' }} device="desktop" />);
    fireEvent.click(screen.getByRole('radio', { name: /Tablet/ }));
    expect((screen.getByRole('radio', { name: /Tablet/ }) as HTMLInputElement).checked).toBe(true);
    rerender(<Harness initial={{ heading: 'H' }} device="mobile" />);
    expect((screen.getByRole('radio', { name: /Mobile/ }) as HTMLInputElement).checked).toBe(true);
  });
  it('clearing the last setting removes the key, so the section stores nothing', () => {
    render(<Harness initial={{ heading: 'H', responsive: { tablet: { size: 'larger' } } }} />);
    fireEvent.click(screen.getByRole('radio', { name: /Tablet/ }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Size' }), { target: { value: '' } });
    expect(stored()).toEqual({ heading: 'H' });
    expect(screen.getByTestId('device-settings-summary').textContent).toBe('This section looks the same on every screen size.');
  });
  it('warns when a section is hidden on every screen', () => {
    render(<Harness initial={{ heading: 'H', responsive: { desktop: { hidden: true }, tablet: { hidden: true } } }} device="mobile" />);
    expect(screen.queryByText(/no visitor will see it/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide on Mobile' }));
    expect(screen.getAllByText(/no visitor will see it/).length).toBeGreaterThan(0);
  });
});

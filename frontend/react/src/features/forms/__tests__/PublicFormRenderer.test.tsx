/**
 * ADR 0331 §D1 — the ONE public fill renderer: renders the fetched schema as
 * labeled controls, keeps the honeypot visually hidden, blocks submit on
 * client validation (shared ADR 0197 engine), posts a valid submission with
 * the honeypot inside `values` (the server contract), shows the form's
 * `submitMessage` on success, and renders the unavailable slot on 404 (no
 * draft-existence leak).
 *
 * Sabotages that redden it (grade-tests wave 8): dropping the honeypot from
 * `values` or its visually-hidden wrapper, skipping the client-validation
 * block, flipping the embed-context merge order, dropping either onSubmitted
 * hook, mapping 404 to load-failed, or judging/sending `schema.fields` instead
 * of the visible ones. This file is the home of the 404 positive case.
 *
 * Campaign Studio FRM-06 — the timing token rides back untouched and adds
 * nothing a visitor can see, reach or be asked. Sabotage (each run, each red):
 * the token not sent; a token sent when the schema had none; the token rendered
 * as a control.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PublicFormRenderer } from '../render/PublicFormRenderer.js';
import { FormEmbedProvider } from '../render/embedContext.js';
import { FormDisplays } from '../FormDisplays.js';
import type { PageDisplay } from '../publicDisplaysClient.js';
import { __resetDisplayMemoryForTests } from '../../site/displayMemory.js';
import { __resetVisitorConsentForTests } from '../../site/visitorConsent.js';

const SCHEMA = {
  formId: 'form:1',
  title: 'Contact us',
  fields: [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'email', label: 'Email', type: 'email', required: true },
  ],
  honeypotField: '_hp_ref',
  submitMessage: 'We will be in touch.',
};

function mockFetch(handlers: { get?: () => Response; post?: (body: unknown) => Response }): Mock<typeof fetch> {
  const fn = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === 'POST') return handlers.post!(JSON.parse(String(init.body)));
    return handlers.get!();
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const ok = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('PublicFormRenderer', () => {
  beforeEach(() => vi.restoreAllMocks());
  // The renderer writes a device draft on every keystroke; without this a case
  // that types but does not submit would RESUME into the next case (wave 8).
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

  it('renders labeled fields + a visually-hidden honeypot, and submits with the honeypot inside values', async () => {
    let posted: { values?: Record<string, unknown> } = {};
    mockFetch({
      get: () => ok(SCHEMA),
      post: (body) => { posted = body as { values?: Record<string, unknown> }; return ok({ ok: true, submissionId: 'sub:1' }, 201); },
    });
    const onSubmitted = vi.fn();
    const { container } = render(<PublicFormRenderer formId="form:1" onSubmitted={onSubmitted} />);
    await screen.findByText('Contact us');
    const hp = container.querySelector('.visually-hidden input');
    expect(hp).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'ada@x.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    await screen.findByText('We will be in touch.');
    expect(onSubmitted).toHaveBeenCalledWith('sub:1');
    expect(posted.values?.name).toBe('Ada');
    expect(posted.values?._hp_ref).toBe(''); // untouched honeypot rides along empty
  });

  it('FRM-06: sends the timing token back untouched, and adds no control for it', async () => {
    let posted: Record<string, unknown> = {};
    mockFetch({
      get: () => ok({ ...SCHEMA, timingToken: 'abc123.signature' }),
      post: (body) => { posted = body as Record<string, unknown>; return ok({ ok: true, submissionId: 'sub:1' }, 201); },
    });
    const { container } = render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    // What a person or a screen reader can reach: the two questions and the button.
    // The decoy is the only other input, and it is hidden from both.
    const reachable = [...container.querySelectorAll('input, textarea, select, button')].filter((el) => !el.closest('.visually-hidden'));
    expect(reachable.map((el) => el.tagName)).toEqual(['INPUT', 'INPUT', 'BUTTON']);
    expect(container.querySelectorAll('input[type="hidden"]')).toHaveLength(0);
    expect(container.innerHTML).not.toContain('abc123.signature');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'ada@x.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await screen.findByText('We will be in touch.');
    expect(posted.timing).toBe('abc123.signature');
  });

  it('FRM-06: a form handed out with no token sends none', async () => {
    let posted: Record<string, unknown> = {};
    mockFetch({
      get: () => ok(SCHEMA),
      post: (body) => { posted = body as Record<string, unknown>; return ok({ ok: true, submissionId: 'sub:1' }, 201); },
    });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'ada@x.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await screen.findByText('We will be in touch.');
    expect('timing' in posted).toBe(false);
  });

  it('blocks submit on client validation and marks the fields', async () => {
    const fetchFn = mockFetch({ get: () => ok(SCHEMA) });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    // Both fields are marked invalid. (Counted via aria-invalid, not via
    // role=alert: UX_UPGRADE-forms F-G3 adds a third alert — the error summary.)
    await screen.findAllByRole('alert');
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(2); // name + email required
    expect(fetchFn).toHaveBeenCalledTimes(1); // the GET only — no POST fired
  });

  it('merges FormEmbedProvider context under the prop and fires both onSubmitted hooks (ADR 0339)', async () => {
    let posted: { context?: Record<string, string> } = {};
    mockFetch({
      get: () => ok(SCHEMA),
      post: (body) => { posted = body as { context?: Record<string, string> }; return ok({ ok: true, submissionId: 'sub:2' }, 201); },
    });
    const fromProvider = vi.fn();
    const fromProp = vi.fn();
    render(
      <FormEmbedProvider value={{ context: { funnelId: 'fun:1', stepId: 's0', shared: 'provider' }, onSubmitted: fromProvider }}>
        <PublicFormRenderer formId="form:1" context={{ shared: 'prop' }} onSubmitted={fromProp} />
      </FormEmbedProvider>,
    );
    await screen.findByText('Contact us');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'ada@x.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await screen.findByText('We will be in touch.');
    expect(posted.context).toEqual({ funnelId: 'fun:1', stepId: 's0', shared: 'prop' }); // prop wins on conflict
    expect(fromProvider).toHaveBeenCalledWith('sub:2');
    expect(fromProp).toHaveBeenCalledWith('sub:2');
  });

  it('renders the unavailable slot on 404, never the form', async () => {
    mockFetch({ get: () => ok({ error: 'not_found' }, 404) });
    render(<PublicFormRenderer formId="form:x" renderUnavailable={() => <div>gone</div>} />);
    await screen.findByText('gone');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('ADR 0808 — a field with `when` appears only when its condition holds, and a hidden one is never sent', async () => {
    let posted: { values?: Record<string, unknown> } = {};
    mockFetch({
      get: () => ok({
        ...SCHEMA,
        fields: [
          { key: 'shipping', label: 'Shipping', type: 'select', required: true, options: ['domestic', 'international'] },
          { key: 'region', label: 'Region', type: 'text', required: true, when: { type: 'equals', left: 'fields.shipping', right: 'international' } },
        ],
      }),
      post: (body) => { posted = body as { values?: Record<string, unknown> }; return ok({ ok: true, submissionId: 'sub:2' }, 201); },
    });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    expect(screen.queryByLabelText(/Region/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Shipping/), { target: { value: 'international' } });
    expect(await screen.findByLabelText(/Region/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Region/), { target: { value: 'EU' } });
    // Switch back: Region disappears, and its typed value must not ride along.
    fireEvent.change(screen.getByLabelText(/Shipping/), { target: { value: 'domestic' } });
    expect(screen.queryByLabelText(/Region/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await screen.findByText('We will be in touch.');
    expect(posted.values?.shipping).toBe('domestic');
    expect(posted.values).not.toHaveProperty('region');
  });
});

// Campaign Studio FRM-01 — a phone field is a `tel` input and a date field a `date` input
// (the right keyboard on a phone, the browser's own date picker), and a bad phone is
// stopped before the request with its own message.
// Sabotage run: rendering both as `type="text"` reds the first case; dropping the format
// check from submit validation reds the second.
// Campaign Studio FRM-03 — the ending the server chose. Sabotage (run, each red):
// the reply's message ignored; the link dropped; a non-https link or one with a
// login rendered. (Each reply replaces the last ending, so a second submit
// cannot show the first one's.)
describe('FRM-03: the ending the answers reached', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });
  const fill = async (): Promise<void> => {
    await screen.findByText('Contact us');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'ada@x.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
  };

  it('shows the reply\'s message and link in place of the form\'s own message, and forgets them on "submit another"', async () => {
    let n = 0;
    mockFetch({ get: () => ok(SCHEMA), post: () => (n++ === 0
      ? ok({ ok: true, submissionId: 'sub:1', message: 'Book a call with sales.', linkUrl: 'https://example.com/book' }, 201)
      : ok({ ok: true, submissionId: 'sub:2' }, 201)) });
    render(<PublicFormRenderer formId="form:1" />);
    await fill();
    await screen.findByText('Book a call with sales.');
    expect(screen.queryByText('We will be in touch.')).toBeNull();
    const link = screen.getByTestId('form-ending-link');
    expect([link.textContent, link.getAttribute('href'), link.getAttribute('rel')]).toEqual(['Continue', 'https://example.com/book', 'noopener']);

    fireEvent.click(screen.getByRole('button', { name: 'Submit another response' }));
    await fill();
    await screen.findByText('We will be in touch.');
    expect(screen.queryByText('Book a call with sales.')).toBeNull();
    expect(screen.queryByTestId('form-ending-link')).toBeNull();
  });

  it('FRM-03: follows a redirect the server allowed, never inside an embed and never to a bad address', async () => {
    const orig = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', { value: { ...orig, assign }, writable: true, configurable: true });
    try {
      let reply: Record<string, unknown> = { ok: true, submissionId: 'sub:1', message: 'Off you go.', linkUrl: 'https://client.example/booked', redirect: true };
      mockFetch({ get: () => ok(SCHEMA), post: () => ok(reply, 201) });
      const first = render(<PublicFormRenderer formId="form:1" />);
      await fill();
      await screen.findByText('Off you go.');
      expect(assign).toHaveBeenCalledWith('https://client.example/booked');
      expect(screen.getByTestId('form-ending-link').getAttribute('href'), 'the link stays in case navigation is blocked').toBe('https://client.example/booked');
      first.unmount(); assign.mockClear();
      // Not asked to redirect: only the link.
      reply = { ok: true, submissionId: 'sub:2', message: 'Link only.', linkUrl: 'https://client.example/booked' };
      const second = render(<PublicFormRenderer formId="form:1" />);
      await fill();
      await screen.findByText('Link only.');
      expect(assign).not.toHaveBeenCalled();
      second.unmount();
      // A bad address is never followed, even when the reply says redirect.
      reply = { ok: true, submissionId: 'sub:3', message: 'Bad.', linkUrl: 'javascript:alert(1)', redirect: true };
      const third = render(<PublicFormRenderer formId="form:1" />);
      await fill();
      await screen.findByText('Bad.');
      expect(assign).not.toHaveBeenCalled();
      third.unmount();
      // Inside an embed the host page owns navigation.
      reply = { ok: true, submissionId: 'sub:4', message: 'Embedded.', linkUrl: 'https://client.example/booked', redirect: true };
      render(<FormEmbedProvider value={{ context: {} }}><PublicFormRenderer formId="form:1" /></FormEmbedProvider>);
      await fill();
      await screen.findByText('Embedded.');
      expect(assign).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { value: orig, writable: true, configurable: true });
    }
  });

  it.each(['http://example.com/', 'javascript:alert(1)', '/thanks', 'https://user:pw@example.com/', 42])('never renders a link that is not a plain https address (%s)', async (linkUrl) => {
    mockFetch({ get: () => ok(SCHEMA), post: () => ok({ ok: true, submissionId: 'sub:1', message: 'Done.', linkUrl }, 201) });
    render(<PublicFormRenderer formId="form:1" />);
    await fill();
    await screen.findByText('Done.');
    expect(screen.queryByTestId('form-ending-link')).toBeNull();
  });
});

describe('FRM-01: phone and date controls', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });
  const PD = { ...SCHEMA, fields: [{ key: 'phone', label: 'Phone', type: 'tel', required: true }, { key: 'visit', label: 'Visit day', type: 'date', required: false }] };

  it('renders the native input types and posts the values as typed', async () => {
    let posted: { values?: Record<string, unknown> } = {};
    mockFetch({ get: () => ok(PD), post: (body) => { posted = body as typeof posted; return ok({ ok: true, submissionId: 'sub:1' }, 201); } });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    const phone = screen.getByLabelText(/Phone/) as HTMLInputElement;
    const visit = screen.getByLabelText(/Visit day/) as HTMLInputElement;
    expect([phone.type, visit.type]).toEqual(['tel', 'date']);
    fireEvent.change(phone, { target: { value: '+1 555 010 0199' } });
    fireEvent.change(visit, { target: { value: '2026-12-18' } });
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    await screen.findByText('We will be in touch.');
    expect(posted.values).toMatchObject({ phone: '+1 555 010 0199', visit: '2026-12-18' });
  });

  it('a bad phone is stopped before the request and named at the field', async () => {
    const fetchMock = mockFetch({ get: () => ok(PD), post: () => ok({ ok: true, submissionId: 'sub:1' }, 201) });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: 'call me' } });
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    expect((await screen.findAllByText(/Enter a phone number, for example/)).length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
});

describe('ADR 1323 D1: multiple choice, the radio look, link-filled hidden fields and the author\'s error text', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); window.history.replaceState(null, '', '/'); });
  const KD = { ...SCHEMA, fields: [
    { key: 'topics', label: 'Topics', type: 'multiselect', required: true, options: ['Pricing', 'Support', 'Demo'], errorMessage: 'Choose at least one topic.' },
    { key: 'size', label: 'Size', type: 'select', required: false, options: ['S', 'M'], display: 'radio' },
    { key: 'campaign', label: 'Campaign', type: 'hidden', required: false, hidden: { param: 'utm_campaign', value: 'direct' } },
    { key: 'source', label: 'Source', type: 'hidden', required: false, hidden: { value: 'fair' } },
  ] };

  it('draws a named box group and a radio group, shows nothing for hidden fields, and posts the link\'s value with the options in order', async () => {
    window.history.replaceState(null, '', '/f/form:1?utm_campaign=launch');
    let posted: { values?: Record<string, unknown> } = {};
    mockFetch({ get: () => ok(KD), post: (body) => { posted = body as typeof posted; return ok({ ok: true, submissionId: 'sub:1' }, 201); } });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    const topics = screen.getByRole('group', { name: /Topics/ });
    expect(Array.from(topics.querySelectorAll('input')).map((i) => [i.type, i.value])).toEqual([['checkbox', 'Pricing'], ['checkbox', 'Support'], ['checkbox', 'Demo']]);
    expect(screen.getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['S', 'M']);
    expect(screen.queryByText('Campaign')).toBeNull();
    expect(screen.queryByText('Source')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Demo' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Pricing' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Support' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Support' })); // ticked, then unticked
    fireEvent.click(screen.getByRole('radio', { name: 'M' }));
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    await screen.findByText('We will be in touch.');
    expect(posted.values).toMatchObject({ topics: ['Pricing', 'Demo'], size: 'M', campaign: 'launch' });
    expect(posted.values).not.toHaveProperty('source'); // a fixed value is the server's to apply
  });

  it('an unticked required group is stopped before the request, in the author\'s words', async () => {
    const fetchMock = mockFetch({ get: () => ok(KD), post: () => ok({ ok: true, submissionId: 'sub:1' }, 201) });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    expect((await screen.findAllByText('Choose at least one topic.')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/This field is required/)).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
});

/** The text a control's aria-describedby points at, as a screen reader reads it. */
const describedText = (el: HTMLElement): string => (el.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
  .map((id) => document.getElementById(id)?.textContent ?? '').join(' ');

describe('ADR 1323 D2: consent words', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });
  const words = (text: string, version: number) => ({ ...SCHEMA, fields: [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'news', label: 'Email me news', type: 'checkbox', required: false, consent: { text, version }, errorMessage: 'Not this one.' },
  ] });

  it('shows the words under the box, sends the version it showed, and never restores a tick from a draft', async () => {
    let posted: { values?: Record<string, unknown>; consentVersions?: unknown } = {};
    mockFetch({ get: () => ok(words('We email about events.', 3)), post: (body) => { posted = body as typeof posted; return ok({ ok: true, submissionId: 'sub:1' }, 201); } });
    const first = render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    const box = screen.getByRole('checkbox', { name: /Email me news/ });
    expect(describedText(box)).toBe('We email about events.');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ana' } });
    fireEvent.click(box);
    first.unmount();
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe('Ana'); // the draft came back
    expect((screen.getByRole('checkbox', { name: /Email me news/ }) as HTMLInputElement).checked).toBe(false); // the tick did not
    fireEvent.click(screen.getByRole('checkbox', { name: /Email me news/ }));
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    await screen.findByText('We will be in touch.');
    expect(posted.values).toMatchObject({ name: 'Ana', news: true });
    expect(posted.consentVersions).toEqual({ news: 3 });
  });

  it('when the words changed meanwhile, shows the new words with the box unticked and says why, keeping the other answers', async () => {
    let reads = 0;
    const posts: Array<{ consentVersions?: unknown }> = [];
    mockFetch({
      get: () => { reads += 1; return ok(reads === 1 ? words('Old words.', 1) : words('New words.', 2)); },
      post: (body) => {
        posts.push(body as { consentVersions?: unknown });
        return posts.length === 1
          ? ok({ error: { code: 'conflict' }, details: { reason: 'consent_text_changed', fields: ['news'] } }, 409)
          : ok({ ok: true, submissionId: 'sub:2' }, 201);
      },
    });
    render(<PublicFormRenderer formId="form:1" />);
    await screen.findByText('Contact us');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Bo' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Email me news/ }));
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    expect((await screen.findAllByText('The wording of this consent has changed. Read it again, and tick the box if you agree.')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Not this one.')).toBeNull(); // the author's text is for a failed check, not this
    const box = screen.getByRole('checkbox', { name: /Email me news/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(describedText(box)).toContain('New words.');
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe('Bo');
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: /submit|send/i }));
    await screen.findByText('We will be in touch.');
    expect(posts.map((p) => p.consentVersions)).toEqual([{ news: 1 }, { news: 2 }]);
  });
});

// FRM-10 (ADR-1324 P1) — the frame around the one renderer. Red when: a panel takes
// focus by itself; Escape or Close does not close it; focus is not returned; it opens
// beside the consent banner; a submission reaches the step the page belongs to.
describe('FormDisplays', () => {
  const display = (over: Partial<PageDisplay> = {}): PageDisplay => ({ formId: 'form:1', formTitle: 'Contact us', displayId: 'd1', as: 'slide-in', trigger: { kind: 'delay', seconds: 10 }, audience: 'everyone', everyDays: 30, ...over });
  const posts: Array<{ values?: unknown; context?: Record<string, string> }> = [];
  const asked: string[] = [];
  function serve(displays: PageDisplay[]): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      asked.push(url);
      if (url.endsWith('/posture')) return ok({ regime: 'opt-out' });
      if (url.includes('/public-forms/displays?')) return ok({ displays });
      if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body)) as (typeof posts)[number]); return ok({ ok: true, submissionId: 's' }, 201); }
      return ok(SCHEMA);
    }));
  }
  /** Mounts it on a page and lets the first reads settle, before any time passes. */
  async function arrive(displays: PageDisplay[], place = 'landing', wrap = (n: JSX.Element): JSX.Element => n): Promise<void> {
    serve(displays);
    render(wrap(<main tabIndex={-1}><a href="#x">A link</a><FormDisplays orgId="org-d" page="home" place={place} /></main>));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  }
  const pass = (seconds: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });
  const panel = (): HTMLElement | null => screen.queryByRole('region', { name: 'Contact us' });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    posts.length = 0; asked.length = 0;
    localStorage.clear(); sessionStorage.clear();
    __resetDisplayMemoryForTests(); __resetVisitorConsentForTests();
  });
  afterEach(() => { vi.useRealTimers(); document.querySelectorAll('.visitor-consent').forEach((n) => n.remove()); });

  it('a panel opens on time without taking focus, closes on Escape, and stays closed for the view', async () => {
    await arrive([display()]);
    const link = screen.getByRole('link', { name: 'A link' });
    link.focus();
    await pass(8);
    expect(panel()).toBeNull();
    await pass(4);
    expect(panel()).toBeTruthy();
    expect(document.activeElement).toBe(link);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(panel()).toBeNull();
    expect(document.activeElement, 'they were on the page and stay there').toBe(link);
    await pass(60);
    expect(panel()).toBeNull();
  });

  it('closing from inside returns focus to where the visitor was', async () => {
    await arrive([display({ as: 'bar' })]);
    const link = screen.getByRole('link', { name: 'A link' });
    link.focus();
    await pass(12);
    const close = screen.getByRole('button', { name: 'Close' });
    act(() => close.focus());
    fireEvent.click(close);
    await pass(1);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(link);
  });

  it('a pop-up is a modal dialog that holds focus and closes on Escape', async () => {
    await arrive([display({ as: 'popup' })]);
    await pass(12);
    const dialog = screen.getByRole('dialog', { name: 'Contact us' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('waits while the privacy choices are open, and gives way when they are reopened', async () => {
    const banner = document.createElement('section');
    banner.className = 'visitor-consent';
    document.body.append(banner);
    await arrive([display()]);
    await pass(30);
    expect(panel()).toBeNull();
    banner.remove();
    await pass(2);
    expect(panel()).toBeTruthy();
    document.body.append(banner);
    await pass(2);
    expect(panel()).toBeNull();
  });

  it('a button opens it at once and moves focus in; sending keeps the thanks and says which display it was', async () => {
    const stepSubmitted = vi.fn();
    await arrive([display({ trigger: { kind: 'button', label: 'Ask us' } })], 'landing', (n) => <FormEmbedProvider value={{ orgId: 'org-d', context: { funnelId: 'f' }, onSubmitted: stepSubmitted }}>{n}</FormEmbedProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Ask us' }));
    expect(panel()?.contains(document.activeElement)).toBe(true);
    fireEvent.change(await screen.findByLabelText(/Name/), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'ada@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(await screen.findByText('We will be in touch.')).toBeTruthy();
    expect(posts[0]?.context).toEqual({ formDisplayId: 'd1' });
    expect(stepSubmitted, 'a pop-up submission is not the step’s').not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await pass(2);
    expect(screen.queryByRole('button', { name: 'Ask us' }), 'done: not offered again').toBeNull();
    await waitFor(() => expect(document.activeElement?.tagName).toBe('MAIN'));
  });

  it('does not even ask on a checkout step', async () => {
    await arrive([display()], 'checkout');
    await pass(30);
    expect(panel()).toBeNull();
    expect(asked.filter((u) => u.includes('/displays?'))).toEqual([]);
  });
});

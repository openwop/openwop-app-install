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
import { fireEvent, render, screen } from '@testing-library/react';
import { PublicFormRenderer } from '../render/PublicFormRenderer.js';
import { FormEmbedProvider } from '../render/embedContext.js';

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

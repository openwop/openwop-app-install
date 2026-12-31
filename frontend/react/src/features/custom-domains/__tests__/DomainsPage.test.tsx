/**
 * ADR 0906 P4 — the HTTPS axis on the domains page.
 *
 *  - `dnsRecordsFor` is the ONE derivation of the records a domain needs:
 *    ownership TXT always; the certificate CNAME once the server has it; a
 *    routing CNAME for a subdomain, an A record for a root domain (never a
 *    CNAME at the apex), and the other form as the alternative when the apex
 *    guess may be wrong;
 *  - the page shows the HTTPS chip and a plain-language issue, "Check again"
 *    only where it can change something, force-remove only after 3 failed
 *    releases, a manual deployment as operator-managed, and an unready edge as
 *    a warning (never hidden);
 *  - ADR 1030 P2: the site-brand card offers only the brands with an app
 *    identity, saves the choice (and `null` for the default look), says how to
 *    get one when there is none, and a failed read is announced with a retry,
 *    never shown as "no brand" (ADR 0598).
 *
 * Sabotage-witnessed (wave 55/56 probes, each red here): the apex rule moved
 * (3 labels); an apex with no LB IP falling back to a CNAME; the alternative
 * dropped; the certificate record dropped; a manual provider treated as gcp;
 * `active` added to, or `awaiting_dns` / `provisioning` removed from, the
 * retryable set; retry called without the hostname; the force-remove threshold
 * moved either way; Delete enabled while releasing; the unready-edge warning
 * hidden; a raw issue code shown. Re-probed in wave 107 (`w107g2-dom-*`), plus the
 * site styles (ADR 1363): the shared-brand warning, the version sent with a save,
 * choices kept after a refused publish, and a failed read shown as an empty choice.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { addDomain, listOrgs, listDomainPage, retryDomain, forceRemoveDomain, getSiteLook, saveSiteLookDraft, publishSiteLook, discardSiteLookDraft, listPages, useFeatureAccess, toast } = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof import('../domainsClient.js').listOrgs>(),
  listDomainPage: vi.fn<typeof import('../domainsClient.js').listDomainPage>(),
  addDomain: vi.fn<typeof import('../domainsClient.js').addDomain>(),
  retryDomain: vi.fn<typeof import('../domainsClient.js').retryDomain>(),
  forceRemoveDomain: vi.fn<typeof import('../domainsClient.js').forceRemoveDomain>(),
  getSiteLook: vi.fn<typeof import('../domainsClient.js').getSiteLook>(async () => ({ version: 0, live: { brandId: null, style: {} }, draft: null, canUndo: false, brands: [] })),
  saveSiteLookDraft: vi.fn<typeof import('../domainsClient.js').saveSiteLookDraft>(),
  publishSiteLook: vi.fn<typeof import('../domainsClient.js').publishSiteLook>(),
  discardSiteLookDraft: vi.fn<typeof import('../domainsClient.js').discardSiteLookDraft>(),
  listPages: vi.fn<typeof import('../../cms/cmsClient.js').listPages>(async () => []),
  useFeatureAccess: vi.fn((_id: string) => makeFeatureAccess({ enabled: true, loading: false })),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../domainsClient.js', async (orig) => ({
  ...(await orig<typeof import('../domainsClient.js')>()),
  addDomain, listOrgs, listReadableOrgs: listOrgs, listDomainPage, retryDomain, forceRemoveDomain, getSiteLook, saveSiteLookDraft, publishSiteLook, discardSiteLookDraft,
}));
vi.mock('../../cms/cmsClient.js', async (orig) => ({ ...(await orig<typeof import('../../cms/cmsClient.js')>()), listPages }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureAccess,
}));
vi.mock('../../../ui/toast.js', () => ({ toast }));
vi.mock('../../../ui/confirm.js', () => ({ confirm: vi.fn(async () => true) }));

import { DomainsPage } from '../DomainsPage.js';
import { SiteStylesPage } from '../SiteStylesPage.js';
import { dnsRecordsFor, SiteLookDraftMovedError, SiteLookMovedError, type CustomDomain, type EdgeSummary } from '../domainsClient.js';

const GCP: EdgeSummary = { provider: 'gcp-certificate-manager', ready: true, lbIp: '203.0.113.7', edgeHostname: 'edge.example.net' };
const base = (hostname: string, extra: Partial<CustomDomain> = {}): CustomDomain => ({
  hostname, orgId: 'o1', status: 'live', verificationToken: 'owp-verify=abc', createdAt: '2026-10-01T00:00:00.000Z', ...extra,
});
const CERT = { type: 'CNAME' as const, name: '_acme-challenge_owp-cd-1.shop.example.com', value: 'owp-cd-1.authorize.certificatemanager.goog', purpose: 'certificate' as const };

const rights = vi.hoisted(() => ({ scopes: null as string[] | null }));
vi.mock('../../../client/useEffectiveAccess.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), useOrgEffectiveAccess: () => (rights.scopes ? { roles: [], basis: 'member', scopes: rights.scopes } : null) }));

describe('dnsRecordsFor', () => {
  it('a subdomain gets TXT + certificate CNAME + routing CNAME, with the A record as the alternative', () => {
    const out = dnsRecordsFor(base('shop.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'awaiting_dns', checkedAt: '', dnsAuthRecord: CERT } }), GCP);
    expect(out.records.map((r) => `${r.purpose}:${r.type}`)).toEqual(['ownership:TXT', 'certificate:CNAME', 'routing:CNAME']);
    expect(out.records[0]).toMatchObject({ name: '_openwop-verify.shop.example.com', value: 'owp-verify=abc' });
    expect(out.records[2]!.value).toBe('edge.example.net');
    expect(out.alternative).toMatchObject({ type: 'A', value: '203.0.113.7' });
  });

  it('a root domain gets an A record and never a CNAME', () => {
    const out = dnsRecordsFor(base('example.com'), GCP);
    expect(out.records.map((r) => r.type)).toEqual(['TXT', 'A']);
    expect(out.alternative).toBeUndefined();
  });

  it('a root domain with no LB IP gets no routing record rather than a CNAME', () => {
    const out = dnsRecordsFor(base('example.com'), { provider: 'gcp-certificate-manager', ready: true, edgeHostname: 'edge.example.net' });
    expect(out.records.map((r) => r.type)).toEqual(['TXT']);
  });

  it('ADR 0940: with only an edge hostname set, a subdomain routes by CNAME to it (no IP ⇒ no A alternative)', () => {
    const out = dnsRecordsFor(base('shop.example.com'), { provider: 'gcp-certificate-manager', ready: true, edgeHostname: 'pages.example.net' });
    expect(out.records.find((r) => r.purpose === 'routing')).toEqual({ type: 'CNAME', name: 'shop.example.com', value: 'pages.example.net', purpose: 'routing' });
    expect(out.alternative).toBeUndefined();
  });

  it('ADR 0940: an apex never gets a CNAME, even with an edge hostname set', () => {
    const out = dnsRecordsFor(base('example.com'), GCP);
    expect(out.records.filter((r) => r.purpose === 'routing')).toEqual([{ type: 'A', name: 'example.com', value: '203.0.113.7', purpose: 'routing' }]);
  });

  it('manual, or nothing configured: ownership only', () => {
    expect(dnsRecordsFor(base('shop.example.com'), { provider: 'manual', ready: true }).records.map((r) => r.purpose)).toEqual(['ownership']);
    expect(dnsRecordsFor(base('shop.example.com'), null).records.map((r) => r.purpose)).toEqual(['ownership']);
  });
});

const mount = async (domains: CustomDomain[], edge: EdgeSummary | null): Promise<void> => {
  listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  listDomainPage.mockResolvedValue({ domains, edge });
  render(<MemoryRouter><DomainsPage /></MemoryRouter>);
  await act(async () => {});
  await act(async () => {});
};

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  // Reset the client mocks' RETURNS too (clearAllMocks keeps a resolved value
  // from one case into the next); useFeatureAccess / confirm keep their impls.
  for (const m of [listOrgs, listDomainPage, retryDomain, forceRemoveDomain]) m.mockReset();
  // vitest 4 `mockReset` restores the impl given to `vi.fn(impl)`, so a case's
  // look never leaks into the next one.
  for (const m of [getSiteLook, saveSiteLookDraft, publishSiteLook, discardSiteLookDraft]) m.mockReset();
});

describe('DomainsPage — adding a domain (issue 5921)', () => {
  it('opens from the header button; a refusal stays in the dialog, a good add closes it', async () => {
    await mount([base('shop.example.com')], GCP);
    expect(screen.queryByLabelText('Hostname'), 'no form sits above the list').toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add domain' }));
    const dialog = screen.getByRole('dialog', { name: 'Add domain' });
    const send = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Add domain' });
    expect(send.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Hostname'), { target: { value: ' new.example.com ' } });
    addDomain.mockRejectedValueOnce(new Error('That hostname is taken.'));
    await act(async () => { fireEvent.click(send); });
    expect(within(dialog).getByText('That hostname is taken.')).toBeTruthy();
    addDomain.mockResolvedValueOnce(base('new.example.com'));
    await act(async () => { fireEvent.click(send); });
    expect(addDomain).toHaveBeenLastCalledWith('o1', 'new.example.com');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(listDomainPage, 'the list is read again').toHaveBeenCalledTimes(2);
  });
});

describe('DomainsPage — HTTPS axis', () => {
  it('manual: an operator-managed chip, no Check again, and the operator copy', async () => {
    await mount([base('shop.example.com')], { provider: 'manual', ready: true });
    expect(screen.getByText('Operator-managed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Check HTTPS again/ })).toBeNull();
    expect(screen.getByText(/platform team issues the HTTPS certificate/)).toBeTruthy();
    expect(screen.queryByText(/configured by your operator/)).toBeNull(); // ADR 0940 P1: the stale copy is gone
  });

  it('gcp: the TLS chip, a plain-language issue, and Check again calls retry', async () => {
    retryDomain.mockResolvedValue(base('shop.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'awaiting_dns', checkedAt: '' } }));
    await mount([base('shop.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'failed', checkedAt: '', issue: { reason: 'dns_not_configured', detail: 'x' } } })], GCP);
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText(/CNAME was not found after 24 hours/)).toBeTruthy();
    expect(screen.queryByText(/platform team issues/)).toBeNull();
    expect(screen.getByText(/HTTPS turns Active before you move traffic/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check HTTPS again for shop.example.com' })); });
    expect(retryDomain).toHaveBeenCalledWith('o1', 'shop.example.com');
  });

  it('an unknown issue reason reads as plain language, never as the raw code', async () => {
    await mount([base('shop.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'awaiting_dns', checkedAt: '', issue: { reason: 'WEIRD_CODE', detail: 'd' } } })], GCP);
    expect(screen.getByText(/reported a problem/)).toBeTruthy();
    expect(screen.queryByText('WEIRD_CODE')).toBeNull();
  });

  it('an active certificate offers no Check again; a provisioning one does', async () => {
    await mount([
      base('shop.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'active', checkedAt: '' } }),
      base('new.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'provisioning', checkedAt: '' } }),
    ], GCP);
    expect(screen.getByText('Active')).toBeTruthy();
    // Positive signal first: the provisioning row offers it, so the absence
    // below is about `active`, not about the button never rendering.
    expect(screen.getByRole('button', { name: 'Check HTTPS again for new.example.com' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check HTTPS again for shop.example.com' })).toBeNull();
  });

  it('force remove appears only after 3 failed releases', async () => {
    await mount([
      base('a.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'releasing', releaseIntent: 'delete', releaseAttempts: 2, checkedAt: '' } }),
      base('b.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'releasing', releaseIntent: 'delete', releaseAttempts: 3, checkedAt: '' } }),
    ], GCP);
    expect(screen.queryByRole('button', { name: 'Force remove a.example.com' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete domain a.example.com' }).disabled).toBe(true);
    forceRemoveDomain.mockResolvedValue(undefined);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Force remove b.example.com' })); });
    expect(forceRemoveDomain).toHaveBeenCalledWith('o1', 'b.example.com');
  });

  it('an unready edge is a visible warning with its reason', async () => {
    await mount([base('shop.example.com')], { provider: 'gcp-certificate-manager', ready: false, reason: 'OPENWOP_CUSTOM_DOMAIN_CERT_MAP is not set' });
    expect(screen.getByText(/HTTPS certificates are not being issued/)).toBeTruthy();
    expect(screen.getByText(/CERT_MAP is not set/)).toBeTruthy();
  });

  it('the DNS records disclosure lists each record with its own copy button', async () => {
    await mount([base('shop.example.com', { edge: { provider: 'gcp-certificate-manager', tls: 'awaiting_dns', checkedAt: '', dnsAuthRecord: CERT } })], GCP);
    const details = screen.getByText('Show DNS records (3)').closest('details')!;
    const d = within(details);
    expect(d.getByText('owp-verify=abc')).toBeTruthy();
    expect(d.getByText(CERT.value)).toBeTruthy();
    expect(d.getByText('edge.example.net')).toBeTruthy();
    expect(d.getAllByRole('button', { name: /^Copy the / })).toHaveLength(4); // 3 records + the A alternative
    // awaiting_dns is retryable: the records were just shown, so Check again is offered.
    expect(screen.getByRole('button', { name: 'Check HTTPS again for shop.example.com' })).toBeTruthy();
  });
});

const LOOK: import('../domainsClient.js').SiteLookView = {
  version: 3, live: { brandId: 'brand:green', style: {} }, draft: null, canUndo: true,
  brands: [{ id: 'brand:green', name: 'Green', theme: { accentSeed: '#ffee88' }, otherSites: 1 }, { id: 'brand:plain', name: 'Voice only', theme: {}, otherSites: 0 }],
};

describe('DomainsPage — site styles (ADR 1363)', () => {
  it('offers every brand, says who else a colour changes, and publishes what is on screen', async () => {
    getSiteLook.mockResolvedValue(LOOK);
    saveSiteLookDraft.mockResolvedValue({ ...LOOK, draft: { brandId: 'brand:green', theme: {}, style: { button: 'pill' }, baseVersion: 3, savedAt: 'mine' } });
    publishSiteLook.mockResolvedValue({ ...LOOK, version: 4, live: { brandId: 'brand:green', style: { button: 'pill' } } });
    await mount([], null);
    const brand = screen.getByLabelText<HTMLSelectElement>('Brand');
    expect([...brand.options].map((o) => o.textContent)).toEqual(['No brand', 'Green', 'Voice only']);
    expect(screen.getByText(/which 1 other site also uses/)).toBeTruthy();
    expect(screen.getByText(/slightly different shade of this colour/)).toBeTruthy();
    // The brands' colours are offered, not this app's own.
    expect(screen.getByRole('button', { name: 'Green' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Voice only' })).toBeNull();
    // Fonts and buttons first; the finer choices wait, folded.
    const more = screen.getByText('More choices').closest('details');
    expect(more?.open).toBe(false);
    expect(more?.querySelectorAll('select')).toHaveLength(8);
    expect(more?.contains(screen.getByLabelText('Buttons'))).toBe(false);
    const publish = screen.getByRole<HTMLButtonElement>('button', { name: 'Publish styles' });
    expect(publish.disabled, 'nothing to publish yet').toBe(true);
    fireEvent.change(screen.getByLabelText('Buttons'), { target: { value: 'pill' } });
    await act(async () => { fireEvent.click(publish); });
    expect(saveSiteLookDraft).toHaveBeenCalledWith('o1', { brandId: 'brand:green', theme: { accentSeed: '#ffee88' }, style: { button: 'pill' } }, 3);
    expect(publishSiteLook).toHaveBeenCalledWith('o1', 3, 'mine');
    expect(toast.success.mock.calls).toEqual([['Published. Your site has the new look.']]);
    expect(screen.queryByText(/Visitors see plain pages for now/)).toBeNull();
  });

  // ADR 1377 item 8. Sabotage: offer Publish to a writer; lock the reviewer out of it; save again before it.
  it('a writer prepares the styles, a reviewer puts the waiting draft live, a reader looks', async () => {
    const buttons = () => ['Publish styles', 'Save draft', 'Undo last publish'].map((name) => screen.queryByRole<HTMLButtonElement>('button', { name })).map((b) => b !== null && !b.disabled);
    const waiting = { ...LOOK, draft: { brandId: 'brand:green', theme: {}, style: { button: 'square' }, baseVersion: 3, savedAt: 'a' } };
    getSiteLook.mockResolvedValue(waiting);
    publishSiteLook.mockResolvedValue(LOOK); saveSiteLookDraft.mockClear(); publishSiteLook.mockClear();
    const as = async (...scopes: string[]): Promise<void> => { cleanup(); rights.scopes = ['workspace:read', ...scopes]; await mount([], null); };
    try {
      await as('workspace:write');
      fireEvent.change(screen.getByLabelText('Buttons'), { target: { value: 'pill' } });
      expect(buttons()).toEqual([false, true, false]);
      expect(screen.getByText(/Someone who may publish puts them live/)).toBeTruthy();
      await as();
      expect(buttons()).toEqual([false, false, false]);
      expect(screen.getByLabelText<HTMLSelectElement>('Buttons').matches(':disabled')).toBe(true);
      expect(screen.getByText(/needs the right to write/)).toBeTruthy();
      await as('host:content:publish');
      expect(screen.getByLabelText<HTMLSelectElement>('Buttons').matches(':disabled')).toBe(true);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
      expect([saveSiteLookDraft.mock.calls.length, publishSiteLook.mock.lastCall]).toEqual([0, ['o1', 3, 'a']]);
    } finally { rights.scopes = null; }
  });

  // Sabotage: publish without `savedAt`; keep the old choices on screen after `draft_moved`.
  it('a waiting draft that changed is not put live: the new one is shown first', async () => {
    const draft = (button: string, savedAt: string) => ({ ...LOOK, draft: { brandId: 'brand:green', theme: {}, style: { button }, baseVersion: 3, savedAt } });
    getSiteLook.mockResolvedValueOnce(draft('square', 'a')).mockResolvedValue(draft('pill', 'b'));
    publishSiteLook.mockReset().mockRejectedValueOnce(new SiteLookDraftMovedError('moved')).mockResolvedValue(LOOK);
    const publish = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    rights.scopes = ['workspace:read', 'host:content:publish'];
    try {
      await mount([], null);
      expect(screen.getByLabelText<HTMLSelectElement>('Buttons').value).toBe('square');
      await publish();
      expect(screen.getByLabelText<HTMLSelectElement>('Buttons').value).toBe('pill');
      expect(screen.getAllByText(/Someone saved or published other choices after you opened this page/).length).toBeGreaterThan(0);
      await publish();
      expect(publishSiteLook.mock.calls).toEqual([['o1', 3, 'a'], ['o1', 3, 'b']]);
    } finally { rights.scopes = null; }
  });

  // Sabotage: let a link to a site that is not theirs fall back to the first one.
  it('Site styles opens the site a link names, and says so when it is not theirs', async () => {
    const open = async (query: string): Promise<void> => {
      cleanup(); getSiteLook.mockReset().mockResolvedValue(LOOK);
      listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }, { orgId: 'o2', name: 'Bakery' }]);
      render(<MemoryRouter initialEntries={[`/cms/styles${query}`]}><SiteStylesPage /></MemoryRouter>);
      await act(async () => {}); await act(async () => {});
    };
    await open('?org=o2');
    expect(getSiteLook.mock.calls).toEqual([['o2']]);
    expect(screen.getByRole('link', { name: 'Pages' }).getAttribute('href')).toBe('/cms?org=o2');
    await open('?org=not-theirs');
    expect(screen.getAllByText('You don’t have access to this website').length).toBeGreaterThan(0);
    expect(getSiteLook).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Buttons')).toBeNull();
    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Organization' }), { target: { value: 'o1' } }); });
    expect(getSiteLook.mock.calls).toEqual([['o1']]);
  });

  it('where designed pages are off, says so and never claims the site changed', async () => {
    const access = (off: Parameters<typeof makeFeatureAccess>[0]): void => { useFeatureAccess.mockImplementation((id) => makeFeatureAccess(id === 'custom-domains.designed-pages' ? off : { enabled: true, loading: false })); };
    access({ enabled: false, loading: false });
    try {
      getSiteLook.mockResolvedValue(LOOK);
      saveSiteLookDraft.mockResolvedValue(LOOK);
      publishSiteLook.mockResolvedValue({ ...LOOK, version: 4, live: { brandId: null, style: {} } });
      await mount([], null);
      expect(screen.getByText(/Visitors see plain pages for now.*“Designed pages on custom domains” is off/)).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Brand'), { target: { value: '' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
      expect(saveSiteLookDraft).toHaveBeenCalledWith('o1', { brandId: null, theme: {}, style: {} }, 3);
      expect(toast.success.mock.calls).toEqual([['Saved. Visitors will see these styles once “Designed pages on custom domains” is on.']]);
      cleanup();
      access({ enabled: false, loading: false, resolutionFailed: true });
      await mount([], null);
      expect(screen.queryByText(/Visitors see plain pages for now/), 'a failed read is not an off').toBeNull();
    } finally { useFeatureAccess.mockImplementation(() => makeFeatureAccess({ enabled: true, loading: false })); }
  });

  it('offers the fonts by name, for headings and for text', async () => {
    getSiteLook.mockResolvedValue(LOOK); saveSiteLookDraft.mockResolvedValue(LOOK); publishSiteLook.mockResolvedValue(LOOK);
    await mount([], null);
    const heading = screen.getByLabelText<HTMLSelectElement>('Heading font');
    expect([...heading.options].map((o) => o.textContent)).toEqual(['Standard', 'Inter', 'Source Sans 3', 'Work Sans', 'Manrope', 'Source Serif 4', 'Lora', 'Playfair Display', 'Fraunces']);
    fireEvent.change(heading, { target: { value: 'lora' } });
    fireEvent.change(screen.getByLabelText('Text font'), { target: { value: 'inter' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    expect(saveSiteLookDraft.mock.lastCall?.[1].style).toMatchObject({ headingFont: 'lora', bodyFont: 'inter' });
  });

  it('where design is locked, no choice can be changed, the colour included', async () => {
    getSiteLook.mockResolvedValue({ ...LOOK, mayDesign: false });
    await mount([], null);
    const controls = [...document.querySelectorAll<HTMLInputElement>('.site-look input, .site-look select, .site-look button')];
    expect(controls.length).toBeGreaterThan(8);
    expect(controls.filter((x) => !x.disabled).map((x) => x.outerHTML)).toEqual([]);
  });

  it('keeps the choices and says so when somebody else published meanwhile', async () => {
    getSiteLook.mockResolvedValueOnce(LOOK).mockResolvedValue({ ...LOOK, version: 9 });
    saveSiteLookDraft.mockRejectedValueOnce(new SiteLookMovedError('moved'));
    publishSiteLook.mockResolvedValue({ ...LOOK, version: 10 });
    await mount([], null);
    fireEvent.change(screen.getByLabelText('Page width'), { target: { value: 'wide' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    expect(screen.getByText(/Someone else published a different look/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLSelectElement>('Page width').value).toBe('wide');
    saveSiteLookDraft.mockResolvedValue({ ...LOOK, version: 9 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    expect(saveSiteLookDraft).toHaveBeenLastCalledWith('o1', expect.objectContaining({ style: { width: 'wide' } }), 9);
  });

  // Sabotage: discard the draft on `live_moved`; keep the old choices of someone who changed nothing.
  it('after another publish the waiting draft is read again, never thrown away', async () => {
    const draft = (button: string, savedAt: string, version: number) => ({ ...LOOK, version, draft: { brandId: 'brand:green', theme: {}, style: { button }, baseVersion: version, savedAt } });
    const publish = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    try {
      // The reviewer, who may not write, and someone who may.
      for (const scopes of [['workspace:read', 'host:content:publish'], ['workspace:read', 'workspace:write', 'host:content:publish']]) {
        cleanup();
        rights.scopes = scopes;
        getSiteLook.mockReset().mockResolvedValueOnce(draft('square', 'a', 3)).mockResolvedValue(draft('pill', 'b', 4));
        publishSiteLook.mockReset().mockRejectedValueOnce(new SiteLookMovedError('moved')).mockResolvedValue(LOOK);
        discardSiteLookDraft.mockReset().mockResolvedValue({ ...LOOK, version: 4 });
        await mount([], null);
        await publish();
        expect(discardSiteLookDraft).not.toHaveBeenCalled();
        expect(screen.getByLabelText<HTMLSelectElement>('Buttons').value).toBe('pill');
        expect(screen.getAllByText(/Someone saved or published other choices/).length).toBeGreaterThan(0);
        await publish();
        expect(publishSiteLook.mock.calls).toEqual([['o1', 3, 'a'], ['o1', 4, 'b']]);
      }
    } finally { rights.scopes = null; }
  });

  // Sabotage: discard without saying which draft was on screen.
  it('discards only the draft that was on screen, and shows a newer one instead', async () => {
    const draft = (button: string, savedAt: string) => ({ ...LOOK, draft: { brandId: 'brand:green', theme: {}, style: { button }, baseVersion: LOOK.version, savedAt } });
    getSiteLook.mockReset().mockResolvedValueOnce(draft('square', 'a')).mockResolvedValue(draft('pill', 'b'));
    discardSiteLookDraft.mockReset().mockRejectedValueOnce(new SiteLookDraftMovedError('moved')).mockResolvedValue(LOOK);
    await mount([], null);
    const discard = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard draft' })); });
    await discard();
    expect(screen.getByLabelText<HTMLSelectElement>('Buttons').value).toBe('pill');
    expect(screen.getAllByText(/Someone saved or published other choices/).length).toBeGreaterThan(0);
    await discard();
    expect(discardSiteLookDraft.mock.calls).toEqual([['o1', 'a'], ['o1', 'b']]);
  });

  // Sabotage: drop the `baseVersion` condition; never look for a newer draft.
  it('says what is live before a draft from an earlier look is published, and that a newer draft waits', async () => {
    const draft = { brandId: 'brand:plain', theme: {}, style: {}, baseVersion: 3, savedAt: 'a' };
    const replaced = /Brand on the live site now: Green\. If you publish/, latest = /The latest are shown now/;
    getSiteLook.mockResolvedValue({ ...LOOK, version: 4, draft });
    await mount([], null);
    expect(screen.getAllByText(replaced).length, 'opened fresh').toBeGreaterThan(0);
    cleanup();
    getSiteLook.mockReset().mockResolvedValueOnce({ ...LOOK, draft }).mockResolvedValue({ ...LOOK, version: 4, draft });
    publishSiteLook.mockReset().mockRejectedValueOnce(new SiteLookMovedError('moved'));
    await mount([], null);
    expect(screen.queryByText(replaced), 'nothing changed yet').toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    expect(screen.getAllByText(replaced).length, 'after the refusal').toBeGreaterThan(0);
    expect(screen.queryByText(latest)).toBeNull();
    cleanup();
    getSiteLook.mockReset().mockResolvedValueOnce(LOOK).mockResolvedValue({ ...LOOK, version: 4, draft: { ...draft, baseVersion: 4, savedAt: 'b' } });
    saveSiteLookDraft.mockReset().mockRejectedValueOnce(new SiteLookMovedError('moved'));
    await mount([], null);
    fireEvent.change(screen.getByLabelText('Page width'), { target: { value: 'wide' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    expect(screen.getAllByText(/a newer saved draft is waiting too/).length).toBeGreaterThan(0);
    expect(screen.getByLabelText<HTMLSelectElement>('Page width').value).toBe('wide');
  });

  it('a look in a release waits for it, and a refusal never throws the draft away (ADR 1366)', async () => {
    const release = { releaseId: 'r1', name: 'Spring' };
    getSiteLook.mockResolvedValueOnce(LOOK).mockResolvedValue({ ...LOOK, release });
    // Another tab put it in a release; the real client reads the refusal.
    const real = await vi.importActual<typeof import('../domainsClient.js')>('../domainsClient.js');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'conflict', message: 'x', details: { reason: 'in_release' } }), { status: 409 })));
    saveSiteLookDraft.mockResolvedValue(LOOK);
    publishSiteLook.mockImplementation(real.publishSiteLook);
    await mount([], null);
    fireEvent.change(screen.getByLabelText('Page width'), { target: { value: 'wide' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish styles' })); });
    vi.unstubAllGlobals();
    expect(discardSiteLookDraft).not.toHaveBeenCalled();
    expect(screen.getByText(/goes live with the release “Spring”/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the release' }).getAttribute('href')).toBe('/cms/releases/o1/r1');
    expect(screen.getByLabelText<HTMLSelectElement>('Page width').value).toBe('wide');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Publish styles' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save draft' }).disabled).toBe(false);
  });

  it('a failed read is announced with a way to try again, never shown as an empty choice', async () => {
    getSiteLook.mockRejectedValueOnce(new Error('down'));
    await mount([], null);
    expect(screen.getByText('The site styles could not be read')).toBeTruthy();
    expect(screen.queryByLabelText('Brand')).toBeNull();
    getSiteLook.mockResolvedValueOnce(LOOK);
    const retries = screen.getAllByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(retries[retries.length - 1]!); });
    expect(screen.getByLabelText('Brand')).toBeTruthy();
  });
});

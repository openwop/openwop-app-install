/** ADR 0955 — mounted real pages/client, only HTTP and feature discovery replaced.
 * No counter mock; unavailable and over-limit states cannot create/update SMS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import i18n from '../../../i18n/index.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { EmailTemplate } from '../emailClient.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));
import { EmailPage } from '../EmailPage.js';
import { EmailTemplateDetailPage } from '../EmailTemplateDetailPage.js';

const O = 'sms-owned';
const TEMPLATE = 'sms-owned-template';
let stored: EmailTemplate;
const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
const unexpected: string[] = [];
function json(value: unknown): Response { return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } }); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
const label = (key: string): string => i18n.t(`email:${key}`);
const countHint = (count: number): string => i18n.t('email:smsHint', { count });
beforeEach(async () => {
  localStorage.clear();
  writes.length = 0; unexpected.length = 0;
  stored = { templateId: TEMPLATE, orgId: O, name: 'Synthetic owned SMS', subject: '', body: 'Reply STOP', format: 'sms', version: 1, createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z' };
  await i18n.loadNamespaces('email');
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input), 'https://app.example.test').pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const base = `/host/openwop-app/email/orgs/${O}`;
    if (method === 'GET') {
      if (path.endsWith('/host/openwop-app/orgs')) return json({ orgs: [{ orgId: O, name: 'Synthetic owned org' }] });
      if (path.endsWith(`${base}/templates`)) return json({ templates: [stored] });
      if (path.endsWith(`${base}/templates/${TEMPLATE}/versions`)) return json({ versions: [] });
      if (path.endsWith(`${base}/templates/${TEMPLATE}`)) return json(stored);
      if (path.endsWith(`${base}/campaigns`)) return json({ campaigns: [] });
      if (path.endsWith(`${base}/topics`)) return json({ topics: [], max: 20 });
      if (path.endsWith(`${base}/settings`)) return json({ senderAddress: 'synthetic@example.test', configured: true });
      if (path.endsWith(`${base}/provider-status`)) return json({ providers: [], defaultProvider: null, senderAddress: null });
      if (path.endsWith(`${base}/deliverability`)) return json({ state: null, window: { sent: 0, hardBounces: 0, complaints: 0 }, thresholds: { minSends: 500, complaintRate: 0.001, hardBounceRate: 0.02 }, canResume: false });
    }
    if ((method === 'POST' && path.endsWith(`${base}/templates`)) || (method === 'PATCH' && path.endsWith(`${base}/templates/${TEMPLATE}`))) {
      if (typeof init?.body !== 'string') throw new Error('Template write must have its actual JSON body');
      const body: unknown = JSON.parse(init.body);
      if (!isRecord(body)) throw new Error('Object template body required');
      writes.push({ method, path, body });
      if (typeof body.body !== 'string' || typeof body.name !== 'string' || typeof body.subject !== 'string') throw new Error('Actual template fields required');
      if (body.format !== 'text' && body.format !== 'markdown' && body.format !== 'sms') throw new Error('Actual template format required');
      stored = { ...stored, name: body.name, subject: body.subject, body: body.body, format: body.format, version: method === 'POST' ? 1 : (stored.version ?? 1) + 1 };
      return json(stored);
    }
    unexpected.push(`${method} ${path}`);
    throw new Error(`Unexpected synthetic HTTP route: ${method} ${path}`);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  expect(unexpected).toEqual([]);
});
function mount(kind: 'create' | 'detail') {
  return render(<MemoryRouter initialEntries={[kind === 'create' ? `/email?org=${O}` : `/email/templates/${TEMPLATE}?org=${O}`]}>
    <Routes><Route path="/email" element={<EmailPage />} /><Route path="/email/templates/:templateId" element={<EmailTemplateDetailPage />} /></Routes>
  </MemoryRouter>);
}
async function bodyField(kind: 'create' | 'detail'): Promise<HTMLElement> {
  if (kind === 'create') {
    fireEvent.change(await screen.findByRole('combobox', { name: label('editorFormatLabel') }), { target: { value: 'sms' } });
    fireEvent.change(screen.getByRole('textbox', { name: label('templateNameLabel') }), { target: { value: 'Synthetic SMS draft' } });
  }
  return screen.findByRole('textbox', { name: label(kind === 'create' ? 'bodyLabel' : 'editorBodyLabel') });
}
const action = (kind: 'create' | 'detail'): HTMLElement => screen.getByRole('button', { name: kind === 'create' ? label('newTemplate') : i18n.t('common:save') });
async function withoutSegmenter(run: () => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  if (!descriptor) throw new Error('Native positive capability required');
  Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
  try { await run(); }
  finally { cleanup(); Object.defineProperty(Intl, 'Segmenter', descriptor); }
}

describe('ADR 0955 SMS editor admission through actual HTTP clients', () => {
  it.each(['create', 'detail'] as const)('%s: missing native support is visible and cannot write', async (kind) => {
    await withoutSegmenter(async () => {
      mount(kind);
      fireEvent.change(await bodyField(kind), { target: { value: 'Reply STOP' } });
      expect(await screen.findByText(label('smsCountUnavailable'))).toBeTruthy();
      expect(action(kind)).toHaveProperty('disabled', true);
      fireEvent.click(action(kind));
      expect(writes).toEqual([]);
      expect(stored.body).toBe('Reply STOP');
      expect(stored.version).toBe(1);
    });
  });

  it.each(['create', 'detail'] as const)('%s: oversize grapheme stays an editable unavailable draft', async (kind) => {
    mount(kind);
    const field = await bodyField(kind);
    const body = 'STOP ' + 'e' + '\u0301'.repeat(70);
    fireEvent.change(field, { target: { value: body } });
    expect(await screen.findByText(label('smsCountUnavailable'))).toBeTruthy();
    expect(field).toHaveProperty('value', body);
    expect(action(kind)).toHaveProperty('disabled', true);
    fireEvent.click(action(kind));
    expect(writes).toEqual([]);
    expect(stored.body).toBe('Reply STOP');
  });

  it.each(['create', 'detail'] as const)('%s: actual eleven parts have an accurate limit message and cannot write', async (kind) => {
    mount(kind);
    fireEvent.change(await bodyField(kind), { target: { value: 'A'.repeat(1526) + ' STOP' } });
    expect(await screen.findByText(i18n.t('email:smsCountTooLong', { count: 11 }))).toBeTruthy();
    expect(action(kind)).toHaveProperty('disabled', true);
    fireEvent.click(action(kind));
    expect(writes).toEqual([]);
  });

  it.each(['create', 'detail'] as const)('%s: retained enabled action rechecks capability before HTTP', async (kind) => {
    mount(kind);
    fireEvent.change(await bodyField(kind), { target: { value: 'Reply STOP' } });
    expect(await screen.findByText(countHint(1))).toBeTruthy();
    const button = action(kind);
    expect(button).toHaveProperty('disabled', false);
    // Real public capability changes after render: no DOM/private state patch.
    const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    if (!descriptor) throw new Error('Native positive capability required');
    Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
    try { fireEvent.click(button); expect(writes).toEqual([]); }
    finally { Object.defineProperty(Intl, 'Segmenter', descriptor); }
    fireEvent.click(button);
    await waitFor(() => expect(writes).toHaveLength(1));
    if (kind === 'create') await waitFor(() => expect(screen.getByRole('textbox', { name: label('bodyLabel') })).toHaveProperty('value', ''));
    else expect(await screen.findByText(i18n.t('email:versionChip', { version: 2 }))).toBeTruthy();
    expect(writes[0]?.method).toBe(kind === 'create' ? 'POST' : 'PATCH');
    expect(writes[0]?.body.body).toBe('Reply STOP');
  });

  it.each(['create', 'detail'] as const)('%s: measured extensions and combining bytes are saved without normalization', async (kind) => {
    mount(kind);
    const raw = '  STOP ^{}€ e\u0301\n  ';
    fireEvent.change(await bodyField(kind), { target: { value: raw } });
    expect(await screen.findByText(countHint(1))).toBeTruthy();
    expect(action(kind)).toHaveProperty('disabled', false);
    fireEvent.click(action(kind));
    await waitFor(() => expect(writes).toHaveLength(1));
    if (kind === 'create') await waitFor(() => expect(screen.getByRole('textbox', { name: label('bodyLabel') })).toHaveProperty('value', ''));
    else expect(await screen.findByText(i18n.t('email:versionChip', { version: 2 }))).toBeTruthy();
    // The create flow's historical trim is conserved; detail preserves every textarea byte.
    const expected = kind === 'create' ? raw.trim() : raw;
    expect(writes[0]?.body.body).toBe(expected);
    expect(stored.body).toBe(expected);
    expect(stored.body.includes('e\u0301')).toBe(true);
    expect(writes[0]?.body.expectedVersion).toBe(kind === 'detail' ? 1 : undefined);
  });

  it('non-SMS template creation still works without native segmentation', async () => {
    await withoutSegmenter(async () => {
      mount('create');
      fireEvent.change(await screen.findByRole('textbox', { name: label('templateNameLabel') }), { target: { value: 'Synthetic plain text' } });
      fireEvent.change(screen.getByRole('textbox', { name: label('subjectLabel') }), { target: { value: 'Synthetic subject' } });
      fireEvent.change(screen.getByRole('textbox', { name: label('bodyLabel') }), { target: { value: 'An ordinary email body' } });
      expect(action('create')).toHaveProperty('disabled', false);
      expect(screen.queryByText(label('smsCountUnavailable'))).toBeNull();
      fireEvent.click(action('create'));
      await waitFor(() => expect(writes).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole('textbox', { name: label('bodyLabel') })).toHaveProperty('value', ''));
      expect(writes[0]?.body).toEqual({ name: 'Synthetic plain text', subject: 'Synthetic subject', body: 'An ordinary email body', format: 'text' });
    });
  });
});

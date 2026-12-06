/**
 * ADR 1169 P3 — the data catalog page renders the backend's catalog and never
 * presents an undeclared store as declared.
 *
 * Red when: it fetches before the access state resolves (1); an undeclared store
 * gets the declared chip, or its guessed owner reads as a fact (2); the figure
 * filters do not filter (3); a 403 is shown as a failed read instead of the
 * superadmin notice (4); retention is shown in the wrong unit (2); an observed
 * index reads like a declaration, or undeclared stores stop sorting first (2).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, within } from '@testing-library/react';
import type { DataCatalog } from '../../client/dataCatalogClient.js';
import type { EffectiveAccess } from '../../client/accessClient.js';

type DcClient = typeof import('../../client/dataCatalogClient.js');
type AccessHooks = typeof import('../../client/useEffectiveAccess.js');
const { getDataCatalog, useEffectiveAccessState } = vi.hoisted(() => ({
  getDataCatalog: vi.fn<DcClient['getDataCatalog']>(),
  useEffectiveAccessState: vi.fn<AccessHooks['useEffectiveAccessState']>(),
}));
vi.mock('../../client/useEffectiveAccess.js', async (orig) => ({ ...(await orig<AccessHooks>()), useEffectiveAccessState }));
vi.mock('../../client/dataCatalogClient.js', async (orig) => ({ ...(await orig<DcClient>()), getDataCatalog }));

import { DataCatalogPage } from '../DataCatalogPage.js';
import { DataCatalogRequestError } from '../../client/dataCatalogClient.js';

const CATALOG: DataCatalog = {
  version: 1,
  summary: { namespaces: 3, declared: 2, undeclared: 1, withPii: 1 },
  entries: [
    { namespace: 'chat:read-state', declared: true, owner: 'host', indexed: false, declaration: { owner: 'host', description: 'How far one person has read a conversation', tenantKey: 'id-prefix', pii: ['subjectRef'], erasure: 'eraser', retention: { kind: 'permanent', reason: 'kept with the conversation' } } },
    { namespace: 'media:bytes', declared: true, owner: 'media', indexed: false, declaration: { owner: 'media', description: 'A stored media file', tenantKey: 'field', pii: [], erasure: 'tenant-only', retention: { kind: 'operational', days: 7 } } },
    { namespace: 'crm:contact', declared: false, owner: 'crm', indexed: true },
  ],
};

const resolvedAs = (superadmin: boolean, resolved = true): void => {
  const access: EffectiveAccess = { roles: [], scopes: [], basis: 'tenant-owner', superadmin };
  useEffectiveAccessState.mockReturnValue({ access, resolved, failed: false, retry: vi.fn() });
};
const mount = async (): Promise<void> => { render(<DataCatalogPage />); await act(async () => {}); };
const rowFor = (ns: string): HTMLElement => screen.getByText(ns, { selector: 'code' }).closest('tr') as HTMLElement;

beforeEach(() => { getDataCatalog.mockReset(); getDataCatalog.mockResolvedValue(CATALOG); });
afterEach(cleanup);

describe('DataCatalogPage', () => {
  it('1. waits for the access state before fetching', async () => {
    resolvedAs(true, false);
    await mount();
    expect(getDataCatalog).not.toHaveBeenCalled();
  });

  it('2. declared and undeclared stores are labelled as such, with their facts', async () => {
    resolvedAs(true);
    await mount();
    const undeclared = rowFor('crm:contact');
    expect(within(undeclared).getByText('Undeclared').className).toContain('chip--warning');
    expect(within(undeclared).getByText('crm (guessed)')).toBeTruthy();
    // What the registry observed is labelled as observed, never as a declared value.
    expect(within(undeclared).getByText('Workspace index (observed)')).toBeTruthy();
    // Undeclared stores (the ones that need action) sort first.
    expect(screen.getAllByRole('row').slice(1)[0]?.textContent).toContain('crm:contact');
    const media = rowFor('media:bytes');
    expect(within(media).getByText('Declared').className).toContain('chip--success');
    expect(within(media).getByText('Kept 7 days after the last change')).toBeTruthy();
    expect(within(media).getByText('Only when the workspace is deleted')).toBeTruthy();
    expect(within(rowFor('chat:read-state')).getByText('subjectRef')).toBeTruthy();
  });

  it('3. the figures filter the table', async () => {
    resolvedAs(true);
    await mount();
    fireEvent.click(screen.getByRole('button', { name: /With personal data/ }));
    expect(screen.queryByText('media:bytes', { selector: 'code' })).toBeNull();
    expect(screen.getByText('chat:read-state', { selector: 'code' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Undeclared/ }));
    expect(screen.getByText('crm:contact', { selector: 'code' })).toBeTruthy();
    expect(screen.queryByText('chat:read-state', { selector: 'code' })).toBeNull();
  });

  it('4. a 403 shows the superadmin notice, not a failed read', async () => {
    resolvedAs(false);
    getDataCatalog.mockRejectedValue(new DataCatalogRequestError(403, 'forbidden'));
    await mount();
    expect(screen.getByText('Superadmins only')).toBeTruthy();
    expect(screen.queryByText('Could not load the data catalog')).toBeNull();
  });

  it('5. a failed read says it is not an empty catalog, without restating the title or narrating the button (DC-1)', async () => {
    resolvedAs(true);
    getDataCatalog.mockRejectedValue(new Error('503'));
    await mount();
    expect(screen.getByText('Could not load the data catalog')).toBeTruthy();
    expect(screen.getByText(/This is not an empty catalog/)).toBeTruthy();
    expect(screen.queryByText(/Try again\./)).toBeNull();
  });
});

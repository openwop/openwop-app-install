/** ADR 1132 D1 — the template dialog's optional "For a client" choice.
 * Breaks if: a failed org read hides the choice silently (it must say so and
 * retry through `useOrgSelection`); the root org is offered as a client; or a
 * chosen client does not reach `onConfirm` while no choice keeps `onConfirm(params)`. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ChainTemplate } from '../persistence/backendStore.js';
const listOrgs = vi.fn();
vi.mock('../../featureToggles/FeatureAccessContext.js', () => ({ useAllFeatureAccess: () => ({ byId: {} }) }));
vi.mock('../../features/connections/connectionsClient.js', () => ({ listConnections: vi.fn(async () => []), listProviders: vi.fn(async () => []) }));
vi.mock('../../client/accessClient.js', async (orig) => ({ ...await orig<Record<string, unknown>>(), listOrgs: () => listOrgs() }));
const { TemplatePreflightModal } = await import('../TemplatePreflightModal.js');

const chain: ChainTemplate = { chainId: 'c', packName: 'p', label: 'Digest', description: 'd', parameters: { type: 'object', properties: {} },
  requirements: { missingNodeTypeIds: [], connections: [], pinMismatches: [], connectionUsage: 'none' } };
const org = (orgId: string, name: string) => ({ orgId, tenantId: 'ws-1', name, slug: orgId, createdBy: 'u', createdAt: 'x', updatedAt: 'x' });
const open = (onConfirm = vi.fn(), c = chain, initialOrgId?: string) => {
  render(<MemoryRouter><TemplatePreflightModal chain={c} {...(initialOrgId ? { initialOrgId } : {})} busy={false} error={null} onConfirm={onConfirm} onClose={() => {}} /></MemoryRouter>);
  return onConfirm;
};
beforeEach(() => { listOrgs.mockReset(); });
afterEach(cleanup);

it('lists client orgs only (not the root) and passes the chosen client to onConfirm', async () => {
  listOrgs.mockResolvedValue([org('ws-1', 'Agency'), org('org-b', 'Client B')]);
  const onConfirm = open();
  const select = await screen.findByLabelText('For a client');
  expect(screen.queryByRole('option', { name: 'Agency' })).toBeNull();
  fireEvent.change(select, { target: { value: 'org-b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add to my workflows' }));
  expect(onConfirm).toHaveBeenCalledWith({}, 'org-b');
});

it('a failed org read says so and retries; it is not shown as "no clients"', async () => {
  listOrgs.mockRejectedValueOnce(new Error('down')).mockResolvedValue([org('org-b', 'Client B')]);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByLabelText('For a client')).toBeTruthy();
  expect(listOrgs).toHaveBeenCalledTimes(2);
});

/** ADR 1369 D4. Breaks if: a template asks for an organisation's id as free text; the one the
 *  person came from is not chosen; an unknown id in the address is; or a failed list leaves
 *  no way to answer. */
const asksOrg: ChainTemplate = { ...chain, parameters: { type: 'object', required: ['orgId', 'brief'], properties: { orgId: { type: 'string' }, brief: { type: 'string' } } } };
it('asks for an organisation by name, starting with the one the person came from', async () => {
  listOrgs.mockResolvedValue([org('ws-1', 'Agency'), org('org-b', 'Client B')]);
  const onConfirm = open(vi.fn(), asksOrg, 'org-b');
  const select = await screen.findByLabelText<HTMLSelectElement>('Organization');
  expect(select.value).toBe('org-b');
  expect(screen.queryByLabelText(/^Org id/i)).toBeNull();
  fireEvent.change(select, { target: { value: 'ws-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add to my workflows' }));
  expect(onConfirm.mock.calls[0]![0]).toMatchObject({ orgId: 'ws-1' });
  expect(onConfirm.mock.calls[0]![1], 'the workspace is no client').toBeUndefined();
});
// ADR 1377 item 20. Sabotage: do not choose the client with the organisation → red: the copy is readable by every client.
it('a copy made from one client\'s site is for that client, unless the person says otherwise', async () => {
  listOrgs.mockResolvedValue([org('ws-1', 'Agency'), org('org-a', 'Client A'), org('org-b', 'Client B')]);
  const onConfirm = open(vi.fn(), asksOrg, 'org-b');
  await screen.findByLabelText('Organization');
  expect((screen.getByLabelText<HTMLSelectElement>('For a client')).value).toBe('org-b');
  fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'org-a' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add to my workflows' }));
  expect(onConfirm.mock.calls[0]).toEqual([expect.objectContaining({ orgId: 'org-a' }), 'org-a']);
  // From the gallery no organisation is known at first: choosing one names the client too.
  cleanup();
  open(vi.fn(), asksOrg);
  fireEvent.change(await screen.findByLabelText('Organization'), { target: { value: 'org-b' } });
  expect((screen.getByLabelText<HTMLSelectElement>('For a client')).value).toBe('org-b');
});
it('chooses nothing for an unknown organisation, and keeps the text field when the list fails', async () => {
  listOrgs.mockResolvedValue([org('ws-1', 'Agency'), org('org-b', 'Client B')]);
  open(vi.fn(), asksOrg, 'org-elsewhere');
  expect((await screen.findByLabelText<HTMLSelectElement>('Organization')).value).toBe('');
  cleanup();
  listOrgs.mockRejectedValue(new Error('down'));
  open(vi.fn(), asksOrg);
  await screen.findByRole('button', { name: 'Retry' });
  expect(screen.getByLabelText(/^Org id/i)).toBeTruthy();
});

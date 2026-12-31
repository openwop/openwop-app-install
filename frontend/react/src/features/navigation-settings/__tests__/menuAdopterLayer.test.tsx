/**
 * ADR 1106 D2 / ADR 1236 PR 1 — Menu settings reads the adopter-merged menu.
 *
 * With an adopter layer (a fixture standing in for `src/adopter/menu.ts`), the
 * editor and its live preview show the adopter's renames, placement and hidden
 * entries; showing an adopter-hidden entry writes an explicit `hidden: false`
 * (an absent field would fall back to the adopter's `hidden: true`); and
 * "Reset to default" clears the edited layer, so the preview lands on the
 * ADOPTER menu, not the stock one. A personal tick on a WORKSPACE-hidden entry
 * still writes nothing (the pre-adopter rule). Moving an adopter-placed entry
 * back to its stock group writes an override (no snap-back). A header a layer
 * beneath owns is not deletable, and a new header never reuses its `hdr_*` id.
 *
 * Sabotage, each red: read `FEATURES` words without `adopterNav` in the editor
 * → "shows the adopter rename"; compute `merged`/`beneath` without the adopter
 * layer → the hidden and show-again cases; write `hidden: v ? undefined : true`
 * (the pre-adopter toggle) → "showing an adopter-hidden entry"; pass no adopter
 * to `resolveMenuPreview` → the reset case; write `false` for any show
 * (`v ? false : …`) → "a personal tick on a workspace-hidden entry"; compare a
 * header choice against `it.declaredGroup` → "moving back to the stock group";
 * mint against `w.headers` alone → "a new header never reuses"; drop the
 * `working.headers.some` term from `deletable` → "not deletable".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, within, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { EMPTY_MENU_CONFIG, type AdopterMenuConfig, type MenuConfig, type MenuConfigBundle } from '../../../chrome/navConfig/types.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

const nav = vi.hoisted(() => ({
  bundle: null as MenuConfigBundle | null,
  saveUser: null as ((cfg: MenuConfig) => Promise<void>) | null,
  access: { roles: ['admin'], scopes: [] as string[], basis: 'member' },
  superadmin: false,
  workspaces: vi.fn(),
}));
vi.mock('../../../client/workspaceClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listMyWorkspaces: nav.workspaces }));
vi.mock('../../../chrome/navConfig/NavConfigProvider.js', () => ({
  useNavConfig: () => ({ bundle: nav.bundle, loading: false, failed: false, saveTenant: vi.fn(), saveUser: nav.saveUser }),
}));
vi.mock('../../../chrome/navConfig/adopterMenu.js', () => {
  const ADOPTER_MENU_LAYER: AdopterMenuConfig = {
    items: {
      '/builder': { group: 'Pinned', order: 1, label: 'Pipelines' },
      '/prompts': { hidden: true },
      '/models': { superadminOnly: true },
    },
    headers: [],
  };
  return { ADOPTER_MENU_LAYER };
});
vi.mock('../../../ui/confirm.js', () => ({ confirm: async () => true }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureVisible: () => () => true,
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false, status: 'on', isBeta: false, variant: null }),
}));
vi.mock('../../../client/useEffectiveAccess.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useEffectiveAccess: () => ({ ...nav.access, superadmin: nav.superadmin }),
}));

import { MenuSettingsPage } from '../MenuSettingsPage.js';

const saved: MenuConfig[] = [];
beforeEach(() => {
  saved.length = 0;
  nav.superadmin = false;
  nav.bundle = { tenant: EMPTY_MENU_CONFIG, user: EMPTY_MENU_CONFIG };
  nav.saveUser = async (cfg) => { saved.push(cfg); };
});
afterEach(cleanup);

const view = (): void => { render(<MemoryRouter><MenuSettingsPage /></MemoryRouter>); };
const preview = (): HTMLElement => screen.getByRole('region', { name: 'Live menu preview' });
/** The editor row (a surface card holding a Header select) for an entry label. */
const row = (label: string): HTMLElement => {
  const card = screen.getAllByText(label, { selector: 'div.u-fs-13' })[0]!.closest('.surface-card');
  if (!(card instanceof HTMLElement)) throw new Error(`no editor row for ${label}`);
  return card;
};

// Sabotage: name the first workspace instead of the active one; let a failed read blank the text.
describe('Menu settings, the workspace default', () => {
  it('names the workspace it is for, and says "this workspace" when the name could not be read', async () => {
    nav.superadmin = true;
    nav.workspaces.mockResolvedValue({ active: 'ws:b', workspaces: [{ workspaceId: 'ws:a', name: 'Harbour Bakery' }, { workspaceId: 'ws:b', name: 'Fern Garden Studio' }] });
    view();
    fireEvent.click(screen.getByRole('button', { name: 'Workspace default' }));
    expect(await screen.findByText('The default for everyone in “Fern Garden Studio” (admins only).')).toBeTruthy();
    cleanup();
    nav.workspaces.mockRejectedValue(new Error('offline'));
    view();
    fireEvent.click(screen.getByRole('button', { name: 'Workspace default' }));
    expect(await screen.findByText('The shared default for everyone in this workspace (admins only).')).toBeTruthy();
  }, 30_000);
});

describe('Menu settings over the adopter layer', () => {
  it('shows the adopter rename and placement in the editor and the preview', () => {
    view();
    expect(row('Pipelines')).toBeTruthy();
    expect(screen.queryByText('Workflows', { selector: 'div.u-fs-13' })).toBeNull();
    const pinnedGroup = within(preview()).getByText('Pinned', { selector: 'strong' }).parentElement;
    if (!pinnedGroup) throw new Error('no Pinned group in the preview');
    expect(within(pinnedGroup).getByText('Pipelines', { selector: 'li' })).toBeTruthy();
  }, 30_000);

  it('shows an adopter-hidden entry unchecked, and absent from the preview', () => {
    view();
    expect(within(row('Prompts')).getByRole('checkbox', { name: 'Visible' })).toHaveProperty('checked', false);
    expect(within(preview()).queryByText('Prompts')).toBeNull();
  }, 30_000);

  // ADR 1236 O2. Sabotage: loop over `FEATURES` in the editor.
  it('offers an operator-only entry to a superadmin and not to a workspace admin', () => {
    view();
    expect(screen.queryByText('Models', { selector: 'div.u-fs-13' })).toBeNull();
    expect(within(preview()).queryByText('Models')).toBeNull();
    cleanup();
    nav.superadmin = true;
    view();
    expect(row('Models')).toBeTruthy();
  }, 30_000);

  it('showing an adopter-hidden entry saves an explicit hidden:false', async () => {
    view();
    fireEvent.click(within(row('Prompts')).getByRole('checkbox', { name: 'Visible' }));
    expect(within(preview()).getByText('Prompts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ items: { '/prompts': { hidden: false } }, headers: [] });
  }, 30_000);

  it('Reset clears the personal layer and lands on the adopter menu, not the stock one', async () => {
    nav.bundle = { tenant: EMPTY_MENU_CONFIG, user: { items: { '/prompts': { hidden: false }, '/builder': { group: 'Workspace' } }, headers: [] } };
    view();
    expect(within(preview()).getByText('Prompts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual(EMPTY_MENU_CONFIG);
    await waitFor(() => expect(within(preview()).queryByText('Prompts')).toBeNull());
    expect(within(preview()).getByText('Pipelines')).toBeTruthy();
    expect(within(preview()).queryByText('Workflows')).toBeNull();
  }, 30_000);

  it('a personal tick on a workspace-hidden entry writes nothing, as before the adopter layer', () => {
    nav.bundle = { tenant: { items: { '/memory': { hidden: true } }, headers: [] }, user: EMPTY_MENU_CONFIG };
    view();
    fireEvent.click(within(row('Memory')).getByRole('checkbox', { name: 'Visible' }));
    expect(screen.queryByText('You have unsaved changes.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    expect(within(preview()).queryByText('Memory')).toBeNull();
  }, 30_000);

  // ADR 1377 D5. Sabotage: leave out what `heldByRight` names; offer its Header choice.
  it('someone with a website role and no admin role can hide Website, and is not offered to move it', async () => {
    const admin = nav.access;
    nav.access = { roles: [], scopes: ['workspace:read', 'workspace:write'], basis: 'member' };
    try {
      view();
      expect(within(preview()).getByText('Website')).toBeTruthy();
      expect(within(row('Website')).queryByRole('combobox', { name: 'Header' })).toBeNull();
      fireEvent.click(within(row('Website')).getByRole('checkbox', { name: 'Visible' }));
      expect(within(preview()).queryByText('Website')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(saved).toHaveLength(1));
      expect(saved[0]).toEqual({ items: { '/cms': { hidden: true } }, headers: [] });
    } finally { nav.access = admin; }
  }, 30_000);

  it('moving an adopter-placed entry back to its stock group writes an override (no snap-back)', async () => {
    view();
    fireEvent.change(within(row('Pipelines')).getByRole('combobox', { name: 'Header' }), { target: { value: 'Workspace' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ items: { '/builder': { group: 'Workspace' } }, headers: [] });
  }, 30_000);

  it('a workspace header is not deletable from My layout, and a new header never reuses its hdr_ id', async () => {
    nav.bundle = { tenant: { items: {}, headers: [{ id: 'hdr_1', tier: 'workspace', label: 'Tenant tools', custom: true }] }, user: EMPTY_MENU_CONFIG };
    view();
    expect(screen.getByDisplayValue('Tenant tools')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove: Tenant tools' })).toBeNull();
    fireEvent.change(screen.getAllByRole('textbox', { name: 'Add header' })[0]!, { target: { value: 'Mine' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add header' })[0]!);
    expect(screen.getByRole('button', { name: 'Remove: Mine' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ items: {}, headers: [{ id: 'hdr_2', tier: 'workspace', label: 'Mine', custom: true }] });
  }, 30_000);
});

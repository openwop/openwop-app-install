/**
 * ADR 0852 D5 — a channel's bound project, in the UI.
 *
 *   ChannelManageDialog: the owner picks only org-visible projects they can edit
 *   and Save binds; "No project" unbinds; a non-owner reads the bound project.
 *
 * The ChannelLedgerPanel half moved with the panel to
 * `features/team-intent-ledger/__tests__/channelLedgerPanel.test.tsx` (core-shrink W2c).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ChannelDetail, ChannelDescriptor, ChannelSummary } from '../../../client/channelsClient.js';
import type { Project } from '../../../features/projects/projectsClient.js';

const h = vi.hoisted(() => ({
  getChannel: vi.fn<(channelId: string) => Promise<ChannelDetail>>(),
  setChannelProject: vi.fn<(channelId: string, projectId: string | null) => Promise<ChannelSummary>>(async () => ({ conversationId: 'ch1' })),
  listProjects: vi.fn<() => Promise<Project[]>>(),
}));
vi.mock('../../../client/channelsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getChannel: h.getChannel, setChannelProject: h.setChannelProject }));
vi.mock('../../../features/projects/projectsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listProjects: h.listProjects }));
vi.mock('../ChannelSchedulePanel.js', () => ({ ChannelSchedulePanel: () => null }));
vi.mock('../MemberPickers.js', () => ({ MemberPicker: () => null, AgentPicker: () => null }));

import { ChannelManageDialog } from '../ChannelManageDialog.js';

const detail = (over: Partial<ChannelDescriptor> = {}): ChannelDetail => ({ conversationId: 'ch1', channel: { name: 'launch', visibility: 'public', ...over }, roster: [], viewerIsOwner: true });
const project = (id: string, name: string, canWrite: boolean, visibility: NonNullable<Project['visibility']>): Project =>
  ({ id, tenantId: 't1', orgId: 'o1', name, workflows: [], boardId: `b-${id}`, canWrite, visibility });

beforeEach(() => {
  for (const f of [h.getChannel, h.setChannelProject, h.listProjects]) f.mockClear();
  h.listProjects.mockResolvedValue([
    project('p1', 'Launch', true, 'org'),
    project('p2', 'Secret', true, 'private'),
    project('p3', 'Read only', false, 'org'),
  ]);
});
afterEach(cleanup);


describe('ChannelManageDialog — bound project', () => {
  const open = () => render(<ChannelManageDialog channelId="ch1" onClose={() => undefined} onChanged={async () => undefined} onArchived={() => undefined} onLeft={() => undefined} />);

  it('the owner can pick only org-visible projects they can edit, and Save binds', async () => {
    h.getChannel.mockResolvedValue(detail());
    open();
    const select = await screen.findByLabelText('Project') as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(2));
    expect([...select.options].map((o) => o.textContent)).toEqual(['No project', 'Launch']);
    fireEvent.change(select, { target: { value: 'p1' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!);
    await waitFor(() => expect(h.setChannelProject).toHaveBeenCalledWith('ch1', 'p1'));
  });

  it('"No project" unbinds', async () => {
    h.getChannel.mockResolvedValue(detail({ boundProjectId: 'p1' }));
    open();
    const select = await screen.findByLabelText('Project') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('p1'));
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!);
    await waitFor(() => expect(h.setChannelProject).toHaveBeenCalledWith('ch1', null));
  });

  it('a non-owner reads the bound project and gets no picker', async () => {
    h.getChannel.mockResolvedValue({ ...detail({ boundProjectId: 'p1' }), viewerIsOwner: false });
    open();
    expect(await screen.findByText('Launch')).toBeTruthy();
    expect(screen.queryByLabelText('Project')).toBeNull();
  });
});

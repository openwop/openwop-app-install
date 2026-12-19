/**
 * unique-kill: frontend/react/src/features/campaign-playbooks/DraftSection.tsx — a playbook draft published with no confirmation, or a publish refusal shown as a generic failure
 *
 * Campaign Studio PLT-03 (part) — review a playbook's draft and publish it as a
 * new version from the playbooks screen.
 *
 * Sabotages (each run, each red): the draft read on mount reds 1 to 5; publishing
 * with no confirmation reds 2 and 4; a malformed version sent on reds 3; the
 * refusal reason replaced by a generic failure reds 4; a refusal closing the
 * dialog reds 4; no draft shown as a failed read reds 5; the missing change note
 * not flagged reds 1. The client's 404-to-"no draft" mapping is mocked here and
 * has no test of its own.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../../i18n/index.js';
import type * as Client from '../playbooksClient.js';

const api = vi.hoisted(() => ({ getDraft: vi.fn<typeof Client.getDraft>(), publishVersion: vi.fn<typeof Client.publishVersion>() }));
vi.mock('../playbooksClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));

const { DraftSection, nextVersion } = await import('../DraftSection.js');
const { PlaybooksError } = await import('../playbooksClient.js');

const draft = (over: Partial<Client.PlaybookDraft> = {}): Client.PlaybookDraft => ({
  playbookId: 'method', title: 'Launch method', changelog: 'Adds a retargeting step.', entryChainId: 'main',
  chains: [{ chainId: 'main' }, { chainId: 'retarget' }], slots: [{}, {}, {}], content: [{}], updatedAt: '2026-12-10T09:00:00.000Z', ...over,
});
const onPublished = vi.fn();
const open = async (): Promise<void> => {
  render(<DraftSection playbookId="method" latestVersion="1.2.3" onPublished={onPublished} />);
  fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
  await screen.findByTestId('pb-draft-facts');
};

beforeEach(() => { api.getDraft.mockReset(); api.publishVersion.mockReset(); onPublished.mockReset(); api.getDraft.mockResolvedValue(draft()); });
afterEach(cleanup);

describe('PLT-03 — playbook draft and publish', () => {
  it('1. the draft is read on request and shows what it holds; a missing change note is flagged', async () => {
    render(<DraftSection playbookId="method" latestVersion="1.2.3" onPublished={onPublished} />);
    expect(api.getDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
    const facts = await screen.findByTestId('pb-draft-facts');
    expect(api.getDraft).toHaveBeenCalledWith('method');
    expect(facts.textContent).toContain('Launch method');
    expect(facts.textContent).toContain('Adds a retargeting step.');
    expect(facts.textContent).toContain('2 workflows, 3 slots, 1 content items');
    expect(facts.textContent).toContain('Latest published version1.2.3');
    expect((screen.getByLabelText(/^Version to publish/) as HTMLInputElement).value).toBe('1.2.4');
    expect(screen.queryByText(/does not say what changed/)).toBeNull();
    cleanup();
    api.getDraft.mockResolvedValue(draft({ changelog: '  ' }));
    await open();
    expect(screen.getByTestId('pb-draft-facts').textContent).toContain('Nothing written');
    expect(screen.getByText('The draft does not say what changed. Whoever approves a rollout will see an empty note.')).toBeTruthy();
  });

  it('2. publishing asks first, says no client changes, then publishes and tells the parent', async () => {
    api.publishVersion.mockResolvedValue({ playbookId: 'method', version: '2.0.0', title: 'Launch method', changelog: '', publishedAt: '', contentHash: 'h' });
    await open();
    fireEvent.change(screen.getByLabelText(/^Version to publish/), { target: { value: ' 2.0.0 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish version' }));
    expect(api.publishVersion).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Publish version 2.0.0?');
    expect(dialog.textContent).toContain('No client changes until you request a rollout and it is approved.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish version' }));
    await waitFor(() => expect(api.publishVersion).toHaveBeenCalledWith('method', '2.0.0'));
    await waitFor(() => expect(onPublished).toHaveBeenCalledWith('2.0.0'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('3. a malformed version is refused on the page and never sent', async () => {
    await open();
    for (const bad of ['2.0', 'v2.0.0', '2.0.0-beta', '']) {
      fireEvent.change(screen.getByLabelText(/^Version to publish/), { target: { value: bad } });
      fireEvent.click(screen.getByRole('button', { name: 'Publish version' }));
      expect(screen.getByText('Enter a version as three numbers, such as 1.2.0.')).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
    }
    expect(api.publishVersion).not.toHaveBeenCalled();
  });

  it('4. a refusal says why, inside the dialog, and nothing is reported as published', async () => {
    api.publishVersion.mockRejectedValueOnce(new PlaybooksError('x', 409, 'playbook_version_not_newer'));
    await open();
    fireEvent.change(screen.getByLabelText(/^Version to publish/), { target: { value: '1.0.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Publish version' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish version' }));
    expect(await within(dialog).findByText('Version 1.0.0 is not newer than 1.2.3. Choose a higher number.')).toBeTruthy();
    expect(onPublished).not.toHaveBeenCalled();
    api.publishVersion.mockRejectedValueOnce(new PlaybooksError('boom', 500));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Publish version' }));
    expect(await within(screen.getByRole('dialog')).findByText('The version could not be published. Nothing was changed.')).toBeTruthy();
  });

  it('5. no draft is said as no draft; a failed read is said as failed and can be retried', async () => {
    api.getDraft.mockResolvedValueOnce(null);
    render(<DraftSection playbookId="method" latestVersion={undefined} onPublished={onPublished} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
    expect((await screen.findByTestId('pb-draft-none')).textContent).toBe('This playbook has no draft to publish.');
    expect(screen.queryByRole('button', { name: 'Publish version' })).toBeNull();
    cleanup();
    api.getDraft.mockRejectedValueOnce(new Error('down'));
    render(<DraftSection playbookId="method" latestVersion={undefined} onPublished={onPublished} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review draft' }));
    expect(await screen.findByText('The draft could not be loaded. Nothing has changed.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('pb-draft-facts');
    expect((screen.getByLabelText(/^Version to publish/) as HTMLInputElement).value).toBe('1.0.0');
  });

  it('the suggested version is the next patch', () => {
    expect(nextVersion('1.2.3')).toBe('1.2.4');
    expect(nextVersion('10.0.9')).toBe('10.0.10');
    expect(nextVersion(undefined)).toBe('1.0.0');
    expect(nextVersion('not-a-version')).toBe('1.0.0');
  });
});

/**
 * unique-kill: frontend/react/src/features/experiments/ServeDefaultsSwitch.tsx — the serve-defaults switch changing without a confirmation, showing a failed read as "off", or claiming a change the server refused.
 *
 * Campaign Studio RTE-07 — the client's "serve default versions" switch.
 *  - off: says tests apply, offers the switch, and asks before turning it on;
 *  - on: a warning that default versions are being served, and since when;
 *  - a failed read is said, with a retry, and never looks like "off";
 *  - a refused change keeps the dialog open with the server's message, and the
 *    switch keeps its old state;
 *  - cancel changes nothing.
 *
 * Sabotage (each run, each red): the button changing the switch without the
 * dialog; a failed read rendered as the off state; the new state taken from
 * the click instead of the server's answer; an error closing the dialog; the
 * confirm sending the current state instead of the opposite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type * as EC from '../experimentsClient.js';
import '../../../i18n/index.js';

const api = vi.hoisted(() => ({ getServeDefaults: vi.fn<typeof EC.getServeDefaults>(), setServeDefaults: vi.fn<typeof EC.setServeDefaults>(), getSplitWatch: vi.fn<typeof EC.getSplitWatch>(), setSplitWatch: vi.fn<typeof EC.setSplitWatch>() }));
vi.mock('../experimentsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));
const { ServeDefaultsSwitch } = await import('../ServeDefaultsSwitch.js');
const { SplitWatchChoice } = await import('../SplitWatchChoice.js');

beforeEach(() => { api.getServeDefaults.mockReset(); api.setServeDefaults.mockReset(); api.getSplitWatch.mockReset(); api.setSplitWatch.mockReset(); });
afterEach(cleanup);

describe('RTE-07 — serve default versions', () => {
  it('off: asks before switching on, sends on:true, and then shows the warning the server confirmed', async () => {
    api.getServeDefaults.mockResolvedValue({ on: false });
    api.setServeDefaults.mockResolvedValue({ on: true, changedAt: '2026-12-18T10:00:00.000Z' });
    render(<ServeDefaultsSwitch orgId="o1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Serve default versions' }));
    // Nothing is sent until the dialog is confirmed.
    expect(api.setServeDefaults).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: 'Serve default versions everywhere?' });
    expect(dialog.textContent).toContain('Tests on journeys and email sends are not affected.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Serve default versions' }));
    await waitFor(() => expect(api.setServeDefaults).toHaveBeenCalledWith('o1', true));
    expect(await screen.findByText('This client is serving default versions.')).toBeTruthy();
    expect(screen.getByTestId('serve-defaults').textContent).toContain('Since ');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume tests and rules' })).toBeTruthy();
  });

  it('on: asks before resuming and sends on:false', async () => {
    api.getServeDefaults.mockResolvedValue({ on: true, changedAt: '2026-12-18T10:00:00.000Z' });
    api.setServeDefaults.mockResolvedValue({ on: false, changedAt: '2026-12-18T11:00:00.000Z' });
    render(<ServeDefaultsSwitch orgId="o1" />);
    expect(await screen.findByText('This client is serving default versions.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume tests and rules' }));
    const dialog = await screen.findByRole('dialog', { name: 'Resume tests and rules?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resume tests and rules' }));
    await waitFor(() => expect(api.setServeDefaults).toHaveBeenCalledWith('o1', false));
    await waitFor(() => expect(screen.queryByText('This client is serving default versions.')).toBeNull());
    expect(screen.getByRole('button', { name: 'Serve default versions' })).toBeTruthy();
  });

  it('a failed read is said and can be retried; it never looks like the off state', async () => {
    api.getServeDefaults.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ on: true });
    render(<ServeDefaultsSwitch orgId="o1" />);
    expect(await screen.findByText(/Could not read whether this client is serving default versions/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Serve default versions' })).toBeNull();
    expect(screen.queryByText(/applying as set/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('This client is serving default versions.')).toBeTruthy();
  });

  it('a refused change keeps the dialog open with the reason, and the switch stays off', async () => {
    api.getServeDefaults.mockResolvedValue({ on: false });
    api.setServeDefaults.mockRejectedValue(new Error('You need write access to this client.'));
    render(<ServeDefaultsSwitch orgId="o1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Serve default versions' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Serve default versions' }));
    expect(await within(dialog).findByText('You need write access to this client.')).toBeTruthy();
    expect(screen.queryByText('This client is serving default versions.')).toBeNull();
  });

  it('cancel sends nothing and changes nothing', async () => {
    api.getServeDefaults.mockResolvedValue({ on: false });
    render(<ServeDefaultsSwitch orgId="o1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Serve default versions' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.setServeDefaults).not.toHaveBeenCalled();
    expect(screen.getByText(/applying as set/)).toBeTruthy();
  });
});

// EXP-09 — the client's split watch choice, beside the serve-defaults switch.
// Red when: a failed read shows the default; the choice is taken from the click
// rather than the server's answer; a refused change moves the choice; picking the
// current choice sends anything.
describe('EXP-09 — what the hourly split watch does for this client', () => {
  const radio = (name: RegExp): HTMLInputElement => screen.getByRole('radio', { name }) as HTMLInputElement;
  it('shows the stored choice, sends a change, and shows what the server kept', async () => {
    api.getSplitWatch.mockResolvedValue({ mode: 'stop' });
    api.setSplitWatch.mockResolvedValue({ mode: 'notify', changedAt: '2026-12-19T10:00:00.000Z' });
    render(<SplitWatchChoice orgId="o1" />);
    expect((await screen.findByRole('radio', { name: /Stop the test and tell its owner/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(radio(/Stop the test/));
    expect(api.setSplitWatch).not.toHaveBeenCalled();
    fireEvent.click(radio(/Only tell its owner/));
    await waitFor(() => expect(api.setSplitWatch).toHaveBeenCalledWith('o1', 'notify'));
    await waitFor(() => expect(radio(/Only tell its owner/).checked).toBe(true));
  });

  it('a refused change keeps the old choice and says why; a failed read never looks like the default', async () => {
    api.getSplitWatch.mockResolvedValue({ mode: 'notify' });
    api.setSplitWatch.mockRejectedValue(new Error('You cannot change this client.'));
    render(<SplitWatchChoice orgId="o1" />);
    await screen.findByRole('radio', { name: /Only tell its owner/ });
    fireEvent.click(radio(/Stop the test/));
    expect(await screen.findByText('You cannot change this client.')).toBeTruthy();
    expect(radio(/Only tell its owner/).checked).toBe(true);
    cleanup();
    api.getSplitWatch.mockReset();
    api.getSplitWatch.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ mode: 'stop' });
    render(<SplitWatchChoice orgId="o1" />);
    expect(await screen.findByText('Could not load what the split check does for this client.')).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect((await screen.findByRole('radio', { name: /Stop the test/ }) as HTMLInputElement).checked).toBe(true);
  });
});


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

const api = vi.hoisted(() => ({ getServeDefaults: vi.fn<typeof EC.getServeDefaults>(), setServeDefaults: vi.fn<typeof EC.setServeDefaults>() }));
vi.mock('../experimentsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));
const { ServeDefaultsSwitch } = await import('../ServeDefaultsSwitch.js');

beforeEach(() => { api.getServeDefaults.mockReset(); api.setServeDefaults.mockReset(); });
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

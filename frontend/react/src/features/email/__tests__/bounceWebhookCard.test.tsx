/**
 * unique-kill: frontend/react/src/features/email/EmailBounceWebhookCard.tsx — the bounce webhook secret left in the field after saving, or a failed read shown as none connected
 *
 * Campaign Studio LIF-07 — the bounce and complaint webhook card.
 *
 * Sabotages (each run, each red): showing "none connected" on a failed read reds 2;
 * keeping the verification value in the field after saving reds 3; building the
 * address without the API base reds 1; removing without the confirm reds 4; a plain
 * text field for a SendGrid or Postmark value reds 5; a refusal shown as a failed read reds 6.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as EC from '../emailClient.js';
import { EmailApiError } from '../emailErrors.js';

const listBounceWebhooks = vi.fn<typeof EC.listBounceWebhooks>();
const saveBounceWebhook = vi.fn<typeof EC.saveBounceWebhook>();
const removeBounceWebhook = vi.fn<typeof EC.removeBounceWebhook>();
vi.mock('../emailClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listBounceWebhooks: (...a: Parameters<typeof EC.listBounceWebhooks>) => listBounceWebhooks(...a),
  saveBounceWebhook: (...a: Parameters<typeof EC.saveBounceWebhook>) => saveBounceWebhook(...a),
  removeBounceWebhook: (...a: Parameters<typeof EC.removeBounceWebhook>) => removeBounceWebhook(...a),
}));
const confirm = vi.fn<(o: unknown) => Promise<boolean>>();
vi.mock('../../../ui/confirm.js', () => ({ confirm: (o: unknown) => confirm(o) }));
vi.mock('../../../client/config.js', async (orig) => {
  const real = await orig<{ config: Record<string, unknown> }>();
  return { ...real, config: { ...real.config, baseUrl: '/api' } };
});

const { EmailBounceWebhookCard } = await import('../EmailBounceWebhookCard.js');

const ROW: EC.BounceWebhook = { webhookId: 'ewh:1', provider: 'postmark', enabled: true, ingestPath: '/host/openwop-app/public-email/events/ewh:1', updatedAt: '2026-12-01T00:00:00.000Z' };
afterEach(() => { cleanup(); listBounceWebhooks.mockClear(); saveBounceWebhook.mockClear(); removeBounceWebhook.mockClear(); confirm.mockClear(); });

describe('LIF-07 — EmailBounceWebhookCard', () => {
  it('1. a connected webhook shows its provider and the full address to give the provider', async () => {
    listBounceWebhooks.mockImplementation(async () => [ROW]);
    render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    const url = await screen.findByTestId('bounce-url');
    expect(url.textContent).toBe(`${window.location.origin}/api/host/openwop-app/public-email/events/ewh:1`);
    expect(screen.getByTestId('bounce-row').getAttribute('data-provider')).toBe('postmark');
    expect(screen.queryByTestId('bounce-none')).toBeNull();
  });

  it('2. none connected is said plainly; a failed read is not shown as none', async () => {
    listBounceWebhooks.mockImplementation(async () => []);
    const { unmount } = render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    expect((await screen.findByTestId('bounce-none')).textContent).toMatch(/not reaching this client/);
    unmount();
    listBounceWebhooks.mockImplementation(async () => { throw new Error('down'); });
    render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    expect((await screen.findAllByText(/Could not read the webhook set-up/)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('bounce-none')).toBeNull();
  });

  it('3. connecting sends the provider and the value once, then clears the field and re-reads', async () => {
    listBounceWebhooks.mockImplementation(async () => []);
    saveBounceWebhook.mockImplementation(async () => ({ webhookId: 'ewh:2', provider: 'ses', ingestPath: '/x' }));
    render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    await screen.findByTestId('bounce-none');
    const connect = screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true); // nothing to send yet
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    const field = screen.getByLabelText('SNS topic ARN') as HTMLInputElement;
    fireEvent.change(field, { target: { value: ' arn:aws:sns:us-east-1:1:t ' } });
    fireEvent.click(connect);
    await waitFor(() => expect(listBounceWebhooks).toHaveBeenCalledTimes(2));
    expect(saveBounceWebhook.mock.calls).toEqual([['org:1', { provider: 'ses', verificationSecret: 'arn:aws:sns:us-east-1:1:t' }]]);
    expect(field.value).toBe('');
  });

  it('4. removing asks first, and a declined confirm removes nothing', async () => {
    listBounceWebhooks.mockImplementation(async () => [ROW]);
    removeBounceWebhook.mockImplementation(async () => undefined);
    render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    const remove = await screen.findByRole('button', { name: 'Remove the Postmark webhook' });
    confirm.mockImplementation(async () => false);
    fireEvent.click(remove);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(removeBounceWebhook).not.toHaveBeenCalled();
    confirm.mockImplementation(async () => true);
    fireEvent.click(remove);
    await waitFor(() => expect(removeBounceWebhook.mock.calls).toEqual([['org:1', 'ewh:1']]));
  });

  it('5. the secret fields are password fields; the SNS topic ARN is plain text', async () => {
    listBounceWebhooks.mockImplementation(async () => []);
    render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    await screen.findByTestId('bounce-none');
    expect((screen.getByLabelText('Verification key') as HTMLInputElement).type).toBe('password');
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'postmark' } });
    expect((screen.getByLabelText('Webhook user name and password') as HTMLInputElement).type).toBe('password');
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    expect((screen.getByLabelText('SNS topic ARN') as HTMLInputElement).type).toBe('text');
  });

  it('6. someone who is not an admin is told to ask one, with no retry and nothing to fill in', async () => {
    listBounceWebhooks.mockImplementation(async () => { throw new EmailApiError('Missing required scope: webhooks:manage', 403, 'forbidden'); });
    const { unmount } = render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    expect((await screen.findAllByText(/Only a workspace admin can see or change this webhook/)).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(screen.queryByLabelText('Verification key')).toBeNull();
    expect(screen.queryByTestId('bounce-none')).toBeNull();
    unmount();
    // Any other failure keeps its own words and the retry.
    listBounceWebhooks.mockImplementation(async () => { throw new EmailApiError('down', 503); });
    render(<EmailBounceWebhookCard orgId="org:1" id="b" />);
    expect((await screen.findAllByText(/Could not read the webhook set-up/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Only a workspace admin/)).toBeNull();
  });
});

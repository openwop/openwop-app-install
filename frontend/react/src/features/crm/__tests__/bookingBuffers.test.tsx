/**
 * unique-kill: frontend/react/src/features/crm/BookingTab.tsx — a booking type created without its gaps, or an edit that always or never sends a moved gap
 *
 * Campaign Studio ENG-01 (part) — gaps before and after a booking can be set on
 * the booking form. The server took them all along; no screen did.
 *
 * Sabotages (each run, each red): create dropping the gaps reds 1; an edit always
 * sending the gap before reds 2 and 3; an edit never sending a moved gap reds 2;
 * the select offering only the fixed choices reds 4; the chip shown with no gaps
 * reds 5.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { createSubmit, openCreate } from '../__testing__/createDialog.js';
import '../../../i18n/index.js';
import type * as BookingClient from '../bookingClient.js';
import type { BookingLink } from '../bookingClient.js';

const listBookingLinks = vi.fn<typeof BookingClient.listBookingLinks>();
const createBookingLink = vi.fn<typeof BookingClient.createBookingLink>();
const updateBookingLink = vi.fn<typeof BookingClient.updateBookingLink>();
vi.mock('../bookingClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listBookingLinks: (...a: Parameters<typeof BookingClient.listBookingLinks>) => listBookingLinks(...a),
  createBookingLink: (...a: Parameters<typeof BookingClient.createBookingLink>) => createBookingLink(...a),
  updateBookingLink: (...a: Parameters<typeof BookingClient.updateBookingLink>) => updateBookingLink(...a),
}));

const { BookingTab, bufferChoices } = await import('../BookingTab.js');

const link = (id: string, title: string, over: Partial<BookingLink> = {}): BookingLink => ({
  bookingLinkId: id, slug: `slug-${id}`, ownerUserId: 'u1', title, status: 'published',
  timezone: 'UTC', weeklyHours: [{ day: 1, start: '09:00', end: '17:00' }], durations: [30],
  bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, maxAdvanceDays: 30,
  createdAt: '', updatedAt: '', ...over,
});
const before = (): HTMLSelectElement => screen.getByLabelText('Gap before') as HTMLSelectElement;
const after = (): HTMLSelectElement => screen.getByLabelText('Gap after') as HTMLSelectElement;

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

describe('ENG-01 — booking gaps', () => {
  it('1. a new link is created with the chosen gaps; none chosen sends none', async () => {
    listBookingLinks.mockResolvedValue([]);
    createBookingLink.mockImplementation(async (_o, body) => link('n1', body.title, { bufferBeforeMin: body.bufferBeforeMin ?? 0, bufferAfterMin: body.bufferAfterMin ?? 0 }));
    render(<BookingTab orgId="org:1" />);
    await openCreate('New booking page');
    fireEvent.change(screen.getByLabelText('Meeting name'), { target: { value: 'Demo' } });
    fireEvent.change(before(), { target: { value: '10' } });
    fireEvent.change(after(), { target: { value: '15' } });
    fireEvent.click(createSubmit('Create link'));
    await waitFor(() => expect(createBookingLink).toHaveBeenCalledTimes(1));
    expect(createBookingLink.mock.calls[0]![1]).toMatchObject({ title: 'Demo', bufferBeforeMin: 10, bufferAfterMin: 15 });
    // The form went back to "None".
    // The dialog closes once the link is made; "New booking page" opens it again, reset.
    await waitFor(() => expect(screen.queryByLabelText('Meeting name')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'New booking page' }));
    expect(before().value).toBe('0');
    fireEvent.change(screen.getByLabelText('Meeting name'), { target: { value: 'Plain' } });
    fireEvent.click(createSubmit('Create link'));
    await waitFor(() => expect(createBookingLink).toHaveBeenCalledTimes(2));
    const second = createBookingLink.mock.calls[1]![1];
    expect('bufferBeforeMin' in second).toBe(false);
    expect('bufferAfterMin' in second).toBe(false);
  });

  it('2. editing a gap sends only the gap that moved', async () => {
    const l = link('l1', 'Intro call', { bufferBeforeMin: 5, bufferAfterMin: 10 });
    listBookingLinks.mockResolvedValue([l]);
    updateBookingLink.mockResolvedValue({ ...l, bufferAfterMin: 30 });
    render(<BookingTab orgId="org:1" />);
    fireEvent.click(await screen.findByRole('button', { name: /edit intro call/i }));
    expect(before().value).toBe('5');
    expect(after().value).toBe('10');
    fireEvent.change(after(), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBookingLink).toHaveBeenCalled());
    const patch = updateBookingLink.mock.calls[0]![2];
    expect(patch).toMatchObject({ bufferAfterMin: 30 });
    expect('bufferBeforeMin' in patch).toBe(false);
  });

  it('3. a title edit does not send the gaps', async () => {
    const l = link('l1', 'Intro call', { bufferBeforeMin: 5, bufferAfterMin: 10 });
    listBookingLinks.mockResolvedValue([l]);
    updateBookingLink.mockResolvedValue({ ...l, title: 'Renamed' });
    render(<BookingTab orgId="org:1" />);
    fireEvent.click(await screen.findByRole('button', { name: /edit intro call/i }));
    fireEvent.change(screen.getByDisplayValue('Intro call'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBookingLink).toHaveBeenCalled());
    const patch = updateBookingLink.mock.calls[0]![2];
    expect('bufferBeforeMin' in patch).toBe(false);
    expect('bufferAfterMin' in patch).toBe(false);
  });

  it('4. a gap set elsewhere to an unlisted value is shown, not blanked', async () => {
    listBookingLinks.mockResolvedValue([link('l1', 'Intro call', { bufferBeforeMin: 20 })]);
    render(<BookingTab orgId="org:1" />);
    fireEvent.click(await screen.findByRole('button', { name: /edit intro call/i }));
    expect(before().value).toBe('20');
    expect([...before().options].map((o) => o.value)).toEqual(['0', '5', '10', '15', '20', '30', '60']);
    expect(bufferChoices(15)).toEqual([0, 5, 10, 15, 30, 60]);
  });

  it('5. the list names the gaps of a link that has them, and says nothing for one that has none', async () => {
    listBookingLinks.mockResolvedValue([link('l1', 'With gaps', { bufferBeforeMin: 5, bufferAfterMin: 0 }), link('l2', 'No gaps')]);
    render(<BookingTab orgId="org:1" />);
    await screen.findByText('With gaps');
    const chips = screen.getAllByTestId('booking-buffers');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe('Gaps: 5 min before, 0 min after');
  });
});

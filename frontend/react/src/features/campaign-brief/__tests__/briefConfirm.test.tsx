/**
 * ADR 1154 correction (2026-12-04) — the brief can be CONFIRMED from its page.
 *
 * MEASURED in production: the guided Brief step waits for `status: confirmed`
 * and no screen set it, so the step could never finish. The page now offers
 * "Confirm brief" exactly when the step's rule is otherwise met (validated, a
 * current approved kernel, nothing waiting for approval, no unsaved edits), and
 * confirms through the existing update path. The campaign's "Confirm the brief"
 * link lands on it (`#confirm`).
 *
 * Sabotage: dropping any one readiness clause reds its "not offered" case;
 * sending anything but `{ status: 'confirmed' }` reds the first case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as C from '../campaignBriefClient.js';
import type { CampaignBrief, MessagingKernel } from '../campaignBriefClient.js';

// Typed against the real client, so a fixture drifting from its types fails tsc.
const listBriefs = vi.fn<typeof C.listBriefs>();
const validateBriefById = vi.fn<typeof C.validateBriefById>();
const updateBrief = vi.fn<typeof C.updateBrief>();

// The collection selector reads the current client's KB through its own client.
vi.mock('../../kb/kbClient.js', () => ({ listCollections: vi.fn(async () => []) }));

vi.mock('../campaignBriefClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    listBriefs: (...a: Parameters<typeof C.listBriefs>) => listBriefs(...a),
    validateBriefById: (...a: Parameters<typeof C.validateBriefById>) => validateBriefById(...a),
    updateBrief: (...a: Parameters<typeof C.updateBrief>) => updateBrief(...a),
    listPersonas: vi.fn(async () => []),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBrands: vi.fn(async () => []),
    findCampaignForBrief: vi.fn(async () => null),
    getPendingKernelRun: vi.fn(async () => null), // ADR 1020 D8 — the pending-kernel read
    deleteBrief: vi.fn(async () => {}),
    duplicateBrief: vi.fn(async () => { throw new Error('duplicate not exercised here'); }),
  };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CampaignBriefPage } from '../CampaignBriefPage.js';

const BRIEF: CampaignBrief = {
  id: 'brief-1', tenantId: 't', orgId: 'org-1', name: 'Spring launch', objective: 'Grow trials',
  personaIds: [], productName: 'Widget', productDescription: '', industryVertical: '',
  // R2 CB-SP-13 — the fixture used 'email' (not a real channel enum; the real
  // one is 'email_sequence'), forced past the compiler with the cast, which
  // would mask an enum-keyed regression.
  channels: [{ type: 'email_sequence', enabled: false, config: {} }],
  messaging: { primaryValueProp: '', toneOverride: '', proofPoints: [], ctaStrategy: '' },
  status: 'draft', kernelStale: false, createdBy: 'u', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};


const KERNEL: MessagingKernel = {
  headline: 'Cold water all day.', supportingStatement: 'One bottle.', proofPoints: ['24 h cold'], primaryCta: 'Learn more', secondaryCta: '',
  tone: 'plain', channelTones: {}, sourceDocIds: [], generatedAt: '2026-12-04T19:39:00.000Z',
};
const READY: CampaignBrief = { ...BRIEF, status: 'validated', kernel: KERNEL };

async function openBrief(): Promise<void> {
  render(<MemoryRouter><CampaignBriefPage /></MemoryRouter>);
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: /spring launch/i }));
  await screen.findByRole('button', { name: /validate/i });
}

beforeEach(() => {
  listBriefs.mockReset(); validateBriefById.mockReset(); updateBrief.mockReset();
  updateBrief.mockResolvedValue({ ...READY, status: 'confirmed' });
});
afterEach(cleanup);

describe('Confirm brief', () => {
  it('a validated brief with an approved, current kernel can be confirmed, through the update path', async () => {
    listBriefs.mockResolvedValue([READY]);
    await openBrief();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm brief' }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledWith('brief-1', { status: 'confirmed' }));
    expect(updateBrief).toHaveBeenCalledTimes(1);
  });

  const notOffered: Array<[string, CampaignBrief]> = [
    ['a draft', { ...READY, status: 'draft' }],
    ['no kernel', { ...BRIEF, status: 'validated' }],
    ['a stale kernel', { ...READY, kernelStale: true }],
    ['a kernel waiting for approval', { ...READY, kernelReview: { runId: 'r1', requestedAt: '2026-12-04T19:40:00.000Z' } }],
    ['already confirmed', { ...READY, status: 'confirmed' }],
  ];
  for (const [name, brief] of notOffered) {
    it(`is not offered for ${name}`, async () => {
      listBriefs.mockResolvedValue([brief]);
      await openBrief();
      expect(screen.queryByRole('button', { name: 'Confirm brief' })).toBeNull();
    });
  }
});

/**
 * ADR 1154 correction (2026-12-04) — a gate review whose only evidence is its
 * pinned gate-preview artifact shows that artifact's content on the card, the
 * same way the inbox card does (`GateEvidence`), never a Preview that reads
 * "Linked artifact: <id>".
 *
 * MEASURED in production: the campaign kernel and social-posts gates, on the
 * campaign Review step and in chat, previewed only the instruction text and the
 * artifact id, while `/inbox` rendered the kernel and the posts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { t } from 'i18next';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import type { ReviewRequest } from '../reviewClient.js';

const art = vi.hoisted(() => ({ getArtifact: vi.fn(), getArtifactRevision: vi.fn() }));
vi.mock('../ReviewHandoff.js', () => ({ ReviewHandoff: () => null }));
vi.mock('../../artifacts/artifactClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getArtifact: art.getArtifact, getArtifactRevision: art.getArtifactRevision };
});
vi.mock('../../../client/useEffectiveAccess.js', () => ({
  useEffectiveAccessState: () => ({ access: {}, resolved: true }),
  isAdminCaller: () => false,
}));

const { ReviewCard } = await import('../ReviewCard.js');

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const ID = 'run-event:autopilot-stage-1:campaign-studio_campaign-orchestration_x_kernel-approve';
const gateReview: ReviewRequest = {
  reviewId: 'interrupt:run-1:kernel',
  source: 'interrupt',
  kind: 'workflow-approval',
  status: 'pending',
  tenantId: 't1',
  workflowId: 'campaign-studio.messaging-kernel',
  requestedBy: { kind: 'system', id: 'campaign-studio.messaging-kernel' },
  requestedAt: '2026-12-04T19:40:00Z',
  summary: 'Review the generated messaging kernel.',
  actions: [{ action: 'approve', label: 'Approve' }, { action: 'reject', label: 'Reject' }],
  provenanceRefs: [],
  artifactId: ID,
  revisionId: 'rev-1',
  // What the projection sends: the binding, with no content.
  assets: [{ artifactId: ID, revisionId: 'rev-1' }],
};

describe('ReviewCard — a gate-preview artifact is shown, not referenced', () => {
  it('fetches the pinned revision and renders its content inline, as the inbox does', async () => {
    art.getArtifact.mockResolvedValue({ source: 'run-event' });
    art.getArtifactRevision.mockResolvedValue({ content: 'Cold water all day. One bottle. No plastic.' });
    render(<ReviewCard review={gateReview} onDecide={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/Cold water all day\. One bottle\. No plastic\./)).toBeTruthy());
    expect(art.getArtifactRevision).toHaveBeenCalledWith(ID, 'rev-1');
    expect(screen.getByTestId('gate-evidence')).toBeTruthy();
    // The blind Preview button (whose modal read "Linked artifact: <id>") is gone.
    expect(screen.queryByRole('button', { name: new RegExp(t('chat:reviewPreview')) })).toBeNull();
    expect(screen.queryByText(t('chat:assetPreviewArtifactRef', { id: ID }))).toBeNull();
  });

  it('a review with inline-content assets keeps its Preview button', () => {
    const { artifactId: _a, revisionId: _r, ...rest } = gateReview;
    const withContent: ReviewRequest = { ...rest, assets: [{ label: 'Draft', content: 'hello' }] };
    render(<ReviewCard review={withContent} onDecide={vi.fn()} />);
    expect(screen.getByRole('button', { name: new RegExp(t('chat:reviewPreview')) })).toBeTruthy();
    expect(screen.queryByTestId('gate-evidence')).toBeNull();
  });
});

/**
 * CS-011 (CasaVoga QA, 2026-12-11): a person rejecting an approval gate ended
 * the run `failed` with `approval_rejected` (RFC 0223), and the card showed the
 * red "Workflow failed" with an assertive announcement, as if something broke.
 * A rejection is a decision: it reads as a neutral "Rejected at review" with the
 * reviewer's reason, and takes no assertive channel. Any other failure keeps the
 * red card and the assertive announcement.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { WorkflowCompletionCard } from '../WorkflowCompletionCard.js';
import { announce, currentAnnouncements } from '../../ui/announce.js';
import type { WorkflowRunState } from '../types.js';

function runState(over: Partial<WorkflowRunState>): WorkflowRunState {
  const base: WorkflowRunState = {
    slug: 'wf', workflowName: 'Social posts', workflowId: 'wf-1',
    runId: 'r-1', status: 'failed', totalNodes: 3,
    completedNodeIds: ['a'], nodeOutputs: {}, failedNodeIds: ['gate'],
    currentNodeName: null, nodeNames: {},
    startedAt: '2026-01-01T00:00:00.000Z',
  };
  return { ...base, ...over };
}
const view = (run: WorkflowRunState): void => {
  render(<MemoryRouter><WorkflowCompletionCard run={run} /></MemoryRouter>);
};

beforeEach(() => { announce('', { assertive: true }); announce(''); });
afterEach(cleanup);

describe('WorkflowCompletionCard — a rejected approval is a decision, not a failure', () => {
  it('shows "Rejected at review" with the reason, not "Workflow failed"', () => {
    view(runState({ error: { code: 'approval_rejected', message: 'Rewrite the Facebook post' } }));
    expect(screen.queryByText(/workflow failed/i)).toBeNull();
    expect(screen.getByText(/rejected at review/i)).toBeTruthy();
    expect(screen.getByText('Rewrite the Facebook post')).toBeTruthy();
    const shell = document.querySelector('.wfcomplete-shell');
    expect(shell?.getAttribute('aria-label')).toMatch(/rejected/i);
  });

  it('does not take the assertive channel', () => {
    view(runState({ error: { code: 'approval_rejected', message: '' } }));
    expect(currentAnnouncements().assertive).toBe('');
  });

  it('any other failure still reads as a failure, assertively', () => {
    view(runState({ error: { code: 'invalid_config', message: 'no sql' } }));
    expect(screen.getByText(/workflow failed/i)).toBeTruthy();
    expect(currentAnnouncements().assertive).toMatch(/failed/i);
  });
});

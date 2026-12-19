/**
 * ADR 0942 P5 — the run timeline's autonomy badge. It reads ONLY the campaign
 * autonomy gate's own result shape: `{decision, ruleId}` outputs on node.completed
 * (ruleId a policy rule or a resolver layer), or a failure code that says the step
 * was blocked (by the policy or a stopped campaign) or rejected.
 *
 * What turns it red: badging any node whose outputs merely carry `decision`
 * (the negative controls); reading the segment's LAST event instead of its
 * terminal one (the trailing-event case); dropping the failure codes; a badge label
 * key that is not in the catalog (the copy here is the real catalog's, so a raw key
 * shows).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import type { RunEventDoc } from '@openwop/openwop';
import { RunTimeline, autonomyBadgeOf } from '../RunTimeline.js';

afterEach(cleanup);

const ev = (sequence: number, type: string, nodeId?: string, payload: Record<string, unknown> = {}): RunEventDoc => ({
  eventId: `e${sequence}`, runId: 'r1', sequence, type, ...(nodeId ? { nodeId } : {}),
  timestamp: new Date(Date.UTC(2026, 8, 1, 0, 0, sequence)).toISOString(), payload, schemaVersion: 1,
});
const completed = (outputs: unknown): RunEventDoc => ev(2, 'node.completed', 'gate', { nodeId: 'gate', outputs });
const failed = (code: string): RunEventDoc => ev(2, 'node.failed', 'gate', { nodeId: 'gate', error: { code, message: 'x' } });

describe('autonomyBadgeOf', () => {
  it.each([
    [{ decision: 'auto', ruleId: 'ads.budget#esc0' }, { kind: 'auto', ruleId: 'ads.budget#esc0' }],
    [{ decision: 'notify-after', ruleId: 'social.post#default#preset' }, { kind: 'notify-after', ruleId: 'social.post#default#preset' }],
    [{ decision: 'approved', ruleId: 'creative.review:client#default' }, { kind: 'approved', ruleId: 'creative.review:client#default' }],
    [{ decision: 'approved', ruleId: 'floor:fork-posture' }, { kind: 'approved', ruleId: 'floor:fork-posture' }],
  ])('reads the gate result %j', (outputs, badge) => {
    expect(autonomyBadgeOf(completed(outputs))).toEqual(badge);
  });

  it.each([
    [{ decision: 'auto' }],
    [{ decision: 'approve', ruleId: 'ads.budget#esc0' }],
    [{ decision: 'auto', ruleId: 'Some free text' }],
    [{ decision: 'auto', ruleId: 'mystery:thing' }],
    [{ verdict: 'auto', ruleId: 'ads.budget#esc0' }],
    ['auto'],
  ])('NEGATIVE: an unrelated node output %j gets no badge', (outputs) => {
    expect(autonomyBadgeOf(completed(outputs))).toBeNull();
  });

  it('reads the blocked codes (the policy, or a stopped campaign) and the rejected one, and nothing else', () => {
    for (const code of ['autonomy_blocked', 'campaign_paused', 'campaign_archived', 'campaign_deleted']) {
      expect(autonomyBadgeOf(failed(code)), code).toEqual({ kind: 'blocked' });
    }
    expect(autonomyBadgeOf(failed('autonomy_rejected'))).toEqual({ kind: 'rejected' });
    expect(autonomyBadgeOf(failed('timeout'))).toBeNull();
  });
});

describe('RunTimeline — the badge on the lane', () => {
  it('shows the decision and rule from the terminal event, even when a later event lands on the segment', () => {
    render(<RunTimeline readState="ready" events={[
      ev(1, 'node.started', 'gate'),
      completed({ decision: 'auto', ruleId: 'ads.budget#esc0' }),
      ev(3, 'memory.written', 'gate', { memoryRef: 'm1' }),
      ev(4, 'run.completed'),
    ]} />);
    expect(screen.getByText('Auto · ads.budget#esc0').className).toContain('chip--success');

    cleanup();
    render(<RunTimeline readState="ready" events={[
      ev(1, 'node.started', 'gate'), completed({ decision: 'notify-after', ruleId: 'social.post#default#preset' }),
    ]} />);
    expect(screen.getByText('Notified · social.post#default#preset')).toBeTruthy();
  });

  it('a blocked step shows Blocked; an ordinary node shows no badge', () => {
    render(<RunTimeline readState="ready" events={[
      ev(1, 'node.started', 'gate'), failed('autonomy_blocked'),
      ev(3, 'node.started', 'other'), ev(4, 'node.completed', 'other', { nodeId: 'other', outputs: { decision: 'auto' } }),
    ]} />);
    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(document.querySelectorAll('.run-timeline-autonomy')).toHaveLength(1);
  });
});

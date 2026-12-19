/**
 * ADR 1254 P0 — the pure pieces: the node summary renderer (F1), the edge
 * condition label (F2), journey detection (F3, pure half) and the longest-path
 * wait (F5, pure half).
 *
 * Sabotage that reds this file: printing an unresolved placeholder as ''
 * instead of dropping the line ("unresolved → null"); letting a `{{params.x}}`
 * binding through ("an unrendered binding"); labelling `exists`/`neq`
 * ("anything else → null"); summing waits across branches instead of taking the
 * longest path ("branches: the longer one").
 *
 * unique-kill: frontend/react/src/builder/canvas/nodes/nodeSummary.ts — renderNodeSummary printing an unresolved placeholder as empty text instead of dropping the summary line
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { setFormatLocale } from '../../../i18n/format.js';
import { renderNodeSummary } from '../../canvas/nodes/nodeSummary.js';
import { edgeConditionLabel } from '../../canvas/edgeConditionLabel.js';
import { isJourneyDefinition } from '../isJourneyDefinition.js';
import { longestWait } from '../journeyWaits.js';

beforeAll(() => setFormatLocale('en-US'));

describe('F1 renderNodeSummary', () => {
  it('fills config and inputs placeholders', () => {
    expect(renderNodeSummary('Enroll in {{inputs.journeyId}}', { inputs: { journeyId: 'welcome' } })).toBe('Enroll in welcome');
    expect(renderNodeSummary('At most {{inputs.maxSends}} sends in {{inputs.windowDays}} days', { inputs: { maxSends: 2, windowDays: 30 } }))
      .toBe('At most 2 sends in 30 days');
    expect(renderNodeSummary('Static text', {})).toBe('Static text');
  });

  it('filters: duration, percent, list (locale-formatted)', () => {
    expect(renderNodeSummary('Wait {{config.seconds|duration}}', { config: { seconds: 259_200 } })).toBe('Wait 3 days');
    expect(renderNodeSummary('Wait {{config.seconds|duration}}', { config: { seconds: 7200 } })).toBe('Wait 2 hours');
    expect(renderNodeSummary('Wait {{config.seconds|duration}}', { config: { seconds: 90_000 } })).toBe('Wait 25 hours');
    expect(renderNodeSummary('Wait {{config.seconds|duration}}', { config: { seconds: 900 } })).toBe('Wait 15 minutes');
    expect(renderNodeSummary('Holdout {{inputs.holdoutPct|percent}}', { inputs: { holdoutPct: 10 } })).toBe('Holdout 10%');
    expect(renderNodeSummary('To {{config.who|list}}', { config: { who: ['a', 'b', 'c'] } })).toBe('To a, b, and c');
    expect(renderNodeSummary('{{config.n}}', { config: { n: 12_345 } })).toBe('12,345');
  });

  it('unresolved → null: never "undefined", never a raw {{…}}', () => {
    expect(renderNodeSummary('Wait {{config.seconds|duration}}', { config: {} })).toBeNull();
    expect(renderNodeSummary('Wait {{config.seconds|duration}}', { config: { seconds: 'soon' } })).toBeNull();
    expect(renderNodeSummary('Send from {{inputs.orgId}}', { inputs: { orgId: '{{params.orgId}}' } })).toBeNull(); // an unrendered binding
    expect(renderNodeSummary('{{config.obj}}', { config: { obj: { a: 1 } } })).toBeNull();
    expect(renderNodeSummary('{{config.x|upper}}', { config: { x: 'a' } })).toBeNull();
    expect(renderNodeSummary('{{config.x}} }}', { config: { x: 'a' } })).toBeNull();
    expect(renderNodeSummary(undefined, { config: { x: 'a' } })).toBeNull();
    expect(renderNodeSummary('{{config.toString}}', { config: {} })).toBeNull(); // own properties only
  });
});

describe('F2 edgeConditionLabel', () => {
  const t = (k: 'edgeLabelFalsy' | 'edgeLabelEq', o: Record<string, string>): string => (k === 'edgeLabelFalsy' ? `not ${o.path}` : `${o.path} = ${o.value}`);
  it.each([
    [{ path: 'withinCap', op: 'truthy' as const }, 'withinCap'],
    [{ path: 'enrolled', op: 'falsy' as const }, 'not enrolled'],
    [{ path: 'arm', op: 'eq' as const, value: 'control' }, 'arm = control'],
    [{ path: 'n', op: 'eq' as const, value: 3 }, 'n = 3'],
    [{ path: 'x', op: 'eq' as const, value: { a: 1 } }, null],
    [{ path: 'x', op: 'neq' as const, value: 1 }, null],
    [{ path: 'x', op: 'exists' as const }, null],
    [{ path: 'x', op: 'contains' as const, value: 'a' }, null],
    [{ path: '  ', op: 'truthy' as const }, null],
    [undefined, null],
  ])('%j → %j', (cond, label) => {
    expect(edgeConditionLabel(cond, t)).toBe(label);
  });
});

describe('F3 isJourneyDefinition', () => {
  it('true iff an enroll node is present (version pin tolerated)', () => {
    expect(isJourneyDefinition([{ kind: 'core.flow.noop' }, { kind: 'feature.campaign-journeys.nodes.enroll' }])).toBe(true);
    expect(isJourneyDefinition([{ kind: 'feature.campaign-journeys.nodes.enroll@1.2.0' }])).toBe(true);
    expect(isJourneyDefinition([{ kind: 'feature.campaign-journeys.nodes.eligibility' }])).toBe(false);
    expect(isJourneyDefinition([])).toBe(false);
  });
});

describe('F5 longestWait', () => {
  const wait = (id: string, config: Record<string, unknown>, kind = 'feature.campaign-journeys.nodes.wait') => ({ id, kind, config });
  const node = (id: string) => ({ id, kind: 'core.flow.noop', config: {} });
  it('no waits → null', () => {
    expect(longestWait([node('a'), node('b')], [{ source: 'a', target: 'b' }])).toBeNull();
  });
  it('sums along a path, core.flow.wait included', () => {
    const nodes = [node('a'), wait('w1', { mode: 'duration', seconds: 86_400 }), wait('w2', { mode: 'duration', seconds: 3600 }, 'core.flow.wait')];
    expect(longestWait(nodes, [{ source: 'a', target: 'w1' }, { source: 'w1', target: 'w2' }])).toEqual({ seconds: 90_000, until: false });
  });
  it('branches: the longer one, not the sum', () => {
    const nodes = [node('a'), wait('short', { mode: 'duration', seconds: 3600 }), wait('long', { mode: 'duration', seconds: 259_200 })];
    expect(longestWait(nodes, [{ source: 'a', target: 'short' }, { source: 'a', target: 'long' }])).toEqual({ seconds: 259_200, until: false });
  });
  it('an until wait flags the path; an until-only journey is still reported', () => {
    const nodes = [wait('d', { mode: 'duration', seconds: 3600 }), wait('u', { mode: 'until', timestamp: '2027-01-01T00:00:00Z' })];
    expect(longestWait(nodes, [{ source: 'd', target: 'u' }])).toEqual({ seconds: 3600, until: true });
    expect(longestWait([wait('u', { mode: 'until' })], [])).toEqual({ seconds: 0, until: true });
  });
  it('a cycle is not looped over', () => {
    const nodes = [wait('a', { mode: 'duration', seconds: 60 }), wait('b', { mode: 'duration', seconds: 60 })];
    expect(longestWait(nodes, [{ source: 'a', target: 'b' }, { source: 'b', target: 'a' }])).toBeNull();
  });
});

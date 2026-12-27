/**
 * ADR 1281 (Campaign Studio FUN-01) — the funnel as a flow: one node per step,
 * the "next in order" link between neighbours, and one link per routing rule.
 *
 * Built on the shared `GraphSurface` (ADR 0323), which does drag, connect
 * (pointer and keyboard), arrow-key moves, edge cycling and zoom. This component
 * owns no document: it turns the editor's steps into nodes and edges, and every
 * gesture back into a new steps array, which the page records in its undo
 * history (`useHistoryState`). A drag is ONE history entry, not one per frame.
 *
 * The order links are derived from the steps' order, so they cannot be deleted
 * here (Delete on one says how to change the order instead). A rule link can be
 * deleted, and its condition is edited in the panel under the canvas.
 */
import { useCallback, useMemo, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { GraphSurface, type GraphSurfaceLabels } from '../../canvas/graph/GraphSurface.js';
import type { GraphEdgeView, GraphNodeView } from '../../canvas/types.js';
import { eventMatches, inTextContext, parseCombo } from '../../canvas/shortcuts.js';
import { announce } from '../../ui/announce.js';
import { Button } from '../../ui/Button.js';
import type { FunnelStepKind, StepRule } from './funnelsClient.js';

/** A translate function with keys built at run time (the typed `t` widened). */
type LooseT = (k: string, o?: Record<string, unknown>) => string;

export interface FlowStep {
  stepId?: string;
  kind: FunnelStepKind;
  pageId: string;
  name?: string;
  routing?: StepRule[];
  position?: { x: number; y: number } | null;
}

export const FLOW_NODE = { w: 200, h: 88 } as const;
const GAP_X = 80;
const ORIGIN = { x: 40, y: 40 } as const;

/** Where a step is drawn: its saved place, else a left-to-right row by order. */
export function flowPosition(step: FlowStep, ix: number): { x: number; y: number } {
  return step.position ?? { x: ORIGIN.x + ix * (FLOW_NODE.w + GAP_X), y: ORIGIN.y };
}

/** Edge ids: `next:<from>` for an order link, `rule:<from>:<ruleIndex>` for a rule. */
const ruleEdgeId = (from: string, rIx: number): string => `rule:${from}:${rIx}`;
export function parseRuleEdge(id: string): { from: string; rIx: number } | null {
  const m = /^rule:(.+):(\d+)$/.exec(id);
  return m ? { from: m[1]!, rIx: Number(m[2]) } : null;
}

const UNDO = parseCombo('mod+z');
const REDO = parseCombo('mod+shift+z');
const REDO_ALT = parseCombo('mod+y');

export interface FunnelFlowCanvasProps {
  steps: FlowStep[];
  pageTitle: (pageId: string) => string;
  readOnly: boolean;
  /** A structural change: one undo entry. */
  onChange: (next: FlowStep[]) => void;
  /** A change inside a gesture that must not add an entry (a drag in progress). */
  onReplace: (next: FlowStep[]) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  /** Mint a step id for a step added here (it can be linked before the first save). */
  newStepId: () => string;
  /** Open a step's full editor (the list view, at that step). */
  onOpenStep: (stepId: string) => void;
}

export function FunnelFlowCanvas(props: FunnelFlowCanvasProps): JSX.Element {
  const { steps, pageTitle, readOnly, onChange, onReplace, newStepId, onOpenStep } = props;
  const { t } = useTranslation('funnels');
  const { t: tc } = useTranslation('canvas');
  const [selNode, setSelNode] = useState<string | null>(null);
  const [selEdge, setSelEdge] = useState<string | null>(null);

  const stepLabel = useCallback((s: FlowStep): string => s.name ?? t(`kind_${s.kind}`), [t]);

  // Steps without an id cannot be drawn as nodes (they could not be linked to);
  // every step the page creates now carries one, so this only skips legacy shapes.
  const drawable = useMemo(() => steps.map((s, ix) => ({ s, ix })).filter((x): x is { s: FlowStep & { stepId: string }; ix: number } => Boolean(x.s.stepId)), [steps]);

  const nodes: GraphNodeView[] = useMemo(() => drawable.map(({ s, ix }) => ({
    id: s.stepId, ...flowPosition(s, ix), label: stepLabel(s), isHome: ix === 0, data: { step: s, ix },
  })), [drawable, stepLabel]);

  const edges: GraphEdgeView[] = useMemo(() => {
    const out: GraphEdgeView[] = [];
    drawable.forEach(({ s }, k) => {
      const next = drawable[k + 1];
      if (next) out.push({ id: `next:${s.stepId}`, from: s.stepId, to: next.s.stepId, label: t('flowNextLabel'), data: { kind: 'next' } });
      (s.routing ?? []).forEach((r, rIx) => {
        if (!r.goto || !drawable.some((d) => d.s.stepId === r.goto)) return;
        out.push({ id: ruleEdgeId(s.stepId, rIx), from: s.stepId, to: r.goto, label: ruleLabel(r, t as LooseT), data: { kind: 'rule' } });
      });
    });
    return out;
  }, [drawable, t]);

  const indexOf = useCallback((stepId: string): number => steps.findIndex((s) => s.stepId === stepId), [steps]);

  const onMoveNode = useCallback((id: string, x: number, y: number, phase: 'start' | 'move' | 'end') => {
    if (readOnly) return;
    const ix = indexOf(id);
    if (ix < 0) return;
    const moved = steps.map((s, i) => (i === ix ? { ...s, position: { x: Math.round(x), y: Math.round(y) } } : s));
    // One undo entry per gesture: `start` opens it (a pointer drag sends its first
    // position; a keyboard nudge burst sends its first move), the rest replace it.
    if (phase === 'start') onChange(moved);
    else onReplace(moved);
  }, [readOnly, indexOf, steps, onChange, onReplace]);

  const onConnect = useCallback((from: string, to: string): boolean => {
    if (readOnly || from === to) return false;
    const ix = indexOf(from);
    if (ix < 0 || indexOf(to) < 0) return false;
    const rules = steps[ix]!.routing ?? [];
    if (rules.length >= 10) { announce(t('flowRuleLimit'), { assertive: true }); return false; }
    // A new link sends every visitor to `to`: "always". The panel below changes it.
    const next = steps.map((s, i) => (i === ix ? { ...s, routing: [...rules, { goto: to }] } : s));
    onChange(next);
    setSelNode(null);
    setSelEdge(ruleEdgeId(from, rules.length));
    return true;
  }, [readOnly, indexOf, steps, onChange, t]);

  const deleteRule = useCallback((from: string, rIx: number) => {
    const ix = indexOf(from);
    if (ix < 0) return;
    const next = steps.map((s, i) => {
      if (i !== ix) return s;
      const rules = (s.routing ?? []).filter((_, j) => j !== rIx);
      if (rules.length) return { ...s, routing: rules };
      const { routing: _drop, ...rest } = s;
      return rest;
    });
    onChange(next);
    setSelEdge(null);
  }, [indexOf, steps, onChange]);

  const onDeleteEdge = useCallback((id: string) => {
    if (readOnly) return;
    const rule = parseRuleEdge(id);
    if (!rule) { announce(t('flowNextFixed'), { assertive: true }); return; }
    deleteRule(rule.from, rule.rIx);
  }, [readOnly, deleteRule, t]);

  const onAddConnected = useCallback((id: string, pos?: { x: number; y: number }) => {
    if (readOnly) return;
    const ix = indexOf(id);
    if (ix < 0) return;
    if (steps.length >= 20) { announce(t('flowStepLimit'), { assertive: true }); return; }
    const from = flowPosition(steps[ix]!, ix);
    const added: FlowStep = { stepId: newStepId(), kind: 'landing', pageId: '', position: pos ? { x: Math.round(pos.x), y: Math.round(pos.y) } : { x: from.x + FLOW_NODE.w + GAP_X, y: from.y + FLOW_NODE.h + 40 } };
    // Placed right after its source, so it IS that step's next in order.
    onChange([...steps.slice(0, ix + 1), added, ...steps.slice(ix + 1)]);
    setSelNode(added.stepId!);
    setSelEdge(null);
    announce(t('flowStepAdded', { name: stepLabel(steps[ix]!) }));
  }, [readOnly, indexOf, steps, newStepId, onChange, stepLabel, t]);

  const onKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (readOnly || inTextContext(e.nativeEvent)) return;
    if (eventMatches(e.nativeEvent, REDO) || eventMatches(e.nativeEvent, REDO_ALT)) { e.preventDefault(); if (props.canRedo) { props.onRedo(); announce(t('flowRedone')); } return; }
    if (eventMatches(e.nativeEvent, UNDO)) { e.preventDefault(); if (props.canUndo) { props.onUndo(); announce(t('flowUndone')); } }
  }, [readOnly, props, t]);

  const graphLabels: GraphSurfaceLabels = useMemo(() => ({
    surface: t('flowSurfaceLabel'),
    connectFrom: tc('graphConnectFrom'), connectTo: tc('graphConnectTo'),
    cancelConnect: tc('graphCancelConnect'), connectArmed: tc('graphConnectArmed'),
    connected: tc('graphConnected'), deletedEdge: tc('graphDeletedEdge'),
    home: t('flowEntry'), empty: t('noStepsBody'),
    addConnected: t('flowAddAfter'), edgeSelected: tc('graphEdgeSelected'),
    deviceFrame: tc('graphDeviceFrame'), minimap: tc('graphMinimap'),
  }), [t, tc]);

  const selectedRule = selEdge ? parseRuleEdge(selEdge) : null;
  const ruleStepIx = selectedRule ? indexOf(selectedRule.from) : -1;
  const rule = ruleStepIx >= 0 ? steps[ruleStepIx]!.routing?.[selectedRule!.rIx] : undefined;

  // A condition change is one undo entry; typing a link tag is not one per key.
  const setRule = (next: StepRule, typing = false): void => {
    if (!selectedRule || ruleStepIx < 0) return;
    const out = steps.map((s, i) => (i === ruleStepIx ? { ...s, routing: (s.routing ?? []).map((r, j) => (j === selectedRule.rIx ? next : r)) } : s));
    (typing ? onReplace : onChange)(out);
  };

  return (
    <div className="u-grid u-gap-2" onKeyDown={onKeyDown}>
      <span className="action-bar">
        <Button variant="quiet" size="sm" onClick={() => { props.onUndo(); announce(t('flowUndone')); }} disabled={readOnly || !props.canUndo}>{t('flowUndo')}</Button>
        <Button variant="quiet" size="sm" onClick={() => { props.onRedo(); announce(t('flowRedone')); }} disabled={readOnly || !props.canRedo}>{t('flowRedo')}</Button>
        <span className="u-label-sm muted">{t('flowHint')}</span>
      </span>
      <div className="funnel-flow" data-testid="funnel-flow">
        <GraphSurface
          nodes={nodes}
          edges={edges}
          nodeSize={FLOW_NODE}
          renderNode={(node, { selected }) => {
            const { step } = node.data as { step: FlowStep; ix: number };
            return (
              <div className={`funnel-flow__node${selected ? ' is-selected' : ''}`}>
                <span className="chip chip--muted">{t(`kind_${step.kind}`)}</span>
                <span className="u-label-sm muted u-truncate">{step.pageId ? pageTitle(step.pageId) : t('flowNoPage')}</span>
              </div>
            );
          }}
          selectedNodeId={selNode}
          selectedEdgeId={selEdge}
          onSelectNode={(id) => { setSelNode(id); setSelEdge(null); }}
          onSelectEdge={(id) => { setSelEdge(id || null); setSelNode(null); }}
          onMoveNode={onMoveNode}
          readOnly={readOnly}
          {...(readOnly ? {} : { onConnect, onDeleteEdge, onAddConnected })}
          onActivateNode={(id) => onOpenStep(id)}
          onAnnounce={(msg, politeness) => announce(msg, { assertive: politeness === 'assertive' })}
          labels={graphLabels}
        />
      </div>
      {selectedRule && rule ? (
        <div className="surface-form u-items-end" role="group" aria-label={t('flowRuleHeading', { from: stepLabel(steps[ruleStepIx]!), to: stepLabel(steps[indexOf(rule.goto)] ?? { kind: 'landing', pageId: '' }) })}>
          <label className="u-grid u-gap-1 is-narrow">
            <span className="u-label-sm">{t('flowRuleWhen')}</span>
            <select
              value={rule.when?.outcome ?? (rule.when?.utm ? 'utm' : 'always')}
              disabled={readOnly}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'always') setRule({ goto: rule.goto });
                else if (v === 'utm') setRule({ goto: rule.goto, when: { utm: { key: 'source', value: '' } } });
                else setRule({ goto: rule.goto, when: { outcome: v as 'accepted' | 'declined' } });
              }}
            >
              <option value="always">{t('ruleAlways')}</option>
              <option value="accepted">{t('ruleAccepted')}</option>
              <option value="declined">{t('ruleDeclined')}</option>
              <option value="utm">{t('ruleUtm')}</option>
            </select>
          </label>
          {rule.when?.utm ? (
            <>
              <label className="u-grid u-gap-1 is-narrow">
                <span className="u-label-sm">{t('flowUtmKey')}</span>
                <input value={rule.when.utm.key} disabled={readOnly} onChange={(e) => setRule({ goto: rule.goto, when: { utm: { key: e.target.value, value: rule.when?.utm?.value ?? '' } } }, true)} />
              </label>
              <label className="u-grid u-gap-1 is-narrow">
                <span className="u-label-sm">{t('flowUtmValue')}</span>
                <input value={rule.when.utm.value} disabled={readOnly} onChange={(e) => setRule({ goto: rule.goto, when: { utm: { key: rule.when?.utm?.key ?? '', value: e.target.value } } }, true)} />
              </label>
            </>
          ) : null}
          <Button variant="quiet" onClick={() => deleteRule(selectedRule.from, selectedRule.rIx)} disabled={readOnly}>{t('flowDeleteRule')}</Button>
        </div>
      ) : selEdge?.startsWith('next:') ? (
        <p className="u-m-0 u-label-sm muted">{t('flowNextFixed')}</p>
      ) : null}
    </div>
  );
}

function ruleLabel(r: StepRule, t: LooseT): string {
  if (r.when?.outcome === 'accepted') return t('ruleAccepted');
  if (r.when?.outcome === 'declined') return t('ruleDeclined');
  if (r.when?.utm) return t('flowUtmLabel', { key: r.when.utm.key, value: r.when.utm.value });
  return t('ruleAlways');
}

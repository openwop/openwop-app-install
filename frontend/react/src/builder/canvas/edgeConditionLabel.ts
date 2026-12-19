/**
 * ADR 1254 §3.2 — a short label for a conditional edge, drawn on the canvas so a
 * branch reads at a glance ("withinCap", "not enrolled", "arm = control")
 * without opening the edge inspector.
 *
 * Pure. Reads the same condition shape the edge inspector edits
 * (`{ path, op, value? }`, `schema/workflow.ts` `EdgeCondition`). Only the three
 * operators with an honest one-line reading get a label: `truthy` → the path,
 * `falsy` → "not <path>", `eq` → "<path> = <value>" (a scalar value only).
 * Everything else (and a malformed condition) is `null`: no label beats a
 * misleading one. The words come from the caller's translator.
 */
import type { EdgeCondition } from '../schema/workflow.js';

export type EdgeLabelTranslate = (key: 'edgeLabelFalsy' | 'edgeLabelEq', opts: Record<string, string>) => string;

const MAX_VALUE = 24;

function scalarText(v: unknown): string | null {
  if (typeof v === 'string') return v.length > MAX_VALUE ? `${v.slice(0, MAX_VALUE - 1)}…` : v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return null;
}

export function edgeConditionLabel(condition: EdgeCondition | undefined, translate: EdgeLabelTranslate): string | null {
  if (!condition || typeof condition.path !== 'string') return null;
  const path = condition.path.trim();
  if (!path) return null;
  switch (condition.op) {
    case 'truthy':
      return path;
    case 'falsy':
      return translate('edgeLabelFalsy', { path });
    case 'eq': {
      const value = scalarText(condition.value);
      return value === null ? null : translate('edgeLabelEq', { path, value });
    }
    default:
      return null;
  }
}

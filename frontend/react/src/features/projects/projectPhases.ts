/**
 * ADR 1271 — how the projects page groups its rows: by the deployment's phases
 * when a phase provider answered for any row, otherwise by the charter status.
 * One grouping feeds the filter chips, the list's Phase column and the board's
 * columns, so they never disagree.
 */

import type { TFunction } from 'i18next';
import type { PortfolioRow, ProjectStatus } from './projectsClient.js';

export interface PhaseGroup { id: string; label: string; order: number }
export interface PhaseGrouping {
  /** True when the groups are a provider's phases. */
  byProvider: boolean;
  groups: PhaseGroup[];
  /** The group a row belongs to. */
  keyOf: (row: PortfolioRow) => string;
}

/** The statuses the page groups by without a provider. Archived rows are left
 *  out of the portfolio read, as they were left out of the list before. */
export const STATUS_GROUPS: ReadonlyArray<{ status: ProjectStatus; key: string }> = [
  { status: 'planning', key: 'projects:phasePlanning' },
  { status: 'active', key: 'projects:phaseActive' },
  { status: 'paused', key: 'projects:phasePaused' },
  { status: 'done', key: 'projects:phaseDone' },
];
/** The group for a row the provider gave no phase while others have one. */
export const NO_PHASE = '__none';

export function groupRows(rows: readonly PortfolioRow[], t: TFunction): PhaseGrouping {
  if (!rows.some((r) => r.phase)) {
    return {
      byProvider: false,
      groups: STATUS_GROUPS.map(({ status, key }, order) => ({ id: status, label: t(key), order })),
      keyOf: (r) => r.status,
    };
  }
  const byId = new Map<string, PhaseGroup>();
  let unphased = false;
  for (const r of rows) {
    if (!r.phase) { unphased = true; continue; }
    if (!byId.has(r.phase.id)) byId.set(r.phase.id, { id: r.phase.id, label: r.phase.label, order: r.phase.order });
  }
  const groups = [...byId.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  if (unphased) groups.push({ id: NO_PHASE, label: t('projects:phaseNone'), order: Number.POSITIVE_INFINITY });
  return { byProvider: true, groups, keyOf: (r) => r.phase?.id ?? NO_PHASE };
}

/** A row matches the search on its name, goal or provider subtitle. */
export function matchesQuery(row: PortfolioRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [row.name, row.goal, row.subtitle].some((v) => v?.toLowerCase().includes(q) ?? false);
}

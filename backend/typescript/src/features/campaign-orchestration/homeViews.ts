/**
 * ADR 1246 D7 (P4) — the Campaign Studio home's list filters.
 *
 * Each campaign status belongs to one or more views. `all` is every campaign
 * that is not archived; `in-progress` is work not yet launched (`draft`);
 * `live` is launched and not finished (`active`, `paused`); `archived` is
 * archived. A `completed` campaign is in `all` only. Pure, so the route's counts
 * and its filter can never disagree.
 */
import type { CampaignStatus } from './types.js';

export const HOME_VIEWS = ['all', 'in-progress', 'live', 'archived'] as const;
export type HomeView = (typeof HOME_VIEWS)[number];

export const isHomeView = (v: string): v is HomeView => (HOME_VIEWS as readonly string[]).includes(v);

export function homeViewsOf(status: CampaignStatus): HomeView[] {
  switch (status) {
    case 'archived': return ['archived'];
    case 'draft': return ['all', 'in-progress'];
    case 'active':
    case 'paused': return ['all', 'live'];
    case 'completed': return ['all'];
  }
}

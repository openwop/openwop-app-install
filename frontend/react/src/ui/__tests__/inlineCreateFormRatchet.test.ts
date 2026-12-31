/**
 * issue 5921 — create forms on list pages open from a header button into `CreateDialog`
 * (`ui/CreateDialog.tsx`), not as a form sitting above the list on every visit.
 *
 * A `<form>` rendered directly in a page, tab or panel under `features/` is how that
 * pattern looks in source; edit forms on detail pages look the same, which is why this
 * pins per-file COUNTS instead of refusing every form. The counts only go down:
 *  - a new file with a form, or a higher count, fails: use `CreateDialog` for a create
 *    action, or raise the count here with the reason in the commit;
 *  - a lower count fails too, until the baseline below is lowered to match, so a
 *    moved form cannot quietly come back.
 * Baseline measured 2026-11-14 with /projects moved (PR 1 of issue 5921); Users, Domains,
 * Sharing and API keys moved 2026-12-26 (PR 2); the
 * CRM pages 2026-12-27 (PR 3); eight more pages 2026-12-28 (PR 4).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Like selectArrowRatchet: vitest runs from frontend/react, and jsdom gives no file: URL.
const SRC = join(process.cwd(), 'src');

const BASELINE: Record<string, number> = {
  // Superadmin settings forms, not create forms; moved out of chrome into features (ADR 1241 W1b).
  'features/heartbeat-admin/HeartbeatSettingsPage.tsx': 1,
  'features/managed-tier-admin/FreeTierSettingsPage.tsx': 1,
  'features/advisory-board/AdvisoryBoardPage.tsx': 1,
  'features/agent-knowledge/AgentKnowledgePanel.tsx': 4,
  'features/brand/BrandPage.tsx': 1,
  'features/cms/ReleasesPage.tsx': 2, // ADR 1366 — on one release's own page: rename it, and add a page to it
  'features/cms/SimulatedVisitorsPage.tsx': 1, // ADR 1377 — one page's own screen: what the visitors try and who they are; nothing is added to a list
  'features/campaign-brief/CampaignBriefPage.tsx': 2, // ADR 1246 P6 moved one into the shared BriefEditor
  'features/campaign-connectors/CampaignConnectorsPage.tsx': 1,
  'features/campaign-intel/CampaignIntelPage.tsx': 1,
  'features/campaign-intel/SpendCapsPanel.tsx': 1,
  // INT-05 — a what-if calculator: it adds a budget-split scenario to compare in the panel; nothing is created.
  'features/campaign-intel/WhatIfPanel.tsx': 1,
  'features/campaign-ops/ClientCollaboratorsPanel.tsx': 2,
  'features/campaign-ops/OperationsPage.tsx': 3,
  'features/campaign-ops/TeamPanel.tsx': 1,
  'features/campaign-orchestration/CampaignDetailPage.tsx': 1,
  'features/campaign-orchestration/CampaignStudioPage.tsx': 1,
  'features/cdp/CdpConsolePage.tsx': 1,
  'features/channel-ingress/ConnectionChannelPanel.tsx': 2,
  'features/claude-code/ClaudeCodePairPage.tsx': 1,
  'features/consent/ConsentPage.tsx': 1,
  'features/creative-video/CreativeVideoPage.tsx': 1,
  'features/crm/CompanyDetailPage.tsx': 1,
  'features/crm/ContactsTab.tsx': 3,
  'features/crm/DealDetailPage.tsx': 2,
  'features/crm/GmailSyncTab.tsx': 1,
  'features/crm/PipelinesPage.tsx': 1,
  'features/crm/PublicBookingPage.tsx': 1,
  'features/crm/PublicSignPage.tsx': 1,
  'features/csm/CsmPage.tsx': 2,
  'features/dealers/OutletDetailPage.tsx': 1,
  'features/docs/DocsPublicPage.tsx': 1,
  'features/email/EmailPage.tsx': 1,
  'features/entities/EntitiesPage.tsx': 2,
  'features/experiments/ExperimentDetailPage.tsx': 1,
  'features/experiments/ExperimentsPage.tsx': 1,
  'features/experiments/OptimizePanel.tsx': 1,
  'features/forms/FormsPage.tsx': 1,
  'features/funnels/FunnelsPage.tsx': 1,
  'features/notebooks/NotebooksPage.tsx': 4,
  'features/podcasts/PodcastStudioPage.tsx': 3,
  'features/priority-matrix/PriorityListPage.tsx': 3,
  'features/priority-matrix/PriorityMatrixPage.tsx': 2,
  'features/product-discovery/DiscoveryPage.tsx': 1,
  'features/production/ProductionPage.tsx': 1,
  'features/team-intent-ledger/ProjectLedgerTab.tsx': 1, // core-shrink W2c — moved from features/projects
  'features/recommendations/RecommendationsPage.tsx': 1,
  'features/settings-shell/SecurityPanel.tsx': 1,
  'features/sharing/SharedVerifyPanel.tsx': 1, // ADR 1141 — a visitor's one-time-code entry on the public share page, not a create action (the PublicSignPage class)
  'features/site/BlogPage.tsx': 1,
  'features/strategy/StrategyPage.tsx': 1,
  'features/territories/TerritoriesPage.tsx': 2,
  'features/webinars/WebinarsPage.tsx': 1,
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === '__tests__' || name === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/(Page|Tab|Panel)\.tsx$/.test(name)) out.push(p);
  }
  return out;
}

function census(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of walk(join(SRC, 'features'))) {
    const n = (readFileSync(file, 'utf8').match(/<form\b/g) ?? []).length;
    if (n > 0) counts[relative(SRC, file).split('\\').join('/')] = n;
  }
  return counts;
}

describe('inline create forms on list pages (issue 5921)', () => {
  const now = census();
  it('no page, tab or panel gains a form (use CreateDialog for a create action)', () => {
    const grew = Object.entries(now).filter(([f, n]) => n > (BASELINE[f] ?? 0)).map(([f, n]) => `${f}: ${BASELINE[f] ?? 0} -> ${n}`);
    expect(grew, 'a create form belongs in ui/CreateDialog, opened from the page header').toEqual([]);
  });
  it('the baseline is lowered when a form moves out, so it cannot quietly come back', () => {
    const shrank = Object.entries(BASELINE).filter(([f, n]) => (now[f] ?? 0) < n).map(([f, n]) => `${f}: ${n} -> ${now[f] ?? 0}`);
    expect(shrank, 'lower these counts in BASELINE').toEqual([]);
  });
  it('the census is not vacuous: it sees forms, and /projects has none', () => {
    expect(Object.keys(now).length).toBeGreaterThan(40);
    expect(now['features/projects/ProjectsPage.tsx']).toBeUndefined();
  });
});

// ADR 1107 D4 — `.chip` is the one status primitive; `StatusBadge` migrates to it. The
// count of production files that render `<StatusBadge` only goes down. Red when a new file
// uses it (use `.chip`), or when a migrated file leaves this number too high.
const STATUS_BADGE_FILES = 35;
it('no new file renders <StatusBadge>', () => {
  const uses: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== '__tests__' && name !== 'node_modules') walk(p); }
      else if (name.endsWith('.tsx') && !name.endsWith('.test.tsx') && /<StatusBadge\b/.test(readFileSync(p, 'utf8'))) uses.push(relative(SRC, p));
    }
  };
  walk(SRC);
  expect(uses.length, uses.join('\n')).toBe(STATUS_BADGE_FILES);
});

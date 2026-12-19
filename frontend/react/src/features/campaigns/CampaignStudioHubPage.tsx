/**
 * Campaign Studio console (ADR 0200 Phase 2) — one destination for the campaign
 * chain: Briefs → Campaigns → Performance → Intelligence.
 *
 * PROJECTS its tabs from the `FEATURES` manifest
 * (`visibleHubRoutes(FEATURES, isVisible, 'campaigns')`) — no second registry, the
 * same single-source gating the nav rail uses. A flat console: no scope pill (the
 * Access Hub's Workspace·Personal axis has no meaning here). Each tab is gated by
 * its own `featureId`, so the console shows only the sub-features enabled for the
 * caller — and a designed empty-state when none are (the admin opted into the
 * console via the `campaigns` toggle but hasn't enabled a sub-feature yet).
 *
 * Reading `FEATURES` here is safe: the page is lazy-imported (`routes.tsx`), so by
 * render time the manifest is fully composed (the ModelsHubPage precedent).
 * `routes.tsx` itself must NOT import FEATURES.
 *
 * @see docs/adr/0200-feature-chain-consolidation.md §Phase 2
 */
import { Suspense, useMemo } from 'react';
import { ErrorBoundary } from '../../ui/index.js';
import { useTranslation } from 'react-i18next';
import { FEATURES } from '../../chrome/features.js';
import { HubProvider } from '../../chrome/hubContext.js';
import { useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { useEffectiveAccess, isAdminCaller } from '../../client/useEffectiveAccess.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { StateCard } from '../../ui/StateCard.js';
import { Tabs, TabPanel, useUrlTab, type TabItem } from '../../ui/Tabs.js';
import { tabIdOf, visibleHubRoutes } from '../../chrome/hubProjection.js';
import { navLabel } from '../../chrome/navText.js';
import { CampaignStudioHome, type HomeLibraryLink } from './CampaignStudioHome.js';

export function CampaignStudioHubPage(): JSX.Element {
  const { t } = useTranslation('campaigns');
  const isVisible = useFeatureVisible();
  const isAdmin = isAdminCaller(useEffectiveAccess()); // AHC-1/MHC-1/CDC-1/CSCC-1 — gate admin-tier tabs

  const routes = useMemo(() => visibleHubRoutes(FEATURES, isVisible, isAdmin, 'campaigns'), [isVisible, isAdmin]);
  const ids = routes.map(tabIdOf);
  const [active, setActive] = useUrlTab('tab', ids, ids[0] ?? '');

  const labels: string[] = routes.map((r) => {
    const id = tabIdOf(r);
    return t(`tab_${id}`, { defaultValue: (r.nav ? navLabel(r.nav) : '') || id });
  });
  const items: TabItem[] = routes.map((r, i) => ({ id: tabIdOf(r), label: labels[i] ?? tabIdOf(r) }));
  const activeRoute = routes.find((r) => tabIdOf(r) === active);

  // ADR 1154 D9 — with the guided flow on, this page is the home, not six tabs.
  // The home is one read under the campaign-orchestration toggle, so it needs
  // that feature too.
  //
  // ADR 1246 D7 (P4) — the Library is five described cards for what is set up
  // once per client. The old hub pages (briefs, campaigns, performance, …) are
  // NOT repeated: the guided flow replaces them, and each keeps its own path.
  // A card whose page is a hub route shows only while that route is visible
  // (the same projection the tabs use, no second registry); Brand, the team
  // and Connections are always-on pages.
  const guided = isVisible('campaigns.guided') && isVisible('campaign-orchestration');
  const hubHas = (path: string): boolean => routes.some((r) => r.path === path);
  const library: HomeLibraryLink[] = [
    { to: '/brand', label: t('libraryBrand'), description: t('libraryBrandDesc') },
    // Personas are a tab of the brief page.
    ...(hubHas('/campaign-brief') ? [{ to: '/campaign-brief?tab=personas', label: t('libraryPersonas'), description: t('libraryPersonasDesc') }] : []),
    ...(hubHas('/campaign-playbooks') ? [{ to: '/campaign-playbooks', label: t('libraryPlaybooks'), description: t('libraryPlaybooksDesc') }] : []),
    { to: '/team', label: t('libraryTeam'), description: t('libraryTeamDesc') },
    { to: '/connections', label: t('libraryConnections'), description: t('libraryConnectionsDesc') },
  ];
  if (guided) {
    return (
      <section className="u-grid u-gap-4" data-walkthrough="campaign-studio.page">
        <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('homeLede')} />
        {/* No panel boundary here: the home has no tabs and is not lazy, so a render
            throw reaches the page boundary, which keys on the pathname. Every link
            on the home changes the pathname, so that boundary recovers (ADR 0715). */}
        <CampaignStudioHome library={library} />
      </section>
    );
  }

  return (
    <section className="campaign-studio-hub u-grid u-gap-4" data-walkthrough="campaign-studio.page">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />

      {routes.length === 0 ? (
        <StateCard title={t('emptyTitle')} body={t('emptyBody')} />
      ) : (
        <>
          <Tabs
            items={items}
            value={active}
            onChange={setActive}
            label={t('tablistLabel')}
            idBase="campaigns"
            className="u-wrap"
          />
          <TabPanel idBase="campaigns" tabId={active}>
            {/*
              PANEL-level Suspense AND ErrorBoundary — two different failure modes (ADR 0715).
              `<Suspense>` catches SUSPENSION while a lazy pane loads. It does NOT catch
              FAILURE: a rejected dynamic import is an error, so without a boundary here it
              unwinds to the page boundary (`App.tsx` / `SiteShell.tsx`) and replaces the WHOLE
              console — header and tab strip included. Worse, those boundaries key on
              `resetKey={location.pathname}` while hub tabs are a QUERY PARAM (`useUrlTab` ->
              `useSearchParams`), so the pathname never changes, the boundary never resets, and
              one broken tab wedges the page until a full reload. Hence `resetKey={active}`: a
              failed pane stays scoped to its own tab and clears when the user moves to a
              healthy one. Not hypothetical here — CLAUDE.md records that a frontend deploy
              PRUNES old assets while a stale shell is still served, which is exactly this.
              (This comment previously cited `settings-shell/SettingsPage.tsx:54` as already
              doing it "correctly". Wrong twice: the path is stale — it is
              `features/settings-shell/` — and that page had Suspense and ZERO ErrorBoundary,
              modelling only the suspension half. Four consoles were made to "agree" with it,
              which is how the error lane stayed open.)
            */}
            <ErrorBoundary resetKey={active} label={`campaigns hub panel ${active}`}>
              <Suspense fallback={<StateCard loading title={t('common:loading')} />}>
                {activeRoute ? <HubProvider>{activeRoute.element}</HubProvider> : null}
              </Suspense>
            </ErrorBoundary>
          </TabPanel>
        </>
      )}
    </section>
  );
}

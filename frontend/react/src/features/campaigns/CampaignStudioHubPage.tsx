/**
 * Campaign Studio (ADR 0200 Phase 2; ADR 1154 D9) — one destination for the
 * campaign chain.
 *
 * ADR 1154 P6 step 3 retired the six tabs. `/campaign-studio` is the guided home:
 * what needs you, every campaign on its six steps, and the Library. Each old tab's
 * page keeps its own path (ADR 0200: saved menu overrides keep working), and each
 * has a way in from the home: Briefs and Campaigns are the home itself, Playbooks,
 * Operations, Performance and Intelligence are Library cards and links where
 * their work is (the D9 correction, 2026-12-19).
 *
 * An old `?tab=<id>` link (bookmarks, the brief page's own deep links) goes to
 * that tab's page, carrying the rest of its query. The embedded brief page kept
 * its own tab in `section` (CC-HUB-1); standalone it is `tab` again.
 *
 * The home is one read under `campaign-orchestration`. With that feature off the
 * page draws no campaign list; it says why and lists every campaign page that is
 * on, so none of them is left without a way in.
 *
 * The Library and the old-tab redirect PROJECT from the `FEATURES` manifest
 * (`visibleHubRoutes(FEATURES, isVisible, 'campaigns')`): no second registry, the
 * same gating the nav rail uses. Reading `FEATURES` here is safe: the page is
 * lazy-imported (`routes.tsx`). `routes.tsx` itself must NOT import FEATURES.
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md §D9, P6
 */
import { useMemo } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { FEATURES } from '../../chrome/features.js';
import { useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { useEffectiveAccess, isAdminCaller } from '../../client/useEffectiveAccess.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { StateCard } from '../../ui/StateCard.js';
import { BarChartIcon, BookOpenIcon, BriefcaseIcon, DownloadIcon, InboxIcon, PlugIcon, SparklesIcon, UsersIcon } from '../../ui/icons/index.js';
import { tabIdOf, visibleHubRoutes } from '../../chrome/hubProjection.js';
import { navHint, navLabel } from '../../chrome/navText.js';
import { CampaignStudioHome, HomeLibrary, type HomeLibraryLink } from './CampaignStudioHome.js';

/** Where an old `?tab=` link goes: the tab's own page, with the rest of the query. */
export function oldTabTarget(path: string, search: URLSearchParams): string {
  const rest = new URLSearchParams(search);
  rest.delete('tab');
  const section = rest.get('section');
  if (section) { rest.delete('section'); rest.set('tab', section); }
  const q = rest.toString();
  return q ? `${path}?${q}` : path;
}

/** ADR 0954 D10 — lead notices sent before the CRM had a queue link here with
 *  `?client=&lead=`. They open that lead in that client's queue. */
export function oldLeadTarget(search: URLSearchParams): string | null {
  const client = search.get('client');
  const lead = search.get('lead');
  return client && lead ? `/crm?${new URLSearchParams({ tab: 'leads', client, lead }).toString()}` : null;
}

export function CampaignStudioHubPage(): JSX.Element {
  const { t } = useTranslation('campaigns');
  const isVisible = useFeatureVisible();
  const isAdmin = isAdminCaller(useEffectiveAccess()); // AHC-1/MHC-1/CDC-1/CSCC-1 — admin-tier pages
  const [search] = useSearchParams();

  const routes = useMemo(() => visibleHubRoutes(FEATURES, isVisible, isAdmin, 'campaigns'), [isVisible, isAdmin]);

  const leadTarget = oldLeadTarget(search);
  if (leadTarget) return <Navigate replace to={leadTarget} />;

  const oldTab = search.get('tab');
  const oldTabRoute = oldTab ? routes.find((r) => tabIdOf(r) === oldTab) : undefined;
  if (oldTabRoute) return <Navigate replace to={oldTabTarget(oldTabRoute.path, search)} />;

  // ADR 1246 D7 (P4) — the Library is described cards for what is set up once per
  // client. The briefs and campaigns pages are NOT repeated: the home replaces
  // them, and each keeps its own path. CORRECTED (ADR 1154 P6, user decision
  // 2026-12-19): Operations, Performance and Intelligence had no other way in, so
  // each has a card. A card whose page is a campaign page shows only while that
  // page is on (the same projection as the nav rail); Brand, the team and
  // Connections are always-on pages.
  const hubHas = (path: string): boolean => routes.some((r) => r.path === path);
  const library: HomeLibraryLink[] = [
    { icon: <SparklesIcon size={20} aria-hidden />, to: '/brand', label: t('libraryBrand'), description: t('libraryBrandDesc') },
    // Personas are a tab of the brief page.
    ...(hubHas('/campaign-brief') ? [{ icon: <UsersIcon size={20} aria-hidden />, to: '/campaign-brief?tab=personas', label: t('libraryPersonas'), description: t('libraryPersonasDesc') }] : []),
    ...(hubHas('/campaign-playbooks') ? [{ icon: <BookOpenIcon size={20} aria-hidden />, to: '/campaign-playbooks', label: t('libraryPlaybooks'), description: t('libraryPlaybooksDesc') }] : []),
    { icon: <BriefcaseIcon size={20} aria-hidden />, to: '/team', label: t('libraryTeam'), description: t('libraryTeamDesc') },
    { icon: <PlugIcon size={20} aria-hidden />, to: '/connections', label: t('libraryConnections'), description: t('libraryConnectionsDesc') },
    ...(hubHas('/campaign-ops') ? [{ icon: <InboxIcon size={20} aria-hidden />, to: '/campaign-ops', label: t('libraryClientRequests'), description: t('libraryClientRequestsDesc') }] : []),
    ...(hubHas('/campaign-performance') ? [{ icon: <DownloadIcon size={20} aria-hidden />, to: '/campaign-performance', label: t('libraryResults'), description: t('libraryResultsDesc') }] : []),
    ...(hubHas('/campaign-intelligence') ? [{ icon: <BarChartIcon size={20} aria-hidden />, to: '/campaign-intelligence', label: t('libraryIntelligence'), description: t('libraryIntelligenceDesc') }] : []),
  ];

  if (isVisible('campaign-orchestration')) {
    return (
      <section className="u-grid u-gap-4" data-walkthrough="campaign-studio.page">
        <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('homeLede')} />
        {/* No panel boundary: the home is not lazy, so a render throw reaches the
            page boundary, which keys on the pathname. Every link on the home changes
            the pathname, so that boundary recovers (ADR 0715). */}
        <CampaignStudioHome library={library} />
      </section>
    );
  }

  // Without campaign-orchestration there is no campaign list. Every campaign
  // page that is on is listed, first, so the briefs page (which the home would
  // otherwise stand for) still has a way in.
  const pages: HomeLibraryLink[] = routes
    .filter((r) => !library.some((l) => l.to === r.path)) // the Personas card is a tab of the brief page, not the page
    .map((r) => ({
      to: r.path,
      label: t(`tab_${tabIdOf(r)}`, { defaultValue: (r.nav ? navLabel(r.nav) : '') || tabIdOf(r) }),
      ...(r.nav ? { description: navHint(r.nav) } : {}),
    }));
  return (
    <section className="u-grid u-gap-4" data-walkthrough="campaign-studio.page">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />
      <StateCard title={t('noHomeTitle')} body={t('noHomeBody')} />
      <HomeLibrary library={[...pages, ...library]} />
    </section>
  );
}

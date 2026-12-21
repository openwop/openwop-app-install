/**
 * ADR 1154 P6 (user decision 2026-12-19) — Measure's ways out to the pages that
 * feed and widen it, which the guided flow had left with no link:
 *
 *   - "Import results" and "Connect a platform" open Performance for this
 *     campaign's client, on the CSV import and on live sync;
 *   - "Budget across all campaigns" opens Intelligence for the client, the
 *     cross-campaign budget view (this campaign's own row is already here).
 *
 * Each shows only while its page's feature is on for the viewer, the same gate
 * the page itself uses. Links only: nothing here reads or writes.
 */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';

export const performancePath = (orgId: string, open: 'import' | 'sync'): string =>
  `/campaign-performance?org=${encodeURIComponent(orgId)}&open=${open}`;
export const intelligencePath = (orgId: string): string => `/campaign-intelligence?org=${encodeURIComponent(orgId)}`;

export function MeasureLinks({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('campaign-orchestration');
  const visible = useFeatureVisible();
  const perf = visible('campaign-connectors');
  const intel = visible('campaign-intel');
  if (!perf && !intel) return null;
  return (
    <nav className="u-flex u-gap-2 u-wrap u-mt-3" aria-label={t('measureLinksLabel')} data-testid="measure-links">
      {perf ? <Link className="btn secondary btn-sm" to={performancePath(orgId, 'import')}>{t('measureImportResults')}</Link> : null}
      {perf ? <Link className="btn secondary btn-sm" to={performancePath(orgId, 'sync')}>{t('measureConnectPlatform')}</Link> : null}
      {intel ? <Link className="btn secondary btn-sm" to={intelligencePath(orgId)}>{t('measureAllCampaignsBudget')}</Link> : null}
    </nav>
  );
}

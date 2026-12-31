/**
 * ADR 1377 item 8 — Site styles as a screen of the website, for the designer or writer who is
 * no administrator. The panel is the one Site address shows (`SiteLookPanel`); addresses and
 * the rest of that page stay an administrator's.
 */
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { ArrowLeftIcon, GlobeIcon } from '../../ui/icons/index.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { SkeletonRows } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { isNotTheirs, SiteNoAccess } from '../../orgs/SiteNoAccess.js';
import { listReadableOrgs, type Org } from './domainsClient.js';
import { SiteLookPanel } from './SiteLookPanel.js';

export function SiteStylesPage(): JSX.Element {
  const { t } = useTranslation('custom-domains');
  const access = useFeatureAccess('custom-domains');
  const [params, setParams] = useSearchParams();
  const linkedOrg = params.get('org') ?? '';
  const { orgs, orgId, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listReadableOrgs, access.enabled, linkedOrg);
  const notTheirs = isNotTheirs(linkedOrg, orgs);
  return (
    <section className="u-grid u-gap-4">
      <PageHeader eyebrow={t('stylesEyebrow')} title={t('lookTitle')} lede={t('lookLede')} actions={(
        <>
          <Link className="btn-ghost btn-sm" to={orgId && !notTheirs ? `/cms?org=${encodeURIComponent(orgId)}` : '/cms'}><ArrowLeftIcon size={14} /> {t('stylesBack')}</Link>
          {orgs && orgs.length > 1 ? (
            <select value={notTheirs ? '' : orgId} className="u-w-auto" aria-label={t('ui:orgPickerLabel')} onChange={(e) => { setOrgId(e.target.value); setParams({ org: e.target.value }, { replace: true }); }}>
              {notTheirs ? <option value="" disabled>{t('ui:orgPickerLabel')}</option> : null}
              {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
            </select>
          ) : null}
        </>
      )} />
      {access.loading ? <SkeletonRows rows={3} columns={['40%', '60%']} />
        : !access.enabled ? <StateCard icon={<GlobeIcon />} title={t('stylesOffTitle')} body={t('stylesOffBody')} /> : (
          <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} emptyBody={t('stylesNoOrgs')} failedBody={t('stylesOrgsFailed')} icon={<GlobeIcon />}>
            {notTheirs ? <SiteNoAccess others /> : orgId && orgs ? <SiteLookPanel key={orgId} orgId={orgId} titled={false} /> : <SkeletonRows rows={3} columns={['40%', '60%']} />}
          </OrgSelectionState>
        )}
    </section>
  );
}

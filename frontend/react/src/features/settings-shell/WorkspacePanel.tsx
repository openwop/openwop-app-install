/**
 * Workspace panel (ADR 0396, addition 2026-12-22): an index of the workspace
 * settings pages, links only. It offers a page only when the caller can open it,
 * and never says a setting can be changed here: each page decides that.
 */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useOpenableNav } from '../../chrome/navConfig/NavConfigProvider.js';
import { isAdminCaller, useEffectiveAccessState } from '../../client/useEffectiveAccess.js';
import { useAllFeatureAccess, useFeatureLocked, useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { featureStoreHref } from '../../featureToggles/lockedTargets.js';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { LockIcon } from '../../ui/icons/index.js';
import { lockFeatureOf, openableWorkspaceSettings } from './workspaceSettings.js';

export function WorkspacePanel(): JSX.Element {
  const { t } = useTranslation('settings-shell');
  const nav = useOpenableNav();
  const { access, resolved, failed, retry } = useEffectiveAccessState();
  const { loading, resolutionFailed, reload } = useAllFeatureAccess();
  const isVisible = useFeatureVisible();
  const isLocked = useFeatureLocked();

  if (!resolved || loading) return <StateCard loading title={t('loadingPanel')} />;

  const sections = openableWorkspaceSettings(nav, isVisible, isAdminCaller(access));
  // A failed read hides pages, so say the list may be short rather than let it
  // read as "you have no access".
  const incomplete = failed || resolutionFailed;
  const retryReads = (): void => {
    if (failed) retry();
    if (resolutionFailed) reload();
  };

  return (
    <div className="u-grid u-gap-4">
      <p className="muted u-m-0">{t('ws_lede')}</p>
      {incomplete ? (
        <Notice
          variant="warning"
          announce={t('ws_incomplete')}
          actions={<Button variant="secondary" size="sm" onClick={retryReads}>{t('ws_retry')}</Button>}
        >
          {t('ws_incomplete')}
        </Notice>
      ) : null}
      {sections.length === 0 && !incomplete ? <StateCard title={t('ws_emptyTitle')} body={t('ws_emptyBody')} /> : null}
      {sections.map((section) => (
        <section key={section.id} aria-labelledby={`settings-ws-${section.id}`}>
          <h3 id={`settings-ws-${section.id}`} className="u-mt-0">{t(section.titleKey)}</h3>
          <ul className="card-grid u-list-none u-m-0 u-p-0">
            {section.links.map((l) => {
              const featureId = lockFeatureOf(l.to);
              const locked = isLocked(featureId);
              return (
                <li key={l.to}>
                  <Link to={locked ? featureStoreHref(featureId) : l.to} className="surface-card u-flex u-flex-col u-gap-1 u-h-full">
                    <span className="u-fw-600">{t(l.titleKey)}</span>
                    <span className="muted u-text-sm">{t(l.hintKey)}</span>
                    {locked ? <span><span className="chip"><LockIcon size={12} aria-hidden /> {t('ws_locked')}</span></span> : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

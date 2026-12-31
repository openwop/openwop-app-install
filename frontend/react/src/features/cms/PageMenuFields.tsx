/**
 * ADR 1362 D1 — where a page sits in the site's menu, and whether the page shows the
 * menu at all. Stored as `siteNav` (ADR 1049); keys this form does not edit (extra
 * links, a footer button, a featured card) are kept as they are.
 */
import { useTranslation } from 'react-i18next';
import type { PageSiteNav, SiteNavGroup } from './cmsClient.js';
import { LimitNote } from './TextLimits.js';

const SITE_NAV_GROUPS: readonly SiteNavGroup[] = ['product', 'audience', 'resources', 'trust', 'company', 'legal'];

export function PageMenuFields({ value, savedLabel, isHome, onChange }: {
  value: PageSiteNav | null | undefined;
  /** The label that is stored: it may stay when it is over the limit. */
  savedLabel?: string | undefined;
  /** The home page is the site name's link, so it is never a menu entry. */
  isHome: boolean;
  /** Null when nothing is left to store. */
  onChange: (next: PageSiteNav | null) => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const nav = value ?? {};
  const patch = (changes: { [K in keyof PageSiteNav]?: PageSiteNav[K] | undefined }): void => {
    const next = Object.fromEntries(Object.entries({ ...nav, ...changes }).filter(([, v]) => v !== undefined && v !== '' && v !== false)) as PageSiteNav;
    onChange(Object.keys(next).length > 0 ? next : null);
  };
  return (
    <div className="u-grid u-gap-3">
      {isHome ? null : (
        <>
          <label className="u-grid u-gap-1">
            <span className="u-label-sm">{t('menuGroupLabel')}</span>
            <select
              value={nav.group ?? ''}
              onChange={(e) => {
                const group = SITE_NAV_GROUPS.find((g) => g === e.target.value);
                // Leaving the menu drops what only means something inside it.
                patch(group ? { group } : { group: undefined, groupLabel: undefined, primary: undefined });
              }}
            >
              <option value="">{t('menuGroupNone')}</option>
              {SITE_NAV_GROUPS.map((g) => <option key={g} value={g}>{t(`menuGroup_${g}`)}</option>)}
            </select>
          </label>
          {nav.group ? (
            <>
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{t('menuLabelLabel')}</span>
                <input value={nav.label ?? ''} placeholder={t('menuLabelPlaceholder')} onChange={(e) => patch({ label: e.target.value })} />
                <LimitNote value={nav.label ?? ''} max={40} kept={nav.label === savedLabel} />
              </label>
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{t('menuOrderLabel')}</span>
                <input
                  type="number" min={0} max={999} step={1} className="u-w-auto" value={nav.order ?? ''}
                  onChange={(e) => {
                    const n = e.target.value === '' ? undefined : Math.min(999, Math.max(0, Math.trunc(Number(e.target.value))));
                    patch({ order: n === undefined || Number.isNaN(n) ? undefined : n });
                  }}
                />
              </label>
              <label className="u-flex u-gap-2 u-items-center">
                <input type="checkbox" checked={nav.primary === true} onChange={(e) => patch({ primary: e.target.checked })} />
                <span>{t('menuPrimaryToggle')}</span>
              </label>
            </>
          ) : null}
        </>
      )}
      <label className="u-flex u-gap-2 u-items-center">
        <input type="checkbox" checked={nav.frame === 'none'} onChange={(e) => patch({ frame: e.target.checked ? 'none' : undefined })} />
        <span>{t('menuHideToggle')}</span>
      </label>
      <span className="u-label-sm">{t('menuHint')}</span>
    </div>
  );
}

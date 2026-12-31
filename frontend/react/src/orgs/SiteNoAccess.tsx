/**
 * ADR 1377 item 8 — a link into a website this person has no right to look at. Said once and
 * plainly, instead of a refusal beside a skeleton that never ends, or another site's page opening
 * in its place. It is the server's own answer, also for a workspace administrator: with no role in
 * that organization every one of its website routes refuses them.
 */
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ShieldIcon } from '../ui/icons/index.js';
import { StateCard } from '../ui/StateCard.js';

/** `asked`: the organization a link named. False while the list is still being read. */
export const isNotTheirs = (asked: string | undefined, orgs: ReadonlyArray<{ orgId: string }> | null): boolean =>
  Boolean(asked) && orgs !== null && !orgs.some((o) => o.orgId === asked);

/** `others`: they have a website to go back to. */
export function SiteNoAccess({ others }: { others: boolean }): JSX.Element {
  const { t } = useTranslation('ui');
  return (
    <StateCard icon={<ShieldIcon size={20} />} title={t('siteNoAccessTitle')} body={t('siteNoAccessBody')}
      action={<Link className="secondary btn-sm" to={others ? '/cms' : '/'}>{t(others ? 'siteNoAccessToSites' : 'siteNoAccessHome')}</Link>} />
  );
}

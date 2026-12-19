/**
 * Campaign Studio PRO-03 (part) — who and which vendors a production plan matched
 * to one asset, and whether its route is backed by any of them.
 *
 * A saved plan records, per asset, the team members it suggests (with a reason), the
 * skills that match, what is missing, and the vendors it matched (with a reason). The
 * plan dialog showed the route and a rationale and none of that, so "In-house" could
 * not be checked against a name.
 *
 * `routeConcerns` is arithmetic on the saved plan, not a judgement: an in-house route
 * that names nobody, or an outside route that names no vendor on file. The names and
 * reasons themselves are the model's; a vendor is always one from the directory (the
 * server drops any other), a person's name is not checked against the team.
 */
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/Notice.js';
import type { ProductionRecommendation } from './productionClient.js';

export type RouteConcern = 'in_house_no_person' | 'outside_no_vendor';

const named = <T extends { name: string }>(rows: readonly T[] | undefined): T[] => (rows ?? []).filter((r) => r.name.trim() !== '');

/** What the route claims that the plan's own matches do not back. */
export function routeConcerns(rec: ProductionRecommendation): RouteConcern[] {
  const people = named(rec.internalMatch?.suggestedMembers).length;
  const vendors = named(rec.matchingVendors).length;
  const out: RouteConcern[] = [];
  if ((rec.executionRoute === 'internal' || rec.executionRoute === 'hybrid') && people === 0) out.push('in_house_no_person');
  if ((rec.executionRoute === 'contractor' || rec.executionRoute === 'agency' || rec.executionRoute === 'hybrid') && vendors === 0) out.push('outside_no_vendor');
  return out;
}

export function PlanMatches({ rec }: { rec: ProductionRecommendation }): JSX.Element | null {
  const { t } = useTranslation('production');
  const people = named(rec.internalMatch?.suggestedMembers);
  const vendors = named(rec.matchingVendors);
  const skills = (rec.internalMatch?.matchingSkills ?? []).filter((s) => s.trim() !== '');
  const missing = (rec.internalMatch?.gaps ?? []).filter((s) => s.trim() !== '');
  const concerns = routeConcerns(rec);
  if (people.length + vendors.length + skills.length + missing.length + concerns.length === 0) return null;

  return (
    <div className="u-grid u-gap-1 u-text-sm" data-testid="plan-matches">
      {people.length > 0 ? (
        <div>
          <span className="u-label-sm">{t('matchPeople')}</span>
          <ul className="u-m-0 u-pl-3" data-testid="plan-match-people">
            {people.map((m, i) => (
              <li key={i}><strong>{m.name}</strong>{m.role ? ` (${m.role})` : ''}{m.fitReason ? `: ${m.fitReason}` : ''}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {skills.length > 0 ? <p className="u-m-0" data-testid="plan-match-skills"><span className="u-label-sm">{t('matchSkills')}</span> {skills.join(', ')}</p> : null}
      {missing.length > 0 ? <p className="u-m-0" data-testid="plan-match-missing"><span className="u-label-sm">{t('matchMissing')}</span> {missing.join(', ')}</p> : null}
      {vendors.length > 0 ? (
        <div>
          <span className="u-label-sm">{t('matchVendors')}</span>
          <ul className="u-m-0 u-pl-3" data-testid="plan-match-vendors">
            {vendors.map((v) => (
              <li key={v.vendorId}><strong>{v.name}</strong> ({t(`route_${v.type}`)}){v.matchReason ? `: ${v.matchReason}` : ''}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {concerns.map((c) => <Notice key={c} variant="warning">{t(`matchConcern_${c}`)}</Notice>)}
      {people.length + vendors.length > 0 ? <p className="muted u-fs-12 u-m-0">{t('matchSource')}</p> : null}
    </div>
  );
}

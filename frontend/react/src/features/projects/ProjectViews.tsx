/**
 * The Projects page's two views of the portfolio read (ADR 1094 / ADR 1271):
 * the List is a `<DataTable>` (Project · Phase · Lead · Next), the Board a
 * column of cards per phase. Both take their phase chip, second line, lead and
 * next step from the SAME helpers below, so the two views never diverge (the
 * `primaryAction`/`subLine` precedent on `/agents`). Every cell that opens a
 * project is a `<Link>` (§4.5 rule 12).
 */

import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router-dom';
import { Avatar } from '../../ui/Avatar.js';
import type { DataColumn } from '../../ui/DataTable.js';
import { ChevronRightIcon } from '../../ui/icons/index.js';
import { formatDate } from '../../i18n/format.js';
import type { PortfolioRow, ProjectStatus, ProjectHealth } from './projectsClient.js';
import type { PhaseGroup, PhaseGrouping } from './projectPhases.js';

// Status/health are project lifecycle markers, not run-states — but the §5.3
// chip families read naturally here (text label + tone, so colour is never the
// sole signal): paused→warning, off-track→danger, active/on-track→success.
// PROJ-UX-3 — exported as THE one mapping: the Overview strip used to carry its
// own divergent palette (active→accent, paused→muted, done→success), so the
// same project's `active` chip changed family between the card you clicked and
// the detail it opened. §5.3: "reuse these mappings so a state looks identical
// everywhere".
export const STATUS_CHIP: Record<ProjectStatus, string> = {
  planning: 'chip--muted',
  active: 'chip--success',
  paused: 'chip--warning',
  done: 'chip--muted',
  archived: 'chip--muted',
};
export const HEALTH_CHIP: Record<ProjectHealth, string> = {
  'on-track': 'chip--success',
  'at-risk': 'chip--warning',
  'off-track': 'chip--danger',
};
const HEALTH_KEY: Record<ProjectHealth, string> = {
  'on-track': 'healthOnTrack',
  'at-risk': 'healthAtRisk',
  'off-track': 'healthOffTrack',
};

const hrefOf = (r: PortfolioRow): string => `/projects/${encodeURIComponent(r.id)}`;

/** The muted second line: the provider's subtitle (e.g. the client), else the goal. */
function secondLine(r: PortfolioRow): string | undefined {
  return r.subtitle || r.goal || undefined;
}

/** The next step as one line: the text, then its date when it has one. */
export function nextLine(r: PortfolioRow): string | undefined {
  if (!r.next) return undefined;
  return r.next.dueDate ? `${r.next.text} · ${formatDate(r.next.dueDate)}` : r.next.text;
}

/** The health a row shows: a provider's computed level, else the person's own. */
function healthOf(r: PortfolioRow): ProjectHealth | null {
  return r.health.computed?.level ?? r.health.manual;
}

/** The phase as a tonal chip. Built-in statuses keep their §5.3 tone. */
export function PhaseChip({ row, grouping, groups }: { row: PortfolioRow; grouping: PhaseGrouping; groups: PhaseGroup[] }): JSX.Element {
  const id = grouping.keyOf(row);
  const label = groups.find((g) => g.id === id)?.label ?? id;
  const tone = grouping.byProvider ? 'chip--accent' : STATUS_CHIP[row.status];
  return <span className={`chip ${tone}`}>{label}</span>;
}

function RowChips({ r, t }: { r: PortfolioRow; t: TFunction }): JSX.Element | null {
  const health = healthOf(r);
  if (!health && r.visibility !== 'private' && r.facet !== 'feature' && r.facet !== 'campaign') return null;
  return (
    <span className="u-flex u-gap-1 u-wrap u-items-center">
      {health ? <span className={`chip ${HEALTH_CHIP[health]}`}>{t(HEALTH_KEY[health])}</span> : null}
      {r.visibility === 'private' ? <span className="chip chip--muted">{t('visibilityPrivate')}</span> : null}
      {/* ADR 0852 — a feature is a project with a label; a campaign's project says whose it is. */}
      {r.facet === 'feature' ? <span className="chip chip--accent">{t('facetFeature')}</span> : null}
      {r.facet === 'campaign' ? <span className="chip chip--muted">{t('facetCampaign')}</span> : null}
    </span>
  );
}

function LeadCell({ r, t }: { r: PortfolioRow; t: TFunction }): JSX.Element {
  if (!r.lead) return <span className="muted">{t('noLead')}</span>;
  return (
    <span className="u-flex u-items-center u-gap-2">
      <Avatar name={r.lead.name} hueKey={r.lead.ref} size={24} />
      <span>{r.lead.name}</span>
    </span>
  );
}

/** The List view's columns. The Project cell is the row header and the link. */
export function projectColumns(t: TFunction, grouping: PhaseGrouping, groups: PhaseGroup[]): DataColumn<PortfolioRow>[] {
  const orderOf = (r: PortfolioRow): number => groups.find((g) => g.id === grouping.keyOf(r))?.order ?? Number.MAX_SAFE_INTEGER;
  return [
    {
      key: 'project', header: t('colProject'), rowHeader: true,
      sortValue: (r) => r.name.toLowerCase(),
      render: (r) => (
        <span className="u-flex u-flex-col u-gap-1">
          <span className="u-flex u-items-center u-gap-2 u-wrap">
            <Link to={hrefOf(r)}><strong>{r.name}</strong></Link>
            <RowChips r={r} t={t} />
          </span>
          {secondLine(r) ? <span className="muted u-fs-13">{secondLine(r)}</span> : null}
        </span>
      ),
    },
    { key: 'phase', header: t('colPhase'), sortValue: orderOf, render: (r) => <PhaseChip row={r} grouping={grouping} groups={groups} /> },
    { key: 'lead', header: t('colLead'), sortValue: (r) => r.lead?.name.toLowerCase() ?? null, render: (r) => <LeadCell r={r} t={t} /> },
    { key: 'next', header: t('colNext'), sortValue: (r) => r.next?.dueDate ?? null, render: (r) => <span className="muted">{nextLine(r) ?? t('noNext')}</span> },
    {
      key: 'open', header: <span className="sr-only">{t('openProjectAction')}</span>, align: 'right',
      // The row's second way in, for a pointer; the name is its keyboard link.
      render: (r) => <Link to={hrefOf(r)} tabIndex={-1} aria-hidden className="projects-row-open"><ChevronRightIcon size={18} aria-hidden /></Link>,
    },
  ];
}

/** One card in a Board column. The whole card is the link (§4.5 rule 12). */
export function ProjectBoardCard({ row: r }: { row: PortfolioRow }): JSX.Element {
  const { t } = useTranslation('projects');
  const next = nextLine(r);
  return (
    <Link to={hrefOf(r)} className="surface-card u-flex u-flex-col u-gap-2" title={t('openProject', { name: r.name })}>
      <strong className="u-fs-14">{r.name}</strong>
      {secondLine(r) ? <span className="muted u-fs-13">{secondLine(r)}</span> : null}
      <RowChips r={r} t={t} />
      {r.lead ? <LeadCell r={r} t={t} /> : null}
      {next ? <span className="muted u-fs-12">{next}</span> : null}
    </Link>
  );
}

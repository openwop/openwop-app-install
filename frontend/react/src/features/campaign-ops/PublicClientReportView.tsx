/**
 * ADR 0957 D5 (P2) — the client's page for a published report, rendered by the
 * sharing viewer for a `client_report` link (`/shared/:token`). Link-only mode:
 * no app chrome and no navigation to anything outside this one report.
 *
 * It renders the SAME figures table as the agency's review view
 * (`ReportFiguresTable`), from the frozen snapshot the server sent: no figure is
 * computed here, a missing figure reads "Not available" (never 0), and each
 * figure keeps its source and honesty notes. The server re-checks the link on
 * every request, so a revoked, expired or withdrawn report never reaches here.
 */
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../../i18n/format.js';
import { ReportFiguresTable, type ReportFigure } from './reportFigures.js';
import { StateCard } from '../../ui/StateCard.js';
import type { ClientReport } from './reportsClient.js';

/** Only the fields this view renders, derived from the existing report types.
 * This is a read model, not another public wire schema or an authorization check. */
type PublicReport = Pick<ClientReport, 'title' | 'periodStart' | 'periodEnd'> & {
  clientName: string;
  publishedAt: string | null;
  metrics: Record<string, ReportFigure>;
};

// The existing metric unit union owns the vocabulary; a newly added unit must
// also be given an explicit boundary entry at typecheck time.
const FIGURE_UNITS: Record<ReportFigure['unit'], true> = { count: true, currency: true, ratio: true, duration: true };

function isFigureUnit(value: unknown): value is ReportFigure['unit'] {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FIGURE_UNITS, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalText(value: unknown): value is string | null | undefined {
  return value == null || typeof value === 'string';
}

/** Validate the consumed figure fields. `previous` is not rendered here.
 * Nullish optional currency/notes retain their existing absence semantics. */
function readFigure(value: unknown): ReportFigure | null {
  if (!isRecord(value)) return null;
  const { value: amount, unit, currency, lineage } = value;
  if (amount !== null && (typeof amount !== 'number' || !Number.isFinite(amount))) return null;
  if (!isFigureUnit(unit)) return null;
  if (!isOptionalText(currency) || !isRecord(lineage)) return null;
  const { source, computedAt, rows, notes } = lineage;
  if (typeof source !== 'string' || typeof computedAt !== 'string') return null;
  if (rows !== undefined && (typeof rows !== 'number' || !Number.isFinite(rows))) return null;
  if (notes != null && (!Array.isArray(notes) || !notes.every((note: unknown) => typeof note === 'string'))) return null;
  return {
    value: amount, unit,
    ...(currency != null ? { currency } : {}),
    lineage: {
      source, computedAt,
      ...(rows !== undefined ? { rows } : {}),
      ...(notes != null ? { notes } : {}),
    },
  };
}

/** Missing/nullish snapshots or metric maps are the existing empty report.
 * A present malformed field is a failed display, never an empty/partial table.
 * Recipient/hash/table/previous metadata is deliberately not part of this view. */
function readPublicReport(value: unknown): PublicReport | null {
  if (!isRecord(value)) return null;
  const { title, clientName, periodStart, periodEnd, publishedAt, snapshot } = value;
  if (!isOptionalText(title) || !isOptionalText(clientName) || !isOptionalText(periodStart)
    || !isOptionalText(periodEnd) || !isOptionalText(publishedAt)) return null;
  if (snapshot != null && !isRecord(snapshot)) return null;
  const rawMetrics = snapshot?.metrics;
  if (rawMetrics != null && !isRecord(rawMetrics)) return null;
  const entries: Array<[string, ReportFigure]> = [];
  for (const [key, raw] of Object.entries(rawMetrics ?? {})) {
    const figure = readFigure(raw);
    if (!figure) return null;
    entries.push([key, figure]);
  }
  return {
    title: title ?? '', clientName: clientName ?? '',
    periodStart: periodStart ?? '', periodEnd: periodEnd ?? '', publishedAt: publishedAt ?? null,
    metrics: Object.fromEntries(entries),
  };
}

const COLUMN = { maxWidth: '52rem' } as const;

export function PublicClientReportView({ resource }: { resource: unknown }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const r = readPublicReport(resource);
  if (!r) {
    return (
      <article className="u-p-4 u-mx-auto page-enter" style={COLUMN}>
        <StateCard
          announce
          title={t('reportsPublicInvalidTitle')}
          body={t('reportsPublicInvalidBody')}
        />
      </article>
    );
  }
  const { title, metrics } = r;
  return (
    <article className="u-p-4 u-mx-auto page-enter" style={COLUMN}>
      <header className="u-flex u-flex-col u-gap-2 u-mb-4">
        <h1 className="u-m-0">{title}</h1>
        <p className="muted u-m-0">
          {t('reportsPublicFor', { client: r.clientName })}
          {r.periodStart && r.periodEnd ? <> · {t('reportsPeriodRange', { start: r.periodStart, end: r.periodEnd })}</> : null}
        </p>
        {r.publishedAt ? <p className="muted u-fs-13 u-m-0">{t('reportsPublicPublishedAt', { when: formatDateTime(r.publishedAt) })}</p> : null}
      </header>
      {Object.keys(metrics).length > 0
        ? <ReportFiguresTable metrics={metrics} title={title} />
        : <p className="muted">{t('reportsPublicEmpty')}</p>}
      <p className="muted u-fs-13 u-mt-4">{t('reportsPublicFinePrint')}</p>
    </article>
  );
}

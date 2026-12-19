/**
 * ADR 1254 P1 — the journey's version strip: "v4 live · 1,204 | v3 · 142 |
 * v2 · 3", and a chip, "142 contacts on older versions", that opens the History
 * drawer. Journey mode only; loaded lazily through `JourneySlots`. Informational:
 * stopping or moving an older version arrives in P3/P4.
 */
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { formatNumber } from '../../i18n/format.js';
import type { WorkflowPopulation } from '../../workflows/fleetInsightsClient.js';
import { olderVersionTotal, versionCounts } from './journeyVersions.js';

export default function JourneyVersionStrip({ population, onOpenHistory }: {
  population: WorkflowPopulation;
  onOpenHistory(): void;
}): JSX.Element | null {
  const { t } = useTranslation('builder');
  const versions = versionCounts(population);
  if (versions.length === 0) return null;
  const older = olderVersionTotal(population);
  return (
    <div className="u-flex u-items-center u-gap-2 u-wrap u-fs-11" role="group" aria-label={t('journeyVersionsAria')}>
      <span className="muted">
        {versions.map((v, i) => (
          <span key={v.revision}>
            {i > 0 ? ' | ' : ''}
            {v.live
              ? t('journeyVersionLive', { version: v.version, n: formatNumber(v.total) })
              : t('journeyVersionOther', { version: v.version, n: formatNumber(v.total) })}
          </span>
        ))}
        {population.truncated ? ` ${t('journeyVersionsTruncated')}` : ''}
      </span>
      {older > 0 ? (
        <Button variant="secondary" size="sm" onClick={onOpenHistory}>
          {t('journeyOlderVersionsChip', { count: older, n: formatNumber(older) })}
        </Button>
      ) : null}
    </div>
  );
}

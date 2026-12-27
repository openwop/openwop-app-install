/** ADR 1366 — small pieces the release pages and the editor share. */
import { useTranslation } from 'react-i18next';
import type { ReleaseState } from './releaseClient.js';

const TONE: Record<ReleaseState, string> = {
  draft: 'chip--muted', in_review: 'chip--warning', approved: 'chip--accent', scheduled: 'chip--accent',
  switching: 'chip--warning', live: 'chip--success', undone: 'chip--muted', failed: 'chip--danger',
};
export function ReleaseStateChip({ state }: { state: ReleaseState }): JSX.Element {
  const { t } = useTranslation('cms');
  return <span className={`chip ${TONE[state]}`}>{t(`releaseState_${state}`)}</span>;
}

export const releasesPath = (orgId: string, releaseId?: string): string =>
  `/cms/releases/${encodeURIComponent(orgId)}${releaseId ? `/${encodeURIComponent(releaseId)}` : ''}`;

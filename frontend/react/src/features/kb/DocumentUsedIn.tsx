/**
 * Campaign Studio KNO-12 (part) — where a knowledge document is used: the campaign
 * briefs whose messaging kernel was grounded in it.
 *
 * Read from what a brief already records (`kernel.sourceDocIds`, written when the
 * kernel is generated), through the brief client's own org-scoped list. Nothing new is
 * stored and no new route exists: a person sees only briefs they could already list.
 *
 *   'off'   — the Campaign Brief feature is not on for this workspace: say nothing.
 *   'error' — the briefs could not be read: say so. Never "not used".
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { FeatureDisabledError, listBriefs, type CampaignBrief } from '../campaign-brief/campaignBriefClient.js';

export type BriefUse = CampaignBrief[] | 'off' | 'error' | null;

export interface CitingBrief { id: string; name: string; stale: boolean }

/** The briefs whose kernel cites the document, by name. */
export function briefsCiting(briefs: ReadonlyArray<CampaignBrief>, documentId: string): CitingBrief[] {
  return briefs
    .filter((b) => Array.isArray(b.kernel?.sourceDocIds) && b.kernel.sourceDocIds.includes(documentId))
    .map((b) => ({ id: b.id, name: b.name, stale: b.kernelStale === true }))
    .sort((x, y) => x.name.localeCompare(y.name) || x.id.localeCompare(y.id));
}

/** How many briefs cite the document, or null when that is not known. */
export function citingCount(use: BriefUse, documentId: string): number | null {
  return Array.isArray(use) ? briefsCiting(use, documentId).length : null;
}

/** One read of the org's briefs for the whole document list. */
export function useBriefUse(orgId: string): BriefUse {
  const [state, setState] = useState<{ orgId: string; use: BriefUse }>({ orgId, use: null });
  useEffect(() => {
    if (!orgId) return;
    let live = true;
    listBriefs(orgId).then(
      (briefs) => { if (live) setState({ orgId, use: briefs }); },
      (e: unknown) => { if (live) setState({ orgId, use: e instanceof FeatureDisabledError ? 'off' : 'error' }); },
    );
    return () => { live = false; };
  }, [orgId]);
  // Another org's answer is never shown under this one.
  return state.orgId === orgId ? state.use : null;
}

export function DocumentUsedIn({ use, documentId }: { use: BriefUse; documentId: string }): JSX.Element | null {
  const { t } = useTranslation('kb');
  if (use === null || use === 'off') return null;
  if (use === 'error') return <p className="u-label-sm muted u-m-0" data-testid="doc-used-in-unread">{t('usedInUnread')}</p>;
  const citing = briefsCiting(use, documentId);
  return (
    <section className="surface-inset u-grid u-gap-1" aria-labelledby="doc-used-in-heading" data-testid="doc-used-in">
      <h3 id="doc-used-in-heading" className="u-m-0 u-fs-13">{t('usedInHeading')}</h3>
      {citing.length === 0 ? <p className="u-label-sm muted u-m-0">{t('usedInNone')}</p> : (
        <ul className="u-m-0 u-pl-3">
          {citing.map((b) => (
            <li key={b.id} className="u-fs-13">
              <Link className="inline-link" to={`/campaign-brief?brief=${encodeURIComponent(b.id)}`}>{b.name}</Link>
              {b.stale ? <> <span className="chip chip--warning">{t('usedInStale')}</span></> : null}
            </li>
          ))}
        </ul>
      )}
      <p className="u-label-sm muted u-m-0">{t('usedInScope')}</p>
    </section>
  );
}

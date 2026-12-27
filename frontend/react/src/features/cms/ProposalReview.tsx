/**
 * ADR 1368 D3 — the one screen on which a person accepts or refuses suggested changes: the
 * page assistant's, and the section AI bar's (P4). It decides nothing by itself.
 */
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import './cmsEditor.css';

export interface SuggestedChange {
  id: string;
  /** Which part of the page, in words. */
  where: string;
  from: string;
  to: string;
  reason?: string | undefined;
  /** The page changed since: this one can only be dismissed. */
  outOfDate?: boolean | undefined;
}

export function ProposalReview({ label, summary, hint, changes, busy, onDecide }: {
  label: string;
  /** What accepting does, and what it leaves alone. */
  hint: string;
  summary?: string | undefined;
  changes: readonly SuggestedChange[];
  busy: boolean;
  onDecide: (accept: string[], reject: string[]) => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const base = useId();
  const good = changes.filter((c) => !c.outOfDate).map((c) => c.id);
  const all = changes.map((c) => c.id);
  return (
    <div className="cms-ai-proposal" role="region" aria-label={label}>
      {summary ? <p className="u-m-0">{summary}</p> : null}
      <ul className="u-list-none u-grid u-gap-3" role="list">
        {changes.map((c) => {
          const name = `${base}-${c.id}`;
          return (
            <li key={c.id} className="u-grid u-gap-1">
              <span id={name} className="u-label-sm">{c.where}</span>
              {c.reason ? <span className="u-label-sm">{c.reason}</span> : null}
              <div className="cms-diff-cols">
                <div className="cms-diff-col"><span className="u-label-sm">{t('aiCurrent')}</span><span className="cms-diff-text">{c.from || t('diffEmptyValue')}</span></div>
                <div className="cms-diff-col" data-side="version"><span className="u-label-sm">{t('aiProposed')}</span><span className="cms-diff-text">{c.to || t('diffEmptyValue')}</span></div>
              </div>
              {c.outOfDate ? <span><span className="chip chip--warning">{t('proposalOutOfDate')}</span></span> : null}
              <div className="u-flex u-gap-2">
                {c.outOfDate ? null : <Button variant="secondary" size="sm" disabled={busy} aria-describedby={name} onClick={() => onDecide([c.id], [])}>{t('proposalAccept')}</Button>}
                <Button variant="quiet" size="sm" disabled={busy} aria-describedby={name} onClick={() => onDecide([], [c.id])}>{t('proposalReject')}</Button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="action-bar">
        <span className="u-label-sm u-flex-1">{hint}</span>
        <Button variant="quiet" size="sm" disabled={busy} onClick={() => onDecide([], all)}>{t('proposalRejectAll')}</Button>
        {good.length > 0 ? <Button variant="primary" size="sm" disabled={busy} aria-busy={busy} onClick={() => onDecide(good, [])}>{t('proposalAcceptAll', { count: good.length })}</Button> : null}
      </div>
    </div>
  );
}

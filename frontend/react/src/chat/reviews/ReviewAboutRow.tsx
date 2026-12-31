/**
 * ADR 1099 D13 — the item a client's message is about, on its review card, and the
 * member's chance to change it while approving. Nothing loads until the member opens the
 * search. The server checks the choice again, for the member and for the person who wrote.
 */
import { useCallback, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Combobox, type ComboboxOption } from '../../ui/Combobox.js';
import { LinkIcon } from '../../ui/icons/index.js';
import { isInternalHref } from '../../lib/internalHref.js';
import { listAboutOptions, type ReviewAbout, type ReviewRequest } from './reviewClient.js';

const toOption = (a: ReviewAbout): ComboboxOption => ({ id: JSON.stringify([a.kind, a.id]), label: a.label });
const fromOption = (o: ComboboxOption): ReviewAbout => { const [kind, id] = JSON.parse(o.id) as [string, string]; return { kind, id, label: o.label }; };

export function ReviewAboutRow({ review, choice, onChoose, editable }: {
  review: ReviewRequest; choice: ReviewAbout | null | undefined; onChoose: (next: ReviewAbout | null | undefined) => void; editable: boolean;
}): JSX.Element | null {
  const { t } = useTranslation('chat');
  const inRouter = useInRouterContext();
  const [editing, setEditing] = useState(false);
  const { reviewId } = review;
  const load = useCallback(async (query: string, signal: AbortSignal) => {
    const { options, more } = await listAboutOptions(reviewId, query, signal);
    return { options: options.map(toOption), more };
  }, [reviewId]);

  const own = review.collabProposal?.about;
  const canChange = editable && review.collabProposal?.aboutChoosable === true;
  if (!own && !canChange) return null;
  // The client linked an item this member can't be shown, or that didn't load: say so, and let them remove it.
  const hidden = canChange && !own && review.collabProposal?.aboutHidden === true;
  const shown = choice === undefined ? own : choice;
  return (
    <div className={`review-card__meta-row review-card__meta-row--about${editing && canChange ? ' is-editing' : ''}`}>
      <dt><LinkIcon size={14} /> {t('reviewAbout')}</dt>
      <dd>
        {editing && canChange ? (
          <Combobox
            autoFocus className="u-mb-0" label={t('reviewAboutChoose')} help={t(hidden && choice !== null ? 'reviewAboutHelpHidden' : 'reviewAboutHelp')}
            value={shown ? toOption(shown) : null} load={load}
            onChange={(o) => {
              const same = o ? own && toOption(own).id === o.id : !own;
              onChoose(same ? undefined : o ? fromOption(o) : null);
            }}
          />
        ) : (
          <span className="u-flex u-flex-wrap u-items-center u-gap-2">
            {own ? (own.href && isInternalHref(own.href) && inRouter ? <Link to={own.href}>{own.label}</Link> : own.label) : hidden ? t(choice === null ? 'reviewAboutNone' : 'reviewAboutHidden') : null}
            {canChange ? <Button variant="quiet" size="sm" onClick={() => setEditing(true)}>{own || hidden ? t('reviewAboutChange') : t('reviewAboutAdd')}</Button> : null}
          </span>
        )}
        {hidden ? <Button variant="quiet" size="sm" onClick={() => onChoose(choice === null ? undefined : null)}>{t(choice === null ? 'reviewAboutKeep' : 'reviewAboutRemove')}</Button> : null}
      </dd>
    </div>
  );
}

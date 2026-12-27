/**
 * ADR 1275 (Campaign Studio CRM-03) — one contact's campaign touches: the first,
 * the last, and every marketing visit (an ad, an email, a tagged link) of the
 * sessions linked to the contact.
 *
 * Read on open, for this contact only (the lead-score precedent: never fanned out
 * across the list). The states are said, never blank: loading, a failed read, a
 * build that cannot read touches, no linked visit, and visits with no campaign tag.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../../ui/Modal.js';
import { InlineState } from '../../ui/InlineState.js';
import { TableScroll } from '../../ui/DataTable.js';
import { formatDateTime } from '../../i18n/format.js';
import { getContactTouches, type Contact, type ContactTouch, type ContactTouches } from './crmClient.js';

/** Where the visit came from, in the words the touch carries. */
function sourceOf(t: ContactTouch): string {
  return [t.source, t.medium].filter(Boolean).join(' / ');
}

function TouchSummary({ label, touch }: { label: string; touch: ContactTouch }): JSX.Element {
  const { t } = useTranslation('crm');
  return (
    <div className="surface-card u-p-3" data-testid="touch-summary">
      <div className="eyebrow">{label}</div>
      <p className="u-m-0 u-fw-600">{touch.campaignName ?? touch.utmCampaign ?? t('touchNoCampaign')}</p>
      <p className="u-m-0 u-fs-13 muted">
        {[sourceOf(touch) || t(`touchChannel_${touch.channel.startsWith('paid:') ? 'paid' : touch.channel}`, { defaultValue: touch.channel }), formatDateTime(touch.at)].join(' · ')}
      </p>
      {touch.path ? <p className="u-m-0 u-fs-13">{t('touchLanded', { path: touch.path })}</p> : null}
    </div>
  );
}

export function ContactTouchesModal({ contact, onClose }: { contact: Contact; onClose: () => void }): JSX.Element {
  const { t } = useTranslation('crm');
  const [state, setState] = useState<ContactTouches | 'loading' | 'failed'>('loading');

  useEffect(() => {
    let live = true;
    getContactTouches(contact.contactId)
      .then((r) => { if (live) setState(r); })
      .catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [contact.contactId]);

  const title = t('touchesTitle', { name: contact.name });
  return (
    <Modal label={title} onClose={onClose} showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{title}</h2>
        <p className="muted u-fs-13 u-m-0">{t('touchesHint')}</p>
        {state === 'loading' ? <InlineState kind="loading" message={t('touchesLoading')} />
          : state === 'failed' ? <InlineState kind="failed" message={t('touchesFailed')} announce={t('touchesFailed')} />
          : state.status === 'unavailable' ? <InlineState kind="empty" message={t('touchesUnavailable')} />
          : state.total === 0 ? <InlineState kind="empty" message={state.linkedSessions === 0 ? t('touchesNoVisits') : t('touchesNone')} />
          : (
            <>
              <div className="u-grid u-gap-2 card-grid">
                {state.first ? <TouchSummary label={t('touchFirst')} touch={state.first} /> : null}
                {state.last && state.total > 1 ? <TouchSummary label={t('touchLast')} touch={state.last} /> : null}
              </div>
              {state.total > state.touches.length ? <p className="u-fs-13 muted u-m-0">{t('touchesTruncated', { shown: state.touches.length, total: state.total })}</p> : null}
              <TableScroll label={t('touchesAll')}>
                <table className="data-table">
                  <caption className="visually-hidden">{t('touchesAll')}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t('touchColWhen')}</th>
                      <th scope="col">{t('touchColCampaign')}</th>
                      <th scope="col">{t('touchColSource')}</th>
                      <th scope="col">{t('touchColAd')}</th>
                      <th scope="col">{t('touchColPage')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...state.touches].reverse().map((touch, i) => (
                      <tr key={`${touch.at}-${i}`} data-testid="touch-row">
                        <td>{formatDateTime(touch.at)}</td>
                        <td>{touch.campaignName ?? touch.utmCampaign ?? <span className="muted">{t('touchNoCampaign')}</span>}</td>
                        <td>{sourceOf(touch) || t(`touchChannel_${touch.channel.startsWith('paid:') ? 'paid' : touch.channel}`, { defaultValue: touch.channel })}</td>
                        <td>{touch.adRef ? <code>{touch.adRef}</code> : <span className="muted">—</span>}</td>
                        <td>{touch.path ? <code>{touch.path}</code> : <span className="muted">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </>
          )}
      </div>
    </Modal>
  );
}

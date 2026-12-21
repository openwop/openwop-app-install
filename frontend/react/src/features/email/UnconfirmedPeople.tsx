/**
 * ADR 1266 D6/P4 (Campaign Studio LIF-06) — "Not confirmed" on a campaign: who the email
 * provider never confirmed, and where each stands. Held people get **Send again** and
 * **Drop**. The list is read only when the panel is opened, so the page does not make a
 * request per campaign.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { formatRelativeTime } from '../../i18n/format.js';
import type { Campaign } from './emailClient.js';
import { dropUnconfirmed, listUnconfirmed, sendUnconfirmedAgain, UnconfirmedError, type UnconfirmedPerson } from './unconfirmedClient.js';

type Panel = { kind: 'closed' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; people: UnconfirmedPerson[] };

/** Refusals the panel words itself; anything else reads as `unconfirmedWhy_other`. */
const KNOWN = new Set(['unconfirmed_not_held', 'unconfirmed_waiting', 'unconfirmed_ready_to_retry', 'not_found', 'forbidden']);
const whyKey = (e: unknown): string => {
  const r = e instanceof UnconfirmedError ? (e.status === 403 ? 'forbidden' : e.reason) : '';
  return `unconfirmedWhy_${KNOWN.has(r) ? r : 'other'}`;
};

export function UnconfirmedPeople({ orgId, campaign, onChanged }: { orgId: string; campaign: Campaign; onChanged: () => void }): JSX.Element | null {
  const { t } = useTranslation('email');
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    setPanel((p) => (p.kind === 'ready' ? p : { kind: 'loading' }));
    try { setPanel({ kind: 'ready', people: await listUnconfirmed(orgId, campaign.campaignId) }); }
    catch { setPanel({ kind: 'failed' }); }
  };
  const act = async (person: UnconfirmedPerson, what: 'again' | 'drop'): Promise<void> => {
    setBusy(person.contactId); setError(null); setDone(null);
    try {
      await (what === 'again' ? sendUnconfirmedAgain : dropUnconfirmed)(orgId, campaign.campaignId, person.contactId);
      const who = person.name ?? person.email ?? t('unconfirmedSomeone');
      setDone(t(what === 'again' ? 'unconfirmedSentAgainDone' : 'unconfirmedDroppedDone', { who }));
      onChanged();
      await load();
    } catch (e) {
      setError(t('unconfirmedActionFailed', { why: t(whyKey(e)) }));
      // Someone else acted first: the message says the list was refreshed, so refresh it.
      if (e instanceof UnconfirmedError && (e.reason === 'unconfirmed_not_held' || e.reason === 'not_found')) await load();
    }
    finally { setBusy(''); }
  };

  const open = panel.kind !== 'closed';
  if (!campaign.stats?.unconfirmed && !open) return null;
  const panelId = `campaign-unconfirmed-${campaign.campaignId}`;

  return (
    <div className="u-grid u-gap-2" data-testid={panelId}>
      <div>
        <Button variant="quiet" size="sm" aria-expanded={open} aria-controls={panelId + '-panel'}
          onClick={() => { if (open) { setPanel({ kind: 'closed' }); setError(null); setDone(null); } else void load(); }}>
          {open ? t('unconfirmedClose') : t('unconfirmedOpen')}
        </Button>
      </div>
      {open ? (
        <div id={panelId + '-panel'} className="surface-card u-grid u-gap-2" role="group" aria-label={t('unconfirmedTitle')}>
          <strong>{t('unconfirmedTitle')}</strong>
          <p className="muted u-fs-12 u-m-0">{t('unconfirmedHint')}</p>
          {panel.kind === 'loading' ? <p className="muted u-m-0">{t('unconfirmedLoading')}</p> : null}
          {panel.kind === 'failed' ? (
            <Notice variant="error" announce={t('unconfirmedLoadFailed')}>
              {t('unconfirmedLoadFailed')}{' '}<Button variant="quiet" size="sm" onClick={() => void load()}>{t('unconfirmedRetryLoad')}</Button>
            </Notice>
          ) : null}
          {done ? <Notice variant="success" announce={done}>{done}</Notice> : null}
          {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
          {panel.kind === 'ready' && panel.people.length === 0 ? <p className="muted u-m-0">{t('unconfirmedNone')}</p> : null}
          {panel.kind === 'ready' && panel.people.length > 0 ? (
            <ul className="u-m-0 u-grid u-gap-2" aria-label={t('unconfirmedTitle')}>
              {panel.people.map((p) => (
                <li key={p.contactId} className="u-flex u-gap-2 u-items-center u-flex-wrap">
                  <span className="u-flex-1">{p.name ?? p.email ?? t('unconfirmedSomeone')}{p.name && p.email ? <span className="muted"> · {p.email}</span> : null}</span>
                  <span className={p.state === 'held' ? 'chip chip--warning' : 'chip chip--info'}>{t(`unconfirmedState_${p.state}`)}</span>
                  <span className="muted u-fs-12">{formatRelativeTime(p.since)}</span>
                  {p.state === 'held' ? (
                    <span className="action-bar">
                      <Button variant="quiet" size="sm" disabled={busy !== ''} onClick={() => void act(p, 'again')}
                        aria-label={t('unconfirmedSendAgainLabel', { who: p.name ?? p.email ?? t('unconfirmedSomeone') })}>{t('unconfirmedSendAgain')}</Button>
                      <Button variant="quiet" size="sm" disabled={busy !== ''} onClick={() => void act(p, 'drop')}
                        aria-label={t('unconfirmedDropLabel', { who: p.name ?? p.email ?? t('unconfirmedSomeone') })}>{t('unconfirmedDrop')}</Button>
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {panel.kind === 'ready' && panel.people.some((p) => p.state === 'ready_to_retry') ? (
            <p className="muted u-fs-12 u-m-0">{t('unconfirmedReadyHint')}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

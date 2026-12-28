/**
 * ADR 1381 — for an administrator: who copied the workflow, started the run and answered
 * its approvals, from which address and browser. Two rows with the same sign-in code were
 * made in the same sign-in. Nothing shows when the host keeps no trail or the reader is
 * not an administrator.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getRunActorTrail, type ActorTrailEntry } from '../client/actorTrailClient.js';
import { formatDateTime } from '../i18n/format.js';
import { Notice } from '../ui/Notice.js';

const KIND_KEY: Record<ActorTrailEntry['kind'], string> = {
  'workflow.copy': 'trailCopied', 'run.start': 'trailStarted', 'interrupt.answer': 'trailAnswered',
};

export function RunActorTrailPanel({ runId, status }: { runId: string; status?: string | undefined }): JSX.Element | null {
  const { t } = useTranslation('runs');
  const [entries, setEntries] = useState<ActorTrailEntry[] | null>(null);
  const [failed, setFailed] = useState(false);

  // Read again when the run's status changes: an answer adds a row.
  useEffect(() => {
    let live = true;
    getRunActorTrail(runId)
      .then((e) => { if (live) { setEntries(e); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [runId, status]);

  if (failed && !entries) return <Notice variant="warning">{t('trailFailed')}</Notice>;
  if (!entries) return null;
  return (
    <section className="card" aria-labelledby="run-actor-trail">
      <h2 id="run-actor-trail">{t('trailTitle')}</h2>
      <p className="muted u-fs-12">{t('trailHint')}</p>
      {entries.length === 0 ? <p className="muted">{t('trailEmpty')}</p> : (
        <ul className="u-list-none u-p-0 u-m-0 u-flex u-flex-col u-gap-2">
          {entries.map((e) => (
            <li key={e.rowId} className="surface-inset">
              <div><strong>{t(KIND_KEY[e.kind])}</strong> · {e.signIn === 'link' ? t('trailByLink') : e.name ?? t('trailUnknown')} · {formatDateTime(e.at)}</div>
              <div className="muted u-fs-12 u-break-all">
                {t('trailFrom', { ip: e.ip })}{e.session ? ` · ${t('trailSession', { code: e.session.slice(0, 6) })}` : ''}{e.userAgent ? ` · ${e.userAgent}` : ''}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

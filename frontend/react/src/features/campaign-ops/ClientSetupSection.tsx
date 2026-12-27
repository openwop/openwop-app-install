/**
 * ADR 1278 (Campaign Studio PLT-01) — the client's guided setup: domain, brand,
 * tracking, sender and integrations, in that order, each with what was found and a
 * way to fix it. The first area that is not done is marked as the next step.
 *
 * The page read is stored state only. "Check now" asks DNS and the providers (a
 * pending domain is re-verified, the sender domain's SPF and DMARC are looked up,
 * the client's connections are tested where the caller may test them); the server
 * spaces it 30 s per client and the button says when to try again.
 *
 * A fix link opens the owning page with this client selected (the shell org), since
 * each of those pages is the place the thing is set up; nothing is duplicated here.
 * Lazy (own chunk). A failed read is said with a retry, never shown as "not set up".
 */
import { useCallback, useEffect, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { setShellOrgId } from '../../ui/shellOrg.js';
import { formatDateTime } from '../../i18n/format.js';
import { CampaignOpsError, checkClientSetup, getClientSetup, type ClientSetup, type ClientSetupItem } from './campaignOpsClient.js';

type Load = { kind: 'loading' } | { kind: 'off' } | { kind: 'failed' } | { kind: 'ready'; setup: ClientSetup };
type TFn = ReturnType<typeof useTranslation>['t'];

const isOff = (e: unknown): boolean => e instanceof CampaignOpsError && e.status === 404 && /not enabled/i.test(e.message);

const CHIP: Record<ClientSetupItem['status'], string> = {
  ok: 'chip chip--success', warn: 'chip chip--warning', missing: 'chip chip--danger', off: 'chip chip--muted',
};

/** One line per finding, in the reader's language. A code the screen does not know
 *  yet is shown as the generic "needs attention", never dropped. */
export function setupFindings(item: ClientSetupItem, t: TFn): string[] {
  return (item.codes ?? []).map((code) => {
    const [head, arg] = code.split(':');
    if (head === 'attention' && arg) return t('setupCode_attention', { service: arg });
    return t(`setupCode_${head}`, { defaultValue: t('setupCode_unknown') });
  });
}

/** What was found, in the reader's language (only the facts the area reports). */
function factsLine(item: ClientSetupItem, t: TFn): string | null {
  const f = item.facts ?? {};
  switch (item.area) {
    case 'domain': return typeof f.hostname === 'string' ? t('setupFact_domain', { hostname: f.hostname, count: Number(f.domains ?? 1) }) : null;
    case 'brand': return typeof f.brand === 'string' ? t('setupFact_brand', { name: f.brand }) : null;
    case 'tracking': return typeof f.lastPageviewAt === 'string' ? t('setupFact_tracking', { date: formatDateTime(f.lastPageviewAt) }) : null;
    case 'sender': return typeof f.sender === 'string' ? t('setupFact_sender', { sender: f.sender }) : null;
    case 'integrations': return typeof f.connections === 'number'
      ? `${t('setupFact_integrations', { count: f.connections, active: Number(f.active ?? 0) })}${f.probeSkipped ? ` ${t('setupFact_probeSkipped')}` : ''}`
      : null;
    default: return null;
  }
}

export function ClientSetupSection({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('campaign-ops');
  const navigate = useNavigate();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try { setLoad({ kind: 'ready', setup: await getClientSetup(orgId) }); }
    catch (e) { setLoad(isOff(e) ? { kind: 'off' } : { kind: 'failed' }); }
  }, [orgId]);
  useEffect(() => { setLoad({ kind: 'loading' }); void refresh(); }, [refresh]);

  const checkNow = async (): Promise<void> => {
    if (checking) return;
    setChecking(true); setError(null);
    try { setLoad({ kind: 'ready', setup: await checkClientSetup(orgId) }); }
    catch (e) {
      setError(e instanceof CampaignOpsError && e.status === 429 ? t('setupCheckCooldown')
        : e instanceof CampaignOpsError && e.status === 403 ? t('setupCheckForbidden')
          : t('setupCheckFailed'));
    } finally { setChecking(false); }
  };

  const openFix = (path: string): void => {
    // The owning page opens on this client (it prefers the shell org).
    setShellOrgId(orgId);
    navigate(path);
  };

  if (load.kind === 'off') return null;
  const setup = load.kind === 'ready' ? load.setup : null;
  return (
    <section className="surface-card" aria-labelledby="campaign-ops-setup" data-testid="client-setup">
      <div className="u-flex u-flex-wrap u-items-center u-gap-2">
        <h3 id="campaign-ops-setup" className="u-mt-0 u-mb-0 u-fs-15">{t('setupHeading')}</h3>
        {setup && setup.total > 0 ? <span className={setup.done === setup.total ? 'chip chip--success' : 'chip'}>{t('setupProgress', { done: setup.done, total: setup.total })}</span> : null}
        <Button variant="secondary" size="sm" className="u-ml-auto" disabled={checking || load.kind !== 'ready'} onClick={() => void checkNow()}>
          {checking ? t('setupChecking') : t('setupCheckNow')}
        </Button>
      </div>
      <p className="muted u-fs-13">{t('setupIntro')}</p>
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('setupLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('setupLoadFailed')} announcePolite message={t('setupLoadFailed')}
          action={<Button variant="secondary" size="sm" onClick={() => void refresh()}>{t('setupRetry')}</Button>} />
      ) : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {setup ? (
        <>
          {setup.total > 0 && setup.next === null ? <Notice variant="success">{t('setupAllDone')}</Notice> : null}
          <ol className="u-list-plain u-grid u-gap-3 u-m-0" aria-label={t('setupListAria')}>
            {setup.items.map((item) => {
              const isNext = setup.next === item.area;
              const facts = factsLine(item, t);
              const findings = setupFindings(item, t);
              return (
                <li key={item.area} className="u-grid u-gap-1" data-area={item.area} aria-current={isNext ? 'step' : undefined}>
                  <span className="u-flex u-flex-wrap u-items-center u-gap-2">
                    <span className="u-fw-600">{t(`setupArea_${item.area}`)}</span>
                    <span className={CHIP[item.status]}>{t(`setupStatus_${item.status}`)}</span>
                    {isNext ? <span className="chip chip--accent">{t('setupNext')}</span> : null}
                    {item.fixPath && item.status !== 'ok' ? (
                      <Button variant="quiet" size="sm" className="u-ml-auto" aria-label={t('setupFixAria', { area: t(`setupArea_${item.area}`) })} onClick={() => openFix(item.fixPath!)}>{t('setupFix')}</Button>
                    ) : null}
                  </span>
                  <span className="muted u-fs-13">{item.status === 'off' ? t('setupOffNote') : t(`setupWhy_${item.area}`)}</span>
                  {facts ? <span className="u-fs-13">{facts}</span> : null}
                  {findings.length ? <ul className="u-fs-13 u-m-0">{findings.map((f, i) => <li key={i}>{f}</li>)}</ul> : null}
                </li>
              );
            })}
          </ol>
          <p className="muted u-fs-12 u-mb-0">{setup.live ? t('setupCheckedLive', { date: formatDateTime(setup.checkedAt) }) : t('setupCheckedStored')}</p>
        </>
      ) : null}
    </section>
  );
}

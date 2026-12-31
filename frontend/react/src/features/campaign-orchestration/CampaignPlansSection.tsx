/**
 * The campaign's plans, on the Plan step (the ADR 0570 follow-up, recorded under
 * ADR 1246 P3): the Campaign Studio plan canvases linked to this campaign, each with
 * Open and Unlink, and "Link a plan" over the campaign org's plans.
 *
 * The rows come from the links read (`links.plans`, ADR 0941 P2), so this section
 * and "Everything in this campaign" never disagree. Writes go through the ONE link
 * route (through `planLinksClient.ts`, over HTTP), which re-checks the org (another
 * client's plan or campaign is a 404) and write access on the plan (403).
 *
 * Honest states (DESIGN.md §4.6; ADR 0570 D3): a failed links read is a failure with
 * Retry, never "No plan linked"; Campaign Studio off says so; a failed NAME read
 * still lists the plans, unnamed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { Combobox, type ComboboxOption } from '../../ui/Combobox.js';
import { InlineState } from '../../ui/InlineState.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { confirm } from '../../ui/confirm.js';
import { FileTextIcon, LinkIcon } from '../../ui/icons/index.js';
import { linkPlan, listPlans, PlanLinkError, unlinkPlan } from './planLinksClient.js';
import type { CampaignLinks, MarketingCampaign } from './campaignStudioClient.js';

type TFn = ReturnType<typeof useTranslation>['t'];

const planPath = (canvasId: string): string => `/campaign-studio/plans/${encodeURIComponent(canvasId)}`;

/** The key for a refused write: 403 = the plan is not the caller's to change, 404 = gone. */
function refusalKey(e: unknown): 'plansNoWrite' | 'plansGone' | null {
  if (e instanceof PlanLinkError && e.status === 403) return 'plansNoWrite';
  if (e instanceof PlanLinkError && e.status === 404) return 'plansGone';
  return null;
}

export function CampaignPlansSection({ campaign, links, linksFailed, onChanged, onRetry }: {
  campaign: MarketingCampaign; links: CampaignLinks | null; linksFailed: boolean; onChanged: () => void; onRetry: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const section = links?.plans;
  const [names, setNames] = useState<Map<string, string> | 'failed' | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const linkedIds = section?.status === 'ok' ? section.items.map((p) => p.canvasId).join(',') : '';

  // The plans' names: one read of the org's plan list, only when there is a plan to name.
  useEffect(() => {
    if (!linkedIds) return undefined;
    let live = true;
    void listPlans(campaign.orgId).then(
      (r) => { if (live) setNames(new Map(r.plans.filter((p) => p.name).map((p) => [p.canvasId, p.name ?? '']))); },
      () => { if (live) setNames('failed'); },
    );
    return () => { live = false; };
  }, [campaign.orgId, linkedIds]);

  // While the names are read, a plan is just "Plan"; once read, an unnamed one says so.
  const nameOf = (canvasId: string): string => (names === null ? t('plansNamePending') : (names instanceof Map ? names.get(canvasId) : undefined) ?? t('plansUnnamed'));

  const unlink = async (canvasId: string): Promise<void> => {
    const name = nameOf(canvasId);
    if (!(await confirm({ title: t('plansUnlinkTitle', { name }), body: t('plansUnlinkBody'), confirmLabel: t('plansUnlink') }))) return;
    setBusy(true); setError(null); setDone(null);
    try { await unlinkPlan(campaign.orgId, canvasId); setDone(t('plansUnlinked', { name })); onChanged(); }
    catch (e) { setError(t(refusalKey(e) ?? 'plansUnlinkFailed')); }
    finally { setBusy(false); }
  };

  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-plans-title" data-testid="campaign-plans">
      <div className="u-flex u-items-center u-gap-2 u-mb-2">
        <FileTextIcon size={16} aria-hidden />
        <h2 id="campaign-plans-title" className="u-m-0 u-flex-1 u-fs-16">{t('plansTitle')}</h2>
        {section?.status === 'ok' ? (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => setPickerOpen(true)}>
            <LinkIcon size={13} aria-hidden /> {t('plansLinkAction')}
          </Button>
        ) : null}
      </div>
      {section?.status === 'ok' ? <p className="muted u-fs-13 u-mt-0">{t('plansNote')}</p> : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      <p role="status" className="muted u-fs-13 u-m-0">{done ?? ''}</p>
      {linksFailed || section?.status === 'failed' ? (
        <InlineState kind="failed" message={t('plansFailed')} announce={t('plansFailed')} announcePolite
          action={<Button variant="link" size="sm" onClick={onRetry}>{t('retry')}</Button>} />
      ) : !section ? (
        <InlineState kind="loading" />
      ) : section.status === 'unavailable' ? (
        <p className="muted u-m-0">{t('plansStudioOff')}</p>
      ) : section.items.length === 0 ? (
        <InlineState kind="empty" message={t('plansEmpty')} />
      ) : (
        <>
          {names === 'failed' ? <p className="muted u-fs-13 u-mt-0">{t('plansNamesFailed')}</p> : null}
          <ul className="u-list-none u-m-0 u-p-0">
            {section.items.map((p) => (
              <li key={p.canvasId} className="list-row">
                <span className="list-row-name u-fw-600">{nameOf(p.canvasId)}</span>
                <span className="list-row-name-line u-fs-13">
                  <Link className="btn-link" to={planPath(p.canvasId)} aria-label={t('plansOpenNamed', { name: nameOf(p.canvasId) })}>{t('linksOpenPlan')}</Link>
                  <Button variant="link" size="sm" disabled={busy} onClick={() => void unlink(p.canvasId)}
                    aria-label={t('plansUnlinkNamed', { name: nameOf(p.canvasId) })}>{t('plansUnlink')}</Button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {pickerOpen ? (
        <PlanPickerModal t={t} campaign={campaign}
          onClose={() => setPickerOpen(false)}
          onLinked={(name) => { setPickerOpen(false); setError(null); setDone(t('plansLinked', { name })); onChanged(); }} />
      ) : null}
    </section>
  );
}

/** Choose one of the campaign org's plans (the shared Combobox). A plan already in
 *  this campaign is not offered; one in another campaign says so, and linking it
 *  here moves it (a plan belongs to one campaign). */
function PlanPickerModal({ t, campaign, onClose, onLinked }: { t: TFn; campaign: MarketingCampaign; onClose: () => void; onLinked: (name: string) => void }): JSX.Element {
  const [choice, setChoice] = useState<ComboboxOption | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const moves = useRef(new Set<string>());
  const load = useCallback(async (query: string, signal: AbortSignal): Promise<{ options: ComboboxOption[]; more: boolean }> => {
    const q = query.trim();
    const r = await listPlans(campaign.orgId, q ? { q } : {}, signal);
    const offered = r.plans.filter((p) => p.campaignId !== campaign.id);
    for (const p of offered) if (p.campaignId) moves.current.add(p.canvasId);
    return {
      options: offered.map((p) => ({ id: p.canvasId, label: p.name || t('plansUnnamed'), hint: p.campaignId ? t('plansInOtherCampaign') : undefined })),
      more: r.total > r.plans.length,
    };
  }, [campaign.orgId, campaign.id, t]);
  const save = async (): Promise<void> => {
    if (!choice) return;
    setBusy(true); setError(null);
    try { await linkPlan(campaign.orgId, choice.id, campaign.id); onLinked(choice.label); }
    catch (e) { setError(t(refusalKey(e) ?? 'plansLinkFailed')); setBusy(false); }
  };
  return (
    <Modal label={t('plansPickerTitle')} onClose={() => { if (!busy) onClose(); }} showClose error={error} errorAnnounce={error ?? undefined}>
      <h2 className="u-mt-0">{t('plansPickerTitle')}</h2>
      <p className="muted">{t('plansPickerHint')}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (!busy) void save(); }}>
        <Combobox label={t('plansPickerLabel')} value={choice} onChange={setChoice} load={load}
          placeholder={t('plansPickerPlaceholder')} required autoFocus
          help={choice && moves.current.has(choice.id) ? t('plansMoveWarning') : undefined} />
        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" disabled={busy} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" disabled={busy || !choice}>{t('plansLinkSave')}</Button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * "Part of campaign X" in the plan editor (the ADR 0570 follow-up, recorded under
 * ADR 1246 P3). A `ToolbarExtras` slot on the Campaign Studio plan canvas: it reads
 * the plan's campaign link and offers Link / Change / Unlink through the ONE link
 * route (ADR 0941 P2, `planLinkClient.ts`). The campaign is the hub (ADR 0941); this
 * only shows and edits the plan's edge to it.
 *
 * Honest states: a failed read says so and offers Retry. It is never drawn as "Not in
 * a campaign" (ADR 0570 D3). Write controls follow the editor's write access, and the
 * server refuses anyway (403 for a reader, 404 for another client's campaign).
 * With the campaigns feature off there is nothing to link to, so the slot is empty.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { ToolbarExtrasProps } from '../../canvas/types.js';
import { Button } from '../../ui/Button.js';
import { Combobox, type ComboboxOption } from '../../ui/Combobox.js';
import { Modal } from '../../ui/Modal.js';
import { confirm } from '../../ui/confirm.js';
import { LinkIcon, MegaphoneIcon } from '../../ui/icons/index.js';
import { useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { campaignPagePath, getCampaignRef, getPlanCampaign, linkPlan, listOrgCampaigns, PlanLinkError, unlinkPlan, type CampaignRef } from './planLinkClient.js';

type Load =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'ready'; campaignId: string | null; name?: string | undefined };

/** The key for a refused write: a reader is told so (403), a vanished plan or
 *  campaign says so (404), and anything else falls back to what failed. */
function refusalKey(e: unknown): 'planLinkNoWrite' | 'planLinkGone' | null {
  if (e instanceof PlanLinkError && e.status === 403) return 'planLinkNoWrite';
  if (e instanceof PlanLinkError && e.status === 404) return 'planLinkGone';
  return null;
}

export function PlanCampaignLink(props: ToolbarExtrasProps): JSX.Element | null {
  const featureVisible = useFeatureVisible();
  if (!featureVisible('campaign-orchestration')) return null;
  return <PlanCampaignLinkInner {...props} />;
}

function PlanCampaignLinkInner({ orgId, canvasId, writeAccess }: ToolbarExtrasProps): JSX.Element {
  const { t } = useTranslation('campaign-studio');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const seq = useRef(0);

  const read = useCallback(async () => {
    const mine = ++seq.current;
    setLoad({ kind: 'loading' });
    let campaignId: string | null;
    try { campaignId = await getPlanCampaign(orgId, canvasId); } catch { if (mine === seq.current) setLoad({ kind: 'failed' }); return; }
    if (mine !== seq.current) return;
    if (!campaignId) { setLoad({ kind: 'ready', campaignId: null }); return; }
    // The link is known; a failed NAME read still shows the link, unnamed.
    setLoad({ kind: 'ready', campaignId });
    try {
      const c = await getCampaignRef(campaignId);
      if (mine === seq.current) setLoad({ kind: 'ready', campaignId, name: c.name });
    } catch { /* stays unnamed */ }
  }, [orgId, canvasId]);
  useEffect(() => { void read(); }, [read]);

  const unlink = async (): Promise<void> => {
    if (load.kind !== 'ready' || !load.campaignId) return;
    const name = load.name ?? t('planLinkUnnamed');
    if (!(await confirm({ title: t('planUnlinkTitle', { name }), body: t('planUnlinkBody'), confirmLabel: t('planUnlink') }))) return;
    setBusy(true); setStatus(null);
    try {
      await unlinkPlan(orgId, canvasId);
      setStatus({ text: t('planUnlinked', { name }), error: false });
      await read();
    } catch (e) {
      setStatus({ text: t(refusalKey(e) ?? 'planUnlinkFailed'), error: true });
    } finally { setBusy(false); }
  };

  const canWrite = writeAccess === true;
  return (
    <span className="cv-editor__tools" role="group" aria-label={t('planLinkGroup')} data-testid="plan-campaign-link">
      {load.kind === 'loading' ? <span className="muted u-fs-13" aria-busy="true">{t('planLinkLoading')}</span> : null}
      {load.kind === 'failed' ? (
        <>
          <span className="chip chip--danger">{t('planLinkFailed')}</span>
          <Button variant="link" size="sm" onClick={() => void read()}>{t('planLinkRetry')}</Button>
        </>
      ) : null}
      {load.kind === 'ready' && load.campaignId ? (
        <>
          <Link className="chip chip--accent" to={campaignPagePath(load.campaignId)} title={t('planLinkOpenCampaign')}>
            <MegaphoneIcon size={13} aria-hidden />{' '}
            {load.name ? t('planLinkPartOf', { name: load.name }) : t('planLinkPartOfUnnamed')}
          </Link>
          {canWrite ? <Button variant="quiet" size="sm" disabled={busy} onClick={() => setPickerOpen(true)}>{t('planLinkChange')}</Button> : null}
          {canWrite ? <Button variant="quiet" size="sm" disabled={busy} onClick={() => void unlink()}>{t('planUnlink')}</Button> : null}
        </>
      ) : null}
      {load.kind === 'ready' && !load.campaignId ? (
        <>
          <span className="chip chip--muted">{t('planLinkNone')}</span>
          {canWrite ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setPickerOpen(true)}>
              <LinkIcon size={13} aria-hidden /> {t('planLinkAction')}
            </Button>
          ) : null}
        </>
      ) : null}
      <span role="status" className={status?.error ? 'u-fs-13' : 'muted u-fs-13'}>{status?.text ?? ''}</span>
      {pickerOpen ? (
        <CampaignPickerModal
          orgId={orgId}
          canvasId={canvasId}
          currentId={load.kind === 'ready' ? load.campaignId : null}
          onClose={() => setPickerOpen(false)}
          onLinked={(name) => { setPickerOpen(false); setStatus({ text: t('planLinked', { name }), error: false }); void read(); }}
        />
      ) : null}
    </span>
  );
}

/** Choose a campaign of the plan's org (the shared Combobox: keyboard, labels, a
 *  failed read said in the list). The server re-checks the org on save. */
export function CampaignPickerModal({ orgId, canvasId, currentId, onClose, onLinked }: {
  orgId: string; canvasId: string; currentId: string | null; onClose: () => void; onLinked: (name: string) => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-studio');
  const [choice, setChoice] = useState<ComboboxOption | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One read of the org's campaigns per open dialog; the query filters it here.
  const all = useRef<Promise<CampaignRef[]> | null>(null);
  const load = useCallback(async (query: string): Promise<ComboboxOption[]> => {
    if (!all.current) all.current = listOrgCampaigns(orgId).catch((e: unknown) => { all.current = null; throw e; });
    const q = query.trim().toLowerCase();
    return (await all.current)
      .filter((c) => c.id !== currentId && c.status !== 'archived' && (!q || c.name.toLowerCase().includes(q)))
      .map((c) => ({ id: c.id, label: c.name, hint: t(`planLinkStatus_${c.status}`, { defaultValue: c.status }) }));
  }, [orgId, currentId, t]);
  const title = currentId ? t('planLinkChangeTitle') : t('planLinkPickerTitle');
  const save = async (): Promise<void> => {
    if (!choice) { setError(t('planLinkChooseFirst')); return; }
    setBusy(true); setError(null);
    try { await linkPlan(orgId, canvasId, choice.id); onLinked(choice.label); }
    catch (e) { setError(t(refusalKey(e) ?? 'planLinkSaveFailed')); setBusy(false); }
  };
  const hint = useMemo(() => (currentId ? t('planLinkChangeHint') : t('planLinkPickerHint')), [currentId, t]);
  return (
    <Modal label={title} onClose={() => { if (!busy) onClose(); }} showClose error={error} errorAnnounce={error ?? undefined}>
      <h2 className="u-mt-0">{title}</h2>
      <p className="muted">{hint}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (!busy) void save(); }}>
        <Combobox label={t('planLinkCampaignLabel')} value={choice} onChange={setChoice} load={load}
          placeholder={t('planLinkCampaignPlaceholder')} required autoFocus />
        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" disabled={busy} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" disabled={busy || !choice}>{t('planLinkSave')}</Button>
        </div>
      </form>
    </Modal>
  );
}

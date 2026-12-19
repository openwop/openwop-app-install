/**
 * Aliases: a campaign name that went out wrong on a link, counted toward the right
 * campaign. A person decides each one (ADR 0956 D5); nothing here is automatic, and
 * an alias never changes a link or a past visit.
 *
 * Two reads feed this: the aliases, and the organization's campaigns (the page's own
 * report). Each has its own failed state, so a missing campaign list never reads as
 * "you have no campaigns".
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../../ui/Button.js';
import { CreateDialog } from '../../../ui/CreateDialog.js';
import { SelectField, TextField } from '../../../ui/Field.js';
import { InlineState } from '../../../ui/InlineState.js';
import { Notice } from '../../../ui/Notice.js';
import { confirm } from '../../../ui/confirm.js';
import { CampaignIntelError, deleteUtmAlias, listUtmAliases, setUtmAlias, type UtmAlias } from '../campaignIntelClient.js';

/** The page's campaign read, with its failure kept apart from "none". */
export type CampaignsRead =
  | { status: 'loading' | 'failed' }
  | { status: 'ready'; campaigns: Array<{ id: string; name: string }>; unmatched: Array<{ name: string; count: number }> };

export function LinkAliasesSection({ orgId, campaigns, onRetryCampaigns, onChanged }: {
  orgId: string;
  campaigns: CampaignsRead;
  onRetryCampaigns: () => void;
  /** An alias changed, so the attribution figures the page holds are out of date. */
  onChanged: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const { t: tc } = useTranslation('common');
  const listId = useId();
  const [aliases, setAliases] = useState<UtmAlias[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refused, setRefused] = useState(false);
  const [message, setMessage] = useState<{ variant: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState('');
  const live = useRef(true);
  const ticket = useRef(0);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    setFailed(false);
    try {
      const next = await listUtmAliases(orgId);
      if (!live.current || mine !== ticket.current) return;
      setAliases(next.aliases);
      setCanEdit(next.canEdit !== false);
    } catch {
      if (live.current && mine === ticket.current) { setAliases(null); setFailed(true); }
    }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  const editable = canEdit && !refused;
  const ready = campaigns.status === 'ready' ? campaigns : null;
  const taken = new Set((aliases ?? []).map((a) => a.utmCampaign));
  const unmatched = (ready?.unmatched ?? []).filter((u) => !taken.has(u.name));

  const errorText = (e: unknown): string => {
    if (e instanceof CampaignIntelError) {
      if (e.reason === 'utm_alias_conflicts_join_key') return t('utmAliasIsCampaign');
      if (e.field === 'campaignId') return t('utmAliasTargetInvalid');
      if (e.field === 'utmCampaign') return t('utmAliasNameInvalid');
    }
    return t('utmAliasSaveFailed');
  };
  /** A 403 means the server disagrees with what this screen believed: go read-only. */
  const isRefusal = (e: unknown): boolean => e instanceof CampaignIntelError && e.status === 403;

  const openAdd = (preset: string): void => { setMessage(null); setName(preset); setTarget(''); setNameError(undefined); setAdding(true); };
  const add = async (): Promise<void | false> => {
    const value = name.trim();
    // Saving an existing name would silently move it; that is what Change is for.
    if (taken.has(value)) { setNameError(t('utmAliasExists')); return false; }
    try { await setUtmAlias(orgId, value, target); } catch (e) {
      if (isRefusal(e)) { if (live.current) { setRefused(true); setAdding(false); } return false; }
      throw new Error(errorText(e), { cause: e });
    }
    if (!live.current) return undefined;
    setMessage({ variant: 'success', text: t('utmAliasAdded') });
    onChanged();
    await load();
    return undefined;
  };

  const run = async (fn: () => Promise<void>, success: string): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      if (!live.current) return;
      setEditing(null);
      setMessage({ variant: 'success', text: success });
      onChanged();
      await load();
    } catch (e) {
      if (!live.current) return;
      if (isRefusal(e)) { setEditing(null); setRefused(true); } else setMessage({ variant: 'error', text: errorText(e) });
    } finally {
      if (live.current) setBusy(false);
    }
  };
  const remove = async (a: UtmAlias): Promise<void> => {
    const ok = await confirm({ title: t('utmAliasRemoveTitle', { name: a.utmCampaign }), body: t('utmAliasRemoveBody'), danger: true, confirmLabel: t('utmAliasRemove') });
    if (!ok || !live.current) return;
    await run(async () => {
      try { await deleteUtmAlias(orgId, a.utmCampaign); } catch (e) {
        // Already gone (someone else removed it) is the outcome that was asked for.
        if (!(e instanceof CampaignIntelError && e.status === 404)) throw e;
      }
    }, t('utmAliasRemoved'));
  };

  /** A campaign's name; said plainly when it was deleted or could not be read. */
  const campaignLabel = (id: string): string => {
    if (!ready) return campaigns.status === 'failed' ? t('utmAliasCampaignUnread') : t('utmAliasCampaignsLoading');
    return ready.campaigns.find((c) => c.id === id)?.name ?? t('utmAliasCampaignGone');
  };
  const campaignOptions = (
    <>
      <option value="">{t('utmAliasPick')}</option>
      {(ready?.campaigns ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </>
  );

  return (
    <section className="surface-card u-mb-4" aria-labelledby="utm-aliases-title">
      <h2 id="utm-aliases-title" className="u-mt-0 u-fs-15">{t('utmAliasesTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('utmAliasesLede')}</p>
      {message ? <div className="u-mb-3"><Notice variant={message.variant} announce={message.text}>{message.text}</Notice></div> : null}
      {refused ? <div className="u-mb-3"><Notice variant="error" announce={t('utmAliasesRefused')}>{t('utmAliasesRefused')}</Notice></div>
        : aliases !== null && !canEdit ? <div className="u-mb-3"><Notice variant="info" announce={t('utmAliasesReadOnly')}>{t('utmAliasesReadOnly')}</Notice></div> : null}
      {campaigns.status === 'failed' ? (
        <InlineState kind="failed" message={t('utmAliasCampaignsFailed')} announce={t('utmAliasCampaignsFailed')} announcePolite
          action={<Button size="sm" onClick={onRetryCampaigns}>{tc('retry')}</Button>} />
      ) : null}

      {failed ? (
        <InlineState kind="failed" message={t('utmAliasesLoadFailed')} announce={t('utmAliasesLoadFailed')} announcePolite
          action={<Button size="sm" onClick={() => { void load(); }}>{tc('retry')}</Button>} />
      ) : aliases === null ? (
        <InlineState kind="loading" message={t('utmAliasesLoading')} />
      ) : (
        <>
          {aliases.length === 0 ? <InlineState kind="empty" message={t('utmAliasesEmpty')} /> : (
            <ul className="u-list-none u-m-0 u-p-0" aria-label={t('utmAliasesTitle')}>
              {aliases.map((a) => (
                <li key={a.utmCampaign} className="u-py-2 u-border-b">
                  <div className="u-flex u-items-center u-gap-3 u-flex-wrap">
                    <span className="u-break-anywhere"><span className="u-mono">{a.utmCampaign}</span> {t('utmAliasCountsToward')} <span className="u-fw-600">{campaignLabel(a.campaignId)}</span></span>
                    {editable ? (
                      <span className="u-ml-auto u-flex u-gap-2">
                        <Button size="sm" disabled={busy || ready === null || ready.campaigns.length === 0} aria-label={t('utmAliasChangeLabel', { name: a.utmCampaign })}
                          onClick={() => { setEditing(a.utmCampaign); setEditTarget(ready?.campaigns.some((c) => c.id === a.campaignId) === true ? a.campaignId : ''); }}>{t('utmAliasChange')}</Button>
                        <Button size="sm" variant="danger" disabled={busy} aria-label={t('utmAliasRemoveLabel', { name: a.utmCampaign })} onClick={() => { void remove(a); }}>{t('utmAliasRemove')}</Button>
                      </span>
                    ) : null}
                  </div>
                  {editable && editing === a.utmCampaign ? (
                    <form className="u-flex u-gap-2 u-items-end u-flex-wrap u-mt-2"
                      onSubmit={(e) => { e.preventDefault(); if (editTarget && editTarget !== a.campaignId) void run(() => setUtmAlias(orgId, a.utmCampaign, editTarget), t('utmAliasChanged')); }}>
                      <SelectField label={t('utmAliasNewCampaign', { name: a.utmCampaign })} value={editTarget} onChange={(e) => setEditTarget(e.target.value)}>{campaignOptions}</SelectField>
                      <Button type="submit" size="sm" variant="primary" disabled={busy || !editTarget || editTarget === a.campaignId}>{tc('save')}</Button>
                      <Button size="sm" onClick={() => setEditing(null)}>{tc('cancel')}</Button>
                    </form>
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          {editable && ready ? (
            ready.campaigns.length === 0 ? <p className="muted u-fs-13 u-mb-0">{t('utmAliasNoCampaigns')}</p> : (
              <div className="u-mt-3">
                {unmatched.length > 0 ? (
                  <>
                    <h3 className="u-fs-13 u-mb-1">{t('utmUnmatchedTitle')}</h3>
                    <ul className="u-list-none u-m-0 u-p-0 u-mb-3">
                      {unmatched.map((u) => (
                        <li key={u.name} className="u-flex u-items-center u-gap-3 u-flex-wrap u-py-1 u-fs-13">
                          <span className="u-mono u-break-anywhere">{u.name}</span>
                          <span className="muted">{t('utmUnmatchedCount', { count: u.count })}</span>
                          <Button size="sm" className="u-ml-auto" disabled={busy} aria-label={t('utmUnmatchedUseLabel', { name: u.name })} onClick={() => openAdd(u.name)}>{t('utmUnmatchedUse')}</Button>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
                <Button size="sm" disabled={busy} onClick={() => openAdd('')}>{t('utmAliasAdd')}</Button>
              </div>
            )
          ) : null}
        </>
      )}

      {adding && ready ? (
        <CreateDialog title={t('utmAliasAdd')} submitLabel={t('utmAliasAddSubmit')} canSubmit={name.trim() !== '' && target !== ''}
          onSubmit={add} onClose={() => setAdding(false)} errorFallback={t('utmAliasSaveFailed')}>
          <TextField label={t('utmAliasName')} help={t('utmAliasNameHelp')} error={nameError} required value={name} maxLength={200} autoComplete="off"
            onChange={(e) => { setName(e.target.value); setNameError(undefined); }} {...(unmatched.length > 0 ? { list: listId } : {})} />
          {unmatched.length > 0 ? <datalist id={listId}>{unmatched.map((u) => <option key={u.name} value={u.name} />)}</datalist> : null}
          <SelectField label={t('utmAliasTarget')} required value={target} onChange={(e) => setTarget(e.target.value)}>{campaignOptions}</SelectField>
        </CreateDialog>
      ) : null}
    </section>
  );
}

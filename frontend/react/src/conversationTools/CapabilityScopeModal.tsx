/**
 * ADR 0132 Phase 5 — the capability-scope modal body (default-exported so the chat
 * header can LAZY-load it: only the tiny gate+button lives in the entry chunk; this
 * heavier panel is fetched on first open — the EmbeddedChatPanel lazy precedent).
 *
 * Shows (1) PENDING per-tool approvals with Approve/Deny — the high-value operator
 * surface (each names a real tool the agent tried; an expired channel ask shows no
 * decision buttons, CHAN-F17), (2) the approvals already given, each with Revoke
 * (CHAN-F17), and (3) a scope editor: mode
 * (agent-default ↔ restricted) + the enabled / disabled / requires-approval lists.
 * Backend is authority (owner-gated); never-widen is enforced server-side, so the
 * editor is a plain narrowing control.
 *
 * @see docs/adr/0132-per-conversation-capability-scope.md
 */
import { Button } from '../ui/Button.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../ui/Modal.js';
import { Notice } from '../ui/Notice.js';
import { toast } from '../ui/toast.js';
import { CheckIcon, XIcon, PlusIcon } from '../ui/icons/index.js';
import {
  getCapabilityScope, setCapabilityScope, resolveToolApproval, revokeToolApproval, isExpiredApproval, ApprovalConflictError, notifyLedgerChanged,
  type ApprovalGrain, type CapabilityScope, type CapabilityScopeView, type ScopeMode, type ToolApproval,
} from './capabilityScopeClient.js';

type ListKey = 'enabled' | 'disabled' | 'requireApproval';

export default function CapabilityScopePanel({ sessionId, onClose, onContinue, onChanged }: {
  sessionId: string;
  onClose: () => void;
  /** ADR 0834 D6 — after an approval, send a visible user message so the agent re-attempts. */
  onContinue?: (text: string) => void;
  /** A decision landed — the caller refreshes its pending indicator. */
  onChanged?: () => void;
}): JSX.Element {
  const { t } = useTranslation('conversationTools');
  const [view, setView] = useState<CapabilityScopeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<ScopeMode>('agent-default');
  const [lists, setLists] = useState<Record<ListKey, string[]>>({ enabled: [], disabled: [], requireApproval: [] });
  const [saving, setSaving] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [approvedOne, setApprovedOne] = useState(false);
  // FW2-UX-3 — the decided row unmounts and takes keyboard focus with it; move focus to
  // the next thing to do (Continue) so a keyboard user is not dropped to the document.
  const continueRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { if (approvedOne) continueRef.current?.focus(); }, [approvedOne]);

  const hydrate = useCallback((v: CapabilityScopeView) => {
    setView(v);
    setMode(v.scope.mode);
    setLists({ enabled: v.scope.enabled ?? [], disabled: v.scope.disabled ?? [], requireApproval: v.scope.requireApproval ?? [] });
  }, []);

  const load = useCallback(async () => {
    try { hydrate(await getCapabilityScope(sessionId)); }
    catch (e) { setError(e instanceof Error ? e.message : t('loadFailed', { defaultValue: 'Failed to load the tool scope.' })); }
  }, [sessionId, hydrate, t]);
  useEffect(() => { void load(); }, [load]);

  // ADR 0834 D6 — the decision names the version the user saw (`requestedAt`); a request
  // that moved since (the agent asked again with new arguments) is refused and re-shown.
  // FW2-D1 — `call` approves exactly the request shown, once; `conversation` the tool
  // for the rest of the conversation (offered in-app only, and only when every argument
  // was shown).
  const decide = async (a: ToolApproval, decision: 'approved' | 'denied', grain: ApprovalGrain = 'call'): Promise<void> => {
    if (deciding) return;
    setDeciding(true);
    try {
      await resolveToolApproval(sessionId, a.toolName, decision, a.requestedAt, decision === 'approved' ? grain : undefined);
      if (decision === 'approved') setApprovedOne(true);
      onChanged?.();
      notifyLedgerChanged(sessionId); // #7727 — the held-call cards show this ledger too
      await load();
    } catch (e) {
      if (e instanceof ApprovalConflictError) { toast.error(t('approvalChanged')); await load(); }
      else toast.error(e instanceof Error ? e.message : t('decisionFailed', { defaultValue: 'Failed to record your decision.' }));
    } finally { setDeciding(false); }
  };
  // CHAN-F17 — withdraw an approval; the agent's next call of the tool is asked about again.
  const revoke = async (a: ToolApproval): Promise<void> => {
    if (deciding || !a.resolvedAt) return;
    setDeciding(true);
    try {
      await revokeToolApproval(sessionId, a.toolName, a.resolvedAt);
      toast.success(t('revoked', { tool: a.toolName }));
      onChanged?.();
      notifyLedgerChanged(sessionId);
      await load();
    } catch (e) {
      if (e instanceof ApprovalConflictError) { toast.error(t('approvalChanged')); await load(); }
      else toast.error(e instanceof Error ? e.message : t('decisionFailed', { defaultValue: 'Failed to record your decision.' }));
    } finally { setDeciding(false); }
  };
  const mayApprove = view?.viewer?.mayApprove ?? true;
  // FW2-UX-2 — a viewer the server would refuse (403) sees the scope read-only.
  const mayEditScope = view?.viewer?.mayEditScope ?? true;

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      const scope: CapabilityScope | null = mode === 'agent-default'
        ? { mode: 'agent-default' }
        : { mode: 'restricted', enabled: lists.enabled, disabled: lists.disabled, requireApproval: lists.requireApproval };
      const next = await setCapabilityScope(sessionId, scope);
      hydrate({ scope: next, approvals: view?.approvals ?? [], ...(view?.viewer ? { viewer: view.viewer } : {}) });
      toast.success(t('saved'));
    } catch (e) { toast.error(e instanceof Error ? e.message : t('saveFailed')); }
    finally { setSaving(false); }
  };

  const addTo = (key: ListKey, raw: string): void => {
    const tool = raw.trim();
    if (!tool || lists[key].includes(tool)) return;
    setLists((p) => ({ ...p, [key]: [...p[key], tool] }));
  };
  const removeFrom = (key: ListKey, tool: string): void =>
    setLists((p) => ({ ...p, [key]: p[key].filter((x) => x !== tool) }));

  const pending = (view?.approvals ?? []).filter((a) => a.status === 'pending');
  const approved = (view?.approvals ?? []).filter((a) => a.status === 'approved');
  const listLabel = (key: ListKey): string => (key === 'enabled' ? t('list_enabled') : key === 'disabled' ? t('list_disabled') : t('list_requireApproval'));

  return (
    <Modal label={t('openTitle')} onClose={onClose} className="surface-card" loading={view === null} error={error ?? undefined}>
      <h2 className="u-fs-15">{t('heading')}</h2>
      <p className="muted u-fs-12">{t('blurb')}</p>

      {/* Pending approvals — the concrete operator surface */}
      <section aria-labelledby="ct-approvals-h" className="u-mt-3">
        <h3 id="ct-approvals-h" className="u-fs-13">{t('pendingHeading')}</h3>
        {pending.length === 0
          ? <p className="muted u-fs-12" role="status">{approvedOne ? t('approvedContinueHint') : t('noPending')}</p>
          : (
            <>
              <p className="muted u-fs-12">{mayApprove ? t('grainNote') : t('notOwnerNote')}</p>
              {mayApprove && pending.some((a) => a.lane === 'channel') && <p className="muted u-fs-12">{t('grainNoteChannel')}</p>}
              <ul className="u-list-none u-p-0 u-flex u-flex-col u-gap-2">
                {pending.map((a) => (
                  <li key={a.toolName} className="u-flex u-flex-col u-gap-1">
                    <div className="u-flex u-items-center u-justify-between u-gap-2">
                      <code className="u-fs-12">{a.toolName}</code>
                      {mayApprove && !isExpiredApproval(a) && (
                        <span className="u-flex u-gap-1">
                          <Button variant="primary" className="u-fs-11" disabled={deciding} onClick={() => void decide(a, 'approved')} aria-label={t('approveAria', { tool: a.toolName })}>
                            <CheckIcon size={12} /> {t('approve')}
                          </Button>
                          {a.lane !== 'channel' && !a.inputTruncated && (
                            <Button variant="secondary" className="u-fs-11" disabled={deciding} onClick={() => void decide(a, 'approved', 'conversation')} aria-label={t('allowConversationAria', { tool: a.toolName })}>
                              {t('allowConversation')}
                            </Button>
                          )}
                          <Button variant="secondary" className="u-fs-11" disabled={deciding} onClick={() => void decide(a, 'denied')} aria-label={t('denyAria', { tool: a.toolName })}>
                            {t('deny')}
                          </Button>
                        </span>
                      )}
                    </div>
                    <div className="u-fs-11 muted">{t('requestedWith')}</div>
                    {a.requestedInput
                      ? <pre className="ct-requested-input u-fs-11 u-m-0" tabIndex={0} aria-label={`${t('requestedWith')} ${a.toolName}`}>{a.requestedInput}</pre>
                      : <span className="u-fs-11 muted">{t('noArguments')}</span>}
                    {a.inputTruncated && <Notice variant="warning">{t('inputHidden')}</Notice>}
                    {isExpiredApproval(a) && <p className="muted u-fs-11 u-m-0">{t('expiredNote')}</p>}
                  </li>
                ))}
              </ul>
            </>
          )}
        {approvedOne && onContinue && (
          <div className="u-mt-2">
            <Button ref={continueRef} variant="primary" className="u-fs-12" onClick={() => { onContinue(t('continueMessage')); onClose(); }}>
              {t('continue')}
            </Button>
          </div>
        )}
      </section>

      {/* CHAN-F17 — approvals already given, each revocable */}
      {approved.length > 0 && (
        <section aria-labelledby="ct-granted-h" className="u-mt-3">
          <h3 id="ct-granted-h" className="u-fs-13">{t('grantedHeading')}</h3>
          <ul className="u-list-none u-p-0 u-flex u-flex-col u-gap-1">
            {approved.map((a) => (
              <li key={a.toolName} className="u-flex u-items-center u-justify-between u-gap-2">
                <span className="u-flex u-flex-col">
                  <code className="u-fs-12">{a.toolName}</code>
                  <span className="muted u-fs-11">{isExpiredApproval(a) ? t('grantedExpired') : a.grain === 'call' ? t('grantedOnce') : t('grantedConversation')}</span>
                </span>
                {mayApprove && a.resolvedAt && (
                  <Button variant="secondary" className="u-fs-11" disabled={deciding} onClick={() => void revoke(a)} aria-label={t('revokeAria', { tool: a.toolName })}>
                    {t('revoke')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Scope editor */}
      <section aria-labelledby="ct-scope-h" className="u-mt-3">
        <h3 id="ct-scope-h" className="u-fs-13">{t('scopeHeading')}</h3>
        {!mayEditScope && <p className="muted u-fs-12">{t('scopeReadOnlyNote')}</p>}
        <fieldset className="u-border-0 u-p-0 u-m-0" disabled={!mayEditScope}>
          <legend className="sr-only">{t('modeLegend')}</legend>
          <label className="u-flex u-items-center u-gap-1 u-fs-12">
            <input type="radio" name="ct-mode" checked={mode === 'agent-default'} onChange={() => setMode('agent-default')} />
            {t('modeDefault')}
          </label>
          <label className="u-flex u-items-center u-gap-1 u-fs-12">
            <input type="radio" name="ct-mode" checked={mode === 'restricted'} onChange={() => setMode('restricted')} />
            {t('modeRestricted')}
          </label>
        </fieldset>

        <fieldset className="u-border-0 u-p-0 u-m-0" disabled={!mayEditScope}>
          {mode === 'restricted' && (['enabled', 'disabled', 'requireApproval'] as ListKey[]).map((key) => (
            <ToolListEditor
              key={key}
              label={listLabel(key)}
              tools={lists[key]}
              onAdd={(v) => addTo(key, v)}
              onRemove={(v) => removeFrom(key, v)}
              addPlaceholder={t('addPlaceholder')}
              removeAria={(tool) => t('removeAria', { tool })}
            />
          ))}
        </fieldset>
      </section>

      <div className="action-bar u-mt-3">
        <Button variant="secondary" onClick={onClose}>{t('close')}</Button>
        {mayEditScope && (
          <Button variant="primary" onClick={() => void save()} disabled={saving}>
            {saving ? t('saving') : t('save')}
          </Button>
        )}
      </div>
    </Modal>
  );
}

function ToolListEditor({ label, tools, onAdd, onRemove, addPlaceholder, removeAria }: {
  label: string; tools: string[]; onAdd: (v: string) => void; onRemove: (v: string) => void; addPlaceholder: string; removeAria: (tool: string) => string;
}): JSX.Element {
  const [draft, setDraft] = useState('');
  const submit = (): void => { onAdd(draft); setDraft(''); };
  return (
    <div className="u-mt-2">
      <div className="u-fs-12 u-fw-600">{label}</div>
      <div className="u-flex u-flex-wrap u-gap-1 u-mt-1">
        {tools.length === 0 && <span className="muted u-fs-11">—</span>}
        {tools.map((tool) => (
          <button key={tool} type="button" className="chip chip--accent u-fs-11" onClick={() => onRemove(tool)} aria-label={removeAria(tool)} title={removeAria(tool)}>
            {tool} <XIcon size={10} />
          </button>
        ))}
      </div>
      <div className="u-flex u-gap-1 u-mt-1">
        <input
          type="text" value={draft} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
          placeholder={addPlaceholder} className="u-fs-11" aria-label={addPlaceholder}
        />
        <Button variant="secondary" className="u-fs-11" onClick={submit} aria-label={addPlaceholder}><PlusIcon size={12} /></Button>
      </div>
    </div>
  );
}

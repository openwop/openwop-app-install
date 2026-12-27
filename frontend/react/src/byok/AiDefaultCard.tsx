/**
 * Default AI provider for media (ADR 0110 Phase 3) — binds {provider, model, credentialRef}
 * used when KB media → text (image OCR / audio transcription) needs a multimodal model the
 * managed provider doesn't offer. Composes the shared form primitives + the already-loaded
 * BYOK `refs`; the key value never touches the FE, only the ref.
 */
import { Button } from '../ui/Button.js';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckboxField, SelectField, TextField } from '../ui/Field.js';
import { Notice } from '../ui/index.js';
import { getAiDefault, setAiDefault, clearAiDefault, type HeadlessAiDefault } from './lib/byokClient.js';
import { byokErrorMessage, useByokWriteAccess } from './lib/byokWriteAccess.js';
import { getDefaultModel } from './lib/providers.js';
import { RetiredModelNotice } from './RetiredModelNotice.js';

const PROVIDERS: ReadonlyArray<HeadlessAiDefault['provider']> = ['google', 'anthropic', 'openai'];

export function AiDefaultCard({ refs }: { refs: readonly string[] }): JSX.Element {
  const { t } = useTranslation('byok');
  const [provider, setProvider] = useState<HeadlessAiDefault['provider']>('google');
  const [model, setModel] = useState('');
  const [credentialRef, setCredentialRef] = useState('');
  // ADR 0821 D5 (architect #8) — who pays for background text calls is the
  // tenant's decision: OFF unless an admin turns it on. Saved with the binding.
  const [preferForText, setPreferForText] = useState(false);
  const [existing, setExisting] = useState<HeadlessAiDefault | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ variant: 'success' | 'error'; msg: string } | null>(null);
  // ADR 0779 D7 — a failed READ used to be swallowed and render as "no default",
  // which invites an admin to overwrite a binding that exists. Say it failed.
  const [loadFailed, setLoadFailed] = useState(false);
  const canManage = useByokWriteAccess();

  // The Retry keeps its Notice (and its focus) mounted until the read resolves
  // (DESIGN §4.6: a user-initiated retry keeps focus on its button).
  const [retrying, setRetrying] = useState(false);
  const load = useCallback(() => {
    setRetrying(true);
    void getAiDefault().then((d) => {
      setLoadFailed(false);
      setExisting(d);
      if (d) { setProvider(d.provider); setModel(d.model); setCredentialRef(d.credentialRef); setPreferForText(d.preferForText === true); }
    }).catch(() => setLoadFailed(true)).finally(() => setRetrying(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  const hasRefs = refs.length > 0;
  const canSave = canManage && !loadFailed && !retrying && hasRefs && model.trim().length > 0 && credentialRef.length > 0 && !busy;
  // Audio transcription only works on Google (Gemini); images work on any of the three.
  const audioWarn = provider !== 'google';
  const suggestedModel = getDefaultModel(provider)?.id ?? '';

  async function save(): Promise<void> {
    setBusy(true); setNotice(null);
    try {
      const saved = await setAiDefault({ provider, model: model.trim(), credentialRef, preferForText });
      setPreferForText(saved.preferForText === true);
      setExisting(saved);
      setNotice({ variant: 'success', msg: t('aiDefaultSaved') });
    } catch (err) {
      setNotice({ variant: 'error', msg: `${t('aiDefaultError')} ${byokErrorMessage(t, err)}` });
    } finally { setBusy(false); }
  }

  async function clear(): Promise<void> {
    setBusy(true); setNotice(null);
    try {
      await clearAiDefault();
      setExisting(null); setModel(''); setCredentialRef(''); setPreferForText(false);
      setNotice({ variant: 'success', msg: t('aiDefaultCleared') });
    } catch (err) {
      setNotice({ variant: 'error', msg: byokErrorMessage(t, err) });
    } finally { setBusy(false); }
  }

  return (
    <section className="surface-card u-mt-4">
      <h2 className="u-fs-16 u-m-0 u-mb-1">{t('aiDefaultTitle')}</h2>
      <p className="field-help u-mb-2">{t('aiDefaultIntro')}</p>

      {loadFailed ? (
        <Notice variant="warning" announce={t('aiDefaultLoadFailed')}>
          {t('aiDefaultLoadFailed')}{' '}
          <Button variant="quiet" onClick={load} disabled={retrying} aria-busy={retrying}>{t('common:retry')}</Button>
        </Notice>
      ) : null}
      {!canManage ? <p className="muted u-m-0 u-mb-2">{t('aiDefaultReadOnly')}</p> : null}
      {!hasRefs ? (
        <Notice variant="info">{t('aiDefaultNoKeys')}</Notice>
      ) : (
        <>
          <SelectField label={t('aiDefaultProvider')} disabled={!canManage} help={t('aiDefaultProviderHelp')} value={provider} onChange={(e) => setProvider(e.target.value as HeadlessAiDefault['provider'])}>
            {PROVIDERS.map((p) => <option key={p} value={p}>{t(`provider_${p}`)}</option>)}
          </SelectField>
          {audioWarn ? <Notice variant="warning">{t('aiDefaultAudioWarn')}</Notice> : null}
          <TextField label={t('aiDefaultModel')} disabled={!canManage} help={t('aiDefaultModelHelp', { model: suggestedModel })} value={model} onChange={(e) => setModel(e.target.value)} placeholder={suggestedModel} />
          <RetiredModelNotice provider={provider} model={model.trim()} pickLabel={t('retiredModelFill')} {...(canManage ? { onPick: setModel } : {})} />
          <SelectField label={t('aiDefaultKey')} disabled={!canManage} help={t('aiDefaultKeyHelp')} value={credentialRef} onChange={(e) => setCredentialRef(e.target.value)}>
            <option value="">{t('aiDefaultKeyPlaceholder')}</option>
            {refs.map((r) => <option key={r} value={r}>{r}</option>)}
          </SelectField>
          <CheckboxField
            role="switch"
            className="u-mt-2"
            label={t('aiDefaultPreferText')}
            help={t('aiDefaultPreferTextHelp')}
            checked={preferForText}
            disabled={!canManage}
            onChange={(e) => setPreferForText(e.target.checked)}
          />

          {canManage ? (
            <div className="u-flex u-gap-2 u-mt-2">
              <Button variant="primary" disabled={!canSave} onClick={() => void save()}>{t('aiDefaultSave')}</Button>
              {existing ? <Button variant="quiet" disabled={busy} onClick={() => void clear()}>{t('aiDefaultClear')}</Button> : null}
            </div>
          ) : null}
        </>
      )}
      {/* The ACTION RESULT of Save/Clear, and the asymmetry is the point: `notice.variant`
          is 'success' | 'error', so a FAILURE already spoke (role="alert" fires on
          insertion) while a SUCCESS did not (role="status" does not). A screen-reader
          user heard every failure and was never told the save landed. `announce` replaces
          this instance's own region, so passing it unconditionally does not double-speak
          the error case. The two Notices above are ambient state, not action results —
          deliberately left silent so this one keeps the single polite slot. */}
      {notice ? <div className="u-mt-2"><Notice variant={notice.variant} announce={notice.msg}>{notice.msg}</Notice></div> : null}
    </section>
  );
}

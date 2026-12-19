import { Button } from '../ui/Button.js';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderConfig, ProviderModel } from './lib/providers.js';
import { ShieldIcon } from '../ui/icons/index.js';
import { byokErrorMessage, useByokWriteAccess } from './lib/byokWriteAccess.js';
import { storeKey } from './lib/byokClient.js';
import { Field, SelectField } from '../ui/Field.js';

// ── Step 3: key entry ──────────────────────────────────────────────────

export function KeyEntry({
  provider,
  model,
  onBack,
  onStored,
  targetRef,
  existingRef,
  existingRefs = [],
}: {
  provider: ProviderConfig;
  model: ProviderModel;
  onBack: () => void;
  onStored: (credentialRef: string) => void | Promise<void>;
  /**
   * The ref a submitted key is stored UNDER (ADR 0517 fix B). Deterministic —
   * `byok:<provider>`, or the provider's existing ref when one is already stored,
   * so replacing a key OVERWRITES the row the chat is bound to. The old
   * `byok:<provider>:${Date.now()}` minted a fresh secret on every submit, which
   * is how one workspace accumulated seven Google keys.
   */
  targetRef: string;
  /**
   * A key this workspace ALREADY has for this provider (ADR 0517 fix A). When
   * present the user is offered it instead of being asked to paste a key they
   * already gave us — the single most common reason the wizard appeared at all.
   */
  existingRef?: string | null;
  /**
   * Every saved ref the member may choose for this provider (ADR 0517 correction,
   * 2026-12-16). With two or more, the step shows a picker pre-set to
   * `existingRef`; "Use my saved key" binds the chosen ref and "Replace key"
   * overwrites it. Ref NAMES only, never values.
   */
  existingRefs?: readonly string[];
}): JSX.Element {
  const { t } = useTranslation('byok');
  const canManage = useByokWriteAccess();
  const [key, setKey] = useState('');
  const [show, setShow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adopting, setAdopting] = useState(false);
  // The saved ref this step acts on. Starts at `existingRef`; with several saved
  // keys the member can pick another, and both adopt and replace follow it.
  // A choice that is no longer among the saved refs (the list refreshed while the
  // step was open) falls back to the current `existingRef`, never a stale ref.
  const [chosenRef, setChosenRef] = useState<string | null>(existingRef ?? null);
  const savedRef = existingRef
    ? (chosenRef !== null && (existingRefs.length > 0 ? existingRefs : [existingRef]).includes(chosenRef) ? chosenRef : existingRef)
    : null;
  const multiple = existingRef ? existingRefs.length > 1 : false;

  async function adopt(): Promise<void> {
    if (!savedRef) return;
    setAdopting(true);
    setError(null);
    try {
      await onStored(savedRef);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdopting(false);
    }
  }

  // Soft validation: warn (not block) if the key doesn't match the
  // provider's expected prefix.
  const prefixWarning = provider.apiKeyPrefix && key.length > 0 && !key.startsWith(provider.apiKeyPrefix)
    ? t('prefixWarning', { prefix: provider.apiKeyPrefix })
    : null;

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (!key.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      // Deterministic (ADR 0517 fix B): storing again REPLACES this workspace's key
      // for the provider instead of accumulating a new secret row per attempt.
      // With a saved key chosen, the replacement overwrites THAT ref.
      const ref = savedRef ?? targetRef;
      await storeKey(ref, key);
      // Clear the input field immediately — never leave plaintext in React state.
      setKey('');
      await onStored(ref);
    } catch (err) {
      // ADR 0779 D7 — a 403 (a member of a shared workspace) reads as the
      // localized permission message, not `POST … → 403: Missing required scope`.
      setError(byokErrorMessage(t, err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <h2 className="u-m-0 u-fs-14">{t('addYourKeyTitle', { provider: provider.label })}</h2>
      <p className="muted u-mt-1 u-fs-12">
        {t('usingModel')} <strong>{model.label}</strong>.{' '}
        <a href={provider.apiKeyConsoleUrl} target="_blank" rel="noopener noreferrer">{t('getAKey')}</a>
      </p>

      {/* ADR 0517 fix A — this workspace already HAS a key for this provider. Offer
        * it as the primary action. Before this, the wizard silently ignored stored
        * keys and asked again, and every "ask again" minted a duplicate secret. */}
      {existingRef && (
        <div className="surface-card u-mt-2 u-p-2">
          <p className="u-m-0 u-fs-12">
            <strong>{multiple
              ? t('savedKeysFound', { provider: provider.label, total: existingRefs.length })
              : t('savedKeyFound', { provider: provider.label })}</strong>
          </p>
          <p className="muted u-mt-1 u-fs-12">{t('savedKeyExplain')}</p>
          {multiple && (
            <SelectField
              label={t('savedKeyChoose')}
              help={t('savedKeyChooseHelp')}
              value={savedRef ?? ''}
              onChange={(e) => setChosenRef(e.target.value)}
              disabled={!canManage || adopting || submitting}
            >
              {existingRefs.map((r) => <option key={r} value={r}>{r}</option>)}
            </SelectField>
          )}
          <div className="button-row">
            <Button variant="primary" onClick={() => { void adopt(); }} disabled={!canManage || adopting || submitting}>
              {adopting ? t('savedKeyUsing') : t('savedKeyUse')}
            </Button>
          </div>
          <p className="muted u-mt-2 u-fs-12">{multiple ? t('savedKeyReplaceChosenHint') : t('savedKeyReplaceHint')}</p>
        </div>
      )}

      {/* ADR 0779 D7 (grade-ux H2) — say it BEFORE a member pastes a secret the
          server will refuse, not after. */}
      {!canManage && <p className="muted u-fs-12">{t('readOnlyNotice')}</p>}

      <div className="alert info u-flex u-items-start u-gap-2">
        <span className="byok-entry-icon" aria-hidden="true"><ShieldIcon size={16} /></span>
        <span className="u-fs-12">
          {provider.apiKeyHelpText} {t('payProviderDirectly', { provider: provider.label })}
        </span>
      </div>

      <Field
        label={t('apiKeyLabel')}
        containerStyle={{ marginTop: 12 }}
        {...(prefixWarning ? { help: prefixWarning } : {})}
      >
        {(w) => (
          <div className="u-flex u-gap-1">
            <input
              {...w}
              type={show ? 'text' : 'password'}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder={provider.apiKeyPlaceholder}
              autoComplete="off"
              spellCheck={false}
              disabled={!canManage}
            />
            <Button
              variant="secondary" className="keyentry-show-btn"
              onClick={() => setShow((s) => !s)}
              aria-label={show ? t('hideKey') : t('showKey')}
            >
              {show ? t('hide') : t('show')}
            </Button>
          </div>
        )}
      </Field>

      {error && <div role="alert" className="alert error u-fs-12">{error}</div>}

      <div className="button-row">
        <Button
          variant={existingRef ? 'secondary' : 'primary'}
          type="submit"
          disabled={!canManage || submitting || adopting || !key.trim()}
        >
          {submitting ? t('storing') : (existingRef ? t('replaceKey') : t('storeKey'))}
        </Button>
        <Button variant="secondary" onClick={onBack} disabled={submitting || adopting}>{t('back')}</Button>
      </div>
    </form>
  );
}

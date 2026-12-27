/**
 * Agent voice panel (ADR 0138 P3) — sets the agent's SPOKEN voice for voice mode.
 *
 * The voice lives in the existing agent-config seam (`agentProfile.configParameters.voice
 * = { provider, voiceId }`, ADR 0031) — NOT a new per-agent voice store. When a voice
 * session is scoped to this agent, its streaming-TTS reply uses this voice; absent one,
 * the host default. ElevenLabs and the other providers route through the shared
 * `callSpeechSynthesizer` adapter (BYOK where required).
 *
 * PUT replaces the whole profile, so save carries every loaded field through and merges
 * only `configParameters.voice` (the AgentGuardrailsPanel discipline — never wipe siblings).
 *
 * NON-NORMATIVE host-local product config under `/host/openwop-app/*`.
 */
import { Button } from '../ui/Button.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getAgentProfile, putAgentProfile, type AgentProfile, type AgentProfileInput } from './rosterClient.js';
import { listStoredRefs } from '../byok/lib/byokClient.js';
import { refNamesProvider } from '../byok/lib/credentialRef.js';
import { listSpeechProviders, type SpeechProviderDescriptor } from '../byok/lib/speechProvidersClient.js';
import { Notice } from '../ui/Notice.js';
import { StateCard } from '../ui/StateCard.js';
import { SelectField, TextField } from '../ui/Field.js';
import { MicIcon } from '../ui/icons/index.js';
import { writeErrorMessage, useAgentWriteAccess } from './agentWriteAccess.js';
import { announceProfileSaved, useProfileSaves } from './sharedAgentProfile.js';

/** ADR 1212 A3 — the providers come from the host's ONE speech-provider list
 *  (`GET /host/openwop-app/speech/providers`), not a copy kept here. Brand labels
 *  are proper nouns (not translated); hints are i18n keys named after the id. */
const hintKeyFor = (id: string): string => (id ? `voiceHint${id.charAt(0).toUpperCase()}${id.slice(1)}` : 'voiceHintDefault');

/** Does this provider need the user's own key? Unknown (the list failed to load)
 *  counts as yes: the picker is optional, so offering it is the safe side. */
function needsUserKey(provider: string, list: readonly SpeechProviderDescriptor[] | null): boolean {
  if (!provider) return false;
  const d = list?.find((x) => x.id === provider);
  return d ? !d.managed : true;
}

interface VoiceConfig { provider?: string; voiceId?: string; credentialRef?: string }

/** Build a full PUT body from the loaded profile, merging only the voice. */
function buildInput(profile: AgentProfile | null, voice: VoiceConfig | undefined): AgentProfileInput {
  const configParameters = { ...(profile?.configParameters ?? {}) } as Record<string, unknown>;
  if (voice && (voice.provider || voice.voiceId)) configParameters.voice = voice;
  else delete configParameters.voice;
  return {
    roleKey: profile?.roleKey ?? 'custom',
    // ADR 0775 P4 — the PUT MERGES, so this panel sends only what it owns
    // (`configParameters.voice`); the governance fields are kept server-side.
    // An empty object is sent as `null` (clear): omitting it would now KEEP the
    // old voice. `autonomy` is required and replaced whole, so it is carried.
    configParameters: Object.keys(configParameters).length ? configParameters : null,
    autonomy: {
      specLevel: profile?.autonomy.specLevel ?? 'draft-only',
      ...(profile?.autonomy.withinPolicyActions?.length ? { withinPolicyActions: profile.autonomy.withinPolicyActions } : {}),
    },
  };
}

export function AgentVoicePanel({ rosterId }: { rosterId: string }): JSX.Element {
  // ADR 0775 P3 (`ARUX-18`) — a viewer sees the voice, not a form it cannot save.
  const canWrite = useAgentWriteAccess();
  const { t, i18n } = useTranslation('agents');
  const [profile, setProfile] = useState<AgentProfile | null>(null);
  useProfileSaves(rosterId, setProfile);
  // A failed read is not "no profile": saving from it would replace settings this panel never saw.
  // Until the read lands the form is shown but disabled.
  const [read, setRead] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [provider, setProvider] = useState('');
  const [voiceId, setVoiceId] = useState('');
  const [credentialRef, setCredentialRef] = useState('');
  const [storedRefs, setStoredRefs] = useState<readonly string[]>([]);
  // FRGATE-5 — `listStoredRefs()` is swallowed to `[]` below, and an empty list
  // rendered `voiceNoKeys` ("No keys stored yet — add one on the Keys page").
  // On a FAILED read that sends the user to create a key they may already have,
  // which is the instructive-positive-claim shape check-failed-read-sentinels
  // names by example. The read stays soft-failing on purpose — the rest of the
  // panel is usable without it — but the CLAIM has to know the difference.
  const [refsFailed, setRefsFailed] = useState(false);
  // ADR 1212 A3 — null until read; 'failed' is a stated state, never an empty list.
  const [speechProviders, setSpeechProviders] = useState<readonly SpeechProviderDescriptor[] | 'failed' | null>(null);
  const loadSpeechProviders = useCallback(async (): Promise<void> => {
    try { setSpeechProviders((await listSpeechProviders()).filter((d) => !d.testOnly)); }
    catch { setSpeechProviders('failed'); }
  }, []);
  useEffect(() => { void loadSpeechProviders(); }, [loadSpeechProviders]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Retry for the refs read alone — re-reading the whole profile would discard
  // the provider/voiceId/credentialRef the user may have edited since load.
  // Guarded by a sequence token because this is reachable from a button, so a
  // slow first attempt could otherwise land after a newer one.
  const refsSeq = useRef(0);
  const reloadRefs = useCallback(async (): Promise<void> => {
    const seq = ++refsSeq.current;
    try {
      const r = await listStoredRefs();
      if (seq === refsSeq.current) { setStoredRefs(r); setRefsFailed(false); }
    } catch {
      if (seq === refsSeq.current) setRefsFailed(true);
    }
  }, []);

  useEffect(() => {
    let live = true;
    setRead('loading');
    void (async () => {
      try {
        const [p, refs] = await Promise.all([
          getAgentProfile(rosterId),
          listStoredRefs().then((r) => { setRefsFailed(false); return r; }).catch(() => { setRefsFailed(true); return []; }),
        ]);
        if (!live) return;
        setProfile(p);
        setStoredRefs(refs);
        const v = (p?.configParameters as { voice?: VoiceConfig } | undefined)?.voice;
        setProvider(v?.provider ?? '');
        setVoiceId(v?.voiceId ?? '');
        setCredentialRef(v?.credentialRef ?? '');
        setRead('ready');
      } catch {
        if (live) setRead('failed');
      }
    })();
    return () => { live = false; };
  }, [rosterId, attempt]);

  const save = async (): Promise<void> => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const needsCred = needsUserKey(provider, known);
      const voice: VoiceConfig = {
        ...(provider ? { provider } : {}),
        ...(voiceId.trim() ? { voiceId: voiceId.trim() } : {}),
        ...(needsCred && credentialRef ? { credentialRef } : {}),
      };
      const saved = await putAgentProfile(rosterId, buildInput(profile, voice), profile ? { ifMatch: profile.etag } : { createOnly: true });
      setProfile(saved);
      announceProfileSaved(rosterId, profile, saved);
      setNotice(t('voiceSaved'));
    } catch (err) {
      setError(writeErrorMessage(err, t('common:error_forbidden'), t('agentChangedReload')));
    } finally {
      setBusy(false);
    }
  };

  const known = Array.isArray(speechProviders) ? speechProviders : null;
  // The saved provider stays selectable even when the list is unknown or no
  // longer names it, so loading the panel never silently changes the config.
  const options: Array<{ id: string; label: string }> = [
    ...(known ?? []).map((d) => ({ id: d.id, label: d.label })),
    ...(provider && !known?.some((d) => d.id === provider) ? [{ id: provider, label: provider }] : []),
  ];
  const hintKey = hintKeyFor(provider);
  const example = known?.find((d) => d.id === provider)?.voiceIdExample;
  // Only keys that name the chosen provider: a Google key paired with ElevenLabs
  // was offered here and refused only at synthesis. The saved ref stays listed.
  const providerRefs = storedRefs.filter((ref) => refNamesProvider(ref, provider));
  const refOptions = credentialRef && !providerRefs.includes(credentialRef) ? [...providerRefs, credentialRef] : providerRefs;

  const editable = canWrite && read === 'ready';

  if (read === 'failed') {
    return (
      <StateCard
        announce
        icon={<MicIcon size={20} />}
        title={t('voiceLoadFailed')}
        action={<Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>{t('common:retry')}</Button>}
      />
    );
  }

  return (
    <section className="surface-card u-flex u-flex-col u-gap-3" aria-labelledby="agent-voice-h" aria-busy={read === 'loading' || undefined}>
      <h3 id="agent-voice-h" className="u-fs-14 u-fw-600 u-m-0 u-flex u-items-center u-gap-2">
        <MicIcon size={15} aria-hidden /> {t('voiceTitle')}
      </h3>
      <p className="muted u-fs-13 u-m-0">{t('voiceDesc')}</p>
      {error ? <Notice variant="error">{error}</Notice> : null}
      {notice ? <Notice variant="success" announce={notice}>{notice}</Notice> : null}
      {!canWrite ? <p className="muted u-fs-13 u-m-0">{t('viewerPanelReadOnly')}</p> : null}
      <div className="u-flex u-gap-3 u-flex-wrap u-items-end">
        <SelectField label={t('voiceProvider')} value={provider} onChange={(e) => setProvider(e.target.value)} disabled={!editable} className="u-flex-1">
          <option value="">{t('voiceProviderDefault')}</option>
          {options.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </SelectField>
        <TextField
          label={t('voiceVoiceId')}
          value={voiceId}
          onChange={(e) => setVoiceId(e.target.value)}
          placeholder={example ? t('voiceIdExample', { example }) : t('voiceIdPlaceholder')}
          disabled={!provider || !editable}
          className="u-flex-2"
        />
      </div>
      {speechProviders === 'failed' ? (
        <p className="muted u-fs-12 u-m-0">
          {t('voiceProvidersUnknown')}{' '}
          <Button variant="quiet" size="sm" onClick={() => void loadSpeechProviders()}>{t('common:retry')}</Button>
        </p>
      ) : null}
      {needsUserKey(provider, known) ? (
        <div className="u-flex u-flex-col u-gap-1">
          <SelectField label={t('voiceKey')} value={credentialRef} onChange={(e) => setCredentialRef(e.target.value)} disabled={!editable}>
            <option value="">{t('voiceKeySelect')}</option>
            {refOptions.map((ref) => <option key={ref} value={ref}>{ref}</option>)}
          </SelectField>
          {/* Three states, and the failed one is a state rather than the absence
              of one. The select stays ENABLED: its placeholder ("no key") is a
              legitimate choice that does not depend on this read, so disabling it
              would remove a working option because a different read failed. */}
          {refsFailed ? (
            <p className="muted u-fs-12 u-m-0">
              {t('voiceKeysUnknown')}{' '}
              <Button variant="quiet" size="sm" onClick={() => void reloadRefs()}>{t('common:retry')}</Button>
            </p>
          ) : providerRefs.length === 0 ? (
            <p className="muted u-fs-12 u-m-0">{t('voiceNoKeys')}</p>
          ) : credentialRef ? null : (
            <p className="muted u-fs-12 u-m-0">{t('voiceNeedsKey')}</p>
          )}
        </div>
      ) : null}
      {i18n.exists(hintKey, { ns: 'agents' }) ? <p className="muted u-fs-12 u-m-0">{t(hintKey)}</p> : null}
      {canWrite ? (
        <div className="action-bar">
          <Button variant="primary" size="sm" disabled={busy || !editable} onClick={() => void save()}>
            {busy ? t('voiceSaving') : t('voiceSave')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

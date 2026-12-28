/**
 * Agent instructions panel (PRD §9 Instructions tab) — edit how the agent
 * behaves. Always editable: the human-friendly role description (roster
 * metadata). When the agent is backed by a user-authored agent (agentRef
 * `user.*`), the editable system prompt is shown too; saving replaces it.
 *
 * Security posture: the current system prompt is NOT read back (the
 * `GET /v1/agents` projection omits it — same credential-adjacency reasoning as
 * the fork flow's SR-1). The editor sets a new prompt; the PATCH response
 * confirms what was saved.
 *
 * For pack-installed agents the instructions are read-only with a
 * "Fork to customize" CTA.
 */

import { Button } from '../ui/Button.js';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { updateRosterEntry, type RosterEntry } from './rosterClient.js';
import { updateUserAgent } from '../client/agentsClient.js';
import { Notice } from '../ui/Notice.js';
import { MarkdownEditor, dropDraft } from '../ui/MarkdownEditor.js';
import { Markdown } from '../ui/Markdown.js';
import { StructuredPromptEditor } from './StructuredPromptEditor.js';
import { AgentGuardrailsPanel } from './AgentGuardrailsPanel.js';
import { useDraftOwner } from '../auth/useDraftOwner.js';
import { STORAGE_PREFIXES, prefixedSpec, removeUnderPrefix } from '../platform/storage.js';
import { useAgentWriteAccess, writeErrorMessage } from './agentWriteAccess.js';

export function AgentInstructionsPanel({ entry, onChanged }: { entry: RosterEntry; onChanged: () => void }): JSX.Element {
  const { t } = useTranslation('agents');
  const navigate = useNavigate();
  const agentId = entry.agentRef.agentId;
  const isUserAuthored = agentId.startsWith('user.');
  // A `host:*` agentRef is a synthetic/built-in example template — it does NOT
  // resolve to a forkable manifest agent (GET /v1/agents 404s), so a "Fork"
  // CTA would dead-end on an empty form. Only genuinely-installed pack agents
  // are forkable.
  const isForkable = !isUserAuthored && !agentId.startsWith('host:');
  // ADR 0775 P3 (`ARUX-18`) — a viewer reads this panel; it is not offered an
  // editor whose save the server refuses after the typing is done.
  const canWrite = useAgentWriteAccess();

  const [description, setDescription] = useState(entry.description ?? '');
  const [systemPrompt, setSystemPrompt] = useState('');
  // What is typed now: text typed while a save runs is not saved, so it keeps its draft.
  const typed = useRef({ description, systemPrompt });
  typed.current = { description, systemPrompt };
  // A draft stays after a sign-out, so its key names the person. No known person: no draft.
  // `for:` comes first so that no person's id can make a key look like an old one, below.
  const { person, mayWrite } = useDraftOwner();
  const draftKey = (field: string): string | undefined => (person === null ? undefined : prefixedSpec(STORAGE_PREFIXES.agentDrafts, `for:${person}:${field}`).key);
  const descriptionDraft = draftKey(`desc.${entry.rosterId}`);
  const promptDraft = draftKey(`prompt.${agentId}`);
  // Drafts from before that name nobody, whichever agent they are for: removed on sight, never offered.
  useEffect(() => { for (const old of ['desc.', 'prompt.']) removeUnderPrefix(STORAGE_PREFIXES.agentDrafts, old); }, []);
  const [savedPrompt, setSavedPrompt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const onSaveDescription = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await updateRosterEntry(entry.rosterId, { description });
      if (descriptionDraft && typed.current.description === description) dropDraft(descriptionDraft);
      setNotice(t('instrSaved'));
      onChanged();
    } catch (err) {
      setError(writeErrorMessage(err, t('common:error_forbidden')));
    } finally {
      setSaving(false);
    }
  };

  const onSavePrompt = async () => {
    if (!systemPrompt.trim()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await updateUserAgent(agentId, { systemPrompt });
      if (promptDraft && typed.current.systemPrompt === systemPrompt) dropDraft(promptDraft);
      setSavedPrompt(updated.systemPrompt);
      setSystemPrompt('');
      setNotice(t('instrUpdated'));
    } catch (err) {
      setError(writeErrorMessage(err, t('common:error_forbidden')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="agentinstr-root">
      {error ? <Notice variant="error">{error}</Notice> : null}
      {notice ? <Notice variant="success" announce={notice}>{notice}</Notice> : null}
      {!canWrite ? <p className="muted u-fs-13 u-m-0">{t('viewerPanelReadOnly')}</p> : null}

      <div className="u-block u-fw-600 u-mb-1">{t('instrWhatThisDoes')}</div>
      <p className="muted u-fs-13 u-mt-0">
        {t('instrDescriptionHint', { persona: entry.persona })}
      </p>
      {!canWrite ? (
        entry.description ? <div className="surface-card agentinstr-saved-card"><Markdown>{entry.description}</Markdown></div> : null
      ) : (<>
      <MarkdownEditor
        value={description}
        onChange={setDescription}
        rows={3}
        maxLength={600}
        autosaveKey={descriptionDraft}
        mayWriteDraft={mayWrite}
        placeholder={t('instrDescriptionPlaceholder', { persona: entry.persona })}
        ariaLabel={t('instrRoleDescriptionAria', { persona: entry.persona })}
      />
      <div className="agentinstr-save-row">
        <Button variant="primary" onClick={() => void onSaveDescription()} disabled={saving}>{t('instrSaveDescription')}</Button>
      </div>
      </>)}

      <div className="u-block u-fw-600 u-mb-1">{t('instrInstructions')}</div>
      <p className="muted u-fs-13 u-mt-0">
        {t('instrInstructionsHint', { persona: entry.persona })}
      </p>

      {!canWrite ? null : isUserAuthored ? (
        <>
          <p className="muted u-fs-12 u-mt-0">
            {t('instrSecurityNote')}
          </p>
          <StructuredPromptEditor
            value={systemPrompt}
            onChange={setSystemPrompt}
            autosaveKey={promptDraft}
            mayWriteDraft={mayWrite}
          />
          <div className="u-mt-1-5">
            <Button variant="primary" onClick={() => void onSavePrompt()} disabled={saving || !systemPrompt.trim()}>{t('instrSaveInstructions')}</Button>
          </div>
          {savedPrompt ? (
            <div className="agentinstr-saved">
              <div className="muted u-fs-12">{t('instrSavedInstructions')}</div>
              <div className="surface-card agentinstr-saved-card">
                <Markdown>{savedPrompt}</Markdown>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="agentinstr-readonly">
          {isForkable ? (
            <>
              <p className="u-mt-0 u-fs-14">
                {t('instrReadonlyForkable', { persona: entry.persona, agentId })}
              </p>
              <Button variant="secondary" onClick={() => navigate(`/agents/fork?fork=${encodeURIComponent(agentId)}`)}>
                {t('instrForkToCustomize')}
              </Button>
            </>
          ) : (
            <>
              <p className="u-mt-0 u-fs-14">
                {t('instrReadonlyBuiltIn', { persona: entry.persona })}
              </p>
              <Button variant="secondary" onClick={() => navigate('/agents/new')}>
                {t('instrCreateYourOwn')}
              </Button>
            </>
          )}
        </div>
      )}

      {/* Guardrails (ADR 0493) — the enforced governance fields, folded in from
          the former Profile tab. Autonomy itself is owned by the Edit-details
          modal (roster.autonomyLevel); this only surfaces the policy guardrails. */}
      <div className="agentinstr-guardrails">
        <div className="u-block u-fw-600 u-mb-1">{t('guardrailsHeading')}</div>
        <p className="muted u-fs-13 u-mt-0">{t('guardrailsSubhead', { persona: entry.persona })}</p>
        <AgentGuardrailsPanel
          rosterId={entry.rosterId}
          roleKey={entry.roleKey}
          persona={entry.persona}
          autonomyLevel={entry.autonomyLevel ?? 'review'}
        />
      </div>
    </div>
  );
}

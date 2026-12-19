/**
 * `/prompts` route. Two tabs:
 * - **My prompts** — prompt templates with kind/tag filters and a CRUD surface for
 *   prompts kept in THIS BROWSER (localStorage), merged with the workspace's
 *   prompt-store templates (`GET /prompts`) and, on the demo host, samples.
 * - **Team library** (ADR 0993 D8, `TeamLibrary.tsx`) — the org prompt library the
 *   chat's `/p-<slug>` commands read. Any prompt on My prompts can be shared there.
 */

import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { TabPanel, Tabs, useUrlTab } from '../../ui/Tabs.js';
import { TeamLibrary, type PublishDraft } from './TeamLibrary.js';
import { useStorageSubject } from '../../platform/useStorageSubject.js';
import { useTranslation } from 'react-i18next';
import { listPrompts, renderLocal } from '../../prompts/promptsClient.js';
import type { PromptKind, PromptTemplate } from '../../prompts/types.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { TextField, SelectField, TextareaField } from '../../ui/Field.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { ViewToggle, useViewMode } from '../../ui/ViewToggle.js';
import { KeyFigureBand, type KeyFigureItem } from '../../ui/KeyFigure.js';
import {
  FileTextIcon,
  SettingsIcon,
  UserIcon,
  ListIcon,
  CodeIcon,
} from '../../ui/icons/index.js';
import { refToString } from '../../prompts/types.js';
import { tierOneFindingsCount } from './tierOneLint.js';
import { getCapabilities } from '../../client/runsClient.js';
import { KindGlyph, PromptCard, PromptRow } from './PromptViews.js';
import {
  deleteUserPrompt,
  suggestUserPromptId,
  upsertUserPrompt,
} from '../../prompts/userPrompts.js';

type TierOneCompliance = 'strict' | 'warn' | 'off' | undefined;

const KINDS: { value: PromptKind | 'all'; labelKey: string }[] = [
  { value: 'all', labelKey: 'kindAll' },
  { value: 'system', labelKey: 'kindSystem' },
  { value: 'user', labelKey: 'kindUser' },
  { value: 'few-shot', labelKey: 'kindFewShot' },
  { value: 'schema-hint', labelKey: 'kindSchemaHint' },
] as const;

const KIND_LABEL_KEY: Record<PromptKind, string> = {
  system: 'kindSystem',
  user: 'kindUser',
  'few-shot': 'kindFewShot',
  'schema-hint': 'kindSchemaHint',
} as const;

export function PromptLibraryPage() {
  const { t } = useTranslation('prompts');
  const [prompts, setPrompts] = useState<PromptTemplate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** PL-G1 — the read FAILED, as distinct from `prompts === null` = still loading. */
  const [failed, setFailed] = useState(false);
  const [kindFilter, setKindFilter] = useState<PromptKind | 'all'>('all');
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useViewMode('prompts', 'grid');
  const [selected, setSelected] = useState<PromptTemplate | null>(null);
  // Editor modal state. When `editing` is non-null, the EditorModal
  // renders. `null` for the templateId field signals "new prompt"
  // (the editor will mint a fresh id from the name on save).
  const [editing, setEditing] = useState<PromptTemplate | 'new' | null>(null);
  // In-product delete confirm (replaces window.confirm so the destructive
  // flow stays inside the tokened surface language).
  const [pendingDelete, setPendingDelete] = useState<PromptTemplate | null>(null);
  // RFC 0030 §B — host's posture on the OpenAI ∩ Anthropic ∩ Gemini
  // schema subset. When `strict`, schema-hint prompts get a Tier-1 lint
  // chip; when `warn`, the lint runs but the banner copy is softer;
  // when `off` or absent, the lint stays silent.
  const [tierOneCompliance, setTierOneCompliance] = useState<TierOneCompliance>(undefined);
  // ADR 0993 D8 — which tab, and a prompt handed from My prompts to the Team library.
  const [tab, setTab] = useUrlTab<'mine' | 'team'>('tab', ['mine', 'team'], 'mine');
  const [publishDraft, setPublishDraft] = useState<PublishDraft | null>(null);
  const takeDraft = useCallback(() => setPublishDraft(null), []);
  const shareWithTeam = useCallback((p: PromptTemplate) => {
    // Shared as the library's OWN text, whatever its source (grade-ux P61UX-7):
    // My prompts also lists demo-host samples that exist only in this bundle, which
    // the server cannot bind, and binding by id here would fail with a generic
    // error. Binding a prompt-store template by reference stays an API path.
    setPublishDraft({
      name: p.name ?? p.templateId,
      ...(p.description ? { description: p.description } : {}),
      template: { kind: p.kind, text: p.text },
    });
    setTab('team');
  }, [setTab]);

  // refreshNonce bumps after every CRUD mutation so the listPrompts()
  // effect below re-runs and surfaces the just-edited entries.
  const [refreshNonce, setRefreshNonce] = useState(0);
  const refresh = () => setRefreshNonce((n) => n + 1);

  // ADR 0434 / IDN-3 boot-window tri-state (IDN-11). Prompts are BACKEND-FIRST —
  // localStorage is only the offline fallback — so a read during the boot window
  // is bounded rather than wrong. But it is still a read against the WRONG
  // subject: a returning signed-in user briefly lists the anonymous scope, and
  // nothing re-lists when auth settles, so the empty state can persist until an
  // unrelated CRUD mutation bumps `refreshNonce`.
  //
  // Depend on the primitive key, never the object `useStorageSubject` returns —
  // a fresh object every render would re-run this effect on every render
  // (the `useChatSessions` precedent, chat/hooks/useChatSessions.ts).
  const subjectState = useStorageSubject();
  const subjectKey = subjectState.status === 'user' ? subjectState.subject : subjectState.status;

  useEffect(() => {
    let cancelled = false;
    // Hold the skeleton through the boot window instead of fetching twice.
    // Fetching at `pending` resolves against the ANONYMOUS scope, so the page
    // paints "no prompts yet" and only then corrects itself — a returning
    // signed-in user watching their library flash empty is the exact regression
    // this wiring exists to remove, not to introduce. `prompts` stays null, so
    // the existing Skeleton grid keeps rendering. Safe to gate on: the subject
    // ALWAYS settles (auth/localContentAdoption.ts:44-49 resolves it even for
    // the no-auth and anonymous first-calls — the "stuck pending forever" bug
    // is already fixed there), so this cannot hang.
    if (subjectKey === 'pending') return;
    listPrompts({})
      .then((items) => {
        if (!cancelled) { setPrompts(items); setFailed(false); setError(null); }
      })
      .catch((err) => {
        // PL-G1 — same shape as MEM-G1: leaving `prompts` at its LOADING sentinel
        // made a failed read render the skeleton grid with `aria-busy="true"`
        // indefinitely. A screen reader is told the page is still working, for
        // as long as it is open.
        if (!cancelled) { setFailed(true); setError(err instanceof Error ? err.message : String(err)); }
      });
    // Capability discovery in parallel — don't gate the prompt list on it.
    getCapabilities()
      .then((c) => {
        if (cancelled) return;
        const caps = (c as { capabilities?: { aiProviders?: { tierOneSubsetCompliance?: unknown } } }).capabilities;
        const v = caps?.aiProviders?.tierOneSubsetCompliance;
        if (v === 'strict' || v === 'warn' || v === 'off') setTierOneCompliance(v);
      })
      .catch(() => { /* best-effort; absence is fine */ });
    return () => {
      cancelled = true;
    };
  }, [refreshNonce, subjectKey]);

  // Run the Tier-1 lint once per prompt-list change, regardless of host
  // advertisement (so we can show a banner even when off). The banner
  // copy adapts to the compliance posture; per-row chips show in both
  // strict and warn modes.
  const tierOneActive = tierOneCompliance === 'strict' || tierOneCompliance === 'warn';
  const flaggedCount = useMemo(() => {
    if (!prompts) return 0;
    return tierOneFindingsCount(prompts);
  }, [prompts]);

  const filtered = useMemo(() => {
    if (!prompts) return [];
    const q = search.trim().toLowerCase();
    return prompts.filter((p) => {
      if (kindFilter !== 'all' && p.kind !== kindFilter) return false;
      if (!q) return true;
      const haystack = `${p.templateId} ${p.name ?? ''} ${p.description ?? ''} ${(p.tags ?? []).join(' ')}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [prompts, kindFilter, search]);

  // Stats-are-filters: the kind tiles both report the library's composition
  // and toggle the kind filter for the grid below.
  const figures = useMemo<KeyFigureItem[]>(() => {
    const all = prompts ?? [];
    const count = (k: PromptKind) => all.filter((p) => p.kind === k).length;
    return [
      { key: 'all', label: t('figureAllPrompts'), value: all.length, glyph: <FileTextIcon size={12} /> },
      { key: 'system', label: t('kindSystem'), value: count('system'), glyph: <SettingsIcon size={12} /> },
      { key: 'user', label: t('kindUser'), value: count('user'), glyph: <UserIcon size={12} /> },
      { key: 'few-shot', label: t('kindFewShot'), value: count('few-shot'), glyph: <ListIcon size={12} /> },
      { key: 'schema-hint', label: t('kindSchemaHint'), value: count('schema-hint'), glyph: <CodeIcon size={12} /> },
    ];
  }, [prompts, t]);

  const hasFilter = kindFilter !== 'all' || search.trim().length > 0;
  const clearFilters = () => { setKindFilter('all'); setSearch(''); };

  return (
    <section data-walkthrough="prompts.page">
      <PageHeader
        eyebrow={t('pageEyebrow')}
        title={t('pageTitle')}
        lede={t('pageLede')}
        actions={tab === 'mine' ? <Button variant="primary" onClick={() => setEditing('new')}>{t('newPrompt')}</Button> : null}
      />

      <Tabs
        idBase="prompts"
        label={t('tabsLabel')}
        value={tab}
        onChange={setTab}
        className="u-mb-4"
        items={[{ id: 'mine', label: t('tabMine') }, { id: 'team', label: t('tabTeam') }]}
      />

      {tab === 'team' ? (
        <TabPanel idBase="prompts" tabId="team">
          <TeamLibrary draft={publishDraft} onDraftTaken={takeDraft} />
        </TabPanel>
      ) : (
      <TabPanel idBase="prompts" tabId="mine">
      <div className="page-stack">
        {error && <Notice variant="error">{error}</Notice>}

        {tierOneActive && flaggedCount > 0 && (
          <Notice variant={tierOneCompliance === 'strict' ? 'warning' : 'info'}>
            <strong>{t('tierOneStrong')}</strong> {t('tierOnePosture', { posture: tierOneCompliance })}{' '}
            <strong>{flaggedCount}</strong> {t('tierOneFlagged', { count: flaggedCount })}{' '}
            <a href="https://github.com/openwop/openwop/blob/main/spec/v2/core/host-services.md#structured-output" target="_blank" rel="noopener">{t('tierOneLinkText')}</a>.
            {' '}{t('tierOneFindingHint')}
          </Notice>
        )}

        <KeyFigureBand
          figures={figures}
          activeKey={kindFilter}
          onToggle={(k) => setKindFilter(k as PromptKind | 'all')}
          ariaLabel={t('filterByKindAria')}
        />

        <div className="filterbar" role="group" aria-label={t('filterGroupAria')}>
          <input
            type="search"
            className="ui-input filterbar-search"
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchAria')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="ui-input filterbar-select"
            aria-label={t('filterByKindSelectAria')}
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as PromptKind | 'all')}
          >
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>{k.value === 'all' ? t('kindAllKinds') : t(k.labelKey)}</option>
            ))}
          </select>
          {prompts !== null && (
            <span className="muted u-fs-13 u-nowrap">
              {t('countSummary', { count: prompts.length, filtered: filtered.length, total: prompts.length })}
            </span>
          )}
          <ViewToggle value={viewMode} onChange={setViewMode} className="u-ml-auto" />
        </div>

        {prompts === null && failed ? (
          <StateCard announce
            title={t('loadFailedTitle')}
            body={t('loadFailedBody')}
            action={<Button variant="secondary" size="sm" onClick={refresh}>{t('retry')}</Button>}
          />
        ) : prompts === null ? (
          <div role="status" className="card-grid" aria-busy="true" aria-label={t('loadingPromptsAria')}>
            {Array.from({ length: 6 }, (_, i) => (
              <div className="surface-card u-grid u-gap-2" key={i}>
                <Skeleton width="55%" height={16} />
                <Skeleton width="80%" />
                <Skeleton width="40%" height={20} radius={999} />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          hasFilter ? (
            <StateCard
              icon={<FileTextIcon size={26} />}
              title={t('noMatchTitle')}
              body={t('noMatchBody')}
              action={<Button variant="secondary" onClick={clearFilters}>{t('clearFilters')}</Button>}
            />
          ) : (
            <StateCard
              icon={<FileTextIcon size={26} />}
              title={t('emptyTitle')}
              body={t('emptyBody')}
              action={<Button variant="primary" onClick={() => setEditing('new')}>{t('newPrompt')}</Button>}
            />
          )
        ) : viewMode === 'grid' ? (
          <div className="card-grid">
            {filtered.map((p) => (
              <PromptCard
                key={`${p.templateId}@${p.version}`}
                prompt={p}
                tierOneActive={tierOneActive}
                onSelect={setSelected}
                onEdit={setEditing}
                onDelete={setPendingDelete}
                onPublish={shareWithTeam}
              />
            ))}
          </div>
        ) : (
          <div className="surface-card list-view">
            {filtered.map((p) => (
              <PromptRow
                key={`${p.templateId}@${p.version}`}
                prompt={p}
                tierOneActive={tierOneActive}
                onSelect={setSelected}
                onEdit={setEditing}
                onDelete={setPendingDelete}
                onPublish={shareWithTeam}
              />
            ))}
          </div>
        )}
      </div>
      </TabPanel>
      )}

      {selected && <PromptDetailModal prompt={selected} onClose={() => setSelected(null)} />}
      {editing && (
        <PromptEditorModal
          existing={editing === 'new' ? null : editing}
          allIds={(prompts ?? []).map((p) => p.templateId)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
      {pendingDelete && (
        <DeletePromptModal
          prompt={pendingDelete}
          onClose={() => setPendingDelete(null)}
          onConfirm={() => {
            deleteUserPrompt(pendingDelete.templateId);
            setPendingDelete(null);
            refresh();
          }}
        />
      )}
    </section>
  );
}

function DeletePromptModal({
  prompt,
  onClose,
  onConfirm,
}: {
  prompt: PromptTemplate;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation('prompts');
  const name = prompt.name ?? prompt.templateId;
  return (
    <Modal label={t('deleteModalLabel', { name })} onClose={onClose}>
      <div className="modal-header">
        <h3>{t('deleteModalTitle')}</h3>
      </div>
      <div className="modal-body">
        <p>
          {t('deleteModalBodyPrefix')} <strong>{name}</strong>{t('deleteModalBodySuffix')}
        </p>
        <div className="action-bar u-gap-2 u-justify-end u-mt-4">
          <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button variant="danger" onClick={onConfirm}>{t('deletePromptButton')}</Button>
        </div>
      </div>
    </Modal>
  );
}

function PromptEditorModal({
  existing,
  allIds,
  onClose,
  onSaved,
}: {
  existing: PromptTemplate | null;
  allIds: readonly string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation('prompts');
  const isEdit = existing !== null;
  const [name, setName] = useState(existing?.name ?? '');
  const [kind, setKind] = useState<PromptKind>(existing?.kind ?? 'system');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [text, setText] = useState(existing?.text ?? '');
  const [tagsRaw, setTagsRaw] = useState((existing?.tags ?? []).join(', '));
  const [saveError, setSaveError] = useState<string | null>(null);

  function onSave() {
    setSaveError(null);
    if (!name.trim()) {
      setSaveError(t('errorNameRequired'));
      return;
    }
    if (!text.trim()) {
      setSaveError(t('errorTextRequired'));
      return;
    }
    const tags = tagsRaw
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const templateId =
      existing?.templateId ??
      suggestUserPromptId(name, allIds);
    const prompt: PromptTemplate = {
      templateId,
      version: existing?.version ?? '1.0.0',
      kind,
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      text,
      ...(tags.length > 0 ? { tags } : {}),
      meta: { source: 'host', author: 'user' },
    };
    upsertUserPrompt(prompt);
    onSaved();
  }

  return (
    <Modal label={isEdit ? t('editModalTitle') : t('newModalTitle')} onClose={onClose}>
      <div className="modal-header">
        <h3>{isEdit ? t('editModalTitle') : t('newModalTitle')}</h3>
        <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
      </div>
      <div className="modal-body">
        {saveError && <Notice variant="error">{saveError}</Notice>}
        <TextField
          label={t('fieldName')}
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('namePlaceholder')}
          autoFocus
        />
        <SelectField label={t('fieldKind')} value={kind} onChange={(e) => setKind(e.target.value as PromptKind)}>
          <option value="system">{t('kindSystem')}</option>
          <option value="user">{t('kindUser')}</option>
          <option value="few-shot">{t('kindFewShot')}</option>
          <option value="schema-hint">{t('kindSchemaHint')}</option>
        </SelectField>
        <TextField
          label={t('fieldDescription')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t('descriptionPlaceholder')}
        />
        <TextareaField
          label={t('fieldPromptText')}
          required
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={10}
          placeholder={
            kind === 'user'
              ? t('promptTextPlaceholderUser', { token: '{{variable}}' })
              : t('promptTextPlaceholderSystem')
          }
        />
        <TextField
          label={<>{t('fieldTags')} <span className="muted">{t('tagsHint')}</span></>}
          value={tagsRaw}
          onChange={(e) => setTagsRaw(e.target.value)}
          placeholder={t('tagsPlaceholder')}
        />
        {isEdit && existing && (
          <div className="form-row">
            <span className="builder-inspector-field-label">{t('templateIdLabel')}</span>
            <code className="builder-inspector-typeid">{existing.templateId}</code>
            <div className="muted builder-inspector-help">
              {t('templateIdHelp')}
            </div>
          </div>
        )}
        <div className="action-bar u-gap-2 u-justify-end u-mt-4">
          <Button variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button variant="primary" onClick={onSave}>{isEdit ? t('saveChanges') : t('createPrompt')}</Button>
        </div>
      </div>
    </Modal>
  );
}

function PromptDetailModal({ prompt, onClose }: { prompt: PromptTemplate; onClose: () => void }) {
  const { t } = useTranslation('prompts');
  const [bindings, setBindings] = useState<Record<string, string>>({});

  const { rendered, missingRequired } = useMemo(() => {
    const typed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(bindings)) {
      const decl = (prompt.variables ?? []).find((d) => d.name === k);
      if (decl?.type === 'number') {
        const n = Number(v);
        typed[k] = Number.isFinite(n) ? n : v;
      } else if (decl?.type === 'boolean') {
        typed[k] = v === 'true';
      } else {
        typed[k] = v;
      }
    }
    return renderLocal(prompt, typed);
  }, [prompt, bindings]);

  return (
    <Modal label={prompt.name ?? prompt.templateId} onClose={onClose}>
      <div className="modal-header">
        <h3>{prompt.name ?? prompt.templateId}</h3>
        <Button variant="secondary" onClick={onClose}>{t('common:close')}</Button>
      </div>
      <div className="modal-body">
        <div className="form-row">
          <span className="builder-inspector-field-label">{t('detailRef')}</span>
          <code className="builder-inspector-typeid">{refToString(prompt)}</code>
        </div>
        <div className="form-row">
          <span className="builder-inspector-field-label">{t('detailKind')}</span>
          <span className="chip chip--muted u-nowrap">
            <KindGlyph kind={prompt.kind} /> {t(KIND_LABEL_KEY[prompt.kind])}
          </span>
        </div>
        {prompt.description && (
          <div className="form-row">
            <span className="builder-inspector-field-label">{t('detailDescription')}</span>
            <p className="muted">{prompt.description}</p>
          </div>
        )}
        {prompt.variables && prompt.variables.length > 0 && (
          <>
            <div className="builder-inspector-divider" />
            <div className="builder-inspector-section-label">{t('detailVariables')}</div>
            {prompt.variables.map((v) => (
              <TextField
                key={v.name}
                label={
                  <>
                    {v.name}
                    {v.required && <span className="builder-inspector-required" aria-hidden> *</span>}
                    {' '}
                    <span className="muted">
                      {v.source
                        ? t('variableMetaFromSource', { type: v.type, source: v.source })
                        : t('variableMeta', { type: v.type })}
                    </span>
                  </>
                }
                value={bindings[v.name] ?? ''}
                placeholder={v.defaultValue !== undefined ? t('variableDefault', { value: String(v.defaultValue) }) : ''}
                onChange={(e) => setBindings((prev) => ({ ...prev, [v.name]: e.target.value }))}
                {...(v.description ? { help: v.description } : {})}
              />
            ))}
          </>
        )}
        <div className="builder-inspector-divider" />
        <div className="builder-inspector-section-label">{t('previewLabel')}</div>
        {missingRequired.length > 0 && (
          <Notice variant="warning">
            {t('missingRequired', { vars: missingRequired.join(', ') })}
          </Notice>
        )}
        <pre className="prompt-preview">{rendered}</pre>
        <p className="muted">
          {t('localRenderNotePrefix')}{' '}
          <code>capabilities.prompts.supported</code>{t('localRenderNoteMiddle')}{' '}
          <code>POST /prompts:render</code> {t('localRenderNoteSuffix')}
        </p>
      </div>
    </Modal>
  );
}

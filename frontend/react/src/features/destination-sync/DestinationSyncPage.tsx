/**
 * Destination Sync admin (ADR 0266 / CDP-D follow-up, user decision 2026-12-19:
 * "build an admin UI for destination syncs before any graduation of this surface").
 *
 * Built ONLY on the routes that already exist (`destinationSyncClient.ts`):
 *  - the fixed list of destination kinds this page can name (NOT a catalog, see
 *    `destinationKinds.ts`) with how many syncs use each;
 *  - the configured syncs, then per sync: its target, the field mapping, the CDC
 *    watermark, a dry-run of the saved mapping, and edit and delete;
 *  - run history, which says plainly that it is not recorded. ADR 0266 §5 per-sync run
 *    records were never built, so there is no run, error or rows-sent data to show,
 *    and this page never draws an empty table that would read as "no runs".
 *
 * No enable/disable control: a sync has no enabled state on the server. No create
 * form and no watermark edit: the page edits what PATCH accepts (name, mode, cursor
 * field, field map). Editing a warehouse sync's mapping does not get around the ADR
 * 0028 approval: a load's approval is keyed on a digest of the exact rows, so a
 * changed mapping asks again (`warehouseLoadService.ts` `warehouseRowsDigest`).
 *
 * > CORRECTED 2026-12-20 (ADR 1268): run history and a pause switch now exist behind the
 * > `destination-sync.run-records` sub-toggle (default OFF). With it on, the run-history
 * > section reads `GET …/syncs/:id/runs` (a failed read says failed, an empty read says no
 * > runs have been recorded since it was turned on), and a write-scoped caller can pause and
 * > resume a sync. With it off, the "not recorded" state above still renders and no pause
 * > control is offered (the route refuses `enabled` then). The paragraphs above describe the
 * > page before ADR 1268 and are kept as written.
 *
 * Gated on the `destination-sync` toggle (the nav entry is hidden when it is off; this
 * is the in-page gate). Writes are offered only to callers with `workspace:write`, the
 * scope the routes enforce (ADR 1024 D1); the server stays the authority.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { SkeletonRows } from '../../ui/Skeleton.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { TextField, TextareaField, SelectField } from '../../ui/Field.js';
import { confirm } from '../../ui/confirm.js';
import { toast } from '../../ui/toast.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useScopeWriteAccess, writeErrorMessage } from '../../lib/writeAccess.js';
import { loadErrorMessage } from '../../client/loadErrorMessage.js';
import { formatDateTime } from '../../i18n/format.js';
import {
  ClockIcon, EyeIcon, HistoryIcon, PauseIcon, PencilIcon, PlayIcon, PlusIcon, SaveIcon, SendIcon, TrashIcon, XIcon,
} from '../../ui/icons/index.js';
import { runDetailPath, useCanOpenRunDetail } from '../../chat/runDetailAccess.js';
import {
  RUN_RECORDS_TOGGLE, SYNC_MODES, deleteDestinationSync, dryRunDestinationSync, listDestinationSyncs, listSyncRuns, updateDestinationSync,
  type DestinationSync, type FieldMapping, type SyncMode, type SyncRun,
} from './destinationSyncClient.js';
import { KNOWN_DESTINATION_KINDS, isKnownDestinationKind } from './destinationKinds.js';


export function DestinationSyncPage(): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const access = useFeatureAccess('destination-sync');
  const header = <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />;

  if (access.loading) {
    return <section className="u-grid u-gap-4" data-walkthrough="destination-sync.page">{header}<StateCard icon={<SendIcon />} title={t('loadingTitle')} loading /></section>;
  }
  if (!access.enabled) {
    return <section className="u-grid u-gap-4" data-walkthrough="destination-sync.page">{header}<StateCard icon={<SendIcon />} title={t('notEnabledTitle')} body={t('notEnabledBody')} /></section>;
  }
  return <section className="u-grid u-gap-4" data-walkthrough="destination-sync.page">{header}<DestinationSyncConsole /></section>;
}

function DestinationSyncConsole(): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const canWrite = useScopeWriteAccess('workspace:write');
  // ADR 1268 — run history and the pause switch exist only while the sub-toggle is on.
  const runRecordsOn = useFeatureAccess(RUN_RECORDS_TOGGLE).enabled;
  const [syncs, setSyncs] = useState<DestinationSync[] | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback(() => {
    setReadError(null);
    listDestinationSyncs()
      .then((rows) => { setSyncs(rows); })
      // A failed read is NOT an empty list: keep `syncs` null so no empty state renders.
      .catch((e: unknown) => { setSyncs(null); setReadError(loadErrorMessage(t, e)); });
  }, [t]);

  useEffect(() => { load(); }, [load]);

  const selected = useMemo(() => syncs?.find((s) => s.syncId === selectedId) ?? null, [syncs, selectedId]);

  const replace = useCallback((next: DestinationSync) => {
    setSyncs((cur) => (cur ? cur.map((s) => (s.syncId === next.syncId ? next : s)) : cur));
  }, []);
  const remove = useCallback((syncId: string) => {
    setSyncs((cur) => (cur ? cur.filter((s) => s.syncId !== syncId) : cur));
    setSelectedId(null);
  }, []);

  return (
    <div className="u-grid u-gap-4" data-walkthrough="destination-sync.page">
      <KindsCard syncs={syncs} />

      <section className="surface-card" aria-labelledby="dsync-list-title">
        <h2 id="dsync-list-title" className="u-fs-16 u-m-0">{t('syncsTitle')}</h2>
        {readError ? (
          <StateCard
            icon={<SendIcon />}
            title={t('syncsFailedTitle')}
            body={readError}
            announce
            action={<Button variant="secondary" onClick={load}>{t('common:retry')}</Button>}
          />
        ) : syncs === null ? (
          <SkeletonRows rows={3} columns={[180, 110, 90, 70, 160]} />
        ) : syncs.length === 0 ? (
          <StateCard icon={<SendIcon />} title={t('syncsEmptyTitle')} body={t('syncsEmptyBody')} />
        ) : (
          <SyncTable syncs={syncs} selectedId={selectedId} onSelect={setSelectedId} runRecordsOn={runRecordsOn} />
        )}
      </section>

      {selected ? (
        <SyncDetail key={selected.syncId} sync={selected} canWrite={canWrite} runRecordsOn={runRecordsOn} onSaved={replace} onDeleted={remove} onClose={() => setSelectedId(null)} />
      ) : null}
    </div>
  );
}

/** The fixed list of kinds, labelled as fixed, with a count per kind once the syncs load. */
function KindsCard({ syncs }: { syncs: DestinationSync[] | null }): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of syncs ?? []) m.set(s.destinationKind, (m.get(s.destinationKind) ?? 0) + 1);
    return m;
  }, [syncs]);
  const unlisted = useMemo(() => [...counts.keys()].filter((k) => !isKnownDestinationKind(k)).sort(), [counts]);
  return (
    <section className="surface-card" aria-labelledby="dsync-kinds-title">
      <h2 id="dsync-kinds-title" className="u-fs-16 u-m-0">{t('kindsTitle')}</h2>
      <p className="muted u-fs-13 u-m-0">{t('kindsFixedNote')}</p>
      <ul className="u-grid u-grid-2 u-gap-2 u-m-0 u-p-0 u-list-none">
        {KNOWN_DESTINATION_KINDS.map((k) => (
          <li key={k} className="surface-inset u-p-2 u-grid u-gap-1">
            <span className="u-flex u-gap-2 u-items-center u-justify-between">
              <span className="u-fw-600 u-fs-13">{t(`kind_${k}`)}</span>
              {syncs ? <span className="chip chip--muted">{t('kindCount', { count: counts.get(k) ?? 0 })}</span> : null}
            </span>
            <span className="muted u-fs-12">{t(`kindHint_${k}`)}</span>
          </li>
        ))}
      </ul>
      {unlisted.length > 0 ? (
        <Notice variant="info">
          {t('kindsUnlistedNote')}{' '}
          {unlisted.map((k) => <code key={k} className="u-fs-12 u-mono">{k} </code>)}
        </Notice>
      ) : null}
    </section>
  );
}

function KindChip({ kind }: { kind: string }): JSX.Element {
  const { t } = useTranslation('destination-sync');
  if (isKnownDestinationKind(kind)) return <span className="chip chip--accent">{t(`kind_${kind}`)}</span>;
  // An unlisted kind still displays, raw, and says it is off the fixed list.
  return (
    <span className="u-flex u-gap-1 u-items-center u-flex-wrap">
      <code className="u-fs-12 u-mono u-break-anywhere">{kind}</code>
      <span className="chip chip--muted">{t('kindUnlisted')}</span>
    </span>
  );
}

function WatermarkValue({ sync }: { sync: DestinationSync }): JSX.Element {
  const { t } = useTranslation('destination-sync');
  if (sync.cursor === undefined || sync.cursor === '') return <span className="muted">{t('watermarkNone')}</span>;
  return <code className="u-fs-12 u-mono u-break-anywhere">{sync.cursor}</code>;
}

/** ADR 1268 — a sync is shown paused only while the sub-toggle that honours the flag is on. */
const isPaused = (s: DestinationSync, runRecordsOn: boolean): boolean => runRecordsOn && s.enabled === false;

function SyncTable({ syncs, selectedId, onSelect, runRecordsOn }: { syncs: DestinationSync[]; selectedId: string | null; onSelect: (id: string) => void; runRecordsOn: boolean }): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const columns: DataColumn<DestinationSync>[] = [
    {
      key: 'name', header: t('colName'), rowHeader: true, sortValue: (s) => s.name,
      render: (s) => (
        <span className="u-flex u-gap-2 u-items-center u-flex-wrap">
          <Button variant="link" aria-pressed={s.syncId === selectedId} onClick={() => onSelect(s.syncId)}>{s.name}</Button>
          {isPaused(s, runRecordsOn) ? <span className="chip chip--warning">{t('pausedChip')}</span> : null}
        </span>
      ),
    },
    { key: 'kind', header: t('colKind'), sortValue: (s) => s.destinationKind, render: (s) => <KindChip kind={s.destinationKind} /> },
    { key: 'source', header: t('colSource'), sortValue: (s) => s.sourceObject, render: (s) => <code className="u-fs-12 u-mono">{s.sourceObject}</code> },
    { key: 'mode', header: t('colMode'), sortValue: (s) => s.syncMode, render: (s) => t(`mode_${s.syncMode}`, { defaultValue: s.syncMode }) },
    { key: 'fields', header: t('colFields'), align: 'right', sortValue: (s) => s.fieldMap.length, render: (s) => s.fieldMap.length },
    { key: 'watermark', header: t('colWatermark'), render: (s) => <WatermarkValue sync={s} /> },
    { key: 'updated', header: t('colUpdated'), sortValue: (s) => s.updatedAt, render: (s) => formatDateTime(s.updatedAt) },
  ];
  return <DataTable columns={columns} rows={syncs} rowKey={(s) => s.syncId} caption={t('syncsCaption')} density="compact" />;
}

interface Draft { name: string; syncMode: SyncMode; cursorField: string; fieldMap: FieldMapping[] }
const draftOf = (s: DestinationSync): Draft => ({ name: s.name, syncMode: s.syncMode, cursorField: s.cursorField, fieldMap: s.fieldMap.map((m) => ({ ...m })) });

/** The same rules `validateFieldMap` applies on the server, checked before the round trip. */
function fieldMapProblem(map: readonly FieldMapping[]): 'incomplete' | 'duplicate' | null {
  const seen = new Set<string>();
  for (const m of map) {
    if (!m.from.trim() || !m.to.trim()) return 'incomplete';
    if (seen.has(m.to.trim())) return 'duplicate';
    seen.add(m.to.trim());
  }
  return null;
}

function SyncDetail({ sync, canWrite, runRecordsOn, onSaved, onDeleted, onClose }: {
  sync: DestinationSync;
  canWrite: boolean;
  runRecordsOn: boolean;
  onSaved: (s: DestinationSync) => void;
  onDeleted: (syncId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const titleId = useId();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<'save' | 'delete' | 'pause' | null>(null);
  const paused = isPaused(sync, runRecordsOn);
  const [saveError, setSaveError] = useState<string | null>(null);

  const problem = draft ? fieldMapProblem(draft.fieldMap) : null;
  const nameMissing = draft ? draft.name.trim() === '' : false;
  const cursorFieldMissing = draft ? draft.cursorField.trim() === '' : false;
  const cursorFieldChanged = draft !== null && draft.cursorField.trim() !== sync.cursorField && sync.cursor !== undefined;

  const save = useCallback(async () => {
    if (!draft || problem || nameMissing || cursorFieldMissing) return;
    setBusy('save');
    setSaveError(null);
    try {
      const updated = await updateDestinationSync(sync.syncId, {
        name: draft.name.trim(),
        syncMode: draft.syncMode,
        cursorField: draft.cursorField.trim(),
        fieldMap: draft.fieldMap.map((m) => ({ from: m.from.trim(), to: m.to.trim() })),
      });
      onSaved(updated);
      setDraft(null);
      toast.success(t('saved', { name: updated.name }));
    } catch (e) {
      setSaveError(writeErrorMessage(t, e));
    } finally {
      setBusy(null);
    }
  }, [draft, problem, nameMissing, cursorFieldMissing, sync.syncId, onSaved, t]);

  const doDelete = useCallback(async () => {
    const ok = await confirm({
      title: t('deleteConfirmTitle', { name: sync.name }),
      body: t('deleteConfirmBody'),
      confirmLabel: t('common:delete'),
      danger: true,
      confirmIcon: <TrashIcon size={14} />,
    });
    if (!ok) return;
    setBusy('delete');
    try {
      await deleteDestinationSync(sync.syncId);
      toast.success(t('deleted', { name: sync.name }));
      onDeleted(sync.syncId);
    } catch (e) {
      toast.error(writeErrorMessage(t, e));
    } finally {
      setBusy(null);
    }
  }, [sync.syncId, sync.name, onDeleted, t]);

  // ADR 1268 — pause asks first (a paused sync refuses every run until resumed); resume does not.
  const togglePaused = useCallback(async () => {
    if (!paused) {
      const ok = await confirm({
        title: t('pauseConfirmTitle', { name: sync.name }),
        body: t('pauseConfirmBody'),
        confirmLabel: t('pauseAction'),
        confirmIcon: <PauseIcon size={14} />,
      });
      if (!ok) return;
    }
    setBusy('pause');
    try {
      const updated = await updateDestinationSync(sync.syncId, { enabled: paused });
      onSaved(updated);
      toast.success(t(paused ? 'resumed' : 'paused', { name: updated.name }));
    } catch (e) {
      toast.error(writeErrorMessage(t, e));
    } finally {
      setBusy(null);
    }
  }, [paused, sync.syncId, sync.name, onSaved, t]);

  const setMapping = (i: number, patch: Partial<FieldMapping>): void => {
    setDraft((d) => (d ? { ...d, fieldMap: d.fieldMap.map((m, j) => (j === i ? { ...m, ...patch } : m)) } : d));
  };

  return (
    <section className="surface-card" aria-labelledby={titleId}>
      <div className="u-flex u-gap-2 u-items-center u-justify-between u-flex-wrap">
        <h2 id={titleId} className="u-fs-16 u-m-0 u-break-anywhere">{sync.name}</h2>
        <div className="u-flex u-gap-2 u-flex-wrap">
          {canWrite && draft === null ? (
            <>
              {runRecordsOn ? (
                <Button variant="secondary" size="sm" onClick={() => { void togglePaused(); }} disabled={busy !== null}>
                  {paused ? <><PlayIcon size={13} /> {t('resumeAction')}</> : <><PauseIcon size={13} /> {t('pauseAction')}</>}
                </Button>
              ) : null}
              <Button variant="secondary" size="sm" onClick={() => { setSaveError(null); setDraft(draftOf(sync)); }}>
                <PencilIcon size={13} /> {t('common:edit')}
              </Button>
              <Button variant="danger" size="sm" onClick={() => { void doDelete(); }} disabled={busy !== null}>
                <TrashIcon size={13} /> {t('common:delete')}
              </Button>
            </>
          ) : null}
          <Button variant="quiet" size="sm" onClick={onClose} aria-label={t('closeDetail')}>
            <XIcon size={13} />
          </Button>
        </div>
      </div>
      {!canWrite ? <Notice variant="info">{t('readOnlyNote')}</Notice> : null}
      {paused ? <Notice variant="warning">{t('pausedNote')}</Notice> : null}

      <dl className="u-grid u-grid-2 u-gap-2 u-m-0">
        <DetailRow label={t('colKind')}><KindChip kind={sync.destinationKind} /></DetailRow>
        <DetailRow label={t('colSource')}><code className="u-fs-12 u-mono">{sync.sourceObject}</code></DetailRow>
        {draft === null ? <DetailRow label={t('colMode')}>{t(`mode_${sync.syncMode}`, { defaultValue: sync.syncMode })}</DetailRow> : null}
        <DetailRow label={t('syncIdLabel')}><code className="u-fs-12 u-mono u-break-anywhere">{sync.syncId}</code></DetailRow>
        {sync.peerIngestUrl ? <DetailRow label={t('peerIngestUrlLabel')}><code className="u-fs-12 u-mono u-break-anywhere">{sync.peerIngestUrl}</code></DetailRow> : null}
        {sync.project || sync.dataset || sync.table ? (
          <DetailRow label={t('warehouseTargetLabel')}>
            <code className="u-fs-12 u-mono u-break-anywhere">{[sync.project, sync.dataset, sync.table].filter(Boolean).join('.')}</code>
          </DetailRow>
        ) : null}
        {sync.connectionId ? <DetailRow label={t('connectionLabel')}><code className="u-fs-12 u-mono u-break-anywhere">{sync.connectionId}</code></DetailRow> : null}
        <DetailRow label={t('createdLabel')}>{formatDateTime(sync.createdAt)}</DetailRow>
      </dl>

      {draft !== null ? (
        <div className="u-grid u-gap-3">
          <div className="u-grid u-grid-2 u-gap-2">
            <TextField
              label={t('nameLabel')} value={draft.name} required maxLength={160}
              error={nameMissing ? t('nameRequired') : undefined}
              onChange={(e) => { const v = e.target.value; setDraft((d) => (d ? { ...d, name: v } : d)); }}
            />
            <SelectField
              label={t('colMode')} value={draft.syncMode}
              onChange={(e) => { const v = e.target.value as SyncMode; setDraft((d) => (d ? { ...d, syncMode: v } : d)); }}
            >
              {SYNC_MODES.map((m) => <option key={m} value={m}>{t(`mode_${m}`)}</option>)}
            </SelectField>
          </div>
        </div>
      ) : null}

      <WatermarkSection sync={sync} draft={draft} setDraft={setDraft} cursorFieldMissing={cursorFieldMissing} cursorFieldChanged={cursorFieldChanged} />

      <section className="u-grid u-gap-2" aria-labelledby={`${titleId}-map`}>
        <h3 id={`${titleId}-map`} className="u-fs-14 u-m-0">{t('fieldMapTitle')}</h3>
        {draft === null ? (
          sync.fieldMap.length === 0 ? (
            <p className="muted u-fs-13 u-m-0">{t('fieldMapEmpty')}</p>
          ) : (
            <DataTable
              columns={[
                { key: 'from', header: t('fieldFrom'), rowHeader: true, render: (m: FieldMapping) => <code className="u-fs-12 u-mono">{m.from}</code> },
                { key: 'to', header: t('fieldTo'), render: (m: FieldMapping) => <code className="u-fs-12 u-mono">{m.to}</code> },
              ]}
              rows={sync.fieldMap}
              rowKey={(m) => `${m.from}->${m.to}`}
              caption={t('fieldMapCaption', { name: sync.name })}
              density="compact"
            />
          )
        ) : (
          <div className="u-grid u-gap-2">
            {draft.fieldMap.length === 0 ? <p className="muted u-fs-13 u-m-0">{t('fieldMapEmpty')}</p> : null}
            {draft.fieldMap.map((m, i) => (
              <div key={i} className="u-flex u-gap-2 u-items-center u-flex-wrap">
                <TextField
                  label={t('fieldFromRow', { n: i + 1 })} value={m.from} className="u-flex-1"
                  onChange={(e) => setMapping(i, { from: e.target.value })}
                />
                <TextField
                  label={t('fieldToRow', { n: i + 1 })} value={m.to} className="u-flex-1"
                  onChange={(e) => setMapping(i, { to: e.target.value })}
                />
                <Button
                  variant="quiet" size="sm" aria-label={t('removeMapping', { n: i + 1 })}
                  onClick={() => setDraft((d) => (d ? { ...d, fieldMap: d.fieldMap.filter((_, j) => j !== i) } : d))}
                >
                  <TrashIcon size={13} />
                </Button>
              </div>
            ))}
            <div>
              <Button
                variant="secondary" size="sm" disabled={draft.fieldMap.length >= 200}
                onClick={() => setDraft((d) => (d ? { ...d, fieldMap: [...d.fieldMap, { from: '', to: '' }] } : d))}
              >
                <PlusIcon size={13} /> {t('addMapping')}
              </Button>
            </div>
            {problem ? <Notice variant="warning">{t(problem === 'duplicate' ? 'fieldMapDuplicate' : 'fieldMapIncomplete')}</Notice> : null}
            {sync.destinationKind === 'warehouse' ? <Notice variant="info">{t('warehouseApprovalNote')}</Notice> : null}
          </div>
        )}
      </section>

      {draft !== null ? (
        <div className="u-grid u-gap-2">
          {saveError ? <Notice variant="error" announce={saveError}>{saveError}</Notice> : null}
          <div className="u-flex u-gap-2 u-flex-wrap">
            <Button onClick={() => { void save(); }} disabled={busy !== null || problem !== null || nameMissing || cursorFieldMissing}>
              <SaveIcon size={13} /> {busy === 'save' ? t('saving') : t('common:save')}
            </Button>
            <Button variant="secondary" onClick={() => { setDraft(null); setSaveError(null); }} disabled={busy !== null}>
              {t('common:cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <DryRunSection sync={sync} />
      )}

      <section className="u-grid u-gap-2" aria-labelledby={`${titleId}-runs`}>
        <h3 id={`${titleId}-runs`} className="u-fs-14 u-m-0">{t('runsTitle')}</h3>
        {/* ADR 1268 — with the run-records sub-toggle off nothing is recorded: a designed
            "not recorded" state, never an empty table that reads as "no runs". */}
        {runRecordsOn
          ? <RunHistory sync={sync} />
          : <StateCard icon={<HistoryIcon />} title={t('runsNotRecordedTitle')} body={t('runsNotRecordedBody')} />}
      </section>
    </section>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="u-grid u-gap-1 u-min-w-0">
      <dt className="u-label-sm">{label}</dt>
      <dd className="u-m-0 u-fs-13">{children}</dd>
    </div>
  );
}

function WatermarkSection({ sync, draft, setDraft, cursorFieldMissing, cursorFieldChanged }: {
  sync: DestinationSync;
  draft: Draft | null;
  setDraft: React.Dispatch<React.SetStateAction<Draft | null>>;
  cursorFieldMissing: boolean;
  cursorFieldChanged: boolean;
}): JSX.Element {
  const { t } = useTranslation('destination-sync');
  return (
    <section className="surface-inset u-p-3 u-grid u-gap-2" aria-label={t('watermarkTitle')}>
      <h3 className="u-fs-14 u-m-0 u-flex u-gap-1 u-items-center"><ClockIcon size={14} /> {t('watermarkTitle')}</h3>
      <dl className="u-grid u-grid-2 u-gap-2 u-m-0">
        {draft === null ? <DetailRow label={t('cursorFieldLabel')}><code className="u-fs-12 u-mono">{sync.cursorField}</code></DetailRow> : null}
        <DetailRow label={t('watermarkLabel')}><WatermarkValue sync={sync} /></DetailRow>
        <DetailRow label={t('lastChangedLabel')}>{formatDateTime(sync.updatedAt)}</DetailRow>
      </dl>
      {draft !== null ? (
        <TextField
          label={t('cursorFieldLabel')} value={draft.cursorField} required
          help={t('cursorFieldHelp')}
          error={cursorFieldMissing ? t('cursorFieldRequired') : undefined}
          onChange={(e) => { const v = e.target.value; setDraft((d) => (d ? { ...d, cursorField: v } : d)); }}
        />
      ) : null}
      {cursorFieldChanged ? <Notice variant="warning">{t('cursorFieldChangedWarning', { cursor: sync.cursor })}</Notice> : null}
      <p className="muted u-fs-12 u-m-0">{t('watermarkExplainer')}</p>
    </section>
  );
}

/** Preview the SAVED mapping against a sample record (POST …/dry-run). Sends nothing. */
function DryRunSection({ sync }: { sync: DestinationSync }): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const headingId = useId();
  const [sample, setSample] = useState(() => JSON.stringify(Object.fromEntries(sync.fieldMap.map((m) => [m.from, ''])), null, 2));
  const [parseError, setParseError] = useState<string | null>(null);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async () => {
    let parsed: unknown;
    try { parsed = JSON.parse(sample); } catch { setParseError(t('dryRunInvalidJson')); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { setParseError(t('dryRunNotObject')); return; }
    setParseError(null);
    setError(null);
    setBusy(true);
    try {
      setResult(await dryRunDestinationSync(sync.syncId, parsed as Record<string, unknown>));
    } catch (e) {
      setResult(null);
      setError(writeErrorMessage(t, e));
    } finally {
      setBusy(false);
    }
  }, [sample, sync.syncId, t]);

  return (
    <section className="u-grid u-gap-2" aria-labelledby={headingId}>
      <h3 id={headingId} className="u-fs-14 u-m-0">{t('dryRunTitle')}</h3>
      <p className="muted u-fs-12 u-m-0">{t('dryRunHelp')}</p>
      <TextareaField
        label={t('dryRunSampleLabel')} value={sample} rows={6} className="u-mono"
        error={parseError ?? undefined}
        onChange={(e) => setSample(e.target.value)}
      />
      <div>
        <Button variant="secondary" size="sm" onClick={() => { void run(); }} disabled={busy}>
          <EyeIcon size={13} /> {busy ? t('dryRunRunning') : t('dryRunAction')}
        </Button>
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {result ? (
        <div className="u-grid u-gap-1">
          <span className="u-label-sm">{t('dryRunResultLabel')}</span>
          {Object.keys(result).length === 0
            ? <p className="muted u-fs-13 u-m-0">{t('dryRunResultEmpty')}</p>
            : <pre className="surface-inset u-p-2 u-m-0 u-fs-12 u-mono u-break-anywhere">{JSON.stringify(result, null, 2)}</pre>}
        </div>
      ) : null}
    </section>
  );
}

const RUN_STATUS_CHIP: Record<string, string> = {
  completed: 'chip--success', loaded: 'chip--success', advanced: 'chip--success',
  failed: 'chip--danger', refused: 'chip--danger', no_connection: 'chip--danger', not_configured: 'chip--danger',
  requires_approval: 'chip--warning', cancelled: 'chip--muted', dry_run: 'chip--muted',
  started: 'chip--accent', prepared: 'chip--accent',
};

/** ADR 1268 — a sync's recorded runs (GET …/runs). A failed read is never the empty state. */
function RunHistory({ sync }: { sync: DestinationSync }): JSX.Element {
  const { t } = useTranslation('destination-sync');
  const canOpenRun = useCanOpenRunDetail();
  const [runs, setRuns] = useState<SyncRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    listSyncRuns(sync.syncId)
      .then((rows) => { setRuns(rows); })
      .catch((e: unknown) => { setRuns(null); setError(loadErrorMessage(t, e)); });
  }, [sync.syncId, t]);
  useEffect(() => { load(); }, [load]);

  if (error) {
    return (
      <StateCard
        icon={<HistoryIcon />} title={t('runsFailedTitle')} body={error} announce
        action={<Button variant="secondary" onClick={load}>{t('common:retry')}</Button>}
      />
    );
  }
  if (runs === null) return <SkeletonRows rows={3} columns={[140, 100, 90, 120, 120]} />;
  if (runs.length === 0) return <StateCard icon={<HistoryIcon />} title={t('runsEmptyTitle')} body={t('runsEmptyBody')} />;

  const counts = (r: SyncRun): string => {
    const c = r.counts ?? {};
    const parts: string[] = [];
    if (c.prepared !== undefined) parts.push(t('runCountPrepared', { count: c.prepared }));
    if (c.loaded !== undefined) parts.push(t('runCountLoaded', { count: c.loaded }));
    if (c.failed !== undefined) parts.push(t('runCountFailed', { count: c.failed }));
    return parts.join(' · ');
  };
  const columns: DataColumn<SyncRun>[] = [
    { key: 'started', header: t('runColStarted'), rowHeader: true, render: (r) => formatDateTime(r.startedAt) },
    { key: 'source', header: t('runColSource'), render: (r) => t(`runSource_${r.source}`, { defaultValue: r.source }) },
    {
      key: 'status', header: t('runColStatus'),
      render: (r) => <span className={`chip ${RUN_STATUS_CHIP[r.status] ?? 'chip--muted'}`}>{t(`runStatus_${r.status}`, { defaultValue: r.status })}</span>,
    },
    { key: 'counts', header: t('runColCounts'), render: (r) => counts(r) || <span className="muted">{t('runNone')}</span> },
    {
      key: 'detail', header: t('runColDetail'),
      render: (r) => (
        <span className="u-grid u-gap-1">
          {r.workflowRunId ? (
            canOpenRun
              ? <Link to={runDetailPath(r.workflowRunId)} className="u-fs-12">{t('runOpenWorkflowRun')}</Link>
              : <code className="u-fs-12 u-mono u-break-anywhere">{r.workflowRunId}</code>
          ) : null}
          {r.approvalId ? <Link to="/inbox" className="u-fs-12">{t('runOpenApprovals')}</Link> : null}
          {r.cursor !== undefined ? <span className="u-fs-12">{t('runCursor')} <code className="u-mono u-break-anywhere">{r.cursor}</code></span> : null}
          {r.errorCode ? <span className="u-fs-12">{t('runError')} <code className="u-mono">{r.errorCode}</code></span> : null}
        </span>
      ),
    },
  ];
  return (
    <div className="u-grid u-gap-2">
      <DataTable columns={columns} rows={runs} rowKey={(r) => r.runRecordId} caption={t('runsCaption', { name: sync.name })} density="compact" />
      <p className="muted u-fs-12 u-m-0">{t('runsRetentionNote')}</p>
    </div>
  );
}

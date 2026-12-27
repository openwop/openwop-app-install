/**
 * Design-system gallery (ADR 0510 Phase 2, DSA-031) — the in-repo visual
 * contract surface. Renders every shared `ui/` primitive and the composed
 * patterns in their meaningful states, from DETERMINISTIC fixture data (no
 * backend fetch, no clock, no randomness), so Playwright can snapshot each
 * section as a blocking baseline across the theme/preference matrix
 * (`e2e/design-system.spec.ts`).
 *
 * An engineering surface, not a product feature: admin-tier route behind the
 * existing `developer-tools` toggle (the manual-tests ADR 0183/0196 Gate-B
 * precedent). ADR 0510 §1 forbids a dedicated design-system toggle — the
 * design system itself is not disableable; only this INSPECTION page is gated.
 *
 * State labels render as literal mono identifiers on purpose (they name code
 * states, like `chip--danger`); page chrome is localized via the feature ns.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { RefusalNotice } from '../../ui/Refusal.js';
import { StateCard } from '../../ui/StateCard.js';
import { Skeleton, SkeletonRows } from '../../ui/Skeleton.js';
import { Field, TextField } from '../../ui/Field.js';
import { Combobox, type ComboboxOption } from '../../ui/Combobox.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { StatusBadge } from '../../ui/StatusBadge.js';
import { KeyFigureBand } from '../../ui/KeyFigure.js';
import { Sparkline } from '../../ui/Sparkline.js';
import { Avatar } from '../../ui/Avatar.js';
import { Tabs } from '../../ui/Tabs.js';
import { ViewToggle, type CollectionView } from '../../ui/ViewToggle.js';
import { IconButton } from '../../ui/IconButton.js';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { InfoTip } from '../../ui/InfoTip.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { ToastCard } from '../../ui/ToasterView.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { StepRail, type StepRailState } from '../../ui/StepRail.js';
import { AlertIcon, CheckIcon, ChevronDownIcon, SearchIcon, SettingsIcon, ShieldIcon, UserIcon, WorkflowIcon, XIcon } from '../../ui/icons/index.js';
import { NavRailItemContent, NavRailSection } from '../../chrome/NavRailPrimitives.js';
import { EnvelopeEventsTimeline } from '../../chat/EnvelopeEventsTimeline.js';
import { RunStepBar } from '../../chat/WorkflowRunBubble.js';
import type { ChatMessage } from '../../chat/types.js';

/** Deterministic fixture rows for the table specimen. */
interface FixtureRow { id: string; name: string; status: string; count: number }
const TABLE_ROWS: FixtureRow[] = [
  { id: 'r1', name: 'Lead enrichment', status: 'succeeded', count: 24 },
  { id: 'r2', name: 'Invoice sync', status: 'running', count: 3 },
  { id: 'r3', name: 'Weekly digest', status: 'failed', count: 0 },
];
const TABLE_COLS: DataColumn<FixtureRow>[] = [
  { key: 'name', header: 'Name', render: (r) => r.name, sortValue: (r) => r.name },
  { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  { key: 'count', header: 'Runs', align: 'right', render: (r) => r.count, sortValue: (r) => r.count },
];

const SPARK_POINTS = [2, 5, 3, 8, 6, 9, 4, 7, 10, 8];

/* ADR 0768 follow-up C3/C4 — chat rows that only appear when a real model call
 * goes wrong (a retry, a cut-off, a refusal, a model swap) or while a run is
 * mid-flight. Nobody could look at them without a misbehaving provider, so they
 * shipped unseen. Rendered here from fixtures so the a11y and contrast lanes
 * that already walk this page cover them in light and dark. */
const AT = '2026-10-01T00:00:00.000Z';
const RECOVERY_EVENTS: NonNullable<ChatMessage['envelopeEvents']> = {
  retries: [{ nodeId: 'draft', attempt: 2, reason: 'schema-violation', previousError: 'steps[1].name: expected string, received number', at: AT }],
  retriesExhausted: [{ nodeId: 'draft', totalAttempts: 3, finalReason: 'schema-violation', finalError: 'steps: required', at: AT }],
  refusals: [{ nodeId: 'draft', provider: 'anthropic', model: 'claude-opus-5-5', refusalText: 'I can’t help with that request.', safetyCategory: 'policy', at: AT }],
  truncations: [{ nodeId: 'draft', provider: 'anthropic', model: 'claude-opus-5-5', stopReason: 'max_tokens', partialPayloadAvailable: true, outputTokenCount: 4096, at: AT }],
  nlCoercions: [{ nodeId: 'draft', originalEnvelopeType: 'plan.propose', at: AT }],
  recoveries: [{ nodeId: 'draft', path: 'steps[3]', byteOffset: 1820, at: AT }],
  capabilitySubstitutions: [{ nodeId: 'review', originalProvider: 'anthropic', originalModel: 'claude-opus-5-5', fallbackProvider: 'anthropic', fallbackModel: 'claude-sonnet-5-5', missingCapabilities: ['vision'], at: AT }],
  capabilitiesInsufficient: [{ nodeId: 'review', provider: 'minimax', model: 'MiniMax-M3', missingCapabilities: ['vision'], at: AT }],
};
type RunState = NonNullable<ChatMessage['workflowRun']>;
function runFixture(over: Partial<RunState>): RunState {
  return {
    slug: 'launch-plan', workflowName: 'Launch plan', workflowId: '', runId: null, status: 'running',
    totalNodes: 5, completedNodeIds: [], failedNodeIds: [], nodeOutputs: {}, startedAt: AT, ...over,
  } as RunState;
}
const RUN_FIXTURES: { id: string; run: RunState; waiting: boolean }[] = [
  { id: 'active', run: runFixture({ completedNodeIds: ['a', 'b'] }), waiting: false },
  { id: 'waiting', run: runFixture({ completedNodeIds: ['a', 'b', 'c', 'd'] }), waiting: true },
  { id: 'failed', run: runFixture({ status: 'failed', completedNodeIds: ['a'], failedNodeIds: ['b'] }), waiting: false },
  { id: 'done', run: runFixture({ status: 'completed', completedNodeIds: ['a', 'b', 'c', 'd', 'e'] }), waiting: false },
];

/** The film colour tokens, by suffix (`--video-<k>`), and the rule blocks the
 *  Video section renders (`video<K>` + `video<K>Body` catalog keys). */
const VIDEO_SWATCHES = ['stage', 'stage-text', 'stage-muted', 'stage-rule', 'card', 'card-text', 'card-muted', 'card-faint', 'accent', 'accent-on-stage', 'accent-on-card'] as const;
const VIDEO_RULES = ['Audience', 'Story', 'Voice', 'Type', 'Motion', 'Sound', 'Honesty', 'Access'] as const;

/** One step per state, so the rail specimen shows every chip tone and glyph. */
const STEP_RAIL_STEPS: ReadonlyArray<{ id: string; state: StepRailState; stateKey: string }> = [
  { id: 'brief', state: 'done', stateKey: 'stepRailDone' },
  { id: 'plan', state: 'needs-you', stateKey: 'stepRailNeedsYou' },
  { id: 'create', state: 'in-progress', stateKey: 'stepRailInProgress' },
  { id: 'review', state: 'not-started', stateKey: 'stepRailNotStarted' },
  { id: 'measure', state: 'unknown', stateKey: 'stepRailUnknown' },
];

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }): JSX.Element {
  return (
    <section data-gallery={id} className="surface-card u-p-4 u-grid u-gap-3">
      <h2 className="u-fs-16 u-m-0">{title}</h2>
      {children}
    </section>
  );
}

/** A labelled specimen row: the literal state identifier + the rendering. */
/** A Combobox over a fixed list: the specimen searches locally, so the gallery needs no backend. */
const COMBO_OPTIONS: ComboboxOption[] = [
  { id: 'oak', label: 'Oak flooring', hint: 'SKU 1042' },
  { id: 'tile', label: 'Porcelain tile', hint: 'SKU 2210' },
  { id: 'brass', label: 'Brass tap', hint: 'SKU 3318' },
];
function ComboboxSpecimen({ label, help }: { label: string; help: string }): JSX.Element {
  const [value, setValue] = useState<ComboboxOption | null>(COMBO_OPTIONS[0] ?? null);
  return (
    <Combobox
      label={label}
      help={help}
      value={value}
      onChange={setValue}
      load={(q) => Promise.resolve(COMBO_OPTIONS.filter((o) => o.label.toLowerCase().includes(q.trim().toLowerCase())))}
    />
  );
}

/** The create dialog a list page opens from its header button. Closed on load, so
 *  the page snapshots stay deterministic and no focus trap fires; opening it shows
 *  the real dialog. Its submit fails on purpose, so the error state is visible too. */
function CreateDialogSpecimen(): JSX.Element {
  const { t } = useTranslation('design-system-gallery');
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  return (
    <>
      <Button variant="primary" size="sm" onClick={() => setOpen(true)}>{t('dialogOpen')}</Button>
      {open ? (
        <CreateDialog
          title={t('dialogTitle')}
          submitLabel={t('dialogSubmit')}
          canSubmit={name.trim().length > 0}
          onSubmit={async () => { throw new Error(t('dialogError')); }}
          onClose={() => setOpen(false)}
          errorFallback={t('dialogError')}
        >
          <TextField label={t('dialogField')} value={name} onChange={(e) => setName(e.target.value)} />
        </CreateDialog>
      ) : null}
    </>
  );
}

function Specimen({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="u-grid u-gap-1">
      <code className="u-fs-11 muted">{label}</code>
      <div className="u-flex u-gap-2 u-items-center u-wrap">{children}</div>
    </div>
  );
}

interface AdminRailSpecimenProps {
  mode: 'expanded' | 'collapsed' | 'mobile';
  label: string;
  title: string;
  group: string;
  overview: string;
  capabilities: string;
  users: string;
  locked: string;
  beta: string;
  pageContent: string;
}

function AdminRailSpecimen({ mode, label, title, group, overview, capabilities, users, locked, beta, pageContent }: AdminRailSpecimenProps): JSX.Element {
  const compact = mode === 'collapsed';
  return (
    <article className={`dsg-admin-fixture dsg-admin-fixture--${mode}`} aria-label={label}>
      {mode === 'mobile' ? <Button variant="secondary" className="admin-rail-mobile-toggle" aria-expanded aria-controls="dsg-admin-mobile-nav"><span className="admin-rail-mobile-current">{title} · {overview}</span><span className="admin-nav-group-chevron" aria-hidden><ChevronDownIcon size={14} /></span></Button> : null}
      <div className="dsg-admin-fixture__body">
        <nav id={mode === 'mobile' ? 'dsg-admin-mobile-nav' : undefined} className="dsg-admin-fixture__rail" aria-label={label}>
          {!compact ? <strong className="admin-rail-title">{title}</strong> : null}
          {/* The collapsed rail hides every label, so each link needs its name
              another way — exactly what the real rail does (`AdminLayout.tsx`:
              `aria-label={collapsed ? label : undefined}`). This specimen copied
              the markup and not that line, so the gallery shipped three
              icon-only links with no accessible name (axe `link-name`, serious). */}
          <NavRailSection classPrefix="admin-nav" title={group} showHeader={!compact} collapsed={false} onToggle={() => undefined}>
            <li><a href="#admin-specimen" className="admin-nav-link is-active" aria-current="page" {...(compact ? { 'aria-label': overview } : {})}><NavRailItemContent classPrefix="admin-nav" icon={<SettingsIcon size={16} />} label={overview} locked={false} lockedLabel={locked} compact={compact} /></a></li>
            <li><a href="#admin-specimen" className="admin-nav-link" {...(compact ? { 'aria-label': capabilities } : {})}><NavRailItemContent classPrefix="admin-nav" icon={<ShieldIcon size={16} />} label={capabilities} locked={false} lockedLabel={locked} badge={beta} compact={compact} /></a></li>
            <li><a href="#admin-specimen" className="admin-nav-link" {...(compact ? { 'aria-label': `${users} · ${locked}` } : {})}><NavRailItemContent classPrefix="admin-nav" icon={<UserIcon size={16} />} label={users} locked lockedLabel={locked} compact={compact} /></a></li>
          </NavRailSection>
        </nav>
        <div className="dsg-admin-fixture__content"><strong>{label}</strong><span className="muted">{pageContent}</span></div>
      </div>
    </article>
  );
}

export function GalleryPage(): JSX.Element {
  const { t } = useTranslation('design-system-gallery');
  const [tab, setTab] = useState<'first' | 'second' | 'third'>('first');
  const [chipOn, setChipOn] = useState(true);
  const [view, setView] = useState<CollectionView>('grid');
  /* Fixed, not interactive-by-accident: the gallery is a determinism contract,
     so the active figure tile is seeded and stays put across renders. */
  const [figureKey, setFigureKey] = useState<string | null>('total');

  return (
    <div className="u-grid u-gap-4" data-walkthrough="design-system.page">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />

      <Section id="typography" title={t('typography')}>
        <Specimen label="display / sans body / mono meta">
          <div className="u-grid u-gap-1">
            <span className="dsg-type-display">Editorial voice</span>
            <span className="dsg-type-body">{t('typographyBody')}</span>
            <span className="dsg-type-meta">MONO · METADATA · 2026-08-01</span>
          </div>
        </Specimen>
      </Section>

      <Section id="buttons" title={t('buttons')}>
        <Specimen label="Button: primary / secondary / quiet / danger / link">
          <Button variant="primary">Primary</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="quiet">Quiet</Button>
          <Button variant="danger">Delete</Button>
          <Button variant="link">Link action</Button>
        </Specimen>
        <Specimen label="size=sm / disabled / loading / fullWidth">
          <Button variant="secondary" size="sm">Small</Button>
          <Button variant="primary" disabled>Disabled</Button>
          <Button variant="primary" loading>Saving…</Button>
        </Specimen>
        <Specimen label="icon-button / with-glyph">
          <Tooltip text={t('searchLabel')}><IconButton label={t('searchLabel')} icon={<SearchIcon size={15} />} onClick={() => undefined} /></Tooltip>
          <Button variant="secondary"><CheckIcon size={14} /> With glyph</Button>
        </Specimen>
        <Specimen label="IconButton variant: standard / filled / tonal / outlined / quiet (btn-ghost)">
          <IconButton label={t('searchLabel')} icon={<SearchIcon size={18} />} onClick={() => undefined} />
          <IconButton variant="filled" label={t('searchLabel')} icon={<SearchIcon size={18} />} onClick={() => undefined} />
          <IconButton variant="tonal" label={t('searchLabel')} icon={<SettingsIcon size={18} />} onClick={() => undefined} />
          <IconButton variant="outlined" label={t('searchLabel')} icon={<UserIcon size={18} />} onClick={() => undefined} />
          <IconButton className="btn-ghost" label={t('searchLabel')} icon={<ShieldIcon size={18} />} onClick={() => undefined} />
        </Specimen>
        <Specimen label="Button quiet (text button): md / sm / disabled">
          <Button variant="quiet">Text button</Button>
          <Button variant="quiet" size="sm">Small text</Button>
          <Button variant="quiet" disabled>Disabled</Button>
        </Specimen>
      </Section>

      <Section id="inline-states" title={t('inlineStates')}>
        <Specimen label="loading / empty / failed (compact embedded regions)">
          <div className="u-grid u-gap-1 u-w-full">
            <InlineState kind="loading" />
            <InlineState kind="empty" message={t('inlineEmptySample')} action={<Button variant="quiet" size="sm">{t('stateEmptyCta')}</Button>} />
            <InlineState kind="failed" message={t('inlineFailedSample')} action={<Button variant="quiet" size="sm">{t('stateRetry')}</Button>} />
          </div>
        </Specimen>
      </Section>

      <Section id="chips" title={t('chips')}>
        <Specimen label="chip / chip--muted / chip--accent / chip--success / chip--warning / chip--danger / chip--ai">
          <span className="chip">Default</span>
          <span className="chip chip--muted">Muted</span>
          <span className="chip chip--accent">Accent</span>
          <span className="chip chip--success">Succeeded</span>
          <span className="chip chip--warning">Degraded</span>
          <span className="chip chip--danger">Failed</span>
          <span className="chip chip--ai">AI</span>
        </Specimen>
        <Specimen label="button.chip: assist / filter (aria-pressed) / selected with icon / tone / input chip (chip-remove)">
          <Button variant="primary" className="chip"><WorkflowIcon size={16} aria-hidden /> Assist</Button>
          <Button variant="primary" className="chip" aria-pressed={chipOn} onClick={() => setChipOn((v) => !v)}>Filter</Button>
          <Button variant="primary" className="chip" aria-pressed="false">Unselected</Button>
          <Button variant="primary" className="chip chip--accent">Accent</Button>
          <span className="chip">Input<Button variant="primary" className="chip-remove" aria-label={t('chipRemove')}><XIcon size={14} aria-hidden /></Button></span>
        </Specimen>
      </Section>

      <Section id="notices" title={t('notices')}>
        {/* Notice renders its own variant glyph — children carry text only. */}
        <Notice variant="info">{t('noticeInfo')}</Notice>
        <Notice variant="success">{t('noticeSuccess')}</Notice>
        <Notice variant="warning">{t('noticeWarning')}</Notice>
        <Notice variant="error">{t('noticeError')}</Notice>
        {/* A plan limit (ADR-1346), worded in the reader's language with the plan link. */}
        <RefusalNotice refusal={{ limitKey: 'clients', limit: 3, count: 3 }} />
      </Section>

      <Section id="states" title={t('states')}>
        <div className="u-grid-3 u-gap-3">
          <StateCard loading title={t('stateLoading')} body={<Skeleton width="80%" />} />
          <StateCard icon={<WorkflowIcon size={26} />} title={t('stateEmpty')} body={t('stateEmptyBody')} action={<Button variant="secondary">{t('stateEmptyCta')}</Button>} />
          {/* Deliberately SILENT: this is a static specimen — announcing it
              would post a phantom failure to the global live region on every
              gallery visit (allowlisted in check-failure-card-announce). */}
          <StateCard icon={<AlertIcon size={26} />} title={t('stateFailed')} body={t('stateFailedBody')} action={<Button variant="secondary">{t('stateRetry')}</Button>} />
        </div>
        <Specimen label="skeleton-rows">
          <div className="u-grid u-gap-1 u-w-full"><SkeletonRows rows={3} columns={['2fr', '1fr', '1fr']} /></div>
        </Specimen>
      </Section>

      <Section id="admin-shell" title={t('adminShell')}>
        <div id="admin-specimen" className="dsg-admin-matrix">
          {(['expanded', 'collapsed', 'mobile'] as const).map((mode) => (
            <AdminRailSpecimen
              key={mode}
              mode={mode}
              label={t(mode === 'expanded' ? 'adminExpanded' : mode === 'collapsed' ? 'adminCollapsed' : 'adminMobile')}
              title={t('adminTitle')}
              group={t('adminGroup')}
              overview={t('adminOverview')}
              capabilities={t('adminCapabilities')}
              users={t('adminUsers')}
              locked={t('adminLocked')}
              beta={t('adminBeta')}
              pageContent={t('adminPageContent')}
            />
          ))}
          <div className="dsg-admin-state"><code>{t('adminLoading')}</code><StateCard loading title={t('stateLoading')} /></div>
          <div className="dsg-admin-state"><code>{t('adminForbidden')}</code><StateCard icon={<ShieldIcon size={20} />} title={t('adminForbiddenTitle')} body={t('adminForbiddenBody')} /></div>
          <div className="dsg-admin-state"><code>{t('adminEmpty')}</code><StateCard icon={<SettingsIcon size={20} />} title={t('adminEmptyTitle')} body={t('adminEmptyBody')} /></div>
        </div>
      </Section>

      <Section id="fields" title={t('fields')}>
        <div className="u-grid-3 u-gap-3">
          <Field label={t('fieldText')} help={t('fieldHelp')}>{(p) => <input {...p} defaultValue="A value" />}</Field>
          <Field label={t('fieldInvalid')} error={t('fieldError')}>{(p) => <input {...p} defaultValue="not-an-email" />}</Field>
          <Field label={t('fieldSelect')}>
            {(p) => (
              <select {...p} defaultValue="b">
                <option value="a">Option A</option>
                <option value="b">Option B</option>
              </select>
            )}
          </Field>
        </div>
        <Field label={t('fieldTextarea')}>{(p) => <textarea {...p} rows={2} defaultValue="Multiline content" />}</Field>
        <ComboboxSpecimen label={t('fieldCombobox')} help={t('fieldComboboxHelp')} />
        {/* ADR 1267 D5 reversal — the notched label's edge cases: a label longer
            than a narrow field (ellipsis + title), disabled, required, a
            placeholder under an always-floated label, a hand-built wrapping
            <label>, and the label-above opt-out. */}
        <div className="surface-form">
          <TextField label={t('fieldLong')} defaultValue="Mar 3" className="is-narrow" />
          <TextField label={t('fieldLong')} defaultValue="Mar 3" />
        </div>
        <div className="u-grid-3 u-gap-3">
          <TextField label={t('fieldDisabled')} defaultValue="Read only here" disabled />
          <TextField label={t('fieldRequired')} required defaultValue="" />
          <TextField label={t('fieldPlaceholder')} placeholder={t('fieldPlaceholderHint')} />
          <label className="u-grid u-gap-1">
            <span>{t('fieldRaw')}</span>
            <input defaultValue="Raw markup" />
          </label>
          <TextField label={t('fieldAbove')} labelPlacement="above" defaultValue="Stacked" />
        </div>
      </Section>

      <Section id="table" title={t('table')}>
        <DataTable columns={TABLE_COLS} rows={TABLE_ROWS} rowKey={(r) => r.id} caption={t('tableCaption')} />
        <DataTable columns={TABLE_COLS} rows={[]} rowKey={(r) => r.id} caption={t('tableEmptyCaption')} empty={<span className="muted">{t('tableEmpty')}</span>} />
      </Section>

      <Section id="figures" title={t('figures')}>
        {/* INTERACTIVE with one tile active. A static band never renders
            `.figure-tile--active`, so its selected state had NO snapshot coverage
            — which is how a 14px corner radius on a 3px-wide bar shipped
            unnoticed (fixed 2026-08-08; the bar itself was retired for an ink
            ring on 2026-10-08). `activeKey` + `onToggle` put the selected
            state in the visual contract. */}
        <KeyFigureBand
          ariaLabel={t('figuresLabel')}
          activeKey={figureKey}
          onToggle={setFigureKey}
          figures={[
            { key: 'total', label: t('figTotal'), value: 128 },
            { key: 'risk', label: t('figAttention'), value: 4, tone: 'attention' },
            { key: 'trend', label: t('figTrend'), value: '92%', sub: '+12%', subTone: 'up' },
          ]}
        />
        <Specimen label="sparkline">
          <Sparkline points={SPARK_POINTS} label={t('sparkLabel')} />
        </Specimen>
      </Section>

      <Section id="identity" title={t('identity')}>
        <Specimen label="avatar / status-badge / info-tip">
          <Avatar name="Ada Lovelace" hueKey="ada" size={28} />
          <Avatar name="Grace Hopper" hueKey="grace" size={28} />
          <StatusBadge status="succeeded" />
          <StatusBadge status="running" />
          <StatusBadge status="failed" />
          <InfoTip label={t('tipLabel')} text={t('tipText')} />
        </Specimen>
      </Section>

      <Section id="tabs" title={t('tabs')}>
        <Tabs
          label={t('tabsLabel')}
          idBase="gallery-tabs"
          items={[
            { id: 'first', label: 'First' },
            { id: 'second', label: 'Second' },
            { id: 'third', label: 'Third' },
          ]}
          value={tab}
          onChange={setTab}
        />
        <div id="gallery-tabs-panel" role="tabpanel" className="u-fs-13 muted">{t('tabsPanel', { tab })}</div>
        <Specimen label="segmented (aria-pressed) / ViewToggle">
          <div className="segmented" role="group" aria-label={t('tabsLabel')}>
            <Button variant="primary" aria-pressed={tab === 'first'} onClick={() => setTab('first')}>First</Button>
            <Button variant="primary" aria-pressed={tab === 'second'} onClick={() => setTab('second')}>Second</Button>
            <Button variant="primary" aria-pressed={tab === 'third'} onClick={() => setTab('third')}>Third</Button>
          </div>
          <ViewToggle value={view} onChange={setView} />
        </Specimen>
      </Section>

      <Section id="chat-recovery" title={t('chatRecovery')}>
        <EnvelopeEventsTimeline envelopeEvents={RECOVERY_EVENTS} onReconfigure={() => undefined} />
      </Section>

      <Section id="chat-run-steps" title={t('chatRunSteps')}>
        {RUN_FIXTURES.map((f) => <RunStepBar key={f.id} run={f.run} waiting={f.waiting} />)}
      </Section>

      {/* The film identity (DESIGN.md §6.1). Documentation only — static frames,
          no player: the films are rendered in openwop-site from the tokens
          published at /design-tokens.json. */}
      <Section id="video" title={t('video')}>
        <p className="u-m-0">{t('videoPromise')}</p>
        <div className="dsg-video-frames">
          <figure className="u-m-0 u-grid u-gap-1">
            <div className="dsg-video-frame"><div className="dsg-video-frame__in">
              <p className="dsg-video-open">{t('videoOpenLine1')}<br /><em>{t('videoOpenLine2')}</em></p>
            </div></div>
            <figcaption className="u-fs-12 muted">{t('videoOpenCaption')}</figcaption>
          </figure>
          <figure className="u-m-0 u-grid u-gap-1">
            <div className="dsg-video-frame"><div className="dsg-video-frame__in">
              <p className="dsg-video-label">{t('videoSceneLabel')}</p>
              <p className="dsg-video-title">{t('videoSceneTitle')}</p>
              <p className="dsg-video-body">{t('videoSceneBody')}</p>
            </div></div>
            <figcaption className="u-fs-12 muted">{t('videoSceneCaption')}</figcaption>
          </figure>
          <figure className="u-m-0 u-grid u-gap-1">
            <div className="dsg-video-frame dsg-video-frame--card"><div className="dsg-video-frame__in">
              <p className="dsg-video-end">{t('videoEndLine1')} <em>{t('videoEndLine2')}</em></p>
              <p className="dsg-video-end-sub">{t('videoEndSub')}</p>
              <p className="dsg-video-end-url">openwop.dev</p>
            </div></div>
            <figcaption className="u-fs-12 muted">{t('videoEndCaption')}</figcaption>
          </figure>
        </div>
        <ul className="dsg-video-swatches" aria-label={t('videoColours')}>
          {VIDEO_SWATCHES.map((k) => (
            <li key={k}><span className={`dsg-video-swatch dsg-video-swatch--${k}`} aria-hidden /><code className="u-fs-11">--video-{k}</code></li>
          ))}
        </ul>
        <dl className="dsg-video-rules">
          {VIDEO_RULES.map((k) => (
            <div key={k}><dt>{t(`video${k}`)}</dt><dd>{t(`video${k}Body`)}</dd></div>
          ))}
        </dl>
        <p className="u-m-0 u-fs-12 muted">{t('videoTokens')} <a href="/design-tokens.json"><code>/design-tokens.json</code></a> · <a href="/design-tokens.css"><code>/design-tokens.css</code></a></p>
      </Section>

      <Section id="toasts" title={t('toasts')}>
        {/* The live stack is fixed bottom-right; the specimen renders the same
            cards in flow. An error persists until dismissed (WCAG 2.2.1). */}
        <div className="toast-specimen">
          <ToastCard item={{ id: 1, variant: 'success', message: t('toastSuccess') }} onDismiss={() => undefined} />
          <ToastCard item={{ id: 2, variant: 'info', message: t('toastInfo') }} onDismiss={() => undefined} />
          <ToastCard item={{ id: 3, variant: 'warning', message: t('toastWarning') }} onDismiss={() => undefined} />
          <ToastCard item={{ id: 4, variant: 'error', message: t('toastError') }} onDismiss={() => undefined} />
        </div>
      </Section>

      <Section id="dialogs" title={t('dialogs')}>
        <Specimen label="CreateDialog: closed / open from its button (submit fails, to show the error)">
          <CreateDialogSpecimen />
        </Specimen>
      </Section>

      <Section id="step-rail" title={t('stepRail')}>
        <Specimen label='StepRail: one step per state; the second is aria-current="step"'>
          <StepRail
            label={t('stepRailLabel')}
            currentId="plan"
            items={STEP_RAIL_STEPS.map((s) => ({ id: s.id, label: t(`stepRailStep_${s.id}`), to: `?step=${s.id}`, state: s.state, stateLabel: t(s.stateKey) }))}
          />
        </Specimen>
      </Section>
    </div>
  );
}

/**
 * ADR 1365 P2, P3 — the organisation's own page components: the list, and the editor that
 * arranges one, publishes versions of it and shows where it is used.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { formatNumber } from '../../i18n/format.js';
import { announce } from '../../ui/announce.js';
import { Button } from '../../ui/Button.js';
import { confirm } from '../../ui/confirm.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { CheckboxField, SelectField, TextareaField, TextField } from '../../ui/Field.js';
import { IconButton } from '../../ui/IconButton.js';
import { ArrowDownIcon, ArrowLeftIcon, ArrowUpIcon, LayoutGridIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import { Notice } from '../../ui/Notice.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Skeleton, SkeletonRows } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { toast } from '../../ui/toast.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { useUnsavedRouteGuard } from '../../ui/useUnsavedChangesWarning.js';
import { cmsErrorInfo, listOrgs, type Org, type Section } from './cmsClient.js';
import {
  componentsPath, createComponent, deleteComponent, getComponent, publishComponent, saveComponent, updateComponentPages, useComponentsOf,
  type ComponentUse, type PageComponent, type PageComponentDetail, type UpdateOutcome,
} from './componentClient.js';
import { cleanDesign, HOLDS_PARTS, PART_KINDS, PART_LOOKS, PREVIEW_PICTURE, sampleItem, type ComponentDesign, type ComponentNode, type PartKind } from './componentDesign.js';
import { addPart, addVariant, canAdd, findNode, lookOf, movePart, nodesOf, removePart, setField, setLook, starterDesign, STARTERS, type Starter } from './componentEdit.js';
import { useDesignPolicy } from './designPolicy.js';
import { PublicPreviewFrame } from './PublicPreviewFrame.js';
import { RenderSections } from './SectionRenderer.js';
import { SYSTEM_SITE_ORG } from './siteOrg.js';
import { isNotTheirs, SiteNoAccess } from '../../orgs/SiteNoAccess.js';
import { useCmsOrgAccess, useHereByRight } from './useCmsOrgAccess.js';
import './componentsPage.css';

function useErrorText(): (e: unknown) => string {
  const { t } = useTranslation('cms');
  return useCallback((e: unknown) => {
    const known = cmsErrorInfo(e);
    return known ? t(known.key, known.options ?? {}) : t('componentActionFailed');
  }, [t]);
}

export function ComponentsPage(): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const { routeOrgId, componentId } = useParams();
  const access = useFeatureAccess('cms-components');
  const { orgs, orgId: chosen, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs, access.enabled);
  const orgId = routeOrgId ?? chosen;
  const notTheirs = routeOrgId !== SYSTEM_SITE_ORG && isNotTheirs(routeOrgId, orgs);
  const byRight = useHereByRight();
  return (
    <section className="u-grid u-gap-4">
      <PageHeader eyebrow={t(byRight ? 'nav:websiteLabel' : 'headerEyebrow')} title={t('componentsTitle')} lede={t('componentsLede')} actions={
        !componentId && orgs && orgs.length > 1 ? (
          <select value={orgId} className="u-w-auto" aria-label={t('ui:orgPickerLabel')} onChange={(e) => { setOrgId(e.target.value); void navigate(componentsPath(e.target.value)); }}>
            {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
          </select>
        ) : undefined} />
      {!access.enabled ? <StateCard icon={<LayoutGridIcon />} title={t('componentsOffTitle')} body={t('componentsOffBody')} /> : (
        <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')} icon={<LayoutGridIcon />}>
          {notTheirs ? <SiteNoAccess others /> : !orgId || !orgs ? <Skeleton /> : componentId ? <ComponentDetail key={componentId} orgId={orgId} componentId={componentId} /> : <ComponentList key={orgId} orgId={orgId} />}
        </OrgSelectionState>
      )}
    </section>
  );
}

function StateChip({ c }: { c: PageComponent }): JSX.Element {
  const { t } = useTranslation('cms');
  if (c.retired) return <span className="chip chip--muted">{t('componentStateRetired')}</span>;
  return c.version > 0 ? <span className="chip chip--success">{t('componentStateVersion', { version: formatNumber(c.version) })}</span> : <span className="chip chip--muted">{t('componentStateDraft')}</span>;
}

// ── The list ────────────────────────────────────────────────────────────────

function ComponentList({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const errorText = useErrorText();
  const all = useComponentsOf(orgId, true);
  const { mayDesign, mayWrite, translator } = useMayDesign(orgId);
  const [name, setName] = useState('');
  const [from, setFrom] = useState<Starter>('card');
  const [creating, setCreating] = useState(false);
  const create = async (): Promise<void> => {
    try { void navigate(componentsPath(orgId, (await createComponent(orgId, name.trim(), starterDesign(from, (k) => t(k)))).componentId)); } catch (e) { throw new Error(errorText(e)); }
  };
  const columns: DataColumn<PageComponent>[] = [
    { key: 'name', header: t('componentName'), rowHeader: true, sortValue: (c) => c.name, render: (c) => <Link to={componentsPath(orgId, c.componentId)}>{c.name}</Link> },
    { key: 'state', header: t('componentStateHeader'), sortValue: (c) => c.version, render: (c) => <StateChip c={c} /> },
    { key: 'fields', header: t('componentFieldsHeader'), render: (c) => c.design.fields.map((f) => f.label).join(', ') },
  ];
  return (
    <>
      {mayDesign ? (
        <div className="action-bar"><Button variant="primary" onClick={() => setCreating(true)}><PlusIcon size={14} /> {t('componentNew')}</Button></div>
      ) : <Notice variant="info">{t(mayWrite ? 'componentDesignersOnly' : translator ? 'lookOnlyTranslator' : 'lookOnly')}</Notice>}
      {creating ? (
        <CreateDialog title={t('componentNew')} submitLabel={t('componentCreate')} canSubmit={name.trim() !== ''} onSubmit={create} onClose={() => setCreating(false)} errorFallback={t('componentActionFailed')}>
          <TextField label={t('componentName')} required maxLength={120} placeholder={t('componentNamePlaceholder')} value={name} onChange={(e) => setName(e.target.value)} />
          <SelectField label={t('componentStartFrom')} value={from} onChange={(e) => setFrom(e.target.value as Starter)}>
            {STARTERS.map((s) => <option key={s} value={s}>{t(`componentStarter_${s}`)}</option>)}
          </SelectField>
        </CreateDialog>
      ) : null}
      {all.state === 'failed' ? <StateCard announce title={t('componentsLoadFailed')} body={t('releasesLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={all.retry}>{t('releaseRetry')}</Button>} />
        : all.state === 'loading' ? <SkeletonRows rows={3} columns={['40%', '20%', '40%']} />
          : all.components.length === 0 ? <StateCard icon={<LayoutGridIcon />} title={t('componentsEmptyTitle')} body={mayDesign ? t('componentsEmptyBody') : undefined} />
            : <DataTable caption={t('componentsTitle')} columns={columns} rows={all.components} rowKey={(c) => c.componentId} />}
    </>
  );
}

// ── One component ───────────────────────────────────────────────────────────

type Draft = { name: string; design: ComponentDesign };
const isEdited = (d: Draft, c: PageComponent): boolean => d.name !== c.name || JSON.stringify(d.design) !== JSON.stringify(c.design);
/** The most pages the server brings up to date in one call. */
const PAGES_AT_ONCE = 100;

/** Components are changed by whoever may write, or by designers where design is locked. */
function useMayDesign(orgId: string): { mayDesign: boolean; mayWrite: boolean; translator: boolean } {
  const { canWrite, translator } = useCmsOrgAccess(orgId, null);
  const mayWrite = canWrite !== false;
  return { translator, mayDesign: useDesignPolicy(orgId).policy?.mayDesign !== false && mayWrite, mayWrite };
}

export function ComponentDetail({ orgId, componentId }: { orgId: string; componentId: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const errorText = useErrorText();
  const { mayDesign, mayWrite, translator } = useMayDesign(orgId);
  const [c, setC] = useState<PageComponentDetail | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<UpdateOutcome | null>(null);
  const onScreen = useRef({ c, draft });
  onScreen.current = { c, draft };
  useEffect(() => {
    let live = true;
    setFailed(false);
    getComponent(orgId, componentId).then((next) => {
      if (!live) return;
      const { c: was, draft: mine } = onScreen.current;
      // Asked for before a save that has since answered: what is on screen is newer.
      if (was && next.revision < was.revision) return;
      // Edits made against the older copy keep its revision, so saving them is refused when
      // somebody else has saved since. With no edits, theirs is what to show.
      if (was && mine && isEdited(mine, was)) { setC({ ...next, name: was.name, design: was.design, revision: was.revision }); return; }
      setC(next); setDraft({ name: next.name, design: next.design });
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId, componentId, tries]);
  const dirty = c !== null && draft !== null && isEdited(draft, c);
  const confirmLeave = useUnsavedRouteGuard(dirty);

  if (failed && !c) return <StateCard announce title={t('componentsLoadFailed')} body={t('releasesLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={() => setTries((n) => n + 1)}>{t('releaseRetry')}</Button>} />;
  if (!c || !draft) return <Skeleton />;
  const checked = cleanDesign(draft.design);
  const problem = 'problem' in checked ? checked : null;

  const run = async (work: () => Promise<void>, done: string): Promise<void> => {
    setBusy(true); setError(null);
    try { await work(); toast.success(done); } catch (e) { setError(errorText(e)); } finally {
      // Also after a failure: a publish can fail once its save is stored.
      setBusy(false); setTries((n) => n + 1);
    }
  };
  const store = async (): Promise<PageComponent> => {
    if (!dirty) return c;
    const saved = await saveComponent(orgId, c, { name: draft.name.trim(), design: draft.design });
    setC({ ...c, ...saved });
    setDraft({ name: saved.name, design: saved.design });
    return saved;
  };
  const stale = c.uses.filter((u) => u.kind === 'page' && u.version < c.version && !c.uses.some((d) => d.pageId === u.id && d.version === c.version));
  const bringUp = async (): Promise<void> => {
    setBusy(true); setError(null); setOutcome(null);
    const sum: UpdateOutcome = { updated: [], skipped: [] };
    try {
      for (let i = 0; i < stale.length; i += PAGES_AT_ONCE) {
        const part = await updateComponentPages(orgId, componentId, stale.slice(i, i + PAGES_AT_ONCE).map((u) => u.id));
        sum.updated.push(...part.updated); sum.skipped.push(...part.skipped);
      }
      if (sum.updated.length > 0) toast.success(t('componentPagesUpdated'));
    } catch (e) { setError(errorText(e)); } finally {
      // Also after a failure: some pages may have moved already.
      setOutcome(sum); setBusy(false); setTries((n) => n + 1);
    }
  };
  const remove = async (): Promise<void> => {
    if (!(await confirm({ title: t('componentDeleteTitle', { name: c.name }), body: t('componentDeleteBody'), danger: true, confirmLabel: t('componentDelete') }))) return;
    setBusy(true); setError(null);
    try { await deleteComponent(orgId, componentId); void navigate(componentsPath(orgId)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const canPublish = c.changedSincePublish || dirty || c.version === 0;
  return (
    <div className="u-grid u-gap-4">
      <div className="action-bar">
        <Button variant="quiet" onClick={() => void confirmLeave().then((ok) => { if (ok) void navigate(componentsPath(orgId)); })}><ArrowLeftIcon size={14} /> {t('componentsTitle')}</Button>
        <StateChip c={c} />
        {dirty ? <span className="chip chip--warning">{t('componentUnsaved')}</span> : null}
        {mayDesign ? (
          <>
            <Button variant="secondary" disabled={busy || !dirty || problem !== null || !draft.name.trim()} onClick={() => void run(async () => { await store(); }, t('componentSaved'))}>{t('componentSave')}</Button>
            <Button variant="primary" disabled={busy || !canPublish || problem !== null || !draft.name.trim()} aria-busy={busy} onClick={() => void run(async () => { const out = await publishComponent(orgId, await store()); setC((cur) => cur && { ...cur, ...out }); }, t('componentPublished'))}>{t('componentPublish')}</Button>
          </>
        ) : null}
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {mayDesign ? null : <Notice variant="info">{t(mayWrite ? 'componentDesignersOnly' : translator ? 'lookOnlyTranslator' : 'lookOnly')}</Notice>}
      {problem ? <Notice variant="warning">{t(problem.at === 'fields' ? 'componentNeedsWords' : 'componentNotReady')}</Notice> : null}
      <fieldset className="cmp-fieldset" disabled={!mayDesign || busy}>
        <TextField label={t('componentName')} required maxLength={120} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <DesignEditor design={draft.design} onChange={(design) => setDraft({ ...draft, design })} />
      </fieldset>

      <section className="u-grid u-gap-3" aria-labelledby="component-uses">
        <h2 id="component-uses" className="u-fs-16 u-m-0">{t('componentUses')}</h2>
        <p className="u-label-sm u-m-0">{t('componentUsesLede')}</p>
        {c.uses.length === 0 ? <p className="u-m-0">{t('componentUsesNone')}</p> : <Uses orgId={orgId} uses={c.uses} latest={c.version} />}
        {mayWrite && stale.length > 0 ? <Button variant="secondary" className="u-w-auto" disabled={busy || dirty} onClick={() => void bringUp()}>{t('componentUpdatePages', { count: stale.length })}</Button> : null}
        {outcome && outcome.skipped.length > 0 ? (
          <Notice variant="warning" announce={t('componentSkipped')}>
            {t('componentSkipped')}
            <ul className="u-m-0">{outcome.skipped.map((s) => <li key={s.pageId}>{s.reason === 'words_lost' ? t('componentSkipWords', { page: s.title, fields: s.message ?? '' }) : t(s.reason === 'in_review' ? 'componentSkipReview' : 'componentSkipFailed', { page: s.title })}</li>)}</ul>
          </Notice>
        ) : null}
      </section>
      {mayDesign ? (
        <div className="action-bar">
          <Button variant="secondary" disabled={busy || dirty} onClick={() => void run(async () => { const out = await saveComponent(orgId, c, { retired: !c.retired }); setC((cur) => cur && { ...cur, ...out }); }, t(c.retired ? 'componentBroughtBack' : 'componentWasRetired'))}>{t(c.retired ? 'componentBringBack' : 'componentRetire')}</Button>
          {c.uses.length === 0 ? <Button variant="danger" disabled={busy} onClick={() => void remove()}>{t('componentDelete')}</Button> : null}
        </div>
      ) : null}
    </div>
  );
}

function Uses({ orgId, uses, latest }: { orgId: string; uses: ComponentUse[]; latest: number }): JSX.Element {
  const { t } = useTranslation('cms');
  const columns: DataColumn<ComponentUse>[] = [
    { key: 'where', header: t('componentUseWhere'), rowHeader: true, sortValue: (u) => u.title, render: (u) => (u.kind === 'shared' ? u.title : <Link to={`/cms/p/${encodeURIComponent(orgId)}/${encodeURIComponent(u.id)}`}>{u.title}</Link>) },
    { key: 'kind', header: t('componentUseKind'), render: (u) => t(u.live ? 'componentUse_live' : `componentUse_${u.kind}`) },
    { key: 'version', header: t('componentUseVersion'), align: 'right', sortValue: (u) => u.version, render: (u) => (u.version < latest ? t('componentUseOlder', { version: formatNumber(u.version) }) : formatNumber(u.version)) },
  ];
  return <DataTable caption={t('componentUses')} columns={columns} rows={uses} rowKey={(u) => `${u.kind}:${u.id}`} />;
}

// ── Arranging it ────────────────────────────────────────────────────────────

/** The parts on the left, what the chosen one looks like and holds on the right, and the
 *  component as a visitor sees it. Every control is a plain button or field, so all of it
 *  works from the keyboard. */
export function DesignEditor({ design, onChange }: { design: ComponentDesign; onChange: (d: ComponentDesign) => void }): JSX.Element {
  const { t } = useTranslation('cms');
  const [at, setAt] = useState(design.tree.id);
  const [variant, setVariant] = useState('');
  const [adding, setAdding] = useState<PartKind>('text');
  const node = findNode(design, at) ?? design.tree;
  const look = design.variants.some((v) => v.id === variant) ? variant : '';
  const fieldOf = (n: ComponentNode) => design.fields.find((f) => f.key === n.field);
  const nameOf = (n: ComponentNode): string => (n.field ? `${t(`componentPart_${n.part}`)}: ${fieldOf(n)?.label ?? ''}` : t(`componentPart_${n.part}`));
  const preview = useMemo((): Section[] => {
    const item = { ...sampleItem(design), images: design.fields.filter((f) => f.kind === 'image').map((f) => ({ key: f.key, imageToken: PREVIEW_PICTURE, alt: f.label })) };
    const section = (v: string): Section => ({ sectionId: `preview-${v || 'standard'}`, type: 'component', data: { ref: 'preview', version: 1, design, items: [{ ...item, ...(v ? { variant: v } : {}) }] } });
    return [section(look)];
  }, [design, look]);
  const add = (): void => {
    const made = addPart(design, node.id, adding, t(`componentPart_${adding}`));
    onChange(made.design); setAt(made.id); announce(t('componentPartAdded'));
  };
  const move = (by: -1 | 1): void => { const next = movePart(design, node.id, by); if (next) { onChange(next); announce(t('componentPartMoved')); } };
  const field = fieldOf(node);
  return (
    <div className="cmp-editor">
      <div className="surface-card u-grid u-gap-3 u-p-3">
        <h2 className="u-fs-16 u-m-0">{t('componentParts')}</h2>
        <ul role="list" className="cmp-tree">
          {nodesOf(design.tree).map(({ node: n, depth }) => (
            <li key={n.id} data-depth={depth}>
              <Button variant="quiet" size="sm" aria-pressed={n.id === node.id} onClick={() => setAt(n.id)}>{nameOf(n)}</Button>
            </li>
          ))}
        </ul>
        <div className="u-flex u-gap-2 u-items-center u-wrap">
          <select className="u-w-auto" value={adding} aria-label={t('componentPartToAdd')} onChange={(e) => setAdding(e.target.value as PartKind)}>
            {PART_KINDS.map((p) => <option key={p} value={p}>{t(`componentPart_${p}`)}</option>)}
          </select>
          <Button variant="secondary" size="sm" disabled={!canAdd(design, node.id, adding)} onClick={add}><PlusIcon size={14} /> {t(HOLDS_PARTS.has(node.part) ? 'componentAddInside' : 'componentAddAfter')}</Button>
        </div>
        {design.variants.length > 0 || node ? (
          <div className="u-grid u-gap-2">
            <h3 className="u-label-sm u-m-0">{t('componentLooks')}</h3>
            <div className="u-flex u-gap-1 u-wrap" role="group" aria-label={t('componentLooks')}>
              <Button size="sm" variant="quiet" aria-pressed={look === ''} onClick={() => setVariant('')}>{t('componentLookStandard')}</Button>
              {design.variants.map((v) => <Button key={v.id} size="sm" variant="quiet" aria-pressed={look === v.id} onClick={() => setVariant(v.id)}>{v.label}</Button>)}
              {design.variants.length < 8 ? <IconButton icon={<PlusIcon size={14} />} label={t('componentLookAdd')} onClick={() => { const made = addVariant(design, t('componentLookNew', { n: formatNumber(design.variants.length + 1) })); onChange(made.design); setVariant(made.id); }} /> : null}
            </div>
            {look ? (
              <div className="u-flex u-gap-2 u-items-end">
                <TextField label={t('componentLookName')} maxLength={80} value={design.variants.find((v) => v.id === look)?.label ?? ''} onChange={(e) => onChange({ ...design, variants: design.variants.map((v) => (v.id === look ? { ...v, label: e.target.value } : v)) })} />
                <IconButton icon={<TrashIcon size={14} />} label={t('componentLookRemove')} onClick={() => { onChange({ ...design, variants: design.variants.filter((v) => v.id !== look) }); setVariant(''); }} />
              </div>
            ) : <p className="u-label-sm u-m-0">{t('componentLooksHelp')}</p>}
          </div>
        ) : null}
      </div>

      <div className="cmp-preview"><PublicPreviewFrame title={t('componentPreview')}><RenderSections sections={preview} mode="public" /></PublicPreviewFrame></div>

      <div className="surface-card u-grid u-gap-3 u-p-3">
        <h2 className="u-fs-16 u-m-0">{nameOf(node)}</h2>
        {look ? <p className="u-label-sm u-m-0">{t('componentLookEditing', { look: design.variants.find((v) => v.id === look)?.label ?? '' })}</p> : null}
        {field && !look ? (
          <>
            <TextField label={t('componentFieldLabel')} help={t('componentFieldLabelHelp')} required maxLength={80} value={field.label} onChange={(e) => onChange(setField(design, field.key, { label: e.target.value }))} />
            {node.part === 'text' ? <CheckboxField label={t('componentFieldRich')} checked={field.kind === 'rich'} onChange={(e) => onChange(setField(design, field.key, { kind: e.target.checked ? 'rich' : 'text' }))} /> : null}
            {field.kind === 'image' ? null : field.kind === 'lines' || field.kind === 'rich'
              ? <TextareaField label={t('componentFieldSample')} rows={3} maxLength={280} value={field.sample ?? ''} onChange={(e) => onChange(setField(design, field.key, { sample: e.target.value }))} />
              : <TextField label={t('componentFieldSample')} maxLength={280} value={field.sample ?? ''} onChange={(e) => onChange(setField(design, field.key, { sample: e.target.value }))} />}
            <CheckboxField label={t('componentFieldNeeded')} checked={field.needed === true} onChange={(e) => onChange(setField(design, field.key, { needed: e.target.checked }))} />
          </>
        ) : null}
        {Object.entries(PART_LOOKS[node.part] as Record<string, readonly string[]>).map(([key, allowed]) => (
          <SelectField key={key} label={t(`componentLookKey_${key}`)} value={lookOf(design, look, node, key)} onChange={(e) => onChange(setLook(design, look, node.id, key, e.target.value))}>
            {allowed.map((v) => <option key={v} value={v}>{/^\d$/.test(v) ? formatNumber(Number(v)) : t(`componentLookValue_${v}`)}</option>)}
          </SelectField>
        ))}
        {node.id !== design.tree.id && !look ? (
          <div className="u-flex u-gap-1">
            <IconButton icon={<ArrowUpIcon />} label={t('componentPartUp')} disabled={!movePart(design, node.id, -1)} onClick={() => move(-1)} />
            <IconButton icon={<ArrowDownIcon />} label={t('componentPartDown')} disabled={!movePart(design, node.id, 1)} onClick={() => move(1)} />
            <IconButton icon={<TrashIcon />} label={t('componentPartRemove')} onClick={() => { onChange(removePart(design, node.id)); setAt(design.tree.id); announce(t('componentPartRemoved')); }} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Media Library (host-extension product feature — ADR 0007). Org-scoped asset
 * store: pick an org, browse/create collections, upload + search assets, delete.
 * ALWAYS-ON (ADR 0027 — the `media` toggle is retired; no useFeatureAccess gate:
 * an absent id resolves OFF and bricked fresh installs — /browser 2026-07-03); writes require workspace:write in the org
 * (the backend fail-closes — a viewer sees a 403 surfaced as a toast).
 */
import { Button } from '../../ui/Button.js';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { confirm } from '../../ui/confirm.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { StateCard } from '../../ui/StateCard.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { IconButton } from '../../ui/IconButton.js';
import { MediaFilterControls } from './MediaFilterControls.js';
import { isFiltering, mergeTagCounts, ofKind, tagChoices, type MediaKind } from './mediaFilters.js';
import { ViewToggle, useViewMode } from '../../ui/ViewToggle.js';
import { toast } from '../../ui/toast.js';
import { ImageIcon, PackageIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import { MediaAssetCard, MediaAssetRow } from './MediaViews.js';
import { AltTextDialog } from './AltTextDialog.js';
import { AssetDetailsDialog } from './AssetDetailsDialog.js';
import { MarkAiDialog } from './MarkAiDialog.js';
// ADR 0945 P5 — loaded on demand (most assets have no generation stamp).
const ProvenanceDialog = lazy(() => import('./ProvenanceDialog.js'));
import { Modal } from '../../ui/Modal.js';
import {
  createCollection,
  deleteAsset,
  deleteCollection,
  listAssets,
  listAssetUsage,
  listCollections,
  listOrgs,
  type MediaAsset,
  type MediaCollection,
  type MediaUsageRef,
  type Org,
} from './mediaClient.js';
import { MediaUploadQueue } from './MediaUploadQueue.js';
import { getSiteConfig } from '../site/siteConfigClient.js';
import { SYSTEM_SITE_ORG } from '../cms/siteOrg.js';

const ALL = '__all__';
const UNCATEGORIZED = 'none'; // matches the backend ?collectionId sentinel (server-side filter)

/** ADR 0818 §5 — how long a delete waits on the usage read before it asks anyway (and says it could not check). */
const USAGE_CHECK_TIMEOUT_MS = 8000;

/** Every usage kind the server records, labelled; an unknown future kind gets a neutral label, never a wrong one. */
const USAGE_KIND_KEYS: Record<MediaUsageRef['refKind'], string> = {
  'cms-page': 'usedByKindCmsPage',
  campaign: 'usedByKindCampaign',
  'creative-brief': 'usedByKindCreativeBrief',
  'creative-render': 'usedByKindCreativeRender',
  project: 'usedByKindProject',
};
const usageKindKey = (kind: string): string => USAGE_KIND_KEYS[kind as MediaUsageRef['refKind']] ?? 'usedByKindOther';

export function MediaLibraryPage(): JSX.Element {
  const { t } = useTranslation('media');
  const [searchParams, setSearchParams] = useSearchParams();
  const [orgs, setOrgs] = useState<Org[] | null>(null);
  const [orgsFailed, setOrgsFailed] = useState(false);
  // Deep-link spine (Phase 4): store rides ?org=; the collection filter rides
  // ?collection= (sentinels round-trip: absent → ALL, 'none' → uncategorized);
  // an open asset rides ?asset=. The URL owns all three.
  const [orgId, setOrgId] = useState<string>(() => searchParams.get('org') ?? '');
  const [collections, setCollections] = useState<MediaCollection[] | null>(null);
  const [collectionsFailed, setCollectionsFailed] = useState(false);
  const [assets, setAssets] = useState<MediaAsset[] | null>(null);
  // MED2-M4 (R3) — failure is its own state: the catch used to set `error` and
  // leave `assets` null, so the grid showed a PERMANENT skeleton under the
  // banner; and the banner itself outlived the failure (nothing cleared it on a
  // later successful search).
  const [assetsFailed, setAssetsFailed] = useState(false);
  const [q, setQ] = useState('');
  // MED-05 — by tag (the list read's own filter) and by kind of file (on the rows read).
  const [tag, setTag] = useState('');
  const [kind, setKind] = useState<MediaKind>('all');
  const [tagCounts, setTagCounts] = useState<{ orgId: string; counts: Map<string, number> }>({ orgId: '', counts: new Map() });
  const [newCollection, setNewCollection] = useState('');
  const [busy, setBusy] = useState(false);
  const [usageRefs, setUsageRefs] = useState<MediaUsageRef[] | null>(null);
  const [usageFailed, setUsageFailed] = useState(false);
  const [checkingUsageFor, setCheckingUsageFor] = useState<string | null>(null);
  const [altTextForId, setAltTextForId] = useState<string | null>(null); // ADR 0363 P1
  const altTextFor = useMemo(() => assets?.find((a) => a.assetId === altTextForId) ?? null, [assets, altTextForId]);
  const [markAiForId, setMarkAiForId] = useState<string | null>(null); // MED-07
  const markAiFor = useMemo(() => assets?.find((a) => a.assetId === markAiForId) ?? null, [assets, markAiForId]);
  const [provenanceForId, setProvenanceForId] = useState<string | null>(null); // ADR 0945 P5
  const [detailsForId, setDetailsForId] = useState<string | null>(null); // MED-01
  const detailsFor = useMemo(() => assets?.find((x) => x.assetId === detailsForId) ?? null, [assets, detailsForId]);
  const provenanceFor = useMemo(() => assets?.find((a) => a.assetId === provenanceForId) ?? null, [assets, provenanceForId]);

  const selectedParam = searchParams.get('collection');
  const selected = useMemo(() => {
    if (!selectedParam) return ALL;
    if (selectedParam === UNCATEGORIZED) return UNCATEGORIZED;
    if (collections === null) return selectedParam;
    return collections.some((c) => c.collectionId === selectedParam) ? selectedParam : ALL; // validity
  }, [selectedParam, collections]);
  /** The open REAL collection (ALL / UNCATEGORIZED are views, not entities), so
   *  its header can carry the name and the delete that used to sit on the rail. */
  const selectedCollection = useMemo(
    () => collections?.find((c) => c.collectionId === selected) ?? null,
    [collections, selected],
  );
  const assetParam = searchParams.get('asset');
  // The "used by" panel (ADR 0206 B4) is now URL-addressable — the open asset
  // derives from ?asset= (validity: a param naming no loaded asset reads closed).
  const usageFor = useMemo(() => assets?.find((a) => a.assetId === assetParam) ?? null, [assets, assetParam]);

  const selectOrg = useCallback((id: string) => {
    setOrgId(id);
    setSearchParams((p) => { const n = new URLSearchParams(p); n.set('org', id); n.delete('collection'); n.delete('asset'); return n; }, { replace: true });
  }, [setSearchParams]);
  const selectCollection = useCallback((sel: string) => {
    setSearchParams((p) => { const n = new URLSearchParams(p); if (sel && sel !== ALL) n.set('collection', sel); else n.delete('collection'); return n; }, { replace: true });
  }, [setSearchParams]);
  /** The rail cell's href — the SAME transition `selectCollection` performs, as
   *  a URL the browser can open in a new tab or copy (§4.5 rule 12). Derived
   *  from `searchParams` so the two can't drift apart. */
  const collectionHref = useCallback((sel: string): string => {
    const n = new URLSearchParams(searchParams);
    if (sel && sel !== ALL) n.set('collection', sel); else n.delete('collection');
    const q = n.toString();
    return q ? `?${q}` : '';
  }, [searchParams]);
  const showUsage = useCallback((id: string | null) => {
    setSearchParams((p) => { const n = new URLSearchParams(p); if (id) n.set('asset', id); else n.delete('asset'); return n; }, { replace: true });
  }, [setSearchParams]);
  const [viewMode, setViewMode] = useViewMode('media', 'grid');
  const assetResultsRef = useRef<HTMLDivElement | null>(null);

  // Load orgs once the feature is enabled; default to the first (validated).
  const loadOrgs = useCallback(() => {
    setOrgs(null);
    setOrgsFailed(false);
    void listOrgs()
      .then((o) => {
        setOrgs(o);
        setOrgsFailed(false);
        // A `?org=host-site` deep link is kept here; the site-admin probe below
        // drops it for a caller who cannot reach the public-site scope.
        setOrgId((cur) => (cur && (cur === SYSTEM_SITE_ORG || o.some((x) => x.orgId === cur))) ? cur : (o[0]?.orgId ?? ''));
      })
      .catch(() => setOrgsFailed(true));
  }, []);
  useEffect(() => { loadOrgs(); }, [loadOrgs]);
  // The public site's images live in the reserved system-site org, the same
  // scope the CMS edits as "Front page (public site)" (ADR 0027, ADR 0817).
  // The super-admin-gated site-config read succeeds only for a site admin, so
  // its result decides whether that scope is offered. null = still probing.
  const [isSiteAdmin, setIsSiteAdmin] = useState<boolean | null>(null);
  useEffect(() => {
    void getSiteConfig().then(() => setIsSiteAdmin(true)).catch(() => setIsSiteAdmin(false));
  }, []);
  const pickerOrgs = useMemo<Org[] | null>(() => {
    if (orgs === null) return null;
    return isSiteAdmin ? [{ orgId: SYSTEM_SITE_ORG, name: t('frontPageScope') }, ...orgs] : orgs;
  }, [orgs, isSiteAdmin, t]);
  useEffect(() => {
    if (isSiteAdmin === false && orgId === SYSTEM_SITE_ORG && orgs) selectOrg(orgs[0]?.orgId ?? '');
    // A site admin with no workspace of their own still has the public site.
    else if (isSiteAdmin && !orgId && orgs?.length === 0) selectOrg(SYSTEM_SITE_ORG);
  }, [isSiteAdmin, orgId, orgs, selectOrg]);
  // Fetch the "used by" refs whenever the open asset changes (incl. a ?asset= deep link).
  useEffect(() => {
    if (!usageFor) { setUsageRefs(null); return; }
    setUsageRefs(null);
    setUsageFailed(false);
    // "Not used anywhere" is what a person checks BEFORE deleting an asset. A
    // failed read may not say it. (Delete has its own confirm, so unlike the CMS
    // shared-section case no guardrail was removed — but the answer was still
    // fabricated at exactly the moment it is relied on.)
    listAssetUsage(orgId, usageFor.assetId)
      .then((u) => { setUsageRefs(u); setUsageFailed(false); })
      .catch(() => { setUsageRefs(null); setUsageFailed(true); });
  }, [usageFor, orgId]);

  const loadAssets = useCallback(
    (org: string, sel: string, query: string, withTag: string) => {
      const filter: { collectionId?: string; q?: string; tag?: string } = {};
      if (withTag) filter.tag = withTag;
      if (sel !== ALL) filter.collectionId = sel; // sel may be UNCATEGORIZED ('none') — the backend filters server-side
      if (query.trim()) filter.q = query.trim();
      void listAssets(org, filter)
        .then((rows) => {
          setAssets(rows); setAssetsFailed(false);
          // Tags seen so far for this org; another org starts from nothing.
          setTagCounts((cur) => ({ orgId: org, counts: mergeTagCounts(cur.orgId === org ? cur.counts : new Map(), rows) }));
        })
        .catch(() => { setAssetsFailed(true); });
    },
    [],
  );

  // Collections reload only when the ORG changes (selected/q are reset to ALL/''
  // by the org-select onChange, so this effect doesn't also touch them).
  useEffect(() => {
    if (!orgId) return;
    setCollections(null);
    setCollectionsFailed(false);
    void listCollections(orgId)
      .then((value) => { setCollections(value); setCollectionsFailed(false); })
      .catch(() => setCollectionsFailed(true));
  }, [orgId]);

  // The SINGLE asset-loading effect — keyed on org + filter + search. On an org
  // switch the select resets selected→ALL + q→'' in the same batch, so this
  // fires exactly once with the right args (no double-fetch).
  useEffect(() => {
    if (!orgId) return;
    setAssets(null);
    setAssetsFailed(false);
    loadAssets(orgId, selected, q, tag);
  }, [orgId, selected, q, tag, loadAssets]);

  const addCollection = useCallback(async () => {
    if (!newCollection.trim() || !orgId) return;
    setBusy(true);
    try {
      const c = await createCollection(orgId, newCollection.trim());
      setCollections((cur) => [...(cur ?? []), c]);
      setNewCollection('');
      toast.success(t('collectionCreated'));
    } catch {
      toast.error(t('createFailed'));
    } finally {
      setBusy(false);
    }
  }, [newCollection, orgId, t]);

  const removeCollection = useCallback(
    async (collectionId: string, name: string) => {
      if (!(await confirm({ title: t('deleteCollectionConfirm', { name }), danger: true, confirmLabel: t('common:delete') }))) return;
      try {
        await deleteCollection(orgId, collectionId);
        setCollections((cur) => cur?.filter((c) => c.collectionId !== collectionId) ?? cur);
        if (selected === collectionId) selectCollection(ALL);
        toast.info(t('collectionDeleted'));
      } catch {
        toast.error(t('deleteFailed'));
      }
    },
    [orgId, selected, selectCollection, t],
  );

  const removeAsset = useCallback(
    async (assetId: string, name: string) => {
      // ADR 0818 §5 — read the usage graph BEFORE asking, so the confirm names
      // what will show a broken image. A failed or slow read says it could not
      // check; it never implies the asset is unused. The trigger is busy meanwhile.
      setCheckingUsageFor(assetId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const usage = await Promise.race<MediaUsageRef[] | 'unknown'>([
        listAssetUsage(orgId, assetId).then((refs) => refs, () => 'unknown' as const),
        new Promise<'unknown'>((resolve) => { timer = setTimeout(() => resolve('unknown'), USAGE_CHECK_TIMEOUT_MS); }),
      ]).finally(() => { clearTimeout(timer); setCheckingUsageFor(null); });
      const body = usage === 'unknown'
        ? <p>{t('deleteAssetUsageUnknown')}</p>
        : usage.length > 0
          ? (
            <>
              <p>{t('deleteAssetUsedBy', { count: usage.length })}</p>
              <ul>{usage.slice(0, 5).map((r) => <li key={`${r.refKind}:${r.refId}`}>{t(usageKindKey(r.refKind))}: {r.refLabel}</li>)}</ul>
              {usage.length > 5 ? <p>{t('deleteAssetUsedByMore', { count: usage.length - 5 })}</p> : null}
            </>
          )
          : undefined;
      if (!(await confirm({ title: t('deleteAssetConfirm', { name }), ...(body ? { body } : {}), danger: true, confirmLabel: t('common:delete') }))) return;
      try {
        await deleteAsset(orgId, assetId);
        setAssets((cur) => (cur ? cur.filter((a) => a.assetId !== assetId) : cur));
        toast.info(t('assetDeleted', { name }));
        requestAnimationFrame(() => assetResultsRef.current?.focus());
      } catch {
        toast.error(t('deleteFailed'));
      }
    },
    [orgId, t],
  );


  const shown = useMemo(() => ofKind(assets ?? [], kind), [assets, kind]);

  const orgActions = (
    <select
      value={orgId}
      onChange={(e) => {
        selectOrg(e.target.value); // also clears ?collection= / ?asset= for the new org
        setQ('');
        setTag('');
        setKind('all');
      }}
      className="u-w-auto"
      aria-label={t('orgPickerLabel')}
    >
      {(pickerOrgs ?? []).map((o) => (
        <option key={o.orgId} value={o.orgId}>{o.name}</option>
      ))}
    </select>
  );

  return (
    <div data-walkthrough="media.page">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} actions={pickerOrgs && pickerOrgs.length > 0 ? orgActions : undefined} />

      {orgsFailed ? (
        <StateCard announce icon={<PackageIcon />} title={t('orgsFailedTitle')} body={t('orgsFailedBody')}
          action={<Button variant="secondary" onClick={loadOrgs}>{t('common:retry')}</Button>} />
      ) : !pickerOrgs ? (
        <Skeleton />
      ) : pickerOrgs.length === 0 ? (
        <StateCard icon={<PackageIcon />} title={t('noOrgsTitle')} body={t('noOrgsBody')} />
      ) : (
        <div className="media-layout">
          {/* Collections sidebar */}
          <div className="surface-card u-gap-2">
            <h2 className="u-fs-16 u-m-0">{t('collectionsHeading')}</h2>
            {[
              { id: ALL, name: t('allAssets') },
              { id: UNCATEGORIZED, name: t('uncategorized') },
            ].map((c) => (
              <Link key={c.id} to={collectionHref(c.id)} replace className={`${selected === c.id ? 'btn-accent' : 'btn-ghost'} u-justify-start`} aria-current={selected === c.id ? 'true' : undefined}>
                {c.name}
              </Link>
            ))}
            <div className="media-divider" />
            {/* §4.5 rule 12 — rail cells are real `<Link>`s (cmd-click, copy
                link address), and delete is NOT on the cell: it lives on the
                open collection's own header to the right, where it can't be hit
                by a slip aimed at the row you meant to open. */}
            {collectionsFailed ? (
              <StateCard announce icon={<PackageIcon />} title={t('collectionsFailedTitle')} body={t('collectionsFailedBody')}
                action={<Button variant="secondary" onClick={() => {
                  setCollections(null); setCollectionsFailed(false);
                  void listCollections(orgId).then((value) => setCollections(value)).catch(() => setCollectionsFailed(true));
                }}>{t('common:retry')}</Button>} />
            ) : collections === null ? <Skeleton height={48} /> : collections.map((c) => (
              <Link
                key={c.collectionId}
                to={collectionHref(c.collectionId)}
                replace
                className={`${selected === c.collectionId ? 'btn-accent' : 'btn-ghost'} u-justify-start`}
                aria-current={selected === c.collectionId ? 'true' : undefined}
              >
                <PackageIcon /> {c.name}
              </Link>
            ))}
            <div className="u-flex u-gap-1 u-mt-2">
              <input value={newCollection} onChange={(e) => setNewCollection(e.target.value)} placeholder={t('newCollectionPlaceholder')} aria-label={t('newCollectionPlaceholder')} disabled={collections === null || collectionsFailed} onKeyDown={(e) => { if (e.key === 'Enter') void addCollection(); }} />
              <IconButton label={t('newCollectionPlaceholder')} icon={<PlusIcon />} className="btn-ghost" disabled={busy || collections === null || collectionsFailed || !newCollection.trim()} onClick={() => void addCollection()} />
            </div>
          </div>

          {/* Assets */}
          <div className="u-grid u-gap-3">
            {/* The open collection's own header. Delete lives HERE (§4.5 rule
                12) — next to the thing it destroys and the name that says which
                one. The ALL / Uncategorized views are not entities, so they
                carry no header and nothing to delete. */}
            {selectedCollection ? (
              <div className="u-flex u-items-center u-gap-2 u-wrap">
                <h2 className="u-fs-16 u-m-0 u-flex-1">{selectedCollection.name}</h2>
                <Button variant="danger" onClick={() => void removeCollection(selectedCollection.collectionId, selectedCollection.name)}>
                  <TrashIcon size={14} /> {t('deleteCollectionLabel')}
                </Button>
              </div>
            ) : null}
            {/* Upload control — untouched (collection-management / upload surface). */}
            <MediaUploadQueue
              key={`${orgId}:${selected}`}
              orgId={orgId}
              collectionId={selected !== ALL && selected !== UNCATEGORIZED ? selected : undefined}
              disabled={busy}
              onAdded={() => loadAssets(orgId, selected, q, tag)}
            />

            {/* The ONE asset-list filterbar (search + the shared grid/list toggle). */}
            <div className="filterbar" role="group" aria-label={t('filterGroup')}>
              <input
                type="search"
                className="ui-input filterbar-search"
                placeholder={t('searchPlaceholder')}
                aria-label={t('filterAria')}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              <ViewToggle value={viewMode} onChange={setViewMode} className="u-ml-auto" />
            </div>
            <MediaFilterControls
              orgId={orgId}
              all={ALL}
              filter={{ collection: selected, q, tag, kind }}
              tags={tagChoices(tagCounts.orgId === orgId ? tagCounts.counts : new Map(), tag)}
              onTag={setTag}
              onKind={setKind}
              onApply={(f) => {
                // A saved collection that no longer exists reads as every collection: `selected` checks it.
                selectCollection(f.collection);
                setQ(f.q); setTag(f.tag); setKind(f.kind);
              }}
            />

            <div ref={assetResultsRef} tabIndex={-1} role="region" aria-label={t('assetResultsLabel')}>
            {assetsFailed ? (
              <StateCard
                announce
                icon={<ImageIcon />}
                title={t('assetsFailedTitle')}
                body={t('assetsFailedBody')}
                action={<Button variant="secondary" onClick={() => { setAssets(null); setAssetsFailed(false); loadAssets(orgId, selected, q, tag); }}>{t('common:retry')}</Button>}
              />
            ) : !assets ? (
              <Skeleton />
            ) : shown.length === 0 ? (
              isFiltering({ q, tag, kind }) ? (
                <StateCard
                  icon={<ImageIcon />}
                  title={t('noMatchTitle')}
                  body={tag || kind !== 'all' ? t('noMatchFiltersBody') : t('noMatchBody')}
                  action={<Button variant="secondary" onClick={() => { setQ(''); setTag(''); setKind('all'); }}>{tag || kind !== 'all' ? t('clearFilters') : t('clearSearch')}</Button>}
                />
              ) : (
                <StateCard icon={<ImageIcon />} title={t('noAssetsTitle')} body={t('noAssetsBody')} />
              )
            ) : viewMode === 'grid' ? (
              <div className="card-grid">
                {shown.map((a) => (
                  <MediaAssetCard key={a.assetId} asset={a} onDelete={() => void removeAsset(a.assetId, a.name)} deleting={checkingUsageFor === a.assetId} onShowUsage={() => showUsage(a.assetId)} onEditDetails={() => setDetailsForId(a.assetId)} onEditAltText={() => setAltTextForId(a.assetId)} onShowProvenance={() => setProvenanceForId(a.assetId)} onMarkAi={() => setMarkAiForId(a.assetId)} />
                ))}
              </div>
            ) : (
              <div className="surface-card list-view">
                {shown.map((a) => (
                  <MediaAssetRow key={a.assetId} asset={a} onDelete={() => void removeAsset(a.assetId, a.name)} deleting={checkingUsageFor === a.assetId} onShowUsage={() => showUsage(a.assetId)} onEditDetails={() => setDetailsForId(a.assetId)} onEditAltText={() => setAltTextForId(a.assetId)} onShowProvenance={() => setProvenanceForId(a.assetId)} onMarkAi={() => setMarkAiForId(a.assetId)} />
                ))}
              </div>
            )}
            </div>
          </div>
        </div>
      )}

      {altTextFor ? (
        <AltTextDialog
          orgId={orgId}
          asset={altTextFor}
          onClose={() => setAltTextForId(null)}
          onSaved={(u) => setAssets((prev) => prev?.map((x) => (x.assetId === u.assetId ? u : x)) ?? prev)}
        />
      ) : null}

      {detailsFor ? (
        <AssetDetailsDialog
          orgId={orgId}
          asset={detailsFor}
          onClose={() => setDetailsForId(null)}
          onSaved={(u) => setAssets((prev) => prev?.map((x) => (x.assetId === u.assetId ? u : x)) ?? prev)}
        />
      ) : null}

      {markAiFor && orgId ? (
        <MarkAiDialog
          orgId={orgId}
          asset={markAiFor}
          onClose={() => setMarkAiForId(null)}
          onSaved={(u) => { setAssets((prev) => prev?.map((x) => (x.assetId === u.assetId ? u : x)) ?? prev); toast.success(t('markAiDone', { name: u.name })); }}
        />
      ) : null}

      {provenanceFor && orgId ? (
        <Suspense fallback={null}>
          <ProvenanceDialog orgId={orgId} asset={provenanceFor} onClose={() => setProvenanceForId(null)} />
        </Suspense>
      ) : null}

      {usageFor ? (
        <Modal onClose={() => showUsage(null)} label={t('usedByTitle', { name: usageFor.name })}>
          {usageFailed ? (
            <StateCard announce title={t('usedByFailedTitle')} body={t('usedByFailed')}
              action={<Button variant="secondary" onClick={() => {
                setUsageFailed(false); setUsageRefs(null);
                void listAssetUsage(orgId, usageFor.assetId)
                  .then((value) => setUsageRefs(value))
                  .catch(() => setUsageFailed(true));
              }}>{t('common:retry')}</Button>} />
          ) : !usageRefs ? <Skeleton /> : usageRefs.length === 0 ? (
            <span className="u-label-sm">{t('usedByEmpty')}</span>
          ) : (
            <div className="u-grid u-gap-1">
              {usageRefs.map((r) => (
                <div key={`${r.refKind}:${r.refId}`} className="u-flex u-gap-2 u-items-center">
                  <span className="chip chip--muted">
                    {t(usageKindKey(r.refKind))}
                  </span>
                  <span>{r.refLabel}</span>
                </div>
              ))}
            </div>
          )}
        </Modal>
      ) : null}
    </div>
  );
}

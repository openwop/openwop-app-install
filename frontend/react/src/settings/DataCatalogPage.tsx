/**
 * `/data-catalog` (Settings → Deployment → Data catalog) — superadmin view of
 * every store this install keeps, joined with what its owner declared about it
 * (ADR 1182): owner, tenant keying, personal-data fields, how an erasure
 * reaches it, and how long rows live.
 *
 * Read-only. An undeclared store is shown as undeclared, never as fine: the
 * owner hint for it is only the namespace prefix. Operator-added stores appear
 * here too.
 *
 * @see docs/adr/1182-data-catalog-and-collection-declarations.md
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { PageHeader } from '../ui/PageHeader.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StateCard } from '../ui/StateCard.js';
import { KeyFigureBand, type KeyFigureItem } from '../ui/KeyFigure.js';
import { DataTable, type DataColumn } from '../ui/DataTable.js';
import { formatNumber } from '../i18n/format.js';
import {
  getDataCatalog,
  DataCatalogRequestError,
  type DataCatalog,
  type DataCatalogEntry,
  type RetentionClass,
} from '../client/dataCatalogClient.js';
import { useEffectiveAccessState } from '../client/useEffectiveAccess.js';

type Filter = 'all' | 'declared' | 'undeclared' | 'pii';
type T = (key: string, opts?: Record<string, unknown>) => string;

/** Every key is a literal so the i18n gate verifies it in all four catalogs. */
function retentionText(r: RetentionClass, t: T): string {
  switch (r.kind) {
    case 'permanent': return t('dcRetentionPermanent');
    case 'operational': return t('dcRetentionOperational', { count: r.days });
    case 'event': return t('dcRetentionEvent', { count: r.days });
    case 'scratch': return t('dcRetentionScratch', { count: r.hours });
  }
}

function tenantKeyText(e: DataCatalogEntry, t: T): string {
  switch (e.declaration?.tenantKey) {
    case 'id-prefix': return t('dcTenantIdPrefix');
    case 'indexed': return t('dcTenantIndexed');
    case 'field': return t('dcTenantField');
    case 'host-global': return t('dcTenantHostGlobal');
    // Undeclared: what the registry OBSERVED, labelled as such, never a value
    // that reads like a declaration (UX review).
    default: return e.indexed ? t('dcTenantIndexedObserved') : t('dcUnknown');
  }
}

function erasureText(e: DataCatalogEntry, t: T): string {
  switch (e.declaration?.erasure) {
    case 'eraser': return t('dcErasureEraser');
    case 'not-subject-keyed': return t('dcErasureNone');
    case 'tenant-only': return t('dcErasureTenantOnly');
    default: return t('dcUnknown');
  }
}

export function DataCatalogPage(): JSX.Element {
  const { t } = useTranslation('settings');
  const tt: T = (key, opts) => String(t(key, opts ?? {}));
  const { access, resolved } = useEffectiveAccessState();
  const [catalog, setCatalog] = useState<DataCatalog | null>(null);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');

  const load = useCallback(async () => {
    setError(null);
    setDenied(false);
    try {
      setCatalog(await getDataCatalog());
    } catch (err) {
      if (err instanceof DataCatalogRequestError && (err.status === 401 || err.status === 403)) { setDenied(true); return; }
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (!resolved) return;
    void load();
  }, [load, resolved, access.superadmin]);

  const rows = useMemo(() => {
    const all = catalog?.entries ?? [];
    switch (filter) {
      case 'declared': return all.filter((e) => e.declared);
      case 'undeclared': return all.filter((e) => !e.declared);
      case 'pii': return all.filter((e) => (e.declaration?.pii.length ?? 0) > 0);
      default: return all;
    }
  }, [catalog, filter]);

  const figures: KeyFigureItem[] = catalog ? [
    { key: 'all', label: t('dcFigureStores'), value: formatNumber(catalog.summary.namespaces) },
    { key: 'declared', label: t('dcFigureDeclared'), value: formatNumber(catalog.summary.declared) },
    { key: 'undeclared', label: t('dcFigureUndeclared'), value: formatNumber(catalog.summary.undeclared), tone: catalog.summary.undeclared > 0 ? 'attention' : 'default' },
    { key: 'pii', label: t('dcFigurePii'), value: formatNumber(catalog.summary.withPii) },
  ] : [];

  const columns: DataColumn<DataCatalogEntry>[] = [
    {
      key: 'namespace',
      header: t('dcColStore'),
      rowHeader: true,
      sortValue: (e) => e.namespace,
      render: (e) => (
        <div>
          <code>{e.namespace}</code>
          {e.declaration ? <p className="u-text-sm muted">{e.declaration.description}</p> : null}
        </div>
      ),
    },
    { key: 'owner', header: t('dcColOwner'), sortValue: (e) => e.owner, render: (e) => (e.declared ? e.owner : t('dcOwnerHint', { owner: e.owner })) },
    {
      key: 'status',
      header: t('dcColStatus'),
      sortValue: (e) => (e.declared ? 1 : 0),
      render: (e) => (e.declared
        ? <span className="chip chip--success">{t('dcDeclared')}</span>
        : <span className="chip chip--warning">{t('dcUndeclared')}</span>),
    },
    { key: 'tenant', header: t('dcColTenant'), sortValue: (e) => tenantKeyText(e, tt), render: (e) => tenantKeyText(e, tt) },
    {
      key: 'pii',
      header: t('dcColPii'),
      sortValue: (e) => e.declaration?.pii.length ?? -1,
      render: (e) => (!e.declaration ? t('dcUnknown') : e.declaration.pii.length === 0 ? t('dcPiiNone') : e.declaration.pii.join(', ')),
    },
    { key: 'erasure', header: t('dcColErasure'), sortValue: (e) => erasureText(e, tt), render: (e) => erasureText(e, tt) },
    { key: 'retention', header: t('dcColRetention'), sortValue: (e) => (e.declaration ? retentionText(e.declaration.retention, tt) : ''), render: (e) => (e.declaration ? retentionText(e.declaration.retention, tt) : t('dcUnknown')) },
  ];

  return (
    <div className="page-shell" data-walkthrough="data-catalog.page">
      <PageHeader eyebrow={t('dhEyebrow')} title={t('dcTitle')} lede={t('dcLede')} />
      {catalog === null && !resolved ? (
        <SkeletonRows rows={6} columns={['26%', '12%', '10%', '14%', '14%', '14%', '10%']} />
      ) : catalog === null && denied ? (
        <StateCard title={t('dcDeniedTitle')} body={t('dcDeniedBody')} action={<Button variant="secondary" onClick={() => void load()}>{t('dhRetry')}</Button>} />
      ) : catalog === null && error ? (
        <StateCard announce title={t('dcLoadFailedTitle')} body={t('dcLoadFailedBody')} action={<Button variant="secondary" onClick={() => void load()}>{t('dhRetry')}</Button>} />
      ) : catalog === null ? (
        <SkeletonRows rows={6} columns={['26%', '12%', '10%', '14%', '14%', '14%', '10%']} />
      ) : (
        <>
          <KeyFigureBand figures={figures} activeKey={filter} onToggle={(k) => setFilter(k as Filter)} ariaLabel={t('dcFiguresLabel')} />
          <section className="surface-card u-mt-3" aria-labelledby="dc-stores">
            <h2 id="dc-stores">{t('dcStoresHeading')}</h2>
            <p className="u-text-sm muted">{t('dcStoresHelp')}</p>
            <DataTable
                columns={columns}
                rows={rows}
                rowKey={(e) => e.namespace}
                density="compact"
                stack
                initialSort={{ key: 'status', dir: 'asc' }}
                caption={t('dcTableCaption', { count: rows.length })}
                filterable={{ placeholder: t('dcFilterPlaceholder'), textOf: (e) => `${e.namespace} ${e.owner} ${e.declaration?.description ?? ''} ${e.declaration?.pii.join(' ') ?? ''}` }}
                empty={<p className="u-text-sm">{t('dcEmpty')}</p>}
              />
          </section>
        </>
      )}
    </div>
  );
}

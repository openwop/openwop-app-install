/**
 * ADR 1365 P2 — filling in a component on a page: its items, each with the fields its design
 * asks for and one of its approved looks. What the design is stays out of reach here.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/format.js';
import { announce } from '../../ui/announce.js';
import { Button } from '../../ui/Button.js';
import { IconButton } from '../../ui/IconButton.js';
import { SelectField, TextareaField, TextField } from '../../ui/Field.js';
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import { Notice } from '../../ui/Notice.js';
import { designFor, useComponents } from './componentClient.js';
import { bucketOf, lostFields, sampleItem, type ComponentField, type ComponentItem } from './componentDesign.js';
import { useDesignLock } from './designPolicy.js';
import { movedItem } from './listItems.js';
import { LimitNote } from './TextLimits.js';

const MAX_ITEMS = 12;
type Entry = { key: string; text?: string; label?: string; href?: string; imageToken?: string; alt?: string };

/** `item` with one field's entry changed, or removed when nothing is left in it. */
export function withEntry(item: ComponentItem, f: ComponentField, patch: Partial<Entry>): ComponentItem {
  const list = bucketOf(f.kind);
  const all = (item[list] ?? []) as Entry[];
  const was = all.find((x) => x.key === f.key);
  const next: Entry = { ...was, ...patch, key: f.key };
  const kept = Boolean(next.text || next.label || next.href || next.imageToken);
  const entries = was ? all.flatMap((x) => (x === was ? (kept ? [next] : []) : [x])) : kept ? [...all, next] : all;
  const { [list]: _old, ...rest } = item;
  return { ...rest, ...(entries.length > 0 ? { [list]: entries } : {}) };
}

export function ComponentFields({ data, baseData, onChange, picture }: {
  data: Record<string, unknown>;
  /** The base layer, when `data` is a translation: words only. */
  baseData?: Record<string, unknown> | undefined;
  onChange: (data: Record<string, unknown>) => void;
  picture: (value: string, onChange: (token: string) => void, label: string) => ReactNode;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const { components, designs, state, retry } = useComponents();
  const locked = useDesignLock();
  const wordsOnly = baseData !== undefined;
  const root = baseData ? { ...baseData, ...data } : data;
  const design = designFor(designs, root);
  const component = components.find((c) => c.componentId === root.ref);
  const items = Array.isArray(root.items) ? (root.items as ComponentItem[]) : [];
  if (!design) {
    if (state === 'loading') return <p className="u-label-sm u-m-0" role="status">{t('componentLoading')}</p>;
    const why = t(state === 'failed' ? 'componentsLoadFailed' : 'componentGone');
    return <Notice variant="error" announce={why} {...(state === 'failed' ? { actions: <Button size="sm" variant="secondary" onClick={retry}>{t('releaseRetry')}</Button> } : {})}>{why}</Notice>;
  }
  const setItems = (next: unknown[]): void => onChange({ ...data, items: next });
  const setItem = (i: number, next: ComponentItem): void => setItems(items.map((x, j) => (j === i ? next : x)));
  const newer = !wordsOnly && component && component.version > Number(root.version) ? component.version : null;
  const newest = newer ? designs[`${component!.componentId}@${newer}`] : undefined;
  const lost = newest ? lostFields(design, newest).filter((f) => items.some((it) => (it[bucketOf(f.kind)] as Entry[] | undefined)?.some((x) => x.key === f.key))) : [];

  const field = (f: ComponentField, item: ComponentItem, i: number): JSX.Element | null => {
    const entry = ((item[bucketOf(f.kind)] ?? []) as Entry[]).find((x) => x.key === f.key);
    const write = (patch: Partial<Entry>): void => setItem(i, withEntry(item, f, patch));
    const own = { label: f.label, required: f.needed === true };
    switch (f.kind) {
      case 'text': return <div key={f.key} className="u-grid u-gap-1"><TextField {...own} value={entry?.text ?? ''} onChange={(e) => write({ text: e.target.value })} />{f.max ? <LimitNote value={entry?.text ?? ''} max={f.max} advice /> : null}</div>;
      case 'rich': return <div key={f.key} className="u-grid u-gap-1"><TextareaField {...own} rows={4} help={t('componentRichHelp')} value={entry?.text ?? ''} onChange={(e) => write({ text: e.target.value })} />{f.max ? <LimitNote value={entry?.text ?? ''} max={f.max} advice /> : null}</div>;
      case 'lines': return <div key={f.key} className="u-grid u-gap-1"><TextareaField {...own} rows={3} help={t('componentLinesHelp')} value={entry?.text ?? ''} onChange={(e) => write({ text: e.target.value })} />{f.max ? <LimitNote value={entry?.text ?? ''} max={f.max} advice /> : null}</div>;
      case 'link': return (
        <div key={f.key} className="u-grid u-gap-2">
          <TextField {...own} value={entry?.label ?? ''} onChange={(e) => write({ label: e.target.value })} />
          {wordsOnly ? null : <TextField label={t('componentLinkAddress', { field: f.label })} maxLength={2048} placeholder="/contact" value={entry?.href ?? ''} onChange={(e) => write({ href: e.target.value })} />}
        </div>
      );
      case 'image': return (
        <div key={f.key} className="u-grid u-gap-2">
          {wordsOnly ? null : picture(entry?.imageToken ?? '', (imageToken) => write({ imageToken }), f.label)}
          {entry?.imageToken ? <TextField label={t('componentAlt', { field: f.label })} required value={entry.alt ?? ''} onChange={(e) => write({ alt: e.target.value })} /> : null}
        </div>
      );
    }
  };
  return (
    <div className="u-grid u-gap-3">
      <p className="u-label-sm u-m-0">{t('componentUsing', { name: component?.name ?? t('componentRetiredName'), version: formatNumber(Number(root.version)) })}</p>
      {newer && newest ? (
        <Notice variant="info">
          <div className="u-grid u-gap-2">
            <span>{lost.length > 0 ? t('componentNewerLoses', { fields: lost.map((f) => f.label).join(', ') }) : t('componentNewer')}</span>
            <Button size="sm" variant="secondary" className="u-w-auto" onClick={() => { onChange({ ...data, version: newer }); announce(t('componentUpdated')); }}>{t('componentUseNewer')}</Button>
          </div>
        </Notice>
      ) : null}
      {!wordsOnly && !locked ? (
        <SelectField label={t('componentColumns')} value={String(root.columns ?? 1)} onChange={(e) => onChange({ ...data, columns: Number(e.target.value) })}>
          {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{formatNumber(n)}</option>)}
        </SelectField>
      ) : null}
      {items.map((item, i) => {
        const n = formatNumber(i + 1);
        const move = (by: -1 | 1): void => { const next = movedItem(items, i, by); if (next) { setItems(next); announce(t('componentItemMoved', { n: formatNumber(i + by + 1) })); } };
        return (
          <fieldset key={i} className="surface-card u-grid u-gap-2 u-p-3 u-m-0">
            <legend className="u-label-sm">{t('componentItem', { n })}</legend>
            {!wordsOnly && design.variants.length > 0 ? (
              <SelectField label={t('componentLook')} value={item.variant ?? ''} onChange={(e) => { const { variant: _v, ...rest } = item; setItem(i, e.target.value ? { ...rest, variant: e.target.value } : rest); }}>
                <option value="">{t('componentLookStandard')}</option>
                {design.variants.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
              </SelectField>
            ) : null}
            {design.fields.map((f) => field(f, item, i))}
            {wordsOnly ? null : (
              <div className="u-flex u-gap-1">
                <IconButton icon={<ArrowUpIcon />} label={t('componentItemUp', { n })} disabled={i === 0} onClick={() => move(-1)} />
                <IconButton icon={<ArrowDownIcon />} label={t('componentItemDown', { n })} disabled={i === items.length - 1} onClick={() => move(1)} />
                <IconButton icon={<TrashIcon />} label={t('componentItemRemove', { n })} disabled={items.length === 1} onClick={() => { setItems(items.filter((_, j) => j !== i)); announce(t('componentItemRemoved')); }} />
              </div>
            )}
          </fieldset>
        );
      })}
      {wordsOnly || items.length >= MAX_ITEMS ? null : <Button variant="quiet" className="u-w-auto" onClick={() => setItems([...items, sampleItem(design)])}><PlusIcon /> {t('addItem')}</Button>}
    </div>
  );
}

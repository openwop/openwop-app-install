/**
 * ADR 1364 D5 — a section's form, drawn from the one list of what it holds
 * (`cmsSectionFields.ts`), so a type needs no form of its own. Content first, then the
 * layout choices, folded. On a translation only the words are shown, and changing one
 * inside a list writes that whole list, as translations are stored.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PropertyField } from '../../canvas/PropertyForm.js';
import type { CanvasPropDef, PropertyWidget } from '../../canvas/types.js';
import { formatNumber } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { IconButton } from '../../ui/IconButton.js';
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import { announce } from '../../ui/announce.js';
import { CMS_SECTION_FIELDS, getField, isTranslatable, setField, type DescribedSection, type SectionField, type SectionShape } from './cmsSectionFields.js';
import { DesignJsonFields } from './DesignJsonFields.js';
import { useDesignLock } from './designPolicy.js';
import { fieldName, lastKey } from '../cms-fields/fieldNames.js';
import { movedItem, newItem } from './listItems.js';

type Data = Record<string, unknown>;

/** Fields with their own controls elsewhere in the section's form. */
const ELSEWHERE = new Set(['eyebrow', 'heading', 'tone', 'motion', 'responsive']);
const LAYOUT = new Set(['head', 'headSize', 'size', 'layout', 'style', 'side', 'player', 'initialCount']);

const DateField: PropertyWidget = ({ id, value, onChange }) => (
  <input id={id} type="date" className="cv-editor__input" value={typeof value === 'string' ? value.slice(0, 10) : ''} onChange={(e) => onChange(e.target.value || undefined)} />
);
const WIDGETS: Record<string, PropertyWidget> = { date: DateField };

/** Fields that name an item of another list: which list, and its naming key. */
const NAMES: Readonly<Record<string, readonly [list: string, key: string]>> = {
  milestone: ['milestones', 'id'], phase: ['phases', 'key'], category: ['categories', 'key'], role: ['roles', 'key'], group: ['groups', 'key'],
};

export const firstText = (item: unknown): string => {
  if (typeof item === 'string') return item;
  if (typeof item !== 'object' || item === null) return '';
  const o = item as Data;
  for (const k of ['title', 'label', 'name', 'q', 'text', 'action']) if (typeof o[k] === 'string' && o[k]) return String(o[k]).slice(0, 60);
  const values = Object.values(o);
  const inner = values.find((v) => Array.isArray(v) && typeof v[0] === 'string');
  return Array.isArray(inner) ? String(inner[0]).slice(0, 60) : '';
};

interface Ctx {
  root: Data;
  /** A translation: words only, and lists keep their length. */
  wordsOnly: boolean;
  write: (path: string, value: unknown) => void;
}

const holdsWords = (f: SectionField): boolean => (f.kind === 'object' ? shapeHoldsWords(f.shape) : f.kind === 'list' ? shapeHoldsWords(f.item) : f.kind === 'values' ? isTranslatable(f.of) : isTranslatable(f));
const shapeHoldsWords = (s: SectionShape): boolean => Object.values(s as Record<string, SectionField>).some(holdsWords);

export function SectionForm({ type, data, baseData, onChange }: {
  type: DescribedSection;
  data: Data;
  /** The base layer, when `data` is a translation. */
  baseData?: Data | undefined;
  onChange: (data: Data) => void;
}): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const [advanced, setAdvanced] = useState(false);
  const locked = useDesignLock(); // ADR 1365 D5
  const root = baseData ? { ...baseData, ...data } : data;
  const ctx: Ctx = {
    root,
    wordsOnly: baseData !== undefined,
    write: (path, value) => {
      // A field typed into an object that is not there yet makes the object.
      const parts = path.split('/');
      let from = root;
      for (let i = 1; i < parts.length; i += 1) {
        const at = parts.slice(0, i).join('/');
        if (getField(from, at) === undefined) from = setField(from, at, {}) ?? from;
      }
      const next = setField(from, path, value === '' && !/\/\d+$/.test(path) ? undefined : value);
      const top = parts[0]!;
      if (!next) return;
      const { [top]: _was, ...rest } = data;
      onChange(next[top] === undefined ? rest : { ...rest, [top]: next[top] });
    },
  };
  const shape = CMS_SECTION_FIELDS[type] as Record<string, SectionField>;
  const keys = Object.keys(shape).filter((k) => !ELSEWHERE.has(k));
  const layout = keys.filter((k) => LAYOUT.has(k));
  const pick = (names: string[]): SectionShape => Object.fromEntries(names.map((k) => [k, shape[k]!]));
  return (
    <div className="u-grid u-gap-2">
      <Fields shape={pick(keys.filter((k) => !LAYOUT.has(k)))} at="" ctx={ctx} />
      {layout.length > 0 && !ctx.wordsOnly && !locked ? (
        <details><summary className="u-label-sm">{t('cms-fields:layoutGroup')}</summary><Fields shape={pick(layout)} at="" ctx={ctx} /></details>
      ) : null}
      {/* Kept for pasting a long list (a schedule can hold 1,500 decisions). */}
      <details onToggle={(e) => setAdvanced(e.currentTarget.open)}>
        <summary className="u-label-sm">{t('cms-fields:advancedGroup')}</summary>
        {advanced ? <DesignJsonFields data={data} onChange={onChange} /> : null}
      </details>
    </div>
  );
}

function Fields({ shape, at, ctx }: { shape: SectionShape; at: string; ctx: Ctx }): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  return (
    <>
      {Object.entries(shape as Record<string, SectionField>).map(([key, f]) => {
        if (f.kind === 'devices' || f.kind === 'image') return null;
        if (ctx.wordsOnly && !holdsWords(f)) return null;
        if (f.when && !Object.entries(f.when).every(([field, allowed]) => allowed.includes(String(ctx.root[field] ?? '')))) return null;
        const path = at + key;
        if (f.kind === 'object') {
          return (
            <fieldset key={key} className="surface-card u-grid u-gap-2 u-p-2 u-m-0">
              <legend className="u-label-sm">{fieldName(t, key)}</legend>
              <Fields shape={f.shape} at={`${path}/`} ctx={ctx} />
            </fieldset>
          );
        }
        if (f.kind === 'list' || f.kind === 'values') return <ListField key={key} field={f} path={path} ctx={ctx} />;
        return <Leaf key={key} field={f} path={path} ctx={ctx} />;
      })}
    </>
  );
}

/** One plain value, drawn by the canvas's shared property field. */
function Leaf({ field: f, path, ctx }: { field: SectionField; path: string; ctx: Ctx }): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const key = lastKey(path);
  const def: CanvasPropDef = { name: path, type: 'string', label: fieldName(t, key), required: f.needed === true };
  let choices: ReadonlyMap<string, string> | null = null;
  const named = NAMES[key];
  // A step names the next one among the steps of its own decision.
  const siblings = key === 'next' ? getField(ctx.root, path.slice(0, path.indexOf('/nodes/') + 6)) : named ? ctx.root[named[0]] : undefined;
  if (f.kind === 'ref' && Array.isArray(siblings) && siblings.length > 0) {
    const idKey = named?.[1] ?? 'id';
    choices = new Map(siblings.map((s: Data) => [String(s[idKey] ?? ''), firstText(s) || String(s[idKey] ?? '')] as const).filter(([k]) => k));
  }
  switch (f.kind) {
    case 'text': case 'rich': /* no `maxLength`: a browser cuts a paste at it (`TextLimits.tsx`) */ if (f.kind === 'rich' || f.max > 200) def.type = 'longtext'; break;
    case 'ref': case 'link': def.maxLength = f.max; break;
    case 'media': def.maxLength = 2048; break;
    case 'currency': def.maxLength = 3; break;
    case 'length': def.maxLength = 8; break;
    case 'flag': def.type = 'boolean'; break;
    case 'date': def.type = 'date'; break;
    case 'number': def.type = 'number'; def.min = f.min; def.max = f.max; def.step = f.whole ? 1 : 0.01; break;
    case 'count': def.type = 'number'; def.min = 0; def.max = f.max; def.step = 1; break;
    case 'fraction': def.type = 'number'; def.min = 0; def.max = 1; def.step = 0.01; break;
    case 'enum': choices = new Map(f.values.map((v) => [v, t(`cms-fields:opt_${v.replace(':', '_')}`, { defaultValue: v.replace(':', ' : ') })])); break;
    default: break;
  }
  if (choices) { def.type = 'enum'; def.options = [...choices.keys()]; }
  const prefix = `opt_${path}_`;
  return (
    <PropertyField
      def={def}
      value={getField(ctx.root, path)}
      widgets={WIDGETS}
      frames={[]}
      docState={{}}
      orgId=""
      tt={(k, o) => (k.startsWith(prefix) ? choices?.get(k.slice(prefix.length)) ?? o.defaultValue : o.defaultValue)}
      onChange={(_, v) => ctx.write(path, v === false ? undefined : v)}
      onChangeText={(_, v) => ctx.write(path, v)}
    />
  );
}

/** A list: each item folded under its first words, with add, move and remove. */
export function ListField({ field: f, path, ctx }: { field: SectionField & { kind: 'list' | 'values' }; path: string; ctx: Ctx }): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const [open, setOpen] = useState<number | null>(null);
  const stored = getField(ctx.root, path);
  const items: unknown[] = Array.isArray(stored) ? stored : [];
  const name = fieldName(t, lastKey(path));
  const save = (next: unknown[]): void => ctx.write(path, next.length > 0 ? next : undefined);
  const add = (): void => {
    let made: unknown = f.kind === 'values' ? (f.of.kind === 'enum' ? f.of.values.find((v) => !items.includes(v)) : f.of.kind === 'number' ? f.of.min : '') : {};
    if (f.kind === 'list') made = newItem(f.item, items);
    save([...items, made]);
    setOpen(items.length);
  };
  const move = (i: number, by: -1 | 1): void => {
    const next = movedItem(items, i, by);
    if (!next) return;
    save(next);
    setOpen(null);
    announce(t('cms-fields:itemSummary', { n: formatNumber(i + by + 1), text: firstText(items[i]) || t('cms-fields:emptyItem') }));
  };
  return (
    <fieldset className="u-grid u-gap-1 u-border-0 u-p-0 u-m-0">
      <legend className="u-label-sm">{name}</legend>
      {items.map((item, i) => {
        const text = firstText(item) || t('cms-fields:emptyItem');
        const label = t('cms-fields:itemSummary', { n: formatNumber(i + 1), text });
        const tools = ctx.wordsOnly ? null : (
          <span className="u-flex u-gap-1">
            <IconButton className="btn-ghost btn-sm" label={t('cms-fields:moveUpAria', { item: label, name })} icon={<ArrowUpIcon size={14} />} disabled={i === 0} onClick={() => move(i, -1)} />
            <IconButton className="btn-ghost btn-sm" label={t('cms-fields:moveDownAria', { item: label, name })} icon={<ArrowDownIcon size={14} />} disabled={i === items.length - 1} onClick={() => move(i, 1)} />
            <IconButton className="btn-ghost btn-sm" label={t('cms-fields:removeItemAria', { item: label, name })} icon={<TrashIcon size={14} />} onClick={() => { save(items.filter((_, j) => j !== i)); setOpen(null); }} />
          </span>
        );
        if (f.kind === 'values') {
          return <div key={i} className="u-flex u-gap-1 u-items-end"><div className="u-flex-1"><Leaf field={f.of} path={`${path}/${i}`} ctx={ctx} /></div>{tools}</div>;
        }
        return (
          <details key={i} className="surface-card u-p-2" open={open === i} onToggle={(e) => { const now = e.currentTarget.open; setOpen((was) => (now ? i : was === i ? null : was)); }}>
            <summary>{label}</summary>
            {open === i ? <div className="u-grid u-gap-2 u-mt-2">{tools}<Fields shape={f.item} at={`${path}/${i}/`} ctx={ctx} /></div> : null}
          </details>
        );
      })}
      {ctx.wordsOnly ? null : items.length < f.cap
        ? <Button variant="quiet" className="u-w-auto" onClick={add}><PlusIcon size={14} /> {t('cms-fields:addTo', { name })}</Button>
        : <p className="u-label-sm muted u-m-0">{t('cms-fields:listFull', { count: f.cap })}</p>}
    </fieldset>
  );
}

/** One list of a section whose other fields have their own form (pricing's plans). */
export function SectionListField({ type, name, data, baseData, onChange }: { type: DescribedSection; name: string; data: Data; baseData?: Data | undefined; onChange: (value: unknown) => void }): JSX.Element | null {
  const f = (CMS_SECTION_FIELDS[type] as Record<string, SectionField>)[name];
  if (f?.kind !== 'list' && f?.kind !== 'values') return null;
  const root = baseData ? { ...baseData, ...data } : data;
  return <ListField field={f} path={name} ctx={{ root, wordsOnly: baseData !== undefined, write: (path, value) => onChange(setField(root, path, value === '' && !/\/\d+$/.test(path) ? undefined : value)?.[name]) }} />;
}

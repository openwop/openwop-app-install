/**
 * The add-section picker (ADR 0828 phase 2): every section type as a card with
 * a sketch of its layout and one line on what it is for, filtered by category
 * or search, plus the org's shared sections. Choosing one adds it and closes.
 *
 * The sketches are drawn in CSS from the type alone, so the picker needs no
 * sample content and makes no requests (product grids, forms and entity
 * sections read live data that a preview here could not have).
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { SearchIcon } from '../../ui/icons/index.js';
import { SectionSketch } from './SectionSketch.js';
import { starterSection } from './sectionStarters.js';
import { useComponents } from './componentClient.js';
import { sampleItem } from './componentDesign.js';
import { SECTION_TYPES, type Section, type SharedSection } from './cmsClient.js';
import './cmsEditor.css';

type Category = 'all' | 'text' | 'media' | 'data' | 'shared' | 'components';

const CATEGORY_OF: Record<string, Exclude<Category, 'all' | 'shared' | 'components'>> = {
  hero: 'text', richText: 'text', cta: 'text', columns: 'text', faq: 'text', quotes: 'text',
  image: 'media', video: 'media',
  productGrid: 'data', pricing: 'data', form: 'data', entityList: 'data', entityDetail: 'data',
};

export function SectionPicker({ sharedSections, onPick, onClose }: {
  sharedSections?: SharedSection[] | undefined;
  onPick: (section: Section) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const [category, setCategory] = useState<Category>('all');
  const [q, setQ] = useState('');
  const shared = sharedSections ?? [];
  const query = q.trim().toLowerCase();

  const types = useMemo(() => SECTION_TYPES.filter((type) => {
    if (category === 'shared' || category === 'components') return false;
    if (category !== 'all' && CATEGORY_OF[type] !== category) return false;
    if (!query) return true;
    const hay = `${t(`sectionType_${type}`, { defaultValue: type })} ${t(`sectionPickerDesc_${type}`, { defaultValue: '' })}`.toLowerCase();
    return hay.includes(query);
  }), [category, query, t]);
  const sharedShown = (category === 'all' || category === 'shared')
    ? shared.filter((sh) => !query || sh.name.toLowerCase().includes(query))
    : [];

  // ADR 1365 — the organisation's own components that are published and not retired.
  const own = useComponents();
  const placeable = own.components.filter((c) => c.version > 0 && !c.retired);
  const ownShown = category === 'all' || category === 'components' ? placeable.filter((c) => !query || c.name.toLowerCase().includes(query)) : [];

  const categories: Array<{ id: Category; label: string }> = [
    { id: 'all', label: t('sectionPickerAll') },
    { id: 'text', label: t('sectionPickerText') },
    { id: 'media', label: t('sectionPickerMedia') },
    { id: 'data', label: t('sectionPickerData') },
    ...(placeable.length > 0 ? [{ id: 'components' as const, label: t('sectionPickerComponents', { count: placeable.length }) }] : []),
    ...(shared.length > 0 ? [{ id: 'shared' as const, label: t('sectionPickerShared', { count: shared.length }) }] : []),
  ];

  return (
    <Modal onClose={onClose} label={t('sectionPickerTitle')} className="surface-card hire-modal cms-picker" showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{t('sectionPickerTitle')}</h2>
        <div className="u-flex u-gap-2 u-items-center u-wrap">
          <label className="cms-picker-search">
            <SearchIcon size={14} aria-hidden />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('sectionPickerSearch')}
              aria-label={t('sectionPickerSearch')}
            />
          </label>
          <div className="segmented" role="group" aria-label={t('sectionPickerCategories')}>
            {categories.map((c) => (
              <Button key={c.id} variant="primary" size="sm" aria-pressed={category === c.id} onClick={() => setCategory(c.id)}>{c.label}</Button>
            ))}
          </div>
        </div>
        {types.length === 0 && sharedShown.length === 0 && ownShown.length === 0 ? (
          <p className="u-label-sm u-m-0">{t('sectionPickerNone')}</p>
        ) : (
          <ul role="list" className="cms-picker-grid">
            {ownShown.map((c) => {
              const design = own.designs[`${c.componentId}@${c.version}`] ?? c.design;
              return (
                <li key={c.componentId}>
                  <Button variant="quiet" className="cms-picker-card" onClick={() => {
                    onPick({ sectionId: `new:${Math.random().toString(36).slice(2)}`, type: 'component', data: { ref: c.componentId, version: c.version, items: [sampleItem(design)] } });
                    onClose();
                  }}>
                    <SectionSketch type="component" />
                    <span className="cms-picker-name">{c.name}</span>
                    <span className="cms-picker-desc">{t('sectionPickerComponentDesc', { fields: design.fields.map((f) => f.label).join(', ') })}</span>
                  </Button>
                </li>
              );
            })}
            {types.map((type) => (
              <li key={type}>
                <Button variant="quiet" className="cms-picker-card" onClick={() => { onPick(starterSection(type, t)); onClose(); }}>
                  <SectionSketch type={type} />
                  <span className="cms-picker-name">{t(`sectionType_${type}`, { defaultValue: type })}</span>
                  <span className="cms-picker-desc">{t(`sectionPickerDesc_${type}`, { defaultValue: '' })}</span>
                </Button>
              </li>
            ))}
            {sharedShown.map((sh) => (
              <li key={sh.sharedSectionId}>
                <Button
                  variant="quiet"
                  className="cms-picker-card"
                  onClick={() => {
                    onPick({ sectionId: `new:${Math.random().toString(36).slice(2)}`, type: sh.type, data: {}, ref: { sharedSectionId: sh.sharedSectionId } });
                    onClose();
                  }}
                >
                  <SectionSketch type={sh.type} />
                  <span className="cms-picker-name">{sh.name}</span>
                  <span className="cms-picker-desc">{t('sectionPickerSharedDesc', { type: t(`sectionType_${sh.type}`, { defaultValue: sh.type }) })}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}

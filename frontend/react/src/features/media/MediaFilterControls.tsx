/**
 * Campaign Studio MED-05 (part) — the media library's tag, kind and saved-filter
 * controls. See `mediaFilters.ts` for the rules.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { toast } from '../../ui/toast.js';
import {
  MEDIA_KINDS, MAX_FILTER_NAME, MAX_SAVED_FILTERS, readSavedFilters, withSavedFilter, writeSavedFilters,
  type LibraryFilter, type MediaKind, type SavedFilter,
} from './mediaFilters.js';

export function MediaFilterControls({ orgId, all, filter, tags, onTag, onKind, onApply }: {
  orgId: string;
  /** The "every collection" value, which is not worth saving on its own. */
  all: string;
  filter: LibraryFilter;
  tags: string[];
  onTag: (tag: string) => void;
  onKind: (kind: MediaKind) => void;
  onApply: (saved: SavedFilter) => void;
}): JSX.Element {
  const { t } = useTranslation('media');
  const [saved, setSaved] = useState<SavedFilter[]>(() => readSavedFilters(orgId));
  const [name, setName] = useState('');
  const [picked, setPicked] = useState('');
  // Saved filters belong to one organization.
  useEffect(() => { setSaved(readSavedFilters(orgId)); setPicked(''); setName(''); }, [orgId]);

  const keep = (list: SavedFilter[]): boolean => {
    if (!writeSavedFilters(orgId, list)) { toast.error(t('savedFilterNotKept')); return false; }
    setSaved(list);
    return true;
  };
  const save = (): void => {
    const r = withSavedFilter(saved, name, filter, all);
    if (!r.ok) { toast.error(t(`savedFilterRefused_${r.reason}`, { max: MAX_SAVED_FILTERS })); return; }
    if (keep(r.list)) { toast.success(t('savedFilterSaved', { name: name.trim() })); setPicked(name.trim().slice(0, MAX_FILTER_NAME)); setName(''); }
  };
  const current = saved.find((s) => s.name === picked);

  return (
    <div className="u-grid u-gap-2" data-testid="media-filter-controls">
      <div className="action-bar u-gap-2 u-items-center">
        <select className="u-w-auto" aria-label={t('filterTagLabel')} value={filter.tag} onChange={(e) => onTag(e.target.value)} disabled={tags.length === 0}>
          <option value="">{tags.length === 0 ? t('filterTagNone') : t('filterTagAll')}</option>
          {tags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
        </select>
        <select className="u-w-auto" aria-label={t('filterKindLabel')} value={filter.kind} onChange={(e) => onKind(e.target.value as MediaKind)}>
          {MEDIA_KINDS.map((k) => <option key={k} value={k}>{t(`filterKind_${k}`)}</option>)}
        </select>
        {saved.length > 0 ? (
          <>
            <select
              className="u-w-auto"
              aria-label={t('savedFilterLabel')}
              value={current ? picked : ''}
              onChange={(e) => { const s = saved.find((x) => x.name === e.target.value); setPicked(s?.name ?? ''); if (s) onApply(s); }}
            >
              <option value="">{t('savedFilterChoose')}</option>
              {saved.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
            </select>
            {current ? (
              <Button variant="quiet" onClick={() => { if (keep(saved.filter((s) => s.name !== current.name))) { setPicked(''); toast.info(t('savedFilterRemoved', { name: current.name })); } }}>
                {t('savedFilterRemove', { name: current.name })}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      <form className="action-bar u-gap-2 u-items-center" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <input className="ui-input u-w-auto" aria-label={t('savedFilterNameLabel')} placeholder={t('savedFilterNamePlaceholder')} value={name} maxLength={MAX_FILTER_NAME} onChange={(e) => setName(e.target.value)} />
        <Button variant="secondary" type="submit" disabled={!name.trim()}>{t('savedFilterSave')}</Button>
        <span className="u-label-sm muted">{t('savedFilterWhere')}</span>
      </form>
    </div>
  );
}

/**
 * The folder and tag controls for knowledge documents (ADR 1250): the fields used when adding
 * and editing, the filter bar, and the chips on a card or row.
 */
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { IconButton } from '../../ui/IconButton.js';
import { FolderIcon, XIcon } from '../../ui/icons/index.js';
import {
  LABEL_LIMITS, NO_FACETS, TAG_GROUPS, filterFrom, folderTooLong, groupProblem, groupTags,
  type DocumentLabels, type FacetChoice, type LabelDraft, type LabelOptions, type TagGroup,
} from './documentLabels.js';

/** One text box per group. Added tags are removable chips rather than one comma-joined
 *  string, so a stored tag that contains a comma survives an edit. */
export function TagFields({ draft, onChange, options, disabled = false }: {
  draft: LabelDraft; onChange: (next: LabelDraft) => void; options: LabelOptions; disabled?: boolean;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const listId = useId();
  const add = (g: TagGroup): void => {
    if (groupProblem(draft, g)) return; // the field already says why
    onChange({ ...draft, tags: { ...draft.tags, [g]: groupTags(draft, g) }, typed: { ...draft.typed, [g]: '' } });
  };
  return (
    <>
      {TAG_GROUPS.map((g) => {
        const problem = groupProblem(draft, g);
        const group = t(`tagGroup_${g}`);
        return (
          <div key={g} className="u-grid u-gap-1">
            <TextField
              label={group}
              value={draft.typed[g]}
              disabled={disabled}
              placeholder={t('tagInputPlaceholder')}
              list={`${listId}-${g}`}
              error={problem ? t(problem, { max: problem === 'tagTooLong' ? LABEL_LIMITS.tagChars : LABEL_LIMITS.tagsPerGroup }) : undefined}
              onChange={(e) => onChange({ ...draft, typed: { ...draft.typed, [g]: e.target.value } })}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); add(g); } }}
            />
            <datalist id={`${listId}-${g}`}>{options.tags[g].map((tag) => <option key={tag} value={tag} />)}</datalist>
            {draft.tags[g].length > 0 ? (
              <div className="u-flex u-wrap u-gap-1">
                {draft.tags[g].map((tag) => (
                  <span key={tag} className="chip">
                    {tag}
                    <IconButton
                      className="chip-remove" icon={<XIcon size={11} />} disabled={disabled} label={t('removeTagAria', { tag, group })}
                      onClick={() => onChange({ ...draft, tags: { ...draft.tags, [g]: draft.tags[g].filter((x) => x !== tag) } })}
                    />
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export function FolderField({ draft, onChange, options, disabled = false }: {
  draft: LabelDraft; onChange: (next: LabelDraft) => void; options: LabelOptions; disabled?: boolean;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const listId = useId();
  return (
    <>
      <TextField
        label={t('folderLabel')}
        help={t('folderHelp')}
        value={draft.folder}
        disabled={disabled}
        list={listId}
        error={folderTooLong(draft) ? t('folderTooLong', { max: LABEL_LIMITS.folderChars }) : undefined}
        onChange={(e) => onChange({ ...draft, folder: e.target.value })}
      />
      <datalist id={listId}>{options.folders.map((f) => <option key={f} value={f} />)}</datalist>
    </>
  );
}

/**
 * The folder and tag filters. They narrow BOTH the search above the list and the list, so
 * they sit above both and say so. A facet is offered only where the documents have values
 * for it; a value that is chosen stays offered even if the last document with it is gone,
 * or the control would show "any" while the filter still applied.
 */
export function DocumentFacets({ choice, onChange, options }: {
  choice: FacetChoice; onChange: (next: FacetChoice) => void; options: LabelOptions;
}): JSX.Element | null {
  const { t } = useTranslation('kb');
  const withChosen = (values: string[], chosen: string): string[] => (!chosen || values.includes(chosen) ? values : [chosen, ...values]);
  const folders = withChosen(options.folders, choice.folder);
  const groups = TAG_GROUPS.map((g) => ({ g, values: withChosen(options.tags[g], choice.tags[g]) })).filter(({ values }) => values.length > 0);
  if (folders.length === 0 && groups.length === 0) return null;
  return (
    <div role="group" aria-label={t('facetGroup')}>
      <div className="filterbar">
        {folders.length > 0 ? (
          <SelectField label={t('folderLabel')} value={choice.folder} onChange={(e) => onChange({ ...choice, folder: e.target.value })}>
            <option value="">{t('facetAllFolders')}</option>
            {folders.map((f) => <option key={f} value={f}>{f}</option>)}
          </SelectField>
        ) : null}
        {groups.map(({ g, values }) => (
          <SelectField key={g} label={t(`tagGroup_${g}`)} value={choice.tags[g]} onChange={(e) => onChange({ ...choice, tags: { ...choice.tags, [g]: e.target.value } })}>
            <option value="">{t('facetAny')}</option>
            {values.map((v) => <option key={v} value={v}>{v}</option>)}
          </SelectField>
        ))}
        {filterFrom(choice) ? <Button variant="quiet" size="sm" onClick={() => onChange(NO_FACETS)}>{t('clearFacets')}</Button> : null}
      </div>
      <p className="u-label-sm muted u-m-0">{t('facetHelp')}</p>
    </div>
  );
}

const SHOWN_ON_CARD = 4;

/** The folder and tags of one document. A card shows the first few and counts the rest. */
export function LabelChips({ labels, all = false }: { labels: DocumentLabels; all?: boolean }): JSX.Element {
  const { t } = useTranslation('kb');
  const tags = TAG_GROUPS.flatMap((g) => (labels.tags?.[g] ?? []).map((tag) => ({ g, tag })));
  const shown = all ? tags : tags.slice(0, SHOWN_ON_CARD);
  const hidden = tags.slice(shown.length);
  return (
    <>
      {labels.folder ? <span className="chip" title={t('folderLabel')}><FolderIcon size={12} /> <span className="sr-only">{t('folderLabel')}: </span>{labels.folder}</span> : null}
      {shown.map(({ g, tag }) => (
        <span key={`${g}:${tag}`} className="chip chip--muted" title={t(`tagGroup_${g}`)}><span className="sr-only">{t(`tagGroup_${g}`)}: </span>{tag}</span>
      ))}
      {hidden.length > 0 ? <span className="chip chip--muted" title={hidden.map(({ tag }) => tag).join(', ')}>{t('moreTags', { count: hidden.length })}</span> : null}
    </>
  );
}

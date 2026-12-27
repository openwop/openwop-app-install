/**
 * Comments on a page and on its sections (ADR-1317 D6, PAG-16): the shared
 * `CommentsPanel` in a dialog, with a choice of what to show.
 *
 *  - "All comments" lists every thread, each saying what it is pinned to, so a
 *    comment whose section is gone is never missing from the page.
 *  - A section lists its own threads; a new comment there is pinned to it at the
 *    saved version.
 *  - "On a section that was removed" appears while such threads exist. They can be
 *    read, answered and resolved; nothing new can be pinned there.
 */
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../../ui/Modal.js';
import { StateCard } from '../../ui/StateCard.js';
import { SaveIcon } from '../../ui/icons/index.js';
import { CommentsPanel } from '../comments/CommentsPanel.js';
import type { Comment, CommentAnchor } from '../comments/commentsClient.js';
import { pinnedSectionOf } from './usePageComments.js';

export interface CommentableSection {
  sectionId: string;
  /** Its position and heading, as the Sections menu shows it. */
  name: string;
  /** False for a section added since the last save: the server does not know it yet. */
  saved: boolean;
}

const ALL = 'all';
const REMOVED = 'removed';

export function PageComments({ orgId, pageId, version, sections, thread, openAt, onThread, onClose }: {
  orgId: string;
  pageId: string;
  /** The saved version a new pin is made on. */
  version: number;
  sections: readonly CommentableSection[];
  /** The page's thread as last read; `null` while unknown. */
  thread: readonly Comment[] | null;
  /** `all`, or the section to open on. */
  openAt: string;
  onThread: (comments: Comment[]) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation(['comments']);
  const [chosen, setChosen] = useState(openAt);
  const names = useMemo(() => new Map(sections.map((s) => [s.sectionId, s.name])), [sections]);
  const isRemoved = useCallback((c: Comment): boolean => {
    const id = pinnedSectionOf(c);
    return id !== null && !names.has(id);
  }, [names]);

  const roots = (thread ?? []).filter((c) => !c.parentId);
  const openIn = (match: (c: Comment) => boolean): number => roots.filter((c) => c.status === 'open' && match(c)).length;
  const option = (name: string, open: number): string => (open > 0 ? t('commentsOptionOpen', { name, open }) : name);
  const hasRemoved = roots.some(isRemoved);

  const section = sections.find((s) => s.sectionId === chosen);
  const showing = section ? section.sectionId : chosen === REMOVED ? REMOVED : ALL;

  const filter = useCallback((c: Comment): boolean => (
    showing === ALL ? true : showing === REMOVED ? isRemoved(c) : pinnedSectionOf(c) === showing
  ), [showing, isRemoved]);
  const anchor = useMemo<CommentAnchor | undefined>(() => (
    showing === ALL || showing === REMOVED ? undefined : { subjectVersion: String(version), target: { kind: 'element', sectionId: showing } }
  ), [showing, version]);
  const pinLabel = useCallback((c: Comment): string | null => {
    const id = pinnedSectionOf(c);
    if (id === null || !c.anchor) return null;
    const name = names.get(id);
    return name === undefined
      ? t('pinnedToRemoved', { version: c.anchor.subjectVersion })
      : t('pinnedTo', { section: name, version: c.anchor.subjectVersion });
  }, [names, t]);

  return (
    <Modal label={t('pageCommentsTitle')} onClose={onClose} showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{t('pageCommentsTitle')}</h2>
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('commentsShow')}</span>
          <select value={showing} aria-label={t('commentsShow')} onChange={(e) => setChosen(e.target.value)}>
            <option value={ALL}>{option(t('commentsShowAll'), openIn(() => true))}</option>
            {sections.map((s) => (
              <option key={s.sectionId} value={s.sectionId}>{option(s.name, openIn((c) => pinnedSectionOf(c) === s.sectionId))}</option>
            ))}
            {hasRemoved || showing === REMOVED ? <option value={REMOVED}>{option(t('commentsShowRemoved'), openIn(isRemoved))}</option> : null}
          </select>
        </label>
        {showing === REMOVED ? <p className="muted u-m-0">{t('removedSectionNote')}</p> : null}
        {section && !section.saved ? (
          <StateCard icon={<SaveIcon />} title={t('sectionUnsavedTitle')} body={t('sectionUnsavedBody')} />
        ) : (
          <CommentsPanel
            orgId={orgId}
            resourceType="cms_page"
            resourceId={pageId}
            anchor={anchor}
            filter={filter}
            composer={showing !== REMOVED}
            composerLabel={section ? t('addCommentSection', { section: section.name }) : t('addCommentPage')}
            emptyBody={section ? t('noCommentsSection') : showing === REMOVED ? t('noCommentsRemoved') : undefined}
            pinLabel={pinLabel}
            onThread={onThread}
          />
        )}
      </div>
    </Modal>
  );
}

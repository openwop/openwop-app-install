/**
 * ADR 1368 D1–D3 — the one chat beside the open page, and the changes it suggested.
 *
 * This is NOT a chat: the shared `EmbeddedChatPanel` is. This file owns the panel around
 * it, which page and which text the conversation is about, and the review of suggestions.
 * The assistant writes nothing here; accepting is a save of the page by this person.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmbeddedChatPanel } from '../../chat/EmbeddedChatPanel.js';
import { Button } from '../../ui/Button.js';
import { IconButton } from '../../ui/IconButton.js';
import { Notice } from '../../ui/Notice.js';
import { XIcon } from '../../ui/icons/index.js';
import { CmsApiError, type Page, type Section } from './cmsClient.js';
import { fieldName, lastKey } from '../cms-fields/fieldNames.js';
import { ProposalReview, type SuggestedChange } from './ProposalReview.js';
import { decideProposal, listProposals, type PageProposal, type PageProposals, type ProposalItem } from './proposalClient.js';
import { sectionLabel } from './sectionLabel.js';

/** The text or section the person last chose on the page. */
export interface PagePart { sectionId: string; path?: string | undefined }
/** `sec:1#heading`: read by the server, which looks the text up itself. */
export const partOf = (p: PagePart | null): string | undefined => (p ? (p.path ? `${p.sectionId}#${p.path}` : p.sectionId) : undefined);

const text = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 1));

export function PageAssistant({ agentId, orgId, page, sections, selected, unsavedLive, save, onPage, onClose, errorMessage }: {
  agentId: string;
  orgId: string;
  page: Page;
  sections: readonly Section[];
  selected: PagePart | null;
  /** The page is live and has edits nobody saved. Saving would show them to visitors, so
   *  only the person does that, never this panel. */
  unsavedLive: boolean;
  /** Save what is on screen. False when it was not saved. */
  save: () => Promise<boolean>;
  /** The page as saved after a change was accepted. */
  onPage: (page: Page) => void;
  onClose: () => void;
  errorMessage: (e: unknown) => string;
}): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const { pageId } = page;
  const [found, setFound] = useState<PageProposals | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  const [reads, setReads] = useState(0);
  const again = useCallback(() => setReads((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    void listProposals(orgId, pageId)
      .then((r) => { if (live) { setFound((was) => ({ ...r, ...(was?.conversationId ? { conversationId: was.conversationId } : {}) })); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId, pageId, reads, page.version]);

  const nameOf = (id: string): string => {
    const s = sections.find((x) => x.sectionId === id);
    return s ? sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type }) : t('proposalGoneSection');
  };
  const place = (after: string | undefined): string => (after === undefined ? t('proposalAtEnd') : after === '' ? t('proposalAtStart') : t('proposalAfter', { section: nameOf(after) }));
  const words = (data: Record<string, unknown>): string => Object.entries(data).map(([k, v]) => `${fieldName(t, k)}: ${text(v)}`).join('\n');
  const shown = (i: ProposalItem): SuggestedChange => {
    const rest = { id: i.id, reason: i.reason, outOfDate: i.outOfDate };
    if (i.kind === 'field') return { ...rest, where: t('agentUndoWhere', { section: nameOf(i.sectionId), field: fieldName(t, lastKey(i.path)) }), from: text(i.from), to: text(i.to) };
    if (i.kind === 'add') return { ...rest, where: t('proposalAdd', { type: t(`sectionType_${i.section.type}`, { defaultValue: i.section.type }) }), from: '', to: `${place(i.afterSectionId)}\n${words(i.section.data)}` };
    if (i.kind === 'move') return { ...rest, where: t('proposalMove', { section: nameOf(i.sectionId) }), from: '', to: place(i.afterSectionId) };
    return { ...rest, where: t('proposalRemove', { section: nameOf(i.sectionId) }), from: words(i.from), to: '' };
  };

  const decide = async (p: PageProposal, accept: string[], reject: string[]): Promise<void> => {
    setBusy(true); setProblem(null);
    try {
      // What is typed goes first, so an accepted change is checked against it.
      if (accept.length > 0 && unsavedLive) { setProblem(t('proposalLiveUnsaved')); return; }
      if (accept.length > 0 && !(await save())) { setProblem(t('proposalSaveFirst')); return; }
      const done = await decideProposal(orgId, pageId, p.proposalId, accept, reject);
      if (accept.length > 0) onPage(done.page);
      again();
    } catch (e) {
      const why = e instanceof CmsApiError ? e.details?.reason : undefined;
      setProblem(why === 'out_of_date' ? t('proposalChangedSince') : why === 'overlap' ? t('proposalOverlap') : errorMessage(e));
      again();
    } finally {
      setBusy(false);
    }
  };

  const open = (found?.proposals ?? []).map((p) => ({ p, changes: p.items.filter((i) => i.state === 'open').map(shown) })).filter((x) => x.changes.length > 0);
  const part = partOf(selected);
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes the panel from anywhere inside it; the close button is the control
    <aside
      className="cms-assistant surface-card u-flex u-flex-col u-minh-0 u-gap-2"
      aria-labelledby="cms-assistant-title"
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); onClose(); } }}
    >
      <div className="u-flex u-items-center u-gap-2">
        <h2 id="cms-assistant-title" ref={heading} tabIndex={-1} className="u-m-0 u-fs-14 u-flex-1">{t('assistantTitle')}</h2>
        <IconButton label={t('assistantClose')} icon={<XIcon size={16} />} onClick={onClose} />
      </div>
      <p className="u-label-sm u-m-0">{selected ? t('assistantAbout', { part: `${nameOf(selected.sectionId)}${selected.path ? ` · ${fieldName(t, lastKey(selected.path))}` : ''}` }) : t('assistantAboutPage')}</p>
      {failed ? (
        <Notice variant="error" announce={t('proposalLoadFailed')} actions={<Button variant="quiet" size="sm" onClick={again}>{t('common:retry')}</Button>}>{t('proposalLoadFailed')}</Notice>
      ) : null}
      {problem ? <Notice variant="error" announce={problem}>{problem}</Notice> : null}
      {open.length > 0 ? (
        <div className="cms-assistant-suggestions u-grid u-gap-2">
          {open.map(({ p, changes }) => (
            <ProposalReview key={p.proposalId} label={t('aiProposalLabel')} hint={t(page.status === 'published' ? 'proposalHintLive' : 'proposalHint')} summary={p.summary} changes={changes} busy={busy} onDecide={(a, r) => void decide(p, a, r)} />
          ))}
        </div>
      ) : null}
      {/* Which conversation to open is known only once the page's suggestions were read. */}
      {found || failed ? (
        <EmbeddedChatPanel
          key={pageId}
          agentId={agentId}
          persist
          {...(found?.conversationId ? { conversationId: found.conversationId } : {})}
          contextLabel={t('assistantCanSee')}
          focus={{ kind: 'cms.page', id: pageId, label: t('assistantCanSeePage'), ...(part ? { part } : {}) }}
          beforeSend={async () => (unsavedLive ? { ok: false, reason: t('proposalLiveUnsaved') } : (await save()) ? { ok: true } : { ok: false, reason: t('proposalSaveFirst') })}
          onTurnSettled={again}
          composerPlaceholder={t('assistantPlaceholder')}
          renderEmptyState={(send) => (
            <div className="u-grid u-gap-2">
              <p className="u-label-sm u-m-0">{t('assistantWelcome')}</p>
              {(['assistantExample1', 'assistantExample2', 'assistantExample3'] as const).map((k) => (
                <Button key={k} variant="secondary" size="sm" onClick={() => send(t(k))}>{t(k)}</Button>
              ))}
            </div>
          )}
        />
      ) : null}
    </aside>
  );
}

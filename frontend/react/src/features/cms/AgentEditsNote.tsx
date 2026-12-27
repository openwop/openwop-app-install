/**
 * ADR 1368 D4/D5 — says that an agent or a workflow wrote part of this section, and
 * offers to put back what one run changed anywhere on the page. Undoing only edits the
 * open page: the person sees the result and it saves like any other edit. A field that
 * somebody changed after the run starts unticked, so their work is not lost by default.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { formatDateTime } from '../../i18n/format.js';
import { getAgentRunChanges, type AgentRunChange, type AgentRunChanges, type Section } from './cmsClient.js';
import { applyAgentUndo } from './agentUndo.js';
import { sectionLabel } from './sectionLabel.js';
import './cmsEditor.css';

const idOf = (c: AgentRunChange): string => `${c.sectionId} ${c.locale ?? ''} ${c.field}`;
const shortText = (v: unknown): string => {
  const text = typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
};

export function AgentEditsNote({ orgId, pageId, section, sections, onUndo }: {
  orgId: string;
  pageId: string;
  section: Section;
  sections: readonly Section[];
  onUndo: (sections: Section[]) => void;
}): JSX.Element | null {
  const { t } = useTranslation('cms');
  const [found, setFound] = useState<AgentRunChanges | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [state, setState] = useState<'idle' | 'loading' | 'nothing' | 'failed'>('idle');
  const latest = section.agentEdits?.[section.agentEdits.length - 1];
  if (!latest) return null;

  const open = async (runId: string): Promise<void> => {
    setState('loading');
    try {
      const next = await getAgentRunChanges(orgId, pageId, runId);
      if (!next || next.changes.length === 0) { setState('nothing'); return; }
      setFound(next);
      setPicked(new Set(next.changes.filter((c) => !c.editedSince).map(idOf)));
      setState('idle');
    } catch {
      setState('failed');
    }
  };
  const toggle = (id: string): void => setPicked((p) => {
    const next = new Set(p);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const where = (c: AgentRunChange): string => {
    const s = sections.find((x) => x.sectionId === c.sectionId);
    const name = s ? sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type }) : '';
    const field = c.field; // the same name Compare shows
    return c.locale ? t('agentUndoWhereLocale', { section: name, field, locale: c.locale }) : t('agentUndoWhere', { section: name, field });
  };
  const runId = latest.runId;

  return (
    <div className="u-grid u-gap-1">
      <div className="u-flex u-gap-2 u-items-center u-wrap">
        <span className="chip chip--ai">{t(latest.source === 'accepted' ? 'agentAcceptedChip' : 'agentEditedChip')}</span>
        <span className="u-label-sm">{formatDateTime(latest.at)}</span>
        {runId ? <Button variant="quiet" className="u-w-auto" loading={state === 'loading'} onClick={() => void open(runId)}>{t('agentUndo')}</Button> : null}
      </div>
      {state === 'nothing' ? <Notice variant="info" announce={t('agentUndoNothing')}>{t('agentUndoNothing')}</Notice> : null}
      {state === 'failed' ? <Notice variant="error" announce={t('agentUndoFailed')}>{t('agentUndoFailed')}</Notice> : null}
      {found ? (
        <Modal onClose={() => setFound(null)} label={t('agentUndoTitle')} className="surface-card hire-modal" showClose describedBy="cms-agent-undo-lede">
          <div className="u-grid u-gap-3">
            <h2 className="u-fs-16 u-m-0">{t('agentUndoTitle')}</h2>
            <p id="cms-agent-undo-lede" className="u-label-sm u-m-0">
              {found.agentName ? t('agentUndoLedeNamed', { agent: found.agentName }) : t('agentUndoLede')}
            </p>
            <ul role="list" className="cms-check-list">
              {found.changes.map((c) => (
                <li key={idOf(c)}>
                  <label className="u-flex u-gap-2 u-items-start">
                    <input type="checkbox" className="u-w-auto" checked={picked.has(idOf(c))} onChange={() => toggle(idOf(c))} />
                    <span className="u-grid u-gap-1 u-flex-1">
                      {where(c)}{c.editedSince ? <span><span className="chip chip--warning">{t('agentUndoEditedSince')}</span></span> : null}
                      <span className="u-label-sm">{shortText(c.before) ? t('agentUndoBefore', { text: shortText(c.before) }) : t('agentUndoBeforeEmpty')}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="action-bar">
              <span className="u-flex-1" />
              <Button variant="quiet" onClick={() => setFound(null)}>{t('checkCancel')}</Button>
              <Button variant="primary" disabled={picked.size === 0} onClick={() => { onUndo(applyAgentUndo(sections, found.changes.filter((c) => picked.has(idOf(c))))); setFound(null); }}>
                {t('agentUndoApply', { count: picked.size })}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

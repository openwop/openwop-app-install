/**
 * ADR 1283 (Campaign Studio KNO-03) — under the document reader: the document's headings,
 * tables and the statements that carry a figure, each with its page, and a way to correct
 * the text.
 *
 * It loads when opened (a document is usually opened to read it). Figures are found by
 * pattern, not by a model, and the panel says so: they are there to be checked.
 *
 * A correction replaces an exact passage of the stored text, against the revision the
 * panel read. The figure's own sentence is the passage when correcting a figure; any
 * passage can be corrected with the "Correct a passage" form. Both open in the shared
 * form dialog (`ui/CreateDialog`, issue 5921), so the panel itself holds no form. A refusal
 * says why in the user's words, inside the dialog, which stays open with the person's text:
 * the document changed (reload), the passage is no longer there, or it appears more than
 * once (include more of the text around it). After a correction the reader and the panel
 * re-read.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Field } from '../../ui/Field.js';
import { InlineState } from '../../ui/InlineState.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { toast } from '../../ui/toast.js';
import { formatDate, formatNumber } from '../../i18n/format.js';
import { KbCorrectionError, correctDocument, getDocumentStructure, type CorrectionEdit, type DocumentStructure } from './kbClient.js';

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; s: DocumentStructure };
/** What is being corrected: one figure (by its index) or a free passage. */
type Editing = { kind: 'fact'; index: number; text: string } | { kind: 'passage'; find: string; replace: string };

export function DocumentStructurePanel({ orgId, collectionId, documentId, canCorrect, onCorrected }: {
  orgId: string; collectionId: string; documentId: string;
  /** Write access in the org and an unmanaged collection. */
  canCorrect: boolean;
  /** The reader re-reads the text. */
  onCorrected: () => void;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const [editing, setEditing] = useState<Editing | null>(null);
  const seq = useRef(0);

  const read = useCallback(() => {
    const mine = ++seq.current;
    setLoad((cur) => (cur.kind === 'ready' ? cur : { kind: 'loading' }));
    getDocumentStructure(orgId, collectionId, documentId)
      .then((s) => { if (seq.current === mine) setLoad({ kind: 'ready', s }); })
      .catch(() => { if (seq.current === mine) setLoad({ kind: 'failed' }); });
  }, [orgId, collectionId, documentId]);
  useEffect(() => { seq.current++; setLoad({ kind: 'idle' }); setEditing(null); }, [orgId, collectionId, documentId]);

  /** Resolves on success (the dialog closes); throws the refusal in words (the dialog
   *  stays open with it, announced). */
  const save = async (edit: CorrectionEdit, revision: number): Promise<void> => {
    try {
      const r = await correctDocument(orgId, collectionId, documentId, [edit], revision);
      toast.success(t('structureCorrected', { revision: r.document.revision ?? revision + 1 }));
      read();
      onCorrected();
    } catch (err) {
      const reason = err instanceof KbCorrectionError ? err.reason : undefined;
      if (reason === 'revision_conflict') read();
      throw new Error(
        reason === 'revision_conflict' ? t('structureConflict')
          : reason === 'edit_not_found' ? t('structureNotFound')
            : reason === 'edit_ambiguous' ? t('structureAmbiguous')
              : reason === 'edit_empties' ? t('structureEmpties')
                : err instanceof KbCorrectionError && err.status === 403 ? t('structureNoAccess')
                  : t('structureSaveFailed'),
      );
    }
  };

  const header = (
    <header className="u-flex u-items-center u-gap-2">
      <h3 id={`kb-structure-${documentId}`} className="u-label-sm u-m-0">{t('structureHeading')}</h3>
      {load.kind === 'idle' ? (
        <Button variant="secondary" size="sm" className="u-ml-auto" onClick={() => { setLoad({ kind: 'loading' }); read(); }}>{t('structureOpen')}</Button>
      ) : null}
    </header>
  );

  if (load.kind !== 'ready') {
    return (
      <section className="surface-card u-flex u-flex-col u-gap-2 u-p-3" aria-labelledby={`kb-structure-${documentId}`}>
        {header}
        {load.kind === 'idle' ? <p className="u-m-0 u-fs-12 muted">{t('structureIdleHint')}</p>
          : load.kind === 'loading' ? <InlineState kind="loading" message={t('structureLoading')} />
            : <InlineState kind="failed" message={t('structureFailed')} announce={t('structureFailed')} announcePolite action={<Button variant="quiet" size="sm" onClick={read}>{t('common:retry')}</Button>} />}
      </section>
    );
  }
  const { s } = load;
  const pageLabel = (page?: number): string | null => (page ? t('structurePage', { page }) : null);

  return (
    <section className="surface-card u-flex u-flex-col u-gap-3 u-p-3" aria-labelledby={`kb-structure-${documentId}`}>
      {header}
      <p className="u-m-0 u-fs-12 muted">
        {s.pages ? t('structurePages', { count: s.pages, n: formatNumber(s.pages) }) : t('structureNoPages')}
        {' · '}{t('structureRevision', { revision: s.revision })}
        {s.corrected ? <> · <span className="chip chip--muted">{t('structureCorrectedChip', { count: s.corrected.count, when: formatDate(s.corrected.lastAt) })}</span></> : null}
      </p>
      {s.truncated ? <p className="u-m-0 u-fs-12 muted">{t('structureTruncated', { headings: s.truncated.headings, tables: s.truncated.tables, facts: s.truncated.facts })}</p> : null}

      <div>
        <h4 className="u-fs-13 u-m-0">{t('structureHeadings', { count: s.headings.length })}</h4>
        {s.headings.length === 0 ? <p className="u-m-0 u-fs-12 muted">{t('structureNoHeadings')}</p> : (
          <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-1" aria-label={t('structureHeadings', { count: s.headings.length })}>
            {s.headings.map((h, i) => (
              <li key={i} className="u-fs-13" data-heading-level={h.level}>
                {'— '.repeat(Math.max(0, h.level - 1))}{h.text}{pageLabel(h.page) ? <span className="muted"> · {pageLabel(h.page)}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className="u-fs-13 u-m-0">{t('structureTables', { count: s.tables.length })}</h4>
        {s.tables.length === 0 ? <p className="u-m-0 u-fs-12 muted">{t('structureNoTables')}</p> : s.tables.map((tb, i) => (
          <figure key={i} className="u-m-0 u-mt-1">
            <figcaption className="u-fs-12 muted">{[tb.heading, pageLabel(tb.page)].filter(Boolean).join(' · ') || t('structureTableN', { n: i + 1 })}</figcaption>
            <table className="data-table" aria-label={tb.heading ? t('structureTableUnder', { heading: tb.heading }) : t('structureTableN', { n: i + 1 })}>
              <thead><tr>{tb.rows[0]?.map((c, j) => <th key={j} scope="col">{c}</th>)}</tr></thead>
              <tbody>{tb.rows.slice(1).map((r, k) => <tr key={k}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
            </table>
            {tb.truncated ? <p className="u-m-0 u-fs-12 muted">{t('structureTableTruncated')}</p> : null}
          </figure>
        ))}
      </div>

      <div>
        <h4 className="u-fs-13 u-m-0">{t('structureFacts', { count: s.facts.length })}</h4>
        <p className="u-m-0 u-fs-12 muted">{t('structureFactsHint')}</p>
        {s.facts.length === 0 ? <p className="u-m-0 u-fs-12 muted">{t('structureNoFacts')}</p> : (
          <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-2 u-mt-1">
            {s.facts.map((f, i) => (
              <li key={i} className="u-fs-13" data-fact={i}>
                <div>{f.text}</div>
                <div className="u-flex u-gap-1 u-items-center u-wrap u-fs-12 muted">
                  {f.kinds.map((k) => <span key={k} className="chip">{t(`structureKind_${k}`)}</span>)}
                  {[f.heading, pageLabel(f.page)].filter(Boolean).join(' · ')}
                  {canCorrect && !(editing?.kind === 'fact' && editing.index === i) ? (
                    <Button variant="quiet" size="sm" aria-label={t('structureCorrectFact', { n: i + 1 })} onClick={() => setEditing({ kind: 'fact', index: i, text: f.text })}>{t('structureCorrect')}</Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {canCorrect && editing?.kind !== 'passage' ? (
        <div><Button variant="quiet" size="sm" onClick={() => setEditing({ kind: 'passage', find: '', replace: '' })}>{t('structurePassageOpen')}</Button></div>
      ) : null}
      {canCorrect && editing?.kind === 'fact' ? (() => {
        const find = s.facts[editing.index]?.text ?? '';
        return (
          <CreateDialog
            title={t('structureCorrectFact', { n: editing.index + 1 })}
            submitLabel={t('structureSave')}
            canSubmit={!!find && editing.text !== find}
            errorFallback={t('structureSaveFailed')}
            onSubmit={() => save({ find, replace: editing.text }, s.revision)}
            onClose={() => setEditing(null)}
          >
            <p className="u-m-0 u-fs-13">{find}</p>
            <Field label={t('structureCorrectedText')}>
              {(w) => <textarea {...w} className="ui-input" rows={3} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />}
            </Field>
          </CreateDialog>
        );
      })() : null}
      {canCorrect && editing?.kind === 'passage' ? (
        <CreateDialog
          title={t('structurePassageHeading')}
          submitLabel={t('structureSave')}
          canSubmit={!!editing.find && editing.find !== editing.replace}
          errorFallback={t('structureSaveFailed')}
          onSubmit={() => save({ find: editing.find, replace: editing.replace }, s.revision)}
          onClose={() => setEditing(null)}
        >
          <Field label={t('structurePassageFind')} help={t('structurePassageFindHelp')}>
            {(w) => <textarea {...w} className="ui-input" rows={3} value={editing.find} onChange={(e) => setEditing({ ...editing, find: e.target.value })} />}
          </Field>
          <Field label={t('structurePassageReplace')}>
            {(w) => <textarea {...w} className="ui-input" rows={3} value={editing.replace} onChange={(e) => setEditing({ ...editing, replace: e.target.value })} />}
          </Field>
        </CreateDialog>
      ) : null}
      {canCorrect ? <p className="u-m-0 u-fs-12 muted">{t('structureResyncNote')}</p> : null}
    </section>
  );
}

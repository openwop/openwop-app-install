/**
 * ADR-1347 D2 — review a channel draft item by item, before the gate.
 *
 * A reviewer rejects one item, or several at once with one reason, or reconsiders one.
 * Each verdict is recorded when clicked. The gate still decides the draft: approving it
 * publishes what was not rejected. The server says which items will be left out and why;
 * this list never works that out for itself. ADR 1347 D4: a rejection carries the draft's
 * labels, so the bank line says what the draft was written for. D10: when the run has
 * ended, an item that is not rejected offers "More like this", which starts a new run
 * from that one item (the server reads the item itself; only its path is sent).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { CheckboxField, SelectField, TextField } from '../../ui/Field.js';
import { REJECT_REASONS, recordDraftVerdicts, type ChannelLabels, type DraftItem, type DraftVerdict, type RejectReason } from './progressClient.js';

const PREVIEW_CHARS = 140;
const BATCH_MAX = 100;
const preview = (text: string): string => { const one = text.replace(/\s+/g, ' ').trim(); return one.length > PREVIEW_CHARS ? `${one.slice(0, PREVIEW_CHARS - 1)}…` : one; };

export function DraftItemReview({ orgId, channel, items, onRecorded, labels, onMoreLikeThis }: {
  orgId: string; channel: string; items: readonly DraftItem[];
  /** Reads the draft again; rejects when it cannot. */
  onRecorded: () => Promise<void>;
  /** ADR 1347 D4 — what the draft was written for; kept on a rejected line. */
  labels?: ChannelLabels;
  /** ADR 1347 D10 — start a new run from one item (only for an ended run); rejects on refusal. */
  onMoreLikeThis?: (item: DraftItem) => Promise<void>;
}): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [reason, setReason] = useState<RejectReason | ''>('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ failed: boolean; text: string } | null>(null);
  const chosen = items.filter((it) => !it.leftOut && picked.has(it.path)).slice(0, BATCH_MAX);

  const send = async (verdicts: DraftVerdict[]): Promise<void> => {
    setBusy(true); setMessage(null);
    try {
      const failed = await recordDraftVerdicts(orgId, verdicts);
      setPicked(new Set());
      if (failed === 0) { setReason(''); setNote(''); }
      setMessage(failed > 0 ? { failed: true, text: t('itemReviewSomeFailed', { count: failed }) } : { failed: false, text: t('itemReviewSaved') });
      try { await onRecorded(); } catch { setMessage({ failed: true, text: t('itemReviewReadFailed') }); }
    } catch { setMessage({ failed: true, text: t('itemReviewFailed') }); } finally { setBusy(false); }
  };
  const reject = (): void => {
    if (!reason) return;
    const why = note.trim();
    const kept = labels && Object.keys(labels).length > 0 ? { labels } : {};
    void send(chosen.map((it) => ({ text: it.text, format: channel, verdict: 'reject' as const, reasonCode: reason, ...(why ? { note: why } : {}), ...kept })));
  };
  const more = async (it: DraftItem): Promise<void> => {
    if (!onMoreLikeThis) return;
    setBusy(true); setMessage(null);
    try { await onMoreLikeThis(it); } catch (e) {
      setMessage({ failed: true, text: e instanceof Error && e.message ? e.message : t('itemMoreFailed') });
    } finally { setBusy(false); }
  };
  const toggle = (path: string, on: boolean): void => setPicked((was) => { const next = new Set(was); if (on) next.add(path); else next.delete(path); return next; });

  return (
    <div className="u-grid u-gap-2" role="group" aria-label={t('itemReviewTitle')} data-testid="item-review">
      <span className="u-fw-600 u-fs-13">{t('itemReviewTitle')}</span>
      <p className="u-m-0 u-fs-13 u-text-muted">{t('itemReviewHelp')}</p>
      <ul className="u-list-plain u-grid u-gap-2 u-m-0">
        {items.map((it) => (
          <li key={it.path} data-testid={`item-${it.path}`}>
            {it.leftOut ? (
              <div className="u-grid u-gap-1">
                <div className="u-flex u-flex-wrap u-items-center u-gap-2">
                  <span className="chip chip--danger">{t('itemRejected')}</span>
                  <span className="u-fs-13">{preview(it.text)}</span>
                </div>
                <p className="u-m-0 u-fs-13 u-text-muted">
                  {t(`rejectReason_${it.leftOut.reasonCode}`, { defaultValue: t('rejectReason_other') })}
                  {it.leftOut.note ? <> · {it.leftOut.note}</> : null}
                </p>
                {it.leftOut.line ? <p className="u-m-0 u-fs-13">{t('itemRejectedLine', { line: it.leftOut.line })}</p> : null}
                {!it.leftOut.line && it.leftOut.reasonCode !== 'rejected_after_draft' ? (
                  <div><Button size="sm" variant="quiet" disabled={busy} aria-label={t('itemReconsiderOne', { item: preview(it.text) })} onClick={() => void send([{ text: it.text, format: channel, verdict: 'reconsider' }])}>{t('itemReconsider')}</Button></div>
                ) : null}
              </div>
            ) : (
              <div className="u-flex u-flex-wrap u-items-center u-gap-2">
                <CheckboxField label={preview(it.text)} checked={picked.has(it.path)} disabled={busy} onChange={(e) => toggle(it.path, e.target.checked)} />
                {onMoreLikeThis ? (
                  <Button size="sm" variant="quiet" disabled={busy} aria-label={t('itemMoreLikeThisOne', { item: preview(it.text) })} onClick={() => void more(it)}>{t('itemMoreLikeThis')}</Button>
                ) : null}
              </div>
            )}
            {it.text.length > PREVIEW_CHARS ? <details className="u-fs-13"><summary>{t('itemReadAll')}</summary><p className="u-m-0 u-prewrap">{it.text}</p></details> : null}
          </li>
        ))}
      </ul>
      {chosen.length > 0 ? (
        <div className="u-grid u-gap-2">
          <SelectField label={t('rejectReasonLabel')} required value={reason} disabled={busy} onChange={(e) => setReason(REJECT_REASONS.find((r) => r === e.target.value) ?? '')}>
            <option value="">{t('rejectReasonChoose')}</option>
            {REJECT_REASONS.map((r) => <option key={r} value={r}>{t(`rejectReason_${r}`)}</option>)}
          </SelectField>
          <TextField label={t('rejectNoteLabel')} help={t('rejectNoteHelp')} value={note} maxLength={200} disabled={busy} onChange={(e) => setNote(e.target.value)} />
          <div><Button size="sm" variant="secondary" disabled={busy || !reason} onClick={reject}>{t('itemRejectChosen', { count: chosen.length })}</Button></div>
        </div>
      ) : null}
      {message ? <p className="u-m-0 u-fs-13" role={message.failed ? 'alert' : 'status'}>{message.text}</p> : null}
    </div>
  );
}

/**
 * Campaign Studio BRD-02 (ADR 1291) — import brand rules from a guide or website.
 *
 * The person gives a website address or a guide file. The server reads it, asks the
 * AI for rules, and keeps only rules whose quote appears in the source. This dialog
 * lists every rule waiting for review with the passage it came from and where that
 * passage is, and the person accepts or rejects each one. Nothing reaches the brand
 * until it is accepted; an accept is an ordinary brand edit (audited, lock-checked).
 *
 * "Accept all" runs the accepts one at a time and stops at the first failure, so a
 * refusal (a lock, a full list) is shown rather than skipped.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { TextField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import {
  IMPORT_FILE_ACCEPT, IMPORT_FILE_MAX_BYTES, decideBrandRuleProposal, fileToBase64, importBrandRules, listBrandRuleProposals,
  type Brand, type BrandImportResult, type BrandRuleProposal,
} from './brandClient.js';

type Mode = 'url' | 'file';

export function BrandImportDialog({ brand, onClose, onBrandChanged }: { brand: Brand; onClose: () => void; onBrandChanged?: (b: Brand) => void }): JSX.Element {
  const { t } = useTranslation('brand');
  const [mode, setMode] = useState<Mode>('url');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // 'import' | 'all' | a proposal id
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<BrandRuleProposal[] | null>(null);
  const [last, setLast] = useState<BrandImportResult | null>(null);
  const [decided, setDecided] = useState({ accepted: 0, rejected: 0 });

  const message = useCallback((e: unknown, fallback: string): string => {
    const status = (e as { status?: number }).status;
    if (status === 404) return t('importGone');
    if (status === 503) return t('importNoAi');
    return (e instanceof Error && e.message) || fallback;
  }, [t]);

  useEffect(() => {
    let live = true;
    listBrandRuleProposals(brand.id, 'pending')
      .then((rows) => { if (live) setPending(rows); })
      .catch((e: unknown) => { if (live) { setPending([]); setError(message(e, t('importLoadFailed'))); } });
    return () => { live = false; };
  }, [brand.id, message, t]);

  const tooBig = !!file && file.size > IMPORT_FILE_MAX_BYTES;
  const canImport = busy === null && (mode === 'url' ? /^https?:\/\/\S+$/i.test(url.trim()) : !!file && !tooBig);

  const runImport = async (): Promise<void> => {
    if (!canImport) return;
    setBusy('import');
    setError(null);
    try {
      const source = mode === 'url'
        ? { url: url.trim() }
        : { fileName: file!.name, contentType: file!.type || (file!.name.toLowerCase().endsWith('.md') ? 'text/markdown' : 'text/plain'), contentBase64: await fileToBase64(file!) };
      const out = await importBrandRules(brand.id, source);
      setLast(out);
      setPending((cur) => [...out.proposals, ...(cur ?? [])]);
    } catch (e) {
      setError(message(e, t('importFailed')));
    } finally {
      setBusy(null);
    }
  };

  /** One decision; `false` when it failed (the error is shown and the row stays). */
  const decide = async (p: BrandRuleProposal, decision: 'accept' | 'reject'): Promise<boolean> => {
    try {
      const out = await decideBrandRuleProposal(brand.id, p.id, decision);
      setPending((cur) => (cur ?? []).filter((x) => x.id !== p.id));
      setDecided((d) => (decision === 'accept' ? { ...d, accepted: d.accepted + 1 } : { ...d, rejected: d.rejected + 1 }));
      if (out.brand) onBrandChanged?.(out.brand);
      return true;
    } catch (e) {
      // Decided elsewhere: it is not waiting any more, so it leaves the list.
      if ((e as { status?: number }).status === 409 && /already decided|being decided/i.test(e instanceof Error ? e.message : '')) {
        setPending((cur) => (cur ?? []).filter((x) => x.id !== p.id));
      }
      setError(message(e, t('importDecideFailed')));
      return false;
    }
  };
  const one = async (p: BrandRuleProposal, decision: 'accept' | 'reject'): Promise<void> => {
    setBusy(p.id);
    setError(null);
    await decide(p, decision);
    setBusy(null);
  };
  const acceptAll = async (): Promise<void> => {
    setBusy('all');
    setError(null);
    for (const p of pending ?? []) {
      if (!(await decide(p, 'accept'))) break;
    }
    setBusy(null);
  };

  const fieldLabel = (f: string): string => t(`importField_${f.replace('.', '_')}`);
  const sourceLine = (p: BrandRuleProposal): string =>
    p.source.kind === 'url' ? t('importFromUrl', { where: p.source.title ? `${p.source.title} (${p.source.url})` : p.source.url }) : t('importFromFile', { name: p.source.name });
  const dropped = last ? last.dropped.invalid + last.dropped.unquoted + last.dropped.duplicate + last.dropped.overLimit : 0;

  return (
    <Modal label={t('importTitle', { name: brand.name })} onClose={onClose} showClose error={error} errorAnnounce={error ?? undefined}>
      <h2 className="u-mt-0">{t('importTitle', { name: brand.name })}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('importLede')}</p>

      <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void runImport(); }}>
        <fieldset className="u-flex u-gap-3 u-border-0 u-p-0 u-m-0">
          <legend className="u-label-sm">{t('importSource')}</legend>
          <label className="u-flex u-items-center u-gap-1"><input type="radio" name="brand-import-mode" checked={mode === 'url'} disabled={busy !== null} onChange={() => setMode('url')} />{t('importSourceUrl')}</label>
          <label className="u-flex u-items-center u-gap-1"><input type="radio" name="brand-import-mode" checked={mode === 'file'} disabled={busy !== null} onChange={() => setMode('file')} />{t('importSourceFile')}</label>
        </fieldset>
        {mode === 'url' ? (
          <TextField label={t('importUrl')} help={t('importUrlHelp')} type="url" inputMode="url" value={url} disabled={busy !== null} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
        ) : (
          <label className="u-grid u-gap-1">
            <span className="u-label-sm">{t('importFile')}</span>
            <input type="file" accept={IMPORT_FILE_ACCEPT} disabled={busy !== null} onChange={(e) => setFile(e.target.files?.[0] ?? null)} data-testid="brand-import-file" />
            <span className={tooBig ? 'u-fs-13 u-text-danger' : 'muted u-fs-13'}>{tooBig ? t('importFileTooBig') : t('importFileHelp')}</span>
          </label>
        )}
        <div className="action-bar u-justify-end">
          <Button type="submit" variant="primary" disabled={!canImport} aria-busy={busy === 'import'}>{busy === 'import' ? t('importRunning') : t('importRun')}</Button>
        </div>
      </form>

      {last ? (
        <p className="muted u-fs-13" role="status" data-testid="brand-import-summary">
          {t('importFound', { count: last.proposals.length })}{dropped > 0 ? ` ${t('importDropped', { count: dropped })}` : ''}{last.truncated ? ` ${t('importTruncated')}` : ''}
        </p>
      ) : null}
      {decided.accepted + decided.rejected > 0 ? (
        <p className="muted u-fs-13 u-m-0" data-testid="brand-import-decided">{t('importDecided', { accepted: decided.accepted, rejected: decided.rejected })}</p>
      ) : null}

      <section className="u-grid u-gap-2 u-mt-3" aria-label={t('importPending')}>
        <div className="u-flex u-items-center u-justify-between">
          <h3 className="u-m-0 u-fs-15">{t('importPending')}</h3>
          {pending && pending.length > 1 ? (
            <Button variant="secondary" size="sm" disabled={busy !== null} aria-busy={busy === 'all'} onClick={() => void acceptAll()}>{t('importAcceptAll', { count: pending.length })}</Button>
          ) : null}
        </div>
        {pending === null ? <p className="muted u-fs-13">{t('importLoading')}</p> : pending.length === 0 ? (
          <Notice variant="info">{t('importNone')}</Notice>
        ) : (
          <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-2" data-testid="brand-import-pending">
            {pending.map((p) => (
              <li key={p.id} className="surface-card u-p-3 u-grid u-gap-1" data-testid="brand-import-proposal">
                <span className="list-row-name-line">
                  <span className={`chip ${p.field === 'keyPhrases.bannedPhrases' ? 'chip--danger' : 'chip--muted'}`}>{fieldLabel(p.field)}</span>
                  <span className="u-fw-600">{typeof p.value === 'number' ? t('formalityChip', { level: p.value }) : p.value}</span>
                </span>
                <blockquote className="u-m-0 u-fs-13 muted">“{p.quote}”</blockquote>
                <span className="muted u-fs-12 u-break-anywhere">{sourceLine(p)}</span>
                <div className="action-bar u-justify-end">
                  <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => void one(p, 'reject')}>{t('importReject')}</Button>
                  <Button variant="primary" size="sm" disabled={busy !== null} aria-busy={busy === p.id} onClick={() => void one(p, 'accept')}>{t('importAccept')}</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="muted u-fs-12 u-mt-3 u-mb-0">{t('importScope')}</p>
    </Modal>
  );
}

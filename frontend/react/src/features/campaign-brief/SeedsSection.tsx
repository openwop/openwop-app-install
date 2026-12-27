/**
 * Start from a source (ADR 1272 D2–D4, Campaign Studio CMP-03) — in the brief editor.
 *
 * A person gives the brief a web page or a document. The server stores it in the
 * brief's own sources and starts the seeds run (the same start as the Brief
 * Strategist's `seeds.run` tool). When the run finishes, its proposed personas,
 * product summary and competitors are listed with the sources they came from; the
 * person ticks what to keep and applies it. The server re-reads the proposals from
 * the run: this panel only sends positions.
 *
 * Applying is blocked while the editor has unsaved changes, because the editor is
 * re-opened with the applied brief afterwards (`onApplied`).
 *
 * @see docs/adr/1272-brief-start-from-chat-or-source.md
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { TextField, CheckboxField } from '../../ui/Field.js';
import { announce } from '../../ui/announce.js';
import { toast } from '../../ui/toast.js';
import { SparklesIcon } from '../../ui/icons/index.js';
import { fileToBase64, inferContentType, KB_UPLOAD_ACCEPT, withinUploadCap, MAX_UPLOAD_MB } from '../../client/fileToBase64.js';
import {
  getBriefSeeds, startBriefSeeds, applyBriefSeeds,
  type BriefSeedsState, type CampaignBrief, type Persona,
} from './campaignBriefClient.js';

const ACTIVE = new Set(['pending', 'running']);
const POLL_MS = 4000;
/** About ten minutes of polling, then the panel stops and waits for a reload. */
const MAX_POLLS = 150;

const runChip = (s: string): string =>
  s === 'completed' ? 'chip--success' : s === 'failed' || s === 'cancelled' ? 'chip--danger' : 'chip--accent';

type SourceKind = 'url' | 'file';

export function SeedsSection({ briefId, blocked, onError, onApplied }: {
  briefId: string;
  /** The editor has unsaved changes: applying would discard them. */
  blocked: boolean;
  onError: (message: string) => void;
  /** The brief changed: the caller re-opens the editor with it and adds the new personas. */
  onApplied: (out: { brief: CampaignBrief; personas: Persona[] }) => Promise<void> | void;
}): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  const [state, setState] = useState<BriefSeedsState | null>(null);
  const [kind, setKind] = useState<SourceKind>('url');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [starting, setStarting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [personas, setPersonas] = useState<Set<number>>(new Set());
  const [competitors, setCompetitors] = useState<Set<number>>(new Set());
  const [summary, setSummary] = useState(false);

  const seqRef = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    try {
      const next = await getBriefSeeds(briefId);
      if (seq === seqRef.current) setState(next);
    } catch (e) {
      if (seq === seqRef.current) onError(e instanceof Error ? e.message : t('actionFailed'));
    }
  }, [briefId, onError, t]);
  useEffect(() => { void refresh(); }, [refresh]);

  const last = state?.lastRun ?? null;
  const running = !!last && ACTIVE.has(last.status);
  const pollsRef = useRef(0);
  useEffect(() => {
    if (!running) { pollsRef.current = 0; return undefined; }
    if (pollsRef.current >= MAX_POLLS) return undefined;
    const timer = setTimeout(() => { pollsRef.current += 1; void refresh(); }, POLL_MS);
    return () => clearTimeout(timer);
  }, [running, state, refresh]);

  const failure = last?.error
    ? last.error.code === 'grounding_insufficient' ? t('seedsStillReading')
      : last.error.code === 'generation_empty' ? t('seedsNothingFound')
        : last.error.code === 'provider_timed_out' || last.error.code === 'provider_unavailable'
          ? last.error.provider ? t('seedsProviderSilent', { provider: last.error.provider }) : t('seedsProviderSilentUnnamed')
          : last.error.message
    : null;

  // The start is said through the shell's off-screen status, which keeps its last
  // message. How a read watched here ended must replace it, whatever the end was.
  // The visible block below is not a live region: it said the same thing again.
  const watched = useRef<string | null>(null);
  const lastId = last?.runId ?? null;
  const lastStatus = last?.status;
  useEffect(() => {
    if (running) { watched.current = lastId; return; }
    if (lastId === null || watched.current !== lastId) return;
    watched.current = null;
    announce(lastStatus === 'completed' ? t('seedsReadDone')
      : lastStatus === 'failed' ? [t('seedsReadFailed'), failure].filter(Boolean).join(' ')
        : t('seedsReadStopped'));
  }, [running, lastId, lastStatus, failure, t]);

  // A new run's proposals start unticked.
  const runId = last?.runId;
  useEffect(() => { setPersonas(new Set()); setCompetitors(new Set()); setSummary(false); }, [runId]);

  const urlValid = /^https?:\/\/\S+$/i.test(url.trim());
  const fileTooBig = !!file && !withinUploadCap(file);
  const sourceReady = kind === 'url' ? urlValid : !!file && !fileTooBig;
  const canStart = sourceReady && !starting && !running;

  const start = async (): Promise<void> => {
    if (!canStart) return;
    setStarting(true);
    try {
      const source = kind === 'url'
        ? { url: url.trim() }
        : { contentBase64: await fileToBase64(file!), contentType: inferContentType(file!), title: file!.name };
      const out = await startBriefSeeds(briefId, source);
      toast.success(out.reused ? t('seedsReused') : t('seedsStarted'));
      watched.current = out.runId; // it can have failed before the first refresh
      await refresh();
    } catch (e) {
      onError(e instanceof Error ? e.message : t('actionFailed'));
    } finally {
      setStarting(false);
    }
  };

  const proposals = last?.proposals;
  const chosen = personas.size + competitors.size + (summary ? 1 : 0);
  const canApply = !!proposals && !!state && chosen > 0 && !blocked && !applying;
  const apply = async (): Promise<void> => {
    if (!canApply || !last || !state) return;
    setApplying(true);
    try {
      const out = await applyBriefSeeds(briefId, {
        runId: last.runId, version: state.version,
        personas: [...personas].sort((a, b) => a - b), productSummary: summary, competitors: [...competitors].sort((a, b) => a - b),
      });
      toast.success(t('seedsApplied', { count: chosen }));
      await onApplied(out);
    } catch (e) {
      onError(e instanceof Error ? e.message : t('actionFailed'));
      await refresh();
    } finally {
      setApplying(false);
    }
  };

  const toggle = (set: Set<number>, i: number): Set<number> => { const next = new Set(set); if (next.has(i)) next.delete(i); else next.add(i); return next; };

  return (
    <section className="surface-card u-mb-4" aria-labelledby="brief-seeds-title">
      <h3 id="brief-seeds-title" className="u-m-0 u-mb-2">{t('seedsTitle')}</h3>
      <p className="u-label-sm u-mt-0">{t('seedsHint')}</p>

      <form className="u-mb-3" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <fieldset className="u-flex u-flex-wrap u-gap-3 u-mb-2 u-border-0 u-p-0 u-m-0">
          <legend className="u-label-sm">{t('seedsSourceKind')}</legend>
          <label className="u-flex u-items-center u-gap-1 u-fs-13">
            <input type="radio" name={`seeds-kind-${briefId}`} checked={kind === 'url'} onChange={() => setKind('url')} /> {t('seedsKindUrl')}
          </label>
          <label className="u-flex u-items-center u-gap-1 u-fs-13">
            <input type="radio" name={`seeds-kind-${briefId}`} checked={kind === 'file'} onChange={() => setKind('file')} /> {t('seedsKindFile')}
          </label>
        </fieldset>
        <div className="u-flex u-flex-wrap u-items-end u-gap-3">
          {kind === 'url' ? (
            <TextField
              label={t('seedsUrlLabel')}
              type="url"
              inputMode="url"
              placeholder="https://"
              value={url}
              error={url.trim() && !urlValid ? t('seedsUrlInvalid') : undefined}
              onChange={(e) => setUrl(e.target.value)}
            />
          ) : (
            <label className="u-flex u-flex-col u-gap-1 u-fs-13">
              {t('seedsFileLabel')}
              <input type="file" accept={KB_UPLOAD_ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              {fileTooBig ? <span className="field-error">{t('seedsFileTooBig', { max: MAX_UPLOAD_MB })}</span> : null}
            </label>
          )}
          <Button type="submit" disabled={!canStart}>
            <SparklesIcon size={14} /> {running ? t('seedsReading') : t('seedsStart')}
          </Button>
        </div>
      </form>

      {last ? (
        <div className="u-mb-3">
          <div className="u-flex u-items-center u-gap-2">
            <strong>{t('seedsLastRun')}</strong>
            <span className={`chip ${runChip(last.status)}`}>{t(`seedsRun_${ACTIVE.has(last.status) ? 'running' : last.status === 'completed' ? 'completed' : last.status === 'failed' ? 'failed' : 'other'}`)}</span>
            <Link className="inline-link u-fs-13" to={`/runs/${encodeURIComponent(last.runId)}`}>{t('seedsOpenRun')}</Link>
          </div>
          {failure ? <p className="u-mt-1 u-mb-0">{failure}</p> : null}
        </div>
      ) : null}

      {proposals ? (
        <form onSubmit={(e) => { e.preventDefault(); void apply(); }}>
          {proposals.personas.length > 0 ? (
            <fieldset className="u-border-0 u-p-0 u-m-0 u-mb-2">
              <legend className="u-fw-600">{t('seedsPersonas')}</legend>
              {proposals.personas.map((p, i) => (
                <div key={`${p.name}-${i}`} className="list-row">
                  <CheckboxField
                    label={p.role ? `${p.name} — ${p.role}` : p.name}
                    help={[p.painPoints.length ? t('seedsPains', { list: p.painPoints.join('; ') }) : '', p.objections.length ? t('seedsObjections', { list: p.objections.join('; ') }) : ''].filter(Boolean).join(' ') || undefined}
                    checked={personas.has(i)}
                    onChange={() => setPersonas((s) => toggle(s, i))}
                  />
                </div>
              ))}
            </fieldset>
          ) : null}
          {proposals.productSummary ? (
            <fieldset className="u-border-0 u-p-0 u-m-0 u-mb-2">
              <legend className="u-fw-600">{t('seedsProductSummary')}</legend>
              <CheckboxField label={proposals.productSummary} help={t('seedsSummaryReplaces')} checked={summary} onChange={() => setSummary((v) => !v)} />
            </fieldset>
          ) : null}
          {proposals.competitors.length > 0 ? (
            <fieldset className="u-border-0 u-p-0 u-m-0 u-mb-2">
              <legend className="u-fw-600">{t('seedsCompetitors')}</legend>
              <div className="u-flex u-flex-wrap u-gap-3">
                {proposals.competitors.map((c, i) => (
                  <CheckboxField key={`${c}-${i}`} label={c} checked={competitors.has(i)} onChange={() => setCompetitors((s) => toggle(s, i))} />
                ))}
              </div>
            </fieldset>
          ) : null}
          {proposals.sources.length > 0 ? (
            <p className="u-label-sm">{t('seedsSources', { list: proposals.sources.map((s) => s.title || s.documentId).join(', ') })}</p>
          ) : null}
          {blocked ? <Notice variant="info">{t('seedsSaveFirst')}</Notice> : null}
          <Button type="submit" variant="primary" disabled={!canApply}>{applying ? t('common:saving') : t('seedsApply', { count: chosen })}</Button>
        </form>
      ) : null}
    </section>
  );
}

/**
 * AI actions on the selected section (ADR 0828 phase 3): improve, shorten,
 * expand, change the tone, fix spelling, or follow a short instruction. The
 * result is a PROPOSAL shown field by field, current beside proposed; nothing
 * changes until the person applies it, and Undo takes an applied rewrite back.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { SparklesIcon } from '../../ui/icons/index.js';
import { diffSections } from './sectionDiff.js';
import { fieldName } from '../cms-fields/fieldNames.js';
import { ProposalReview, type SuggestedChange } from './ProposalReview.js';
import { rewriteSection, type RewriteAction, type Section } from './cmsClient.js';
import './cmsEditor.css';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const QUICK: Exclude<RewriteAction, 'custom'>[] = ['improve', 'shorten', 'expand', 'friendlier', 'formal', 'fix'];

export function SectionAiBar({ orgId, section, onApply, errorMessage }: {
  orgId: string;
  section: Section;
  onApply: (data: Record<string, unknown>) => void;
  /** Maps a failed call to the message the person sees. */
  errorMessage: (e: unknown) => string;
}): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const [busy, setBusy] = useState<RewriteAction | null>(null);
  const [instruction, setInstruction] = useState('');
  const [proposal, setProposal] = useState<Record<string, unknown> | null>(null);
  /** The words the AI was given. A field the person changed since is theirs: never offered. */
  const [sent, setSent] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);

  const run = async (action: RewriteAction): Promise<void> => {
    setBusy(action); setError(null); setProposal(null); setSent(section.data);
    try {
      const data = await rewriteSection(orgId, { sectionType: section.type, data: section.data, action, ...(action === 'custom' ? { instruction: instruction.trim() } : {}) });
      setProposal(data);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  // ADR 1368 P4 — the page assistant's screen, one entry for each field that would change.
  const changes: SuggestedChange[] = proposal
    ? (diffSections([{ ...section, data: sent }], [{ ...section, data: proposal }])[0]?.fields ?? []).filter((f) => same(section.data[f.key], sent[f.key])).map((f) => ({ id: f.key, where: fieldName(t, f.key), from: f.from, to: f.to }))
    : [];
  const decide = (accept: string[], reject: string[]): void => {
    if (!proposal) return;
    const take = (from: Record<string, unknown>, to: Record<string, unknown>, keys: string[]): Record<string, unknown> => keys.reduce((out, k) => {
      const { [k]: _old, ...rest } = out;
      return from[k] === undefined ? rest : { ...rest, [k]: from[k] };
    }, to);
    if (accept.length > 0) onApply(take(proposal, section.data, accept));
    // A refused field goes back to what the section says, so it is no longer a change.
    const left = take(sent, proposal, [...accept, ...reject]);
    setProposal(changes.length > accept.length + reject.length ? left : null);
  };

  return (
    <section className="cms-ai" aria-labelledby="cms-ai-heading" aria-busy={busy !== null}>
      <h3 id="cms-ai-heading" className="cms-ai-heading"><SparklesIcon size={14} /> {t('aiHeading')}</h3>
      <div className="u-flex u-gap-1 u-wrap">
        {QUICK.map((a) => (
          <Button key={a} variant="secondary" size="sm" disabled={busy !== null} aria-busy={busy === a} onClick={() => void run(a)}>
            {busy === a ? t('aiWorking') : t(`aiAction_${a}`)}
          </Button>
        ))}
      </div>
      <form className="cms-ai-ask" onSubmit={(e) => { e.preventDefault(); if (instruction.trim()) void run('custom'); }}>
        <input
          value={instruction}
          maxLength={500}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder={t('aiAskPlaceholder')}
          aria-label={t('aiAskLabel')}
        />
        <Button type="submit" variant="secondary" size="sm" disabled={busy !== null || !instruction.trim()} aria-busy={busy === 'custom'}>
          {busy === 'custom' ? t('aiWorking') : t('aiAsk')}
        </Button>
      </form>
      {/* ADR 1112 P6 — a large schedule is rewritten in parts and can take up to a minute. */}
      {busy !== null && section.type === 'scheduleSim' ? <p className="u-label-sm muted u-m-0">{t('translatingLongHint')}</p> : null}
      {error ? <p className="u-label-sm u-m-0" role="alert">{error}</p> : null}
      {proposal ? (
        changes.length === 0 ? (
          <div className="cms-ai-proposal" role="region" aria-label={t('aiProposalLabel')}>
            <p className="u-label-sm u-m-0">{t('aiNoChange')}</p>
            <Button variant="quiet" size="sm" onClick={() => setProposal(null)}>{t('aiDiscard')}</Button>
          </div>
        ) : (
          <ProposalReview label={t('aiProposalLabel')} hint={t('aiReviewHint')} busy={false} onDecide={decide} changes={changes} />
        )
      ) : null}
    </section>
  );
}

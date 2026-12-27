/**
 * TurnReceipt — ADR 0768 P1 ("honest receipts").
 *
 * One line under an assistant turn saying what it did: model, tools run (and
 * how many failed), hand-offs, cost, sources. It expands to the SAME cards the
 * turn always had (tool calls, hand-offs, decisions, verifications, token
 * counts), so nothing is hidden that was shown before, it is folded.
 *
 * Every figure comes from fields the turn already carries (`agentEvents`,
 * `meta`); a figure the turn cannot source is omitted, never estimated.
 *
 * ADR 1017 D2 — a turn that ran a chat tool which SAVES an artifact (the
 * interactive render tool, the code-exec tool) lists those artifacts as cards
 * below the receipt, outside the fold, each opening in the Workbench. Before, the
 * Visualizer told the user "the workbench renders it" and nothing in the chat did.
 *
 * Default state: EXPANDED while the turn streams (you watch the work happen)
 * and whenever something went wrong (a failed tool or a failed verification
 * is never folded away); COLLAPSED once a healthy turn settles. A user toggle
 * overrides the default for the life of the bubble.
 */

import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatMessage } from './types.js';
import { Button } from '../ui/Button.js';
import { Notice } from '../ui/index.js';
import { ToolCallCard, HandoffIndicator, DecisionBadge, VerificationCard } from './AgentEventCards.js';
import { formatUsd, turnCostUsd } from './lib/cost.js';
import { formatDurationMs, formatNumber } from '../i18n/format.js';
import { ChevronDownIcon, GlobeIcon } from '../ui/icons/index.js';
import { useToolEffects, type ToolEffect } from './lib/toolEffects.js';
import { useWorkbenchActions } from './workbench/workbenchActions.js';
import { RunArtifactCards, useChatTurnArtifacts } from './RunArtifactCards.js';
import { useToolSummaries } from './lib/toolSummaries.js';

/** The chat tools that save an artifact under the turn that ran them (ADR 1017 D2). */
export const CHAT_ARTIFACT_TOOLS: ReadonlySet<string> = new Set([
  'openwop:interactive-artifacts.render',
  'openwop:feature.code-exec.nodes.run',
]);

/** Did the provider answer with a model other than the one asked for? A dated or
 *  numbered snapshot of the same model (`gpt-5.5` → `gpt-5.5-2026-04-23`) is not. */
export function answeredByAnother(requested: string, reported: string): boolean {
  if (reported === requested) return false;
  return !(reported.startsWith(`${requested}-`) && /^(\d{3}|\d{8}|\d{4}-\d{2}-\d{2})$/.test(reported.slice(requested.length + 1)));
}

export interface TurnReceiptSummary {
  model: string | null;
  tools: number;
  /** ADR 0784 — calls whose tool declares `read` / `write`; `tools` minus both is unknown. */
  reads: number;
  writes: number;
  failedTools: number;
  handoffs: number;
  failedVerifications: number;
  cost: number | null;
  sources: number;
  hasTokens: boolean;
  hasDetails: boolean;
}

/** Pure — what the receipt line can honestly claim about this turn. */
export function summarizeTurn(message: ChatMessage, effects: ReadonlyMap<string, ToolEffect> = new Map()): TurnReceiptSummary {
  const ev = message.agentEvents;
  const meta = message.meta;
  const toolCalls = ev?.toolCalls ?? [];
  const verified = ev?.verified ?? [];
  const hasTokens = meta?.inputTokens != null || meta?.outputTokens != null;
  const eventCount = toolCalls.length + (ev?.handoffs.length ?? 0) + (ev?.decisions.length ?? 0) + verified.length;
  return {
    model: meta?.servedModel?.reported ?? (meta?.provider && meta?.model ? meta.model : null),
    tools: toolCalls.length,
    reads: toolCalls.filter((c) => effects.get(c.toolName) === 'read').length,
    writes: toolCalls.filter((c) => effects.get(c.toolName) === 'write').length,
    failedTools: toolCalls.filter((c) => c.error).length,
    handoffs: ev?.handoffs.length ?? 0,
    failedVerifications: verified.filter((v) => v.verdict === 'fail').length,
    cost: meta && !meta.error ? turnCostUsd(meta) : null,
    sources: meta?.citations?.length ?? 0,
    hasTokens,
    hasDetails: eventCount > 0 || hasTokens || Boolean(meta?.provider && meta?.model) || Boolean(meta?.servedModel) || (meta?.citations?.length ?? 0) > 0,
  };
}

export function TurnReceipt({ message }: { message: ChatMessage }): JSX.Element | null {
  const { t } = useTranslation('chat');
  const detailsId = useId();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const effects = useToolEffects((message.agentEvents?.toolCalls ?? []).map((c) => c.toolName));
  const s = summarizeTurn(message, effects);
  const workbench = useWorkbenchActions();
  const settled = !message.isStreaming;
  // ADR 1017 D2 — ask for this turn's artifacts only when a chat tool that saves one
  // finished without an error, in a shell with a Workbench to open them in.
  const savedArtifact = (message.agentEvents?.toolCalls ?? []).some((c) => CHAT_ARTIFACT_TOOLS.has(c.toolName) && Boolean(c.finishedAt) && !c.error);
  const openArtifact = workbench?.openArtifact;
  const [artifactsAttempt, setArtifactsAttempt] = useState(0);
  const turnArtifacts = useChatTurnArtifacts(message.turnRef, settled && savedArtifact && Boolean(openArtifact), artifactsAttempt);
  // The meta half only speaks once the turn settles (tokens/cost are final
  // then); the event half is live while streaming.
  const showMeta = settled && Boolean(message.meta) && !message.meta?.error;
  const hasEvents = s.tools + s.handoffs > 0 || (message.agentEvents?.decisions.length ?? 0) > 0 || (message.agentEvents?.verified?.length ?? 0) > 0;
  const hasDuration = settled && message.replyMs !== undefined;
  const troubled = s.failedTools > 0 || s.failedVerifications > 0;
  const open = userOpen ?? (!settled || troubled);
  // ADR 1040 D7 F3 — per-call display summaries, read only once the receipt is
  // OPEN on a settled turn that ran a tool (a host channel; plain text). Above
  // the early return: it is a hook.
  const summaries = useToolSummaries(message.turnRef, open && settled && s.tools > 0);
  if (!hasEvents && !(showMeta && s.hasDetails) && !hasDuration) return null;

  const parts: string[] = [];
  const served = message.meta?.servedModel;
  if (showMeta && s.model) {
    parts.push(served && answeredByAnother(served.requested, served.reported) ? t('receiptServedByAnother', { reported: served.reported, requested: served.requested }) : s.model);
  }
  // ADR 0784 — "2 reads · 1 change" where each tool DECLARED its effect; any
  // tool without a known effect stays a neutral "N tools" (never guessed).
  if (s.reads > 0) parts.push(t('receiptReads', { count: s.reads }));
  if (s.writes > 0) parts.push(t('receiptChanges', { count: s.writes }));
  const unknownTools = s.tools - s.reads - s.writes;
  if (unknownTools > 0) parts.push(t('receiptTools', { count: unknownTools }));
  if (s.failedTools > 0) parts.push(t('receiptFailed', { count: s.failedTools }));
  if (s.handoffs > 0) parts.push(t('receiptHandoffs', { count: s.handoffs }));
  // ADR 0768 P3 — reply time from the conversation log's own timestamps; omitted
  // (never estimated) when the turn does not carry it.
  if (hasDuration && message.replyMs !== undefined) parts.push(formatDurationMs(message.replyMs, message.replyMs >= 10_000 ? 0 : 1));
  if (showMeta && s.cost != null) parts.push(formatUsd(s.cost));
  // Decisions / verifications alone still get a visible label — never a bare chevron.
  if (parts.length === 0 && !(showMeta && s.sources > 0)) parts.push(t('receiptDetails'));

  const ev = message.agentEvents;
  return (
    <>
    <div className="turn-receipt" data-troubled={troubled ? 'true' : undefined}>
      <Button
        variant="quiet"
        className="turn-receipt-toggle"
        aria-expanded={open}
        aria-controls={detailsId}
        aria-label={open ? t('receiptHide') : t('receiptShow')}
        onClick={() => setUserOpen(!open)}
      >
        {troubled ? <span className="turn-receipt-dot" aria-hidden="true" /> : null}
        <span className="turn-receipt-parts">
          {parts.map((p, i) => (
            <span key={`${i}-${p}`} className="turn-receipt-part">{p}</span>
          ))}
          {showMeta && s.sources > 0 ? (
            <span className="turn-receipt-part u-iflex u-items-center u-gap-1"><GlobeIcon size={11} /> {t('sources', { count: s.sources })}</span>
          ) : null}
        </span>
        <ChevronDownIcon size={12} className={open ? 'turn-receipt-chevron is-open' : 'turn-receipt-chevron'} />
      </Button>
      {open ? (
        <div id={detailsId} className="turn-receipt-details">
          {ev?.handoffs.map((h, i) => <HandoffIndicator key={`h-${i}-${h.at}`} handoff={h} />)}
          {ev?.toolCalls.map((tc) => {
            const e = effects.get(tc.toolName);
            return (
              <div key={`tc-${tc.callId}`} className="turn-receipt-tool">
                {e ? <span className={`turn-receipt-effect is-${e}`}>{t(e === 'write' ? 'receiptEffectChange' : 'receiptEffectRead')}</span> : null}
                <ToolCallCard call={tc} />
                {/* ADR 1040 D7 F3 — its own line, directly after its card, as text. */}
                {summaries.get(tc.callId) ? <p className="turn-receipt-summary">{summaries.get(tc.callId)}</p> : null}
              </div>
            );
          })}
          {ev?.decisions.map((d, i) => <DecisionBadge key={`d-${i}-${d.at}`} decision={d} />)}
          {(ev?.verified ?? []).map((v, i) => <VerificationCard key={`v-${i}-${v.at}`} verified={v} />)}
          {showMeta && s.sources > 0 && workbench ? (
            <Button variant="quiet" className="turn-receipt-sources" onClick={workbench.openSources}>
              <GlobeIcon size={11} /> {t('receiptOpenSources')}
            </Button>
          ) : null}
          {showMeta && (s.model || s.hasTokens) ? (
            <div className="turn-receipt-meta">
              {message.meta?.provider && message.meta?.model ? <span>{message.meta.provider}/{message.meta.model}</span> : null}
              {served ? <span>{t('receiptProviderReported', { model: served.reported })}</span> : null}
              {message.meta?.inputTokens != null ? <span>{t('tokensIn', { count: formatNumber(message.meta.inputTokens) })}</span> : null}
              {message.meta?.outputTokens != null ? <span>{t('tokensOut', { count: formatNumber(message.meta.outputTokens) })}</span> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
    {openArtifact && turnArtifacts.status === 'ready' ? <RunArtifactCards items={turnArtifacts.items} onOpen={openArtifact} label={t('chatTurnArtifactsLabel')} /> : null}
    {turnArtifacts.status === 'failed' ? (
      // A failed read is its own state: the reply just promised a visual.
      <div className="turn-receipt-artifacts-failed">
        <Notice variant="warning">{t('chatTurnArtifactsFailed')}</Notice>
        <Button variant="secondary" onClick={() => setArtifactsAttempt((n) => n + 1)}>{t('chatTurnArtifactsRetry')}</Button>
      </div>
    ) : null}
    </>
  );
}

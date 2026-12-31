/**
 * ADR 1099 P4 — the client portal page's two parts below the project view.
 *
 *  - `PortalSections` (D10): the sections features add to the grant's view. The
 *    SERVER lists which sections this grant gets and in what order; a section is
 *    mounted only when a feature registered a component for that exact id, and the
 *    component receives its own section's data only. A least view
 *    (`{ available: false, message }`) is rendered here, the same for every
 *    section, and the component is not mounted. Sections re-read after every
 *    answered turn and when the page comes back into view (the firm approves
 *    answers elsewhere, which can change what is due).
 *  - `PortalChat` (D9): the conversation with the project agent, through the
 *    shared `chat/ConversationView` in its `outsider` mode. Not a second chat:
 *    the transport is the collaborator-turn lane (P2) and the host-kept history
 *    (P3d); this file only maps them onto the view's props.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConversationView } from '../../chat/ConversationView.js';
import type { ChatMessage } from '../../chat/types.js';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { confirm } from '../../ui/confirm.js';
import { featurePortalSections } from '../featureExtensions.js';
import type { FeaturePortalSection, PortalAbout, PortalSectionProps } from '../registry.js';
import { IconButton } from '../../ui/IconButton.js';
import { XIcon } from '../../ui/icons/index.js';
import {
  clearPortalTurns, CollabError, listPortalSections, listPortalTurns, portalSectionAssetUrl, readPortalSection, sendPortalAction, sendPortalTurn, type ListedPortalSection, type PortalTurn,
  PORTAL_ATTACH_ACCEPT, PORTAL_ATTACH_MAX_BYTES, PORTAL_ATTACH_MAX_PER_TURN, portalAttachType, uploadPortalAttachment,
} from './collabClient.js';
import type { ComposerFileLane } from '../../chat/ChatInput.js';

type TFn = ReturnType<typeof useTranslation>['t'];

// ── sections ──

/** Re-read on focus/visibility at most this often (the server also bounds reads). */
const REFRESH_MIN_MS = 15_000;

function useRefreshOnReturn(refresh: () => void): void {
  const last = useRef(Date.now());
  useEffect(() => {
    const onReturn = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - last.current < REFRESH_MIN_MS) return;
      last.current = Date.now();
      refresh();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => { window.removeEventListener('focus', onReturn); document.removeEventListener('visibilitychange', onReturn); };
  }, [refresh]);
}

export type SectionState = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ok'; data: Record<string, unknown> };

function sectionError(e: unknown, t: TFn): string {
  if (e instanceof CollabError && e.status === 429) return t('portalSectionBusy');
  // A section's own typed refusal (4xx) carries a sentence written for the person.
  if (e instanceof CollabError && e.status >= 400 && e.status < 500 && e.status !== 404 && e.message) return e.message;
  return t('portalSectionFailed');
}

function PortalSection({ grantId, def, nonce, actions, ask }: { grantId: string; def: FeaturePortalSection; nonce: number; actions: readonly string[] | undefined } & Pick<PortalSectionProps, 'ask'>): JSX.Element {
  const { t } = useTranslation('collab');
  const [s, setS] = useState<SectionState>({ state: 'loading' });
  const [own, setOwn] = useState(0);
  useEffect(() => {
    let live = true;
    void readPortalSection(grantId, def.id)
      .then((data) => { if (live) setS({ state: 'ok', data }); })
      .catch((e: unknown) => { if (live) setS({ state: 'failed', message: sectionError(e, t) }); });
    return () => { live = false; };
  }, [grantId, def.id, nonce, own, t]);
  const refresh = useCallback(() => setOwn((n) => n + 1), []);
  // D12 — a sent answer can change what is due, so the section is read again.
  const onAction = useCallback(async (actionId: string, input: Record<string, unknown>) => {
    const sent = await sendPortalAction(grantId, def.id, actionId, input);
    refresh();
    return sent;
  }, [grantId, def.id, refresh]);
  return <PortalSectionFrame grantId={grantId} def={def} state={s} refresh={refresh} actions={actions ?? []} onAction={onAction} {...(ask ? { ask } : {})} />;
}

/**
 * One section in the host's frame: its heading, and the loading, failed, least-view
 * or loaded state. Pure (no fetch), so an adopter's test can mount its component
 * with fixture data exactly as the portal page will:
 * `<PortalSectionFrame grantId="g" def={mySection} state={{ state: 'ok', data }} refresh={() => {}} />`.
 */
export function PortalSectionFrame({ grantId, def, state: s, refresh, actions, onAction, ask }: {
  grantId: string; def: FeaturePortalSection; state: SectionState; refresh: () => void;
} & Pick<PortalSectionProps, 'actions' | 'onAction' | 'ask'>): JSX.Element {
  const { t } = useTranslation('collab');
  const { t: tf } = useTranslation(def.i18nNamespace);
  const headingId = `portal-section-${def.id.replace(/[^a-z0-9-]/gi, '-')}`;
  const Component = def.component;
  let body: JSX.Element;
  if (s.state === 'loading') body = <InlineState kind="loading" message={t('loading')} />;
  else if (s.state === 'failed') body = <InlineState kind="failed" message={s.message} action={<Button variant="secondary" size="sm" onClick={refresh}>{t('retry')}</Button>} />;
  else if (s.data.available === false) body = <p className="u-text-muted u-m-0">{typeof s.data.message === 'string' && s.data.message ? s.data.message : t('portalSectionNothing')}</p>;
  else body = <Component grantId={grantId} data={s.data} refresh={refresh} {...(actions ? { actions } : {})} {...(onAction ? { onAction } : {})} {...(ask ? { ask } : {})} assetUrl={(id) => portalSectionAssetUrl(grantId, def.id, id)} />;
  return (
    <section className="surface-card u-grid u-gap-3" aria-labelledby={headingId} data-portal-section={def.id}>
      <h2 id={headingId} className="u-m-0 u-fs-16">{tf(def.titleKey)}</h2>
      {body}
    </section>
  );
}

/**
 * The sections the server lists for this grant that a feature can render, in the
 * server's order. `registered` is a seam for tests; the page passes nothing.
 */
export function PortalSections({ grantId, kind, nonce, registered, ask }: {
  grantId: string; kind: string; nonce: number; registered?: readonly FeaturePortalSection[];
} & Pick<PortalSectionProps, 'ask'>): JSX.Element | null {
  const defs = useMemo(() => (registered ?? featurePortalSections()).filter((d) => d.kind === kind), [registered, kind]);
  const [listed, setListed] = useState<ListedPortalSection[] | null>(null);
  const [returnNonce, setReturnNonce] = useState(0);
  useRefreshOnReturn(useCallback(() => setReturnNonce((n) => n + 1), []));
  useEffect(() => {
    if (defs.length === 0) return undefined;
    let live = true;
    // A failed list shows no sections rather than an error: the project view and
    // the chat still work, and each section has its own failure state once listed.
    void listPortalSections(grantId).then((l) => { if (live) setListed(l); }).catch(() => { if (live) setListed((prev) => prev ?? []); });
    return () => { live = false; };
  }, [grantId, defs.length, nonce, returnNonce]);
  if (defs.length === 0 || !listed) return null;
  const byId = new Map(defs.map((d) => [d.id, d]));
  const shown = listed.flatMap((l) => { const def = byId.get(l.id); return def ? [{ def, actions: l.actions }] : []; });
  if (shown.length === 0) return null;
  return <>{shown.map(({ def, actions }) => <PortalSection key={def.id} grantId={grantId} def={def} actions={actions} nonce={nonce + returnNonce} {...(ask ? { ask } : {})} />)}</>;
}

// ── the chat ──

const toMessage = (m: PortalTurn, i: number): ChatMessage => ({
  id: `portal-${i}-${m.at}`,
  role: m.role === 'collaborator' ? 'user' : 'assistant',
  content: m.text,
  createdAt: m.at,
});

/** ADR 1197 P4 — a refused file, by the server's typed reason. */
function attachError(e: unknown, name: string, t: TFn): string {
  const reason = e instanceof CollabError ? e.reason : undefined;
  switch (reason) {
    case 'attachment_type': return t('portalAttachType', { name });
    case 'attachment_too_large': return t('portalAttachTooLarge', { name, mb: PORTAL_ATTACH_MAX_BYTES / (1024 * 1024) });
    case 'attachments_per_grant_day': return t('portalAttachDaily');
    case 'attachment_quota': return t('portalAttachQuota');
    case 'scanner_required': return t('portalAttachNoScanner');
    case 'scan_infected': return t('portalAttachInfected', { name });
    case 'scan_unavailable': return t('portalAttachScanDown');
    default: return e instanceof CollabError && e.status === 404 ? t('portalChatGone') : t('portalAttachFailed', { name });
  }
}

function turnError(e: unknown, t: TFn): string {
  if (e instanceof CollabError && e.status === 429) return t('portalChatLimit');
  if (e instanceof CollabError && e.status === 503) return t('portalChatUnavailable');
  if (e instanceof CollabError && e.status === 404) return t('portalChatGone');
  if (e instanceof CollabError && e.status === 400 && e.message) return e.message;
  return t('portalChatFailed');
}

/** A file the server refused; its message is already the person's sentence. */
class AttachRefused extends Error {}

/** A section's question, and the item it is about (ADR 1099 D13). */
export interface PortalQuestion { text: string; nonce: number; about?: PortalAbout }

/** The conversation with the project agent. `onAnswered` runs after each answered turn.
 *  `chatFiles` (ADR 1197 P4) offers the attach control; absent on an older server.
 *  `question` is a section's `ask`; `onReady` says the composer is there to take one. */
export function PortalChat({ grantId, onAnswered, chatFiles = false, question, onReady }: {
  grantId: string; onAnswered: () => void; chatFiles?: boolean; question?: PortalQuestion | undefined; onReady?: () => void;
}): JSX.Element {
  const { t } = useTranslation('collab');
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  // D13 — the item the next message is about: the latest question's, or none when that
  // question has none. It stays, in sight, until a message went with it.
  const [about, setAbout] = useState<PortalAbout | undefined>(undefined);
  const askedAt = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!question) return;
    // A copy: an answer clears only the link it carried, also when a section reuses its object.
    setAbout(question.about && { ...question.about });
    // On a phone the chat is below the sections: show where the question went.
    askedAt.current?.scrollIntoView?.({ block: 'center' });
  }, [question]);

  const load = useCallback(() => {
    setLoadFailed(false);
    void listPortalTurns(grantId).then((m) => setMessages(m.map(toMessage))).catch(() => setLoadFailed(true));
  }, [grantId]);
  useEffect(load, [load]);
  const ready = messages !== null;
  useEffect(() => { if (ready) onReady?.(); }, [ready, onReady]);

  const send = useCallback((text: string, files: readonly File[] = []): void => {
    const message = text.trim();
    if ((!message && files.length === 0) || sending) return;
    setError(null);
    setSending(true);
    const n = ++seq.current;
    const shown = files.length > 0 ? `${message}${message ? '\n\n' : ''}${t('portalAttachSent', { names: files.map((f) => f.name).join(', ') })}` : message;
    setMessages((prev) => [...(prev ?? []), { id: `portal-out-${n}`, role: 'user', content: shown, createdAt: new Date().toISOString() }]);
    // Each file is stored first, one at a time; the turn then names them. A file
    // the server refuses stops the send with its reason, and nothing is asked.
    const upload = async (): Promise<string[]> => {
      const ids: string[] = [];
      for (const f of files) {
        try { ids.push((await uploadPortalAttachment(grantId, f)).attachmentId); }
        catch (e) { throw new AttachRefused(attachError(e, f.name, t)); }
      }
      return ids;
    };
    void upload()
      .then((attachmentIds) => sendPortalTurn(grantId, message, { ...(attachmentIds.length > 0 ? { attachmentIds } : {}), ...(about ? { about } : {}) }))
      .then(({ reply, aboutSent }) => {
        // Only the link that went: a newer question may have set another meanwhile.
        if (aboutSent) setAbout((now) => (now === about ? undefined : now));
        setMessages((prev) => [...(prev ?? []), { id: `portal-in-${n}`, role: 'assistant', content: reply, createdAt: new Date().toISOString() }]);
        onAnswered();
      })
      .catch((e: unknown) => {
        // The host remembers only answered exchanges, so the unanswered line goes.
        setMessages((prev) => (prev ?? []).filter((m) => m.id !== `portal-out-${n}`));
        setError(e instanceof AttachRefused ? e.message : turnError(e, t));
      })
      .finally(() => setSending(false));
  }, [about, grantId, onAnswered, sending, t]);

  const mb = PORTAL_ATTACH_MAX_BYTES / (1024 * 1024);
  const fileLane = useMemo<ComposerFileLane>(() => ({
    accept: PORTAL_ATTACH_ACCEPT,
    hint: t('portalAttachHint', { count: PORTAL_ATTACH_MAX_PER_TURN, mb }),
    refuse: (file, picked) => {
      if (picked >= PORTAL_ATTACH_MAX_PER_TURN) return t('portalAttachTooMany', { count: PORTAL_ATTACH_MAX_PER_TURN });
      if (!portalAttachType(file)) return t('portalAttachType', { name: file.name });
      if (file.size > PORTAL_ATTACH_MAX_BYTES) return t('portalAttachTooLarge', { name: file.name, mb });
      if (file.size === 0) return t('portalAttachEmpty', { name: file.name });
      return null;
    },
    onSend: (text, files) => send(text, files),
  }), [mb, send, t]);

  const startOver = async (): Promise<void> => {
    const ok = await confirm({ title: t('portalChatClearTitle'), body: t('portalChatClearBody'), confirmLabel: t('portalChatClear'), danger: true });
    if (!ok) return;
    try { await clearPortalTurns(grantId); setMessages([]); setAbout(undefined); setError(null); }
    catch { setError(t('portalChatClearFailed')); }
  };

  return (
    <section id="portal-chat" className="surface-card u-grid u-gap-3" aria-labelledby="portal-chat-title" tabIndex={-1}>
      <div className="u-flex u-flex-wrap u-items-center u-justify-between u-gap-2">
        <h2 id="portal-chat-title" className="u-m-0 u-fs-16">{t('portalChatTitle')}</h2>
        {messages && messages.length > 0 ? <Button variant="quiet" size="sm" onClick={() => void startOver()} disabled={sending}>{t('portalChatClear')}</Button> : null}
      </div>
      <p className="u-text-muted u-m-0 u-fs-13">{t('portalChatLede')}</p>
      {loadFailed ? <InlineState kind="failed" message={t('portalChatLoadFailed')} action={<Button variant="secondary" size="sm" onClick={load}>{t('retry')}</Button>} /> : null}
      {!loadFailed && messages === null ? <InlineState kind="loading" message={t('loading')} /> : null}
      {messages !== null ? (
        <div className="u-flex u-flex-col">
          <ConversationView
            outsider
            messages={messages}
            // Used only for run and card contexts, which this lane never produces;
            // the viewer's own workspace is never named here.
            tenantId=""
            error={error}
            isSending={sending}
            onPickSuggestion={send}
            renderEmptyState={() => <p className="u-text-muted u-m-0 u-p-3">{t('portalChatEmpty')}</p>}
            onSend={(text) => send(text)}
            onCancel={null}
            supportsAudioInput={false}
            supportsImageInput={false}
            supportsPdfInput={false}
            onResolveInterrupt={async () => { /* the collaborator lane raises no interrupts */ }}
            onReconfigureBYOK={() => { /* the firm's credential answers; nothing to configure */ }}
            hasOlderMessages={false}
            isLoadingEarlier={false}
            onLoadEarlier={() => { /* the host keeps the last 40 lines, all loaded */ }}
            composerPlaceholder={t('portalChatPlaceholder')}
            composerAppend={question}
            footerSlot={<div role="status" ref={askedAt}>{about ? (
              <span className="chip u-mb-2">
                <span className="u-prewrap u-break-anywhere">{t('portalAbout', { label: about.label })}</span>
                <IconButton className="chip-remove" icon={<XIcon size={14} />} label={t('portalAboutRemove', { label: about.label })} onClick={() => setAbout(undefined)} />
              </span>
            ) : null}</div>}
            {...(chatFiles ? { outsiderFiles: fileLane } : {})}
          />
        </div>
      ) : null}
    </section>
  );
}

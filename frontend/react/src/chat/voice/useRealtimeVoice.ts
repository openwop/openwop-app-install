/**
 * useRealtimeVoice (ADR 0141 RT-3) — drives a real-time speech-to-speech session via
 * `realtimeClient` (OpenAI WebRTC / Gemini WebSocket). The provider's model does the
 * listening, reasoning, and speaking; tool calls bridge back to the host. This is the REAL
 * real-time path; the walkie-talkie (`useVoiceMode`) is the no-realtime-provider fallback.
 *
 * Live audio/transport is verify-in-browser (cannot run headless).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { openRealtimeSession, getRealtimeCapability } from './voiceClient.js';
import { toast } from '../../ui/toast.js';
import i18n from '../../i18n/index.js';
import { startOpenAiRealtime, startGeminiRealtime, type RealtimeHandle, type RealtimeCallbacks, type VoiceAudioGraph, type VoiceApprovalRequest } from './realtimeClient.js';

export type RealtimePhase = 'idle' | 'connecting' | 'live' | 'error';
interface VoiceCall {
  published: boolean;
  live: boolean;
  retired: boolean;
  stopping: boolean;
  isCurrent(): boolean;
  retire(): void;
  cancelSetup(): void;
}

export interface UseRealtimeVoiceResult {
  phase: RealtimePhase;
  error: string | null;
  toggle: () => void;
  /** RT-8: live analyser taps (mic + model speech) for the voice waveform; null when idle. */
  audioGraph: VoiceAudioGraph | null;
  /** ADR 0277 OQ-1 — context blocks that failed to compose for THIS session
   *  (names only); empty when composition was whole or the session is idle. */
  degraded: readonly string[];
  /** A7 — a SENSITIVE tool call awaiting the human's in-voice decision; null
   *  when none. The model is holding for the tool result while this is set. */
  pendingApproval: { name: string; reason?: string } | null;
  /** Resolve the pending approval: true executes with the one-shot user
   *  approval, false hands the model the honest refusal. No-op when none. */
  resolvePendingApproval: (approve: boolean) => void;
}

export function useRealtimeVoice({ agentId, conversationId, onTranscript, canStart }: { agentId?: string; conversationId?: string; onTranscript?: (text: string, role: 'user' | 'assistant', turnId: string, final: boolean) => void; canStart?: () => boolean }): UseRealtimeVoiceResult {
  const [phase, setPhase] = useState<RealtimePhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [audioGraph, setAudioGraph] = useState<VoiceAudioGraph | null>(null);
  const [degraded, setDegraded] = useState<readonly string[]>([]);
  const handleRef = useRef<RealtimeHandle | null>(null);
  const sessionIdRef = useRef<string>('');
  const lifeRef = useRef<{ live: boolean; lastCall: VoiceCall | null } | null>(null);
  const startRef = useRef<VoiceCall | null>(null);
  useLayoutEffect(() => {
    const life: { live: boolean; lastCall: VoiceCall | null } = { live: true, lastCall: null };
    lifeRef.current = life;
    return () => {
      life.live = false;
      const call = startRef.current; startRef.current = null;
      if (call) { call.retired = true; call.cancelSetup(); }
      const handle = handleRef.current; handleRef.current = null;
      handle?.stop();
    };
  }, []);
  // A7 — the pending in-voice approval + its resolver (one at a time; the
  // relay awaits the decision, so a second SENSITIVE call queues behind it).
  const [pendingApproval, setPendingApproval] = useState<{ name: string; reason?: string } | null>(null);
  const approvalRef = useRef<VoiceApprovalRequest | null>(null);
  const approvalDoneRef = useRef<((text: string) => void) | null>(null);
  const approvalDisplayRef = useRef<{ value: { name: string; reason?: string }; call: VoiceCall; isCurrent: () => boolean } | null>(null);
  // RT-9: ref-backed so a re-render mid-session doesn't restart anything.
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const stop = useCallback(() => {
    const life = lifeRef.current;
    const generation = life?.lastCall;
    const ownsStoppedState = (): boolean => !!life?.live && lifeRef.current === life && life.lastCall === generation
      && startRef.current === null && handleRef.current === null;
    const call = startRef.current;
    if (call) call.stopping = call.published && call.live;
    startRef.current = null; // Stop also retires a start still awaiting preparation.
    const handle = handleRef.current; handleRef.current = null;
    const approval = approvalRef.current, done = approvalDoneRef.current;
    const stoppedApproval = approvalDisplayRef.current?.value;
    // A7 — a card open at hang-up resolves as the honest refusal (never leaves
    // the relay's promise dangling).
    approvalRef.current = null; approvalDoneRef.current = null;
    approvalDisplayRef.current = null;
    setPendingApproval((prior) => prior === stoppedApproval ? null : prior);
    try {
      try { if (approval && done) done(approval.deny()); }
      finally { try { call?.cancelSetup(); } finally { handle?.stop(); } }
    } finally { if (call) call.stopping = false; }
    // The final transcript may synchronously start B. A releases its own handle
    // above, but only its unchanged idle generation may clear queued UI state.
    setAudioGraph((prior) => ownsStoppedState() ? null : prior);
    setDegraded((prior) => ownsStoppedState() ? [] : prior);
    setPhase((prior) => ownsStoppedState() ? 'idle' : prior);
  }, []);

  useEffect(() => () => { stop(); }, [stop]);
  useLayoutEffect(() => {
    const call = startRef.current;
    if (call && !(call.published && call.live) && !call.isCurrent()) call.retire();
  }, [canStart]);

  // GRADE-1 — pin the live session to the conversation it STARTED in. The
  // singleton chat surface keeps this hook mounted across rail switches, so a
  // conversation change with a live handle previously kept streaming — and the
  // consumer (upsertTranscriptTurn) files transcripts into the CURRENT session,
  // permanently misfiling turns spoken about conversation A into B. End the
  // session instead; the user re-opens voice in the new conversation.
  const boundConversationRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if ((handleRef.current || startRef.current) && boundConversationRef.current !== conversationId) {
      stop();
      // VOXUX-2 — ending the session silently is the same "silent degradation"
      // pattern this program exists to kill: the mic just dies mid-sentence.
      // Say why (quiet info toast, localized).
      toast.info(i18n.t('chat:voiceEndedOnSwitch'));
    }
  }, [conversationId, stop]);

  const start = useCallback(async () => {
    const life = lifeRef.current;
    if (!life?.live || canStart?.() === false) return;
    const setupCleanups = new Set<() => void>();
    let setupCancelled = false;
    const registerCleanup = (cleanup: () => void): (() => void) => {
      if (setupCancelled) cleanup(); else setupCleanups.add(cleanup);
      return () => { setupCleanups.delete(cleanup); };
    };
    const request: VoiceCall = { published: false, live: false, retired: false, stopping: false,
      cancelSetup: () => {
        setupCancelled = true;
        const cleanups = Array.from(setupCleanups); setupCleanups.clear();
        for (const cleanup of cleanups) { try { cleanup(); } catch { /* release every task resource */ } }
      },
      isCurrent: () => current(), retire: () => {
        if (ownsRequest()) retirePending(request.published ? handleRef.current ?? undefined : undefined);
      } };
    startRef.current = request;
    life.lastCall = request;
    const ownsRequest = (): boolean => life.live && lifeRef.current === life && startRef.current === request;
    const current = (): boolean => ownsRequest() && !request.retired && canStart?.() !== false;
    // Once a handle is published AND live, later new-start admission does not
    // revoke that call. Stop/replacement/unmount still retires its callbacks.
    const callbackCurrent = (): boolean => ownsRequest() && !request.retired
      && ((request.published && request.live) || canStart?.() !== false);
    const checkStart = (): void => { if (!current()) throw new Error('voice_start_retired'); };
    const retirePending = (handle?: RealtimeHandle): void => {
      request.retired = true; // Dispose before stop() can synchronously emit ended.
      request.cancelSetup();
      const display = approvalDisplayRef.current;
      if (display?.call === request) {
        if (approvalRef.current && approvalDoneRef.current) approvalDoneRef.current(approvalRef.current.deny());
        approvalRef.current = null; approvalDoneRef.current = null; approvalDisplayRef.current = null;
        setPendingApproval((prior) => prior === display.value ? null : prior);
      }
      if (handleRef.current === handle) handleRef.current = null;
      handle?.stop();
      setPhase((prior) => ownsRequest() ? 'idle' : prior);
      setError((prior) => ownsRequest() ? null : prior);
      setAudioGraph((prior) => ownsRequest() ? null : prior);
      setDegraded((prior) => ownsRequest() ? [] : prior);
    };
    setError(null);
    setAudioGraph(null);
    setDegraded([]);
    setPhase('connecting');
    try {
      sessionIdRef.current = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
      boundConversationRef.current = conversationId; // GRADE-1 — the session's home conversation
      const ctx = { ...(agentId ? { agentId } : {}), ...(conversationId ? { conversationId } : {}), sessionId: sessionIdRef.current };
      const transcript = onTranscriptRef.current;
      const cb: RealtimeCallbacks = {
        onStatus: (s) => {
          if (!callbackCurrent()) return;
          if (s === 'live') request.live = true;
          setPhase((prior) => callbackCurrent() ? (s === 'live' ? 'live' : s === 'connecting' ? 'connecting' : s === 'error' ? 'error' : 'idle') : prior);
        },
        onError: (m) => { if (callbackCurrent()) setError((prior) => callbackCurrent() ? m : prior); },
        // VOX2UX-1 — the host ended the call (e.g. the caller lost access mid-call).
        onRemoteEnded: (terminalError) => {
          if (!callbackCurrent()) return;
          stop();
          if (terminalError) setError((prior) => life.live && lifeRef.current === life
            && life.lastCall === request && startRef.current === null && handleRef.current === null ? terminalError : prior);
          toast.info(i18n.t('chat:voiceCallEndedRemote'));
        },
        onAudioGraph: (g) => { if (callbackCurrent()) setAudioGraph((prior) => callbackCurrent() ? g : prior); },
        onDegraded: (blocks) => { if (callbackCurrent()) setDegraded((prior) => callbackCurrent() ? blocks : prior); },
        // RT-9: whole spoken turns (accumulated client-side) surface into the chat thread.
        onTranscript: (text, role, turnId, final) => {
          // Preserve the current call's synchronous final flush on user Stop,
          // without letting stale disposal write into a replacement callback.
          if (callbackCurrent() || (request.stopping && life.live && startRef.current === null)) transcript?.(text, role, turnId, final);
        },
        // A7 — surface the in-voice approval card; the promise resolves with the
        // text handed back to the model once the human decides (or on hang-up).
        onApprovalRequired: (req) => new Promise<string>((resolve) => {
          if (!callbackCurrent()) { resolve(req.deny()); return; }
          const value = { name: req.name, ...(req.reason ? { reason: req.reason } : {}) };
          approvalRef.current = req;
          approvalDoneRef.current = resolve;
          approvalDisplayRef.current = { value, call: request, isCurrent: callbackCurrent };
          setPendingApproval((prior) => callbackCurrent() ? value : prior);
        }),
      };
      const cfg = await getRealtimeCapability(); // GRADE-4 — member-safe probe
      checkStart();
      if (cfg.provider === 'off') {
        setPhase((prior) => current() ? 'idle' : prior);
        setError((prior) => current() ? 'Real-time voice is not configured.' : prior); return;
      }
      if (cfg.provider === 'openai-realtime') {
        // OpenAI: host-mediated sideband — the browser never mints/holds a token (RT-4).
        const handle = await startOpenAiRealtime(ctx, cb, checkStart, registerCleanup);
        if (!current()) { retirePending(handle); return; }
        request.published = true;
        handleRef.current = handle;
      } else {
        // Gemini: ephemeral token from /session (no host sideband yet — the lower-assurance path).
        const sessionConfig = await openRealtimeSession({ ...(agentId ? { agentId } : {}), ...(conversationId ? { conversationId } : {}) }, checkStart);
        checkStart();
        if (!sessionConfig) { setPhase('idle'); setError('Real-time voice is not configured.'); return; }
        // RTV-2/RTV-3: relay tool calls under the HOST-issued session id (not the client UUID)
        // so the host binds the firewall seen-set + agent allowlist server-side.
        if (sessionConfig.degraded && sessionConfig.degraded.length > 0) setDegraded(sessionConfig.degraded);
        const geminiCtx = { ...ctx, sessionId: sessionConfig.hostSessionId ?? ctx.sessionId };
        const handle = await startGeminiRealtime(sessionConfig, geminiCtx, cb, checkStart, registerCleanup);
        if (!current()) { retirePending(handle); return; }
        request.published = true;
        handleRef.current = handle;
      }
    } catch (err) {
      if (!ownsRequest()) return;
      if (!current()) { retirePending(); return; }
      const message = err instanceof Error ? err.message : 'Could not start real-time voice.';
      setError((prior) => current() ? message : prior);
      setPhase((prior) => current() ? 'error' : prior);
    }
  }, [agentId, conversationId, stop, canStart]);

  const toggle = useCallback(() => {
    if (phase === 'idle' || phase === 'error') void start();
    else stop();
  }, [phase, start, stop]);

  const resolvePendingApproval = useCallback((approve: boolean) => {
    const display = approvalDisplayRef.current;
    if (!pendingApproval || display?.value !== pendingApproval || !display.isCurrent()) return;
    const req = approvalRef.current;
    const done = approvalDoneRef.current;
    approvalRef.current = null; approvalDoneRef.current = null;
    approvalDisplayRef.current = null;
    setPendingApproval((prior) => prior === pendingApproval ? null : prior);
    if (!req || !done) return;
    if (approve) {
      void req.approve().then(done);
    } else {
      done(req.deny());
    }
  }, [pendingApproval]);

  return { phase, error, toggle, audioGraph, degraded, pendingApproval, resolvePendingApproval };
}

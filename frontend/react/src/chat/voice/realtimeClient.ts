/**
 * Real-time voice client (ADR 0141) — opens the live speech-to-speech session.
 *
 *  - openai-realtime (RT-4) → WebRTC for AUDIO only; the offer is POSTed to the HOST, which
 *    mediates the SDP and runs a server-side sideband that handles tools + transcripts. The
 *    browser holds no token, no session id, and relays no tools (governed path).
 *  - gemini-live (RT-5, lower assurance) → WebSocket (BidiGenerateContent): `setup` first, then
 *    raw PCM16 mic audio via `realtimeInput.audio`; the model's PCM16 arrives in
 *    `serverContent.modelTurn.parts[].inlineData` and is scheduled for playback; tool calls
 *    relay to the host `…/voice/realtime/tool-call` bridge (no Gemini sideband exists).
 *
 * ⚠ Live WebRTC/WebSocket + audio cannot run headless; this is written to the providers'
 * current docs and is VERIFY-IN-BROWSER. The host session-bootstrap + tool bridge are tested.
 */
import { config } from '../../client/config.js';
import { authedHeaders } from '../../client/config.js';
import { connectOpenAiRealtime } from './voiceClient.js';
import type { RealtimeSessionConfig } from './voiceClient.js';
import { resamplePcm } from './audioLevels.js';

const TOOLCALL_PATH = `${config.baseUrl}/host/openwop-app/voice/realtime/tool-call`;

export interface RealtimeHandle {
  stop: () => void;
}
/** Task-local cancellation owned by the existing hook, including pending setup. */
export type RegisterVoiceCleanup = (cleanup: () => void) => () => void;
/** Live analyser taps for the voice waveform (RT-8): `input` = the caller's mic,
 *  `output` = the model's speech. Either may be null until its side of the audio
 *  graph exists (e.g. Gemini's playback context is created on the first model
 *  audio). Analysis-only — nothing here is in the audible path. */
export interface VoiceAudioGraph {
  input: AnalyserNode | null;
  output: AnalyserNode | null;
}
export interface RealtimeCallbacks {
  onStatus?: (s: 'connecting' | 'live' | 'ended' | 'error') => void;
  /** VOX2UX-1 — the call ended WITHOUT the user ending it (the host hung up a
   *  revoked call, or the connection failed). The client has already released
   *  the mic and audio; the hook resets and retains an optional terminal cause. */
  onRemoteEnded?: (error?: string) => void;
  /** RT-9c — live transcript updates. `turnId` is stable across a turn's
   *  interim (`final=false`) + settled (`final=true`) emissions so the consumer
   *  UPSERTS one streaming bubble. */
  onTranscript?: (text: string, role: 'user' | 'assistant', turnId: string, final: boolean) => void;
  onError?: (message: string) => void;
  /** Fired when an analyser becomes available (may fire again as the graph grows). */
  onAudioGraph?: (graph: VoiceAudioGraph) => void;
  /** ADR 0277 OQ-1 — context blocks that failed to compose at mint/connect
   *  (names only). Fired once, when known (OpenAI: from the connect response). */
  onDegraded?: (blocks: readonly string[]) => void;
  /** A7 (ADR 0467 follow-on) — a SENSITIVE tool call hit the firewall's
   *  require-approval verdict on the browser-relay transport. Implementations
   *  show the in-voice approval card and resolve with the text to hand the
   *  model: `approve()` re-invokes the call with the human's one-shot approval
   *  (the backend honors it only for a session with a bound user); `deny()`
   *  returns the honest refusal. No handler ⇒ the refusal text (old behavior). */
  onApprovalRequired?: (req: VoiceApprovalRequest) => Promise<string>;
}
/** The in-voice approval request handed to `onApprovalRequired`. */
export interface VoiceApprovalRequest {
  /** The wire tool name the model asked for. */
  name: string;
  /** Human-readable reason parsed from the bridge's typed refusal. */
  reason?: string;
  approve: () => Promise<string>;
  deny: () => string;
}
export interface RealtimeCtx { agentId?: string; sessionId: string; conversationId?: string }

interface BridgeOutcome { status?: string; result?: string; reason?: string }

/** Execute a model-requested tool call via the host bridge (allowlist + firewall + executor). */
async function bridgeToolCallRaw(agentId: string | undefined, sessionId: string, name: string, args: Record<string, unknown>, callId: string, isOpen: () => boolean, userApproved?: boolean): Promise<BridgeOutcome> {
  try {
    if (!isOpen()) return { status: 'denied', reason: 'This voice call has ended.' };
    const options: RequestInit = {
      method: 'POST',
      headers: { ...authedHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ ...(agentId ? { agentId } : {}), sessionId, name, arguments: args, callId, ...(userApproved ? { userApproved: true } : {}) }),
    };
    if (!isOpen()) return { status: 'denied', reason: 'This voice call has ended.' };
    const res = await fetch(TOOLCALL_PATH, options);
    // VOX2UX-8 (ADR 0893 D1/D2) — 401/403 means this call no longer has (or never had)
    // authority to act: the session is not this caller's, or the caller lost the scope.
    // That is terminal for the call, not a per-tool refusal to read aloud.
    if (res.status === 401 || res.status === 403) return { status: 'revoked' };
    return await res.json() as BridgeOutcome;
  } catch (err) {
    return { status: 'denied', reason: `Tool call failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The text a bridge outcome hands the model (the pre-A7 mapping, unchanged). */
function bridgeOutcomeText(j: BridgeOutcome): string {
  if (j.status === 'ok') return j.result ?? '';
  if (j.status === 'requires_approval') return `This action needs approval: ${j.reason ?? ''}`;
  return `Not permitted: ${j.reason ?? j.status ?? 'denied'}`;
}

/** The bridge's `requires_approval` reason is a typed JSON refusal — surface its
 *  human-readable half for the card; fall back to the raw string. */
function approvalReasonOf(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  try {
    const j = JSON.parse(reason) as { message?: string; detail?: string };
    return j.detail ?? j.message ?? reason;
  } catch { return reason; }
}

/** A7 — one tool call end-to-end: execute; on require-approval let the UI show
 *  the in-voice card (approve re-invokes with the one-shot flag); otherwise the
 *  plain text mapping. */
async function bridgeToolCall(cb: RealtimeCallbacks, agentId: string | undefined, sessionId: string, name: string, args: Record<string, unknown>, callId: string, isOpen: () => boolean): Promise<string> {
  const ended = 'Not permitted: this voice call has ended.';
  const revoked = (): string => {
    // Both the initial call and its approved retry obey the same host revocation.
    queueMicrotask(() => { if (isOpen()) cb.onRemoteEnded?.(); });
    return 'Not permitted: this call no longer has permission to act. The call is ending.';
  };
  if (!isOpen()) return ended;
  const outcome = await bridgeToolCallRaw(agentId, sessionId, name, args, callId, isOpen);
  if (!isOpen()) return ended;
  if (outcome.status === 'revoked') {
    // Gemini has no host sideband to hang up, so the client ends the call itself.
    return revoked();
  }
  if (outcome.status === 'requires_approval' && cb.onApprovalRequired) {
    const reason = approvalReasonOf(outcome.reason);
    return cb.onApprovalRequired({
      name,
      ...(reason ? { reason } : {}),
      approve: async () => {
        if (!isOpen()) return ended;
        const result = await bridgeToolCallRaw(agentId, sessionId, name, args, callId, isOpen, true);
        if (!isOpen()) return ended;
        return result.status === 'revoked' ? revoked() : bridgeOutcomeText(result);
      },
      deny: () => bridgeOutcomeText(outcome),
    });
  }
  return bridgeOutcomeText(outcome);
}

// ── OpenAI Realtime (WebRTC, host-mediated sideband — ADR 0141 RT-4) ─────────
// The browser does audio only: it makes the WebRTC offer, POSTs it to the HOST (not OpenAI),
// and applies the answer. The host owns the session (call_id), runs the server-side sideband
// that handles tool calls + captures transcripts. No OpenAI token is minted or sent to the
// browser (it never calls /session), no data channel, no client tool relay — closing the
// firewall-bypass + no-audit findings for OpenAI.
export async function startOpenAiRealtime(ctx: RealtimeCtx, cb: RealtimeCallbacks, checkStart?: () => void, registerCleanup?: RegisterVoiceCleanup): Promise<RealtimeHandle> {
  checkStart?.();
  cb.onStatus?.('connecting');
  checkStart?.();
  const pc = new RTCPeerConnection();
  let analysisCtx: AudioContext | null = null;
  let mic: MediaStream | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let audioEl: HTMLAudioElement | null = null;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    pc.ontrack = null; pc.onconnectionstatechange = null;
    if (audioEl) { const playback = audioEl; releaseVoiceResource(() => playback.pause()); playback.srcObject = null; }
    releaseVoiceResource(() => pc.close());
    releaseVoiceResource(() => analysisCtx?.close());
    for (const track of mic?.getTracks() ?? []) releaseVoiceResource(() => track.stop());
  };
  const unregister = registerCleanup?.(release);
  const check = (): void => { if (released) throw new Error('voice_start_retired'); checkStart?.(); if (released) throw new Error('voice_start_retired'); };
  try {
    check();
    const playback = new Audio(); audioEl = playback; playback.autoplay = true;
    // RT-8: analysis observes both legs; playback stays on the audio element.
    const analysis = new AudioContext(); analysisCtx = analysis;
    const graph: VoiceAudioGraph = { input: null, output: null };
    pc.ontrack = (event) => {
      if (released) return;
      const stream = event.streams[0] ?? null; playback.srcObject = stream;
      if (stream && !graph.output) {
        const output = analysis.createAnalyser(); output.fftSize = 1024;
        analysis.createMediaStreamSource(stream).connect(output);
        graph.output = output; cb.onAudioGraph?.({ ...graph });
      }
    };
    const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (released) { for (const track of acquired.getTracks()) releaseVoiceResource(() => track.stop()); throw new Error('voice_start_retired'); }
    mic = acquired;
    check();
    acquired.getTracks().forEach((track) => pc.addTrack(track, acquired));
    const input = analysis.createAnalyser(); input.fftSize = 1024;
    analysis.createMediaStreamSource(acquired).connect(input);
    graph.input = input; cb.onAudioGraph?.({ ...graph });
    const offer = await pc.createOffer(); check();
    await pc.setLocalDescription(offer); check();
    const answer = await connectOpenAiRealtime({ sdp: offer.sdp ?? '', ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}) }, check);
    check(); // A dispatched response is still a pending local start.
    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp }); check();
    if (answer.degraded?.length) cb.onDegraded?.(answer.degraded);
    check();
    cb.onStatus?.('live');
    check();
  } catch (error) {
    release();
    unregister?.();
    let retired = false;
    try { checkStart?.(); } catch { retired = true; }
    if (!retired) { cb.onStatus?.('error'); cb.onError?.(error instanceof Error ? error.message : 'OpenAI realtime connect failed'); }
    throw error;
  }
  // VOX2UX-1 (ADR 0893 D4): failed/closed ends the call; disconnection may recover.
  const endFromRemote = (): void => {
    if (released) return;
    release(); cb.onStatus?.('ended'); cb.onRemoteEnded?.();
  };
  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (state === 'failed' || state === 'closed') endFromRemote();
    else if (state === 'disconnected') graceTimer = setTimeout(() => { if (pc.connectionState !== 'connected') endFromRemote(); }, 5_000);
  };
  return { stop: () => { release(); unregister?.(); cb.onStatus?.('ended'); } };
}

/** Accumulates Gemini Live's INCREMENTAL transcription fragments into whole turns
 *  (RT-9). Fragments arrive one message at a time for both sides; a bubble per
 *  fragment would spam the thread, so we flush: the user's turn when the model
 *  starts answering (reads user → assistant in order), the assistant's turn on
 *  `turnComplete` (or barge-in / close, so partials aren't lost). Pure — unit-tested. */
export class TranscriptAccumulator {
  private user = '';
  private assistant = '';
  private userTurn = 0;
  private asstTurn = 0;
  /** `emit(text, role, turnId, final)`: interim (`final=false`) updates fire as
   *  fragments arrive so the transcript streams LIVE; the matching `final=true`
   *  fires on flush. `turnId` is stable across a turn's interim+final emissions so
   *  the consumer upserts ONE bubble instead of spamming new ones (RT-9c). */
  constructor(private readonly emit: (text: string, role: 'user' | 'assistant', turnId: string, final: boolean) => void) {}

  addUser(fragment: string): void {
    this.user += fragment;
    const t = this.user.trim();
    if (t) this.emit(t, 'user', `u${this.userTurn}`, false);
  }
  addAssistant(fragment: string): void {
    this.assistant += fragment;
    const t = this.assistant.trim();
    if (t) this.emit(t, 'assistant', `a${this.asstTurn}`, false);
  }

  /** The model started answering — commit the user's utterance first. */
  flushUser(): void {
    const t = this.user.trim();
    this.user = '';
    if (t) this.emit(t, 'user', `u${this.userTurn}`, true);
    this.userTurn += 1;
  }
  /** The model's turn completed (or was barged-in / the session closed). */
  flushAssistant(): void {
    const t = this.assistant.trim();
    this.assistant = '';
    if (t) this.emit(t, 'assistant', `a${this.asstTurn}`, true);
    this.asstTurn += 1;
  }
  /** Session teardown — nothing accumulated may be silently dropped. */
  flushAll(): void { this.flushUser(); this.flushAssistant(); }
}

/** Gemini Live's REQUIRED input rate. The API expects 16 kHz PCM16 mono — sending the
 *  device rate with an honest tag was the "listens but never answers" failure (RT-9). */
const GEMINI_INPUT_RATE = 16000;

// ── Gemini Live (WebSocket; ephemeral token from /session — no host sideband yet) ────────────
/** Cleanup is best-effort per resource, including rejected asynchronous close(). */
function releaseVoiceResource(release: () => void | Promise<void>): void {
  try { const pending = release(); if (pending) void pending.catch(() => {}); }
  catch { /* another owned resource still needs releasing */ }
}

export async function startGeminiRealtime(session: RealtimeSessionConfig, ctx: RealtimeCtx, cb: RealtimeCallbacks, checkStart?: () => void, registerCleanup?: RegisterVoiceCleanup): Promise<RealtimeHandle> {
  checkStart?.();
  cb.onStatus?.('connecting');
  checkStart?.();
  // RT-9d: permission precedes socket construction; no await may lose socket open
  // between construction and handler wiring. Every allocation after permission is
  // covered by the same partial-construction/terminal release.
  let cancelled = false;
  let cancelAcquired: (() => void) | undefined;
  const unregister = registerCleanup?.(() => { cancelled = true; cancelAcquired?.(); });
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((error: unknown) => { unregister?.(); throw error; });
  if (cancelled) { for (const track of mic.getTracks()) releaseVoiceResource(() => track.stop()); unregister?.(); throw new Error('voice_start_retired'); }
  let socket: WebSocket | null = null, input: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null, player: GeminiPcmPlayer | null = null;
  const captureDisposers: Array<() => void> = [];
  let closed = false, wentLive = false;
  const isOpen = (): boolean => !closed;
  const transcripts = new TranscriptAccumulator((text, role, turnId, final) => cb.onTranscript?.(text, role, `${ctx.sessionId}:${turnId}`, final));
  const release = (): void => {
    for (const dispose of captureDisposers.splice(0)) releaseVoiceResource(dispose);
    releaseVoiceResource(() => source?.disconnect());
    releaseVoiceResource(() => input?.close());
    releaseVoiceResource(() => player?.stop());
    if (socket) {
      socket.onopen = null; socket.onmessage = null; socket.onerror = null; socket.onclose = null;
      releaseVoiceResource(() => socket?.close());
    }
    for (const track of mic.getTracks()) releaseVoiceResource(() => track.stop());
  };
  const finish = (status?: 'ended' | 'error', message?: string, remote = false): void => {
    if (closed) return;
    closed = true; // Fence late decode/worklet/tool work before callbacks or close events.
    unregister?.();
    try { transcripts.flushAll(); } finally { release(); }
    if (status) cb.onStatus?.(status);
    if (message) cb.onError?.(message);
    if (remote) cb.onRemoteEnded?.(message);
  };
  cancelAcquired = () => finish();
  const pendingCurrent = (): boolean => {
    if (closed) return false;
    try { checkStart?.(); return true; }
    catch { finish('ended'); return false; }
  };
  const relayCallbacks: RealtimeCallbacks = { ...cb, onRemoteEnded: () => finish('ended', undefined, true) };
  try {
    checkStart?.();
    const ws = new WebSocket(`${session.connect.url}?access_token=${encodeURIComponent(session.token)}`); socket = ws;
    // RT-9a: capture at native device rate, then resample to the required16kHz.
    const inCtx = new AudioContext(); input = inCtx;
    void inCtx.resume().catch((error: unknown) => { finish('error', error instanceof Error ? error.message : 'Audio capture failed.', true); });
    const micSource = inCtx.createMediaStreamSource(mic); source = micSource;
    const graph: VoiceAudioGraph = { input: null, output: null };
    const inA = inCtx.createAnalyser(); inA.fftSize = 1024;
    micSource.connect(inA); graph.input = inA; cb.onAudioGraph?.({ ...graph });
    checkStart?.();
    const playback = new GeminiPcmPlayer(isOpen, (out) => { graph.output = out; cb.onAudioGraph?.({ ...graph }); }); player = playback;
    const sendPcm = (samples: Float32Array): void => {
      if (closed || ws.readyState !== ws.OPEN) return;
      const data = floatToPcm16Base64(samples);
      ws.send(JSON.stringify({ realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}` } } }));
    };
    const startCapture = async (): Promise<void> => {
      if (inCtx.audioWorklet) {
        await inCtx.audioWorklet.addModule(new URL('./pcmCaptureWorklet.js', import.meta.url));
        if (!pendingCurrent()) return;
        const node = new AudioWorkletNode(inCtx, 'openwop-pcm-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
        captureDisposers.push(() => { node.port.onmessage = null; }, () => node.disconnect());
        node.port.onmessage = (event: MessageEvent) => sendPcm(event.data as Float32Array);
        micSource.connect(node);
        return;
      }
      if (!pendingCurrent()) return;
      const processor = inCtx.createScriptProcessor(4096, 1, 1);
      captureDisposers.push(() => { processor.onaudioprocess = null; }, () => processor.disconnect());
      processor.onaudioprocess = (event) => sendPcm(resamplePcm(event.inputBuffer.getChannelData(0), inCtx.sampleRate, GEMINI_INPUT_RATE));
      micSource.connect(processor);
      const sink = inCtx.createGain(); captureDisposers.push(() => sink.disconnect());
      sink.gain.value = 0; processor.connect(sink); sink.connect(inCtx.destination);
    };
    let setupSent = false;
    const sendSetup = (): void => {
      if (setupSent || ws.readyState !== ws.OPEN || !pendingCurrent()) return;
      setupSent = true;
      ws.send(JSON.stringify({ setup: {
        model: `models/${session.model}`,
        systemInstruction: { parts: [{ text: session.instructions }] },
        tools: session.tools.length ? [{ functionDeclarations: session.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })) }] : [],
        generationConfig: { responseModalities: ['AUDIO'] },
        inputAudioTranscription: {}, outputAudioTranscription: {},
      } }));
    };
    const onSetupComplete = (): void => {
      if (wentLive || !pendingCurrent()) return;
      wentLive = true;
      void startCapture().then(() => { if (!closed) cb.onStatus?.('live'); })
        .catch((error: unknown) => { finish('error', error instanceof Error ? error.message : 'Audio capture failed.', true); });
    };
    ws.onopen = sendSetup;
    ws.onerror = () => { finish('error', 'Gemini Live connection error.', true); };
    ws.onmessage = (event) => {
      if (closed) return;
      void onGeminiMessage(event.data, ws, ctx, relayCallbacks, playback, transcripts, onSetupComplete, isOpen,
        (message) => finish('error', message, true))
        .catch((error: unknown) => { finish('error', error instanceof Error ? error.message : 'Gemini Live message failed.', true); });
    };
    ws.onclose = (event) => {
      if (!wentLive || (event.code !== 1000 && event.code !== 1005)) {
        finish('error', `Gemini Live closed (${event.code}${event.reason ? `: ${event.reason}` : ''})${wentLive ? '' : ' before setup completed'}.`, true);
      } else finish('ended', undefined, true);
    };
    // RT-9d insurance for an already-open socket after synchronous handler wiring.
    if (ws.readyState === ws.OPEN) sendSetup();
    return { stop: () => { finish(); } };
  } catch (error) {
    let retired = false;
    try { checkStart?.(); } catch { retired = true; }
    finish(retired ? 'ended' : 'error', retired ? undefined : error instanceof Error ? error.message : 'Gemini Live setup failed.');
    throw error;
  }
}

interface GeminiServerMessage {
  setupComplete?: Record<string, unknown>;
  toolCall?: { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> };
  serverContent?: {
    modelTurn?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
    outputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
    interrupted?: boolean;
    turnComplete?: boolean;
  };
  error?: { message?: string; code?: number };
}

async function onGeminiMessage(data: unknown, ws: WebSocket, ctx: RealtimeCtx, cb: RealtimeCallbacks, player: GeminiPcmPlayer, transcripts: TranscriptAccumulator, onSetupComplete: () => void, isOpen: () => boolean, onTerminalError: (message: string) => void): Promise<void> {
  if (!isOpen()) return;
  const text = data instanceof Blob ? await data.text() : String(data);
  if (!isOpen()) return;
  let msg: GeminiServerMessage;
  try { msg = JSON.parse(text); } catch { return; }

  if (msg.setupComplete) { onSetupComplete(); return; }
  if (msg.error) { onTerminalError(`Gemini Live error${msg.error.code ? ` (${msg.error.code})` : ''}: ${msg.error.message ?? 'unknown'}`); return; }

  if (msg.toolCall?.functionCalls?.length) {
    const responses = await Promise.all(msg.toolCall.functionCalls.map(async (fc) => {
      if (!isOpen()) return null;
      const result = await bridgeToolCall(cb, ctx.agentId, ctx.sessionId, fc.name ?? '', fc.args ?? {}, fc.id ?? '', isOpen);
      return { id: fc.id, name: fc.name, response: { result } };
    }));
    if (isOpen() && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
    return;
  }
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.interrupted) {
    player.stop(); // user barged in → drop queued model audio
    if (!isOpen()) return;
    transcripts.flushAssistant(); // …but keep what it SAID so far as the bubble
  }
  if (!isOpen()) return;
  const modelSpoke = (sc.modelTurn?.parts ?? []).length > 0 || !!sc.outputTranscription?.text;
  // The model started answering → the user's utterance is complete; commit it first
  // so the thread reads user → assistant in order.
  if (modelSpoke) transcripts.flushUser();
  for (const part of sc.modelTurn?.parts ?? []) {
    if (!isOpen()) return;
    const inline = part.inlineData;
    if (inline?.data && (inline.mimeType ?? '').startsWith('audio/pcm')) {
      const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? '')?.[1]) || 24000; // Gemini output ≈ 24kHz
      player.enqueue(inline.data, rate);
    }
  }
  // RT-9: transcription fragments are INCREMENTAL — accumulate, don't emit per-message.
  if (!isOpen()) return;
  if (sc.inputTranscription?.text) transcripts.addUser(sc.inputTranscription.text);
  if (!isOpen()) return;
  if (sc.outputTranscription?.text) transcripts.addAssistant(sc.outputTranscription.text);
  if (!isOpen()) return;
  if (sc.turnComplete) transcripts.flushAssistant();
}

/** Schedules sequential PCM16 chunks gaplessly on a Web Audio context (Gemini emits ~24kHz). */
class GeminiPcmPlayer {
  private ctx: AudioContext | null = null;
  private playHead = 0;
  private readonly active = new Set<AudioBufferSourceNode>();
  private analyser: AnalyserNode | null = null;

  /** `onAnalyser` (RT-8) fires once, when the lazily-created playback context exists —
   *  the waveform's output tap. Sources route THROUGH the analyser to the destination,
   *  so it observes exactly what is audible. */
  constructor(private readonly isOpen: () => boolean, private readonly onAnalyser?: (a: AnalyserNode) => void) {}

  enqueue(base64: string, rate: number): void {
    if (!this.isOpen()) return;
    let ctx = this.ctx;
    if (!ctx) {
      ctx = this.ctx = new AudioContext();
      const playbackContext = ctx;
      releaseVoiceResource(() => playbackContext.resume()); // first model audio arrives off-gesture → resume
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.connect(ctx.destination);
      this.onAnalyser?.(this.analyser);
    }
    if (!this.isOpen()) return;
    const bytes = bytesFromBase64(base64);
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    const buf = ctx.createBuffer(1, samples.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < samples.length; i += 1) ch[i] = (samples[i] ?? 0) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf; src.connect(this.analyser ?? ctx.destination);
    this.playHead = Math.max(this.playHead, ctx.currentTime);
    this.active.add(src);
    if (!this.isOpen()) { this.stop(); return; }
    src.start(this.playHead);
    this.playHead += buf.duration;
    src.onended = () => this.active.delete(src);
  }

  stop(): void {
    for (const s of this.active) releaseVoiceResource(() => s.stop());
    this.active.clear();
    this.playHead = 0;
    this.analyser = null;
    const context = this.ctx; this.ctx = null;
    if (context) releaseVoiceResource(() => context.close());
  }
}

/** Float32 [-1,1] mic samples → base64 of little-endian PCM16. */
function floatToPcm16Base64(input: Float32Array): string {
  const pcm = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i] ?? 0);
  return btoa(bin);
}

function bytesFromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

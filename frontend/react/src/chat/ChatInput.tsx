/**
 * Auto-resizing textarea + send / stop / mic buttons + pending-audio
 * attachment chip.
 *
 * Voice input uses MediaRecorder (multi-modal). The recorded audio
 * blob is attached to the next send() as a ContentPart, and the
 * model (Gemini today; Anthropic/OpenAI Phase 4 v2) transcribes
 * implicitly as part of its response. Bypasses the Web Speech API
 * entirely — no Google-cloud dependency, works in Firefox.
 *
 * Keyboard contract:
 *   - Enter (no modifier) → send
 *   - Shift+Enter → newline
 *   - Esc (while streaming) → cancel
 */

import { useMediaQuery } from '../ui/useMediaQuery.js';
import { Button } from '../ui/Button.js';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ComboboxWiring } from './lib/comboboxWiring.js';
import { useTranslation } from 'react-i18next';
import { useAudioRecorder, blobToBase64, type RecordedAudio } from './hooks/useAudioRecorder.js';
import { formatDurationSeconds } from '../i18n/format.js';
import { SlashAutocomplete } from './SlashAutocomplete.js';
import { SlashInputsPanel, type SlashInputsState } from './SlashInputsPanel.js';
import { AgentHandoffHint } from './AgentHandoffHint.js';
import { stageSlashInputs } from './lib/slashInputs.js';
import { toRunInputs } from '../ui/RunInputsForm.js';
import { refreshWorkflowMentionCache } from './lib/workflowMentions.js';
import type { TemplateIntent } from './lib/slashTemplates.js';
import { voicePhaseKey } from './lib/voicePhaseWords.js';
import { voiceCtxBlockLabels } from './voiceCtxLabels.js';
import { forgetSubmittingComposer, markSubmittingComposer, registerComposerText, subscribeLiveComposer, takeStagedComposerDraft } from './composerSeed.js';
import { AgentMentionAutocomplete } from './AgentMentionAutocomplete.js';
import type { AgentMentionEntry } from './lib/agentMentions.js';
import { BoardMentionAutocomplete } from './BoardMentionAutocomplete.js';
import { MicIcon, ActivityIcon, SendIcon, StopIcon, PaperclipIcon, PlusIcon, XIcon, AlertIcon, SkipForwardIcon, Volume2Icon, VolumeOffIcon } from '../ui/icons/index.js';
import { Menu } from '../ui/Menu.js';
import { announce } from '../ui/announce.js';
import {
  type UploadOwner,
  fileToContentPart,
  attachmentRejectionReason,
  isImageMime,
  mimeOf,
  ATTACHMENT_ACCEPT,
} from '../client/mediaClient.js';
import type { ContentPart } from './hooks/useChatSession.js';

// RT-8 — the live-conversation waveform. LAZY: ChatInput sits in the entry chunk
// (bundle budget is tight) and the canvas animation is only needed while a live
// voice session is actually running. The dynamic import keeps the composer
// voice-feature-agnostic at module-graph level (nothing loads until live starts).
const VoiceWaveform = lazy(() => import('./voice/VoiceWaveform.js').then((m) => ({ default: m.VoiceWaveform })));
// The picker-templates ADR — the template preflight / gallery overlay. LAZY for
// the same entry-chunk reason, and because it reaches the builder's preflight
// modal (the builder never enters the chat's static module graph).
const ChatTemplateOverlay = lazy(() => import('./ChatTemplateOverlay.js').then((m) => ({ default: m.ChatTemplateOverlay })));

/** Draft persistence (crash/refresh safety). The composer's in-progress text is
 *  mirrored to localStorage under a caller-supplied, surface-stable key so a tab
 *  refresh or a browser crash restores exactly what the user was typing. This is
 *  DISTINCT from chat history — a draft never creates a conversation; history is
 *  only written once a prompt is actually sent. */
function readDraft(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* quota / disabled — drafts are best-effort */
  }
}

interface PendingAudio {
  id: string;
  audio: RecordedAudio;
}

interface PendingFile {
  id: string;
  file: File;
  isImage: boolean;
  /** Object URL for an image thumbnail; revoked on remove/submit. */
  previewUrl?: string;
}

/**
 * ADR 1197 P4 — files that go to a LANE's own store instead of the model (the
 * collaborator portal). The lane owns the limits and their copy: the composer
 * refuses a file the lane refuses before anything is sent, and hands the picked
 * `File`s to `onSend` untouched (no inline parts, no member media upload).
 */
export interface ComposerFileLane {
  /** The file picker's `accept`. */
  accept: string;
  /** The limits in a sentence: the attach button's title, and shown while files are picked. */
  hint: string;
  /** Why `file` cannot be picked, given how many already are; null to accept it. */
  refuse: (file: File, alreadyPicked: number) => string | null;
  onSend: (text: string, files: File[]) => void;
}

interface Props {
  onSend: (text: string, attachments?: readonly ContentPart[]) => void;
  /** When provided AND `disabled` is true (turn in flight), Send morphs into Stop. */
  onCancel?: (() => void | Promise<void>) | null;
  disabled?: boolean;
  /** Optional synchronous owner admission, checked again after attachment prep.
   * Does not change Stop/in-flight semantics; false preserves the whole draft. */
  canSubmit?: (text: string, hasAttachments: boolean) => boolean;
  canStartVoice?: () => boolean;
  placeholder?: string;
  /** ADR 0192 D8 — channel-scoped `@` entries; absent ⇒ the tenant-wide list. */
  mentionEntries?: readonly AgentMentionEntry[];
  /** Reason the send button is disabled, shown in title tooltip. */
  disabledReason?: string | undefined;
  /** Fill the composer from the surface that owns it (a welcome-card pick).
   *  A new `nonce` applies `text`; the person still presses Enter to send. */
  seed?: { text: string; nonce: number } | undefined;
  /** Add text from the surface that owns this composer (a portal section's "ask
   *  about this") BELOW what is typed, and focus it. A new `nonce` applies it once;
   *  the person still presses Enter to send. */
  append?: { text: string; nonce: number } | undefined;
  /** Hint that the active provider supports audio input. When false, the
   *  "Send audio" option is hidden (a clip can't be read by this model). */
  supportsAudioInput?: boolean;
  /** Live-conversation mode (ADR 0147), injected by the composer owner so this
   *  generic input stays voice-feature-agnostic (structural type — no
   *  `chat/voice/` import). Absent ⇒ no live mode here (e.g. embeds). */
  liveVoice?: {
    degraded?: readonly string[];
    available: boolean;
    active: boolean;
    phase: string;
    onToggle: () => void;
    /** RT-8: live analyser taps (mic + model speech) driving the waveform;
     *  absent/null on the walkie fallback or before the session's graph exists. */
    audioGraph?: { input: AnalyserNode | null; output: AnalyserNode | null } | null;
    /** ADR 0304 — live-boardroom floor controls (board voice mode only):
     *  skip the current spoken turn / mute the voices without ending the call. */
    boardVoice?: {
      queued: number;
      muted: boolean;
      speakingAgentId: string | null;
      onSkip: () => void;
      onToggleMute: () => void;
    };
  };
  /** Hint that the active model accepts image input (vision). When false,
   *  an attached image is flagged with a "switch models" warning. */
  supportsImageInput?: boolean;
  /** Hint that the active model accepts PDF documents (Anthropic / Gemini).
   *  Text files (.txt/.md/.json/.csv) inline as text and work everywhere. */
  supportsPdfInput?: boolean;
  /** ADR 0768 D1 — the shell's submit-time agent entries, for the handoff hint. */
  agentEntries?: readonly AgentMentionEntry[];
  /** Next-message modifiers (web search, workflow tools) rendered as a slim chip
   *  row above the input bar — they change the message you're about to send, so
   *  they live with the composer, not in the header. Omitted in surfaces (e.g.
   *  embeds) that expose no modifiers → the row doesn't render. */
  leadingControls?: ReactNode;
  /** ADR 0768 P3 — show the `@@` Board chip. The CALLER resolves the
   *  `advisory-board` toggle (ConversationView already reads feature access), so
   *  the composer stays free of feature-access context for its many test hosts. */
  boardSigil?: boolean;
  /** ADR 0768 P6 — a narrow HOST (the Pocket) regardless of viewport: fold the
   *  sigil chips into the `+` menu. */
  compact?: boolean;
  /** Optional localStorage key under which the in-progress text is mirrored so a
   *  refresh / crash restores it (and re-loaded when the key changes, e.g. on a
   *  conversation switch). Omit it (embeds) for a non-persisted, ephemeral
   *  composer. A draft is never chat history — it's cleared the moment the
   *  message is sent. */
  draftKey?: string;
  /** ADR 1099 P4 — plain text only (the collaborator portal): no `/` and `@`
   *  pickers, no sigil chips, no attachments, no hand-off hint. Those reach the
   *  viewer's OWN workspace, which an outsider lane must never offer. The one
   *  exception is `fileLane` (ADR 1197 P4): files that go to the lane's store. */
  plainText?: boolean;
  /** ADR 1211 D5.2 — the conversation's org/project, sent with an uploaded
   *  attachment so its bytes are read by the conversation's people. */
  uploadOwner?: UploadOwner | undefined;
  /** ADR 1197 P4 — with `plainText`, the one attach control, for the lane's files. */
  fileLane?: ComposerFileLane;
}

export function ChatInput({
  onSend,
  onCancel,
  disabled,
  canSubmit,
  canStartVoice,
  placeholder,
  mentionEntries,
  disabledReason,
  supportsAudioInput,
  supportsImageInput,
  supportsPdfInput,
  agentEntries,
  leadingControls,
  boardSigil = false,
  compact = false,
  liveVoice,
  draftKey,
  seed,
  append,
  plainText = false,
  uploadOwner,
  fileLane,
}: Props): JSX.Element {
  const { t } = useTranslation('chat');
  // CHAT-7/A11Y-8 — surface the live-voice PHASE. The visible word rides the
  // placeholder (and the pill while connecting); announcements go through ONE
  // sr-only role=status region below. The textarea's aria-label stays FROZEN —
  // churning the field's accessible NAME per phase would re-announce the whole
  // field identity on every transition.
  const voicePhase = liveVoice?.phase ?? 'idle';
  const phaseWord = t(voicePhaseKey(voicePhase));
  const [phaseAnnounce, setPhaseAnnounce] = useState('');
  const prevPhaseRef = useRef(voicePhase); // init to current: mount announces nothing
  useEffect(() => {
    if (prevPhaseRef.current === voicePhase) return undefined;
    prevPhaseRef.current = voicePhase;
    setPhaseAnnounce(t(voicePhaseKey(voicePhase)));
    const id = setTimeout(() => setPhaseAnnounce(''), 3000);
    return () => clearTimeout(id);
  }, [voicePhase, t]);
  // RCL-UX-4 — ANNOUNCE the reduced-context state. The chip below carries its
  // detail in `title` (mouse-only) + an `sr-only` span inside a conditionally
  // mounted element — which, per the repo's own live-region doctrine, announces
  // NOTHING when the session opens degraded. A voice session is an eyes-busy
  // context, so route the same localized sentence through the global announcer
  // once per degraded session (keyed on the ledger, not the render).
  const degradedAnnounceKey = liveVoice?.active && (liveVoice.degraded?.length ?? 0) > 0
    ? (liveVoice.degraded ?? []).join(',')
    : null;
  const prevDegradedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!degradedAnnounceKey || prevDegradedKeyRef.current === degradedAnnounceKey) return;
    prevDegradedKeyRef.current = degradedAnnounceKey;
    announce(t('voiceReducedContextTitle', { blocks: voiceCtxBlockLabels(t, degradedAnnounceKey.split(',')) }));
  }, [degradedAnnounceKey, t]);
  // Seed from a one-shot staged draft (ADR 0334 5b — another surface opened the
  // chat with a pre-filled composer, e.g. "improve this selection with AI"), else
  // from the persisted draft on first mount (no flash) so a refresh/crash restores
  // in-progress text. The effects below keep it in sync as the user types and
  // re-load it when `draftKey` changes (conversation switch).
  const [text, setText] = useState(() => draftKey ? readDraft(draftKey) : '');
  // CC-UX-2 — expose the live text by key, so a tab re-key carries it to the new key.
  const liveTextRef = useRef(text);
  const committedDraft = useRef<{ key: string | undefined; text: string; initialized: boolean }>({ key: undefined, text: '', initialized: false });
  const submittingDraft = useRef(false);
  useEffect(() => (draftKey ? registerComposerText(draftKey, () => liveTextRef.current) : undefined), [draftKey]);
  // ADR 0768 B2 — a picked `/workflow`'s typed inputs, staged for the dispatch on send.
  const [slashInputs, setSlashInputs] = useState<SlashInputsState | null>(null);
  // The picker-templates ADR — a template picked in `/` opens the shared
  // preflight over the chat. `restoreText` puts the typed `/query` back if the
  // person cancels, so they land where they were.
  const [templateOverlay, setTemplateOverlay] = useState<{ intent: TemplateIntent; restoreText: string } | null>(null);
  const [pendingAudio, setPendingAudio] = useState<PendingAudio | null>(null);
  const [pendingFiles, setPendingFiles] = useState<readonly PendingFile[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Tracked for the @-mention popover. Synced from onChange / onSelect
  // / onClick / onKeyUp on the textarea so the popover sees the live
  // caret position.
  const [cursorPos, setCursorPos] = useState(0);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // grade-ux CHATUX-1 — ARIA combobox wiring: each picker reports its highlighted
  // option; the textarea points aria-activedescendant/-controls/-expanded at it.
  // At most one picker shows options at a time (`/`, `@`, `@@` triggers are
  // mutually exclusive), so the first non-null report is THE active one.
  const pickerIdBase = useId().replace(/:/g, '');
  const [activeOption, setActiveOption] = useState<{ slash: string | null; agent: string | null; board: string | null }>({ slash: null, agent: null, board: null });
  const wiring = useMemo(() => {
    const make = (key: 'slash' | 'agent' | 'board'): ComboboxWiring => ({
      listboxId: `${pickerIdBase}-${key}`,
      onActiveChange: (id) => setActiveOption((prev) => (prev[key] === id ? prev : { ...prev, [key]: id })),
    });
    return { slash: make('slash'), agent: make('agent'), board: make('board') };
  }, [pickerIdBase]);
  const activeKey = activeOption.slash ? 'slash' : activeOption.agent ? 'agent' : activeOption.board ? 'board' : null;
  // ADR 0770 — `role="combobox"` REQUIRES `aria-controls` in both states. Open,
  // it names the active picker's listbox; closed, it names the always-rendered
  // container the pickers mount into, so the reference never dangles.
  const pickersId = `${pickerIdBase}-pickers`;

  function syncCursor(): void {
    const el = taRef.current;
    if (!el) return;
    setCursorPos(el.selectionStart ?? 0);
  }

  const recorder = useAudioRecorder();

  // Re-load the draft when the key changes (e.g. switching conversations swaps
  // in that conversation's own in-progress text). The initial committed setup
  // also consumes its exact one-shot stage; ordinary typing only publishes
  // the actual text and never re-reads another key.
  useLayoutEffect(() => {
    const previous = committedDraft.current;
    if (!previous.initialized || previous.key !== draftKey) {
      if (previous.initialized && previous.key) writeDraft(previous.key, previous.text);
      // Consume a one-shot only after commit, not in a replayed initializer.
      const next = takeStagedComposerDraft(draftKey) ?? (draftKey ? readDraft(draftKey) : '');
      committedDraft.current = { key: draftKey, text: next, initialized: true };
      liveTextRef.current = next;
      if (next !== text) setText(next);
    } else {
      committedDraft.current = { key: draftKey, text, initialized: true };
      liveTextRef.current = text;
    }
  }, [draftKey, text]);


  // ADR 0565 — live-seed lane: the selection-rewrite affordance seeds THIS
  // already-mounted composer (no navigation, so the mount-time stage above
  // never fires). Appends below any in-progress text rather than clobbering
  // it, then moves focus so the user can edit/send the quoted draft.
  // A pick on this surface's own empty state fills THIS composer (never a
  // different mounted one, which the global live-seed lane below could pick).
  useEffect(() => {
    if (!seed) return;
    setText(seed.text);
    setCursorPos(seed.text.length);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(seed.text.length, seed.text.length);
    });
  }, [seed]);

  // The live sink, also handed to `markSubmittingComposer` on submit (ADR 0993 D1)
  // so a command's inserted text reaches THIS composer, not the first mounted one.
  const liveSink = useCallback((seeded: string): boolean => {
    setText((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')}\n\n${seeded}` : seeded));
    taRef.current?.focus();
    return true;
  }, []);
  useEffect(() => {
    const off = subscribeLiveComposer(liveSink);
    return () => { off(); forgetSubmittingComposer(liveSink); };
  }, [liveSink]);
  // By nonce, not by effect run: adding is not idempotent, and StrictMode runs
  // an effect twice.
  const appendedNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!append || appendedNonce.current === append.nonce) return;
    appendedNonce.current = append.nonce;
    liveSink(append.text);
  }, [append, liveSink]);

  // Mirror the live text to localStorage (debounced) so a refresh / crash
  // restores it. No-op when no key is supplied (ephemeral embeds).
  useEffect(() => {
    if (!draftKey) return;
    const id = setTimeout(() => {
      const current = committedDraft.current;
      if (current.key === draftKey && current.text === text) writeDraft(draftKey, text);
    }, 250);
    return () => clearTimeout(id);
  }, [draftKey, text]);

  // A reload/unmount can precede 250ms. Flush only the actual committed key/text;
  // never resurrect the old draft during a synchronous accepted submission.
  useEffect(() => {
    const flush = (): void => {
      const current = committedDraft.current;
      if (!submittingDraft.current && current.initialized && current.key) writeDraft(current.key, current.text);
    };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, []);

  // Warm the workflow @-mention cache from the backend ownership index on
  // mount (ADR 0163 follow-on) so the caller's REAL owned workflows are
  // available to the `/` picker AND the LLM tool list before the first send.
  // Best-effort: failure leaves the demo + localStorage sources untouched.
  // ADR 1099 P4 — never in a plain-text composer: it has no `/` picker, and the
  // list is the viewer's OWN workspace, which an outsider lane must not read.
  useEffect(() => {
    if (plainText) return;
    void refreshWorkflowMentionCache();
  }, [plainText]);

  // Auto-resize: clamp scrollHeight to the textarea's own CSS max-height
  // (`--chat-input-height-max`, min(40vh, 320px)) — read, not hard-coded, so a
  // long draft gets room on a tall window and the token stays the one source.
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = parseFloat(getComputedStyle(el).maxHeight);
    el.style.height = `${Number.isFinite(max) ? Math.min(el.scrollHeight, max) : el.scrollHeight}px`;
  }, [text]);

  // Revoke any outstanding image-thumbnail object URLs on unmount.
  useEffect(() => () => {
    for (const f of pendingFiles) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
  }, [pendingFiles]);

  function addFiles(files: FileList | null): void {
    if (!files || files.length === 0) return;
    const accepted: PendingFile[] = [];
    let firstReason: string | null = null;
    for (const file of Array.from(files)) {
      const reason = fileLane ? fileLane.refuse(file, pendingFiles.length + accepted.length) : attachmentRejectionReason(file);
      if (reason) { firstReason ??= reason; continue; }
      const isImage = isImageMime(mimeOf(file));
      accepted.push({
        id: crypto.randomUUID(),
        file,
        isImage,
        ...(isImage ? { previewUrl: URL.createObjectURL(file) } : {}),
      });
    }
    setAttachError(firstReason);
    if (accepted.length > 0) setPendingFiles((prev) => [...prev, ...accepted]);
  }

  function removeFile(id: string): void {
    setPendingFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== id);
    });
  }

  function clearPendingFiles(files: readonly PendingFile[]): void {
    for (const f of files) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
    setPendingFiles([]);
  }

  async function submit(): Promise<void> {
    if (disabled || canSubmit?.(text.trim(), pendingAudio !== null || pendingFiles.length > 0) === false) return;
    if (!text.trim() && !pendingAudio && pendingFiles.length === 0) return;
    if (fileLane) {
      // The lane stores the files itself; nothing becomes a model part here.
      markSubmittingComposer(liveSink);
      fileLane.onSend(text.trim(), pendingFiles.map((pf) => pf.file));
      setText('');
      if (draftKey) writeDraft(draftKey, '');
      clearPendingFiles(pendingFiles);
      setAttachError(null);
      return;
    }
    const attachments: ContentPart[] = [];
    if (pendingAudio) {
      const dataBase64 = await blobToBase64(pendingAudio.audio.blob);
      attachments.push({
        type: 'audio',
        mimeType: pendingAudio.audio.mimeType,
        dataBase64,
        durationSeconds: pendingAudio.audio.durationSeconds,
      });
    }
    // Convert pending files (inline small / upload large). If any fail, abort
    // the send and surface the error rather than silently dropping the file.
    try {
      for (const pf of pendingFiles) {
        attachments.push(await fileToContentPart(pf.file, uploadOwner));
      }
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : t('attachmentFailed'));
      return;
    }
    if (canSubmit?.(text.trim(), attachments.length > 0) === false) return;
    if (slashInputs) stageSlashInputs(slashInputs.slug, toRunInputs(slashInputs.variables, slashInputs.values));
    markSubmittingComposer(liveSink);
    submittingDraft.current = true;
    try {
      onSend(text.trim(), attachments.length > 0 ? attachments : undefined);
      setText('');
      if (draftKey) writeDraft(draftKey, '');
      if (committedDraft.current.key === draftKey) committedDraft.current = { key: draftKey, text: '', initialized: true };
      setPendingAudio(null);
      clearPendingFiles(pendingFiles);
      setAttachError(null);
    } finally {
      submittingDraft.current = false;
    }
  }

  function onKey(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // Belt-and-braces: any popover (SlashAutocomplete, the @-mention
    // popover, future popovers) should stopPropagation on the native
    // event so React's synthetic handler never sees the key — but if
    // a future popover forgets, the `defaultPrevented` check here is
    // a backstop that prevents submitting a half-typed command/mention.
    if (e.defaultPrevented) return;
    // An input method (Chinese, Japanese, Korean...) is still composing: its Enter picks the
    // candidate, it does not send. Safari reports the confirming keydown as keyCode 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      void submit();
    } else if (e.key === 'Escape' && disabled && onCancel) {
      e.preventDefault();
      void onCancel();
    }
  }

  async function toggleVoice(): Promise<void> {
    if (recorder.isRecording) {
      const audio = await recorder.stop();
      if (audio) {
        setPendingAudio({ id: crypto.randomUUID(), audio });
      }
    } else {
      await recorder.start();
    }
  }

  const canSend = !disabled && canSubmit?.(text.trim(), pendingAudio !== null || pendingFiles.length > 0) !== false
    && (text.trim().length > 0 || pendingAudio !== null || pendingFiles.length > 0);

  // ADR 0768 P1 — sigil chips. Both place the caret after the sigil so the
  // picker (which reads text + cursorPos) opens on the next render.
  const canSeedSlash = /^\s*(@[a-z0-9][a-z0-9-]*\s+)?$/i.test(text);
  function placeCaret(next: string, pos: number): void {
    setText(next);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
      setCursorPos(pos);
    });
  }
  function seedSlash(): void {
    const next = text.trim() === '' ? '/' : `${text.replace(/\s*$/, ' ')}/`;
    placeCaret(next, next.length);
  }
  function seedMention(sigil: '@' | '@@'): void {
    const pos = Math.min(cursorPos, text.length);
    const before = text.slice(0, pos);
    const lead = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    placeCaret(`${before}${lead}${sigil}${text.slice(pos)}`, pos + lead.length + sigil.length);
  }
  const seedAgent = (): void => seedMention('@');
  // ADR 0768 P3 — `@@` convenes a Board of Advisors (BoardMentionAutocomplete).
  const seedBoard = (): void => seedMention('@@');
  const narrowViewport = useMediaQuery('(max-width: 479px)');
  const narrowComposer = compact || narrowViewport;

  return (
    <div className="u-relative">
      {/* Unified slash picker — shows built-in commands AND
          registered workflows in one menu, grouped under subheads.
          Replaces the prior CommandAutocomplete after the 2026-05-28
          mention-symbol swap (`@` is now agents, `/` is unified). */}
      {/* ADR 1099 P4 — the container stays (aria-controls names it); a plain-text
          composer mounts no picker into it. */}
      {plainText ? <div id={pickersId} /> : (<>
      <div id={pickersId}>
        <SlashAutocomplete
          text={text}
          combobox={wiring.slash}
          onPick={(newText) => { setText(newText); taRef.current?.focus(); }}
          onDismiss={() => { /* dismiss is implicit on text change */ }}
          // Clearing the `/query` closes the picker, so its window-level key
          // handler cannot take the overlay's Enter or Esc.
          onTemplateIntent={(intent) => { setTemplateOverlay({ intent, restoreText: text }); setText(intent.prefix); }}
        />
        {/* `@` picker — agents only (was workflows pre-2026-05-28).
            Workflows live under `/` in SlashAutocomplete above. In a CHANNEL the
            entries are the channel's agent MEMBERS (server mention slugs) instead
            of the tenant-wide list (ADR 0192 D8). */}
        <AgentMentionAutocomplete
          text={text}
          combobox={wiring.agent}
          cursorPos={cursorPos}
          {...(mentionEntries ? { entriesOverride: mentionEntries } : {})}
          onPick={(newText, newCursorPos) => {
            setText(newText);
            // Restore the cursor after React commits the new value.
            requestAnimationFrame(() => {
              const el = taRef.current;
              if (!el) return;
              el.focus();
              el.setSelectionRange(newCursorPos, newCursorPos);
              setCursorPos(newCursorPos);
            });
          }}
          onDismiss={() => { /* dismiss is implicit on text/cursor change */ }}
        />
        {/* `@@` picker — Boards of Advisors. Mutually exclusive with the `@`
            agent picker above (single `@` vs `@@` triggers never overlap). */}
        <BoardMentionAutocomplete
          text={text}
          combobox={wiring.board}
          cursorPos={cursorPos}
          onPick={(newText, newCursorPos) => {
            setText(newText);
            requestAnimationFrame(() => {
              const el = taRef.current;
              if (!el) return;
              el.focus();
              el.setSelectionRange(newCursorPos, newCursorPos);
              setCursorPos(newCursorPos);
            });
          }}
          onDismiss={() => { /* dismiss is implicit on text/cursor change */ }}
        />
      </div>
      <SlashInputsPanel text={text} onChange={setSlashInputs} />
      {templateOverlay && (
        <Suspense fallback={null}>
          <ChatTemplateOverlay
            intent={templateOverlay.intent}
            onClose={() => {
              const restore = templateOverlay.restoreText;
              setTemplateOverlay(null);
              placeCaret(restore, restore.length);
            }}
            onInstantiated={(next) => {
              setTemplateOverlay(null);
              placeCaret(next, next.length);
            }}
          />
        </Suspense>
      )}
      <AgentHandoffHint text={text} hasAttachments={pendingFiles.length > 0 || pendingAudio !== null} inChannel={mentionEntries !== undefined} entries={agentEntries} />
      </>)}
      {pendingAudio && (
        <div className="chatinput-voice-attachment">
          <MicIcon size={16} />
          <span className="chatinput-voice-attachment-label">
            {t('voiceAttachmentLabel', {
              duration: formatDurationSeconds(pendingAudio.audio.durationSeconds),
              mimeType: pendingAudio.audio.mimeType.split(';')[0],
            })}
            {supportsAudioInput === false && (
              <span
                className="chatinput-voice-attachment-warning"
                title={t('voiceModelUnsupported')}
              >
                {t('voiceModelUnsupportedShort')}
              </span>
            )}
          </span>
          <Button
            variant="secondary" size="sm" className="chatinput-voice-remove"
            onClick={() => setPendingAudio(null)}
            aria-label={t('removeVoiceAttachment')}
          >
            {t('common:remove')}
          </Button>
        </div>
      )}
      {/* ADR 0768 D2 — say it in text, not only in a hover title on a warning icon. */}
      {fileLane && pendingFiles.length > 0 ? <p className="chatinput-attach-note">{fileLane.hint}</p> : null}
      {!fileLane && pendingFiles.some((pf) => (pf.isImage && supportsImageInput === false) || (pf.file.type === 'application/pdf' && supportsPdfInput === false)) ? (
        <p className="chatinput-attach-note">
          <AlertIcon size={12} /> {t('attachUnreadableNote')}
        </p>
      ) : null}
      {pendingFiles.length > 0 && (
        <div className="u-flex u-wrap u-gap-1-5 u-mb-1-5">
          {pendingFiles.map((pf) => {
            const isPdf = pf.file.type === 'application/pdf';
            const cantSend = !fileLane && (
              (pf.isImage && supportsImageInput === false) ||
              (isPdf && supportsPdfInput === false));
            return (
              <div
                key={pf.id}
                className="chatinput-file-chip"
                style={{
                  border: `1px solid ${cantSend ? 'var(--color-warning)' : 'var(--rule)'}`,
                }}
                title={cantSend ? t('cantReadAttachment') : pf.file.name}
              >
                {pf.isImage && pf.previewUrl ? (
                  <img
                    src={pf.previewUrl}
                    alt={pf.file.name}
                    className="chatinput-file-thumb"
                  />
                ) : (
                  <PaperclipIcon size={14} />
                )}
                <span className="u-flex-1 u-truncate">
                  {pf.file.name}
                </span>
                {cantSend && (
                  <span className="u-text-warning u-iflex" title={t('unsupportedByModel')}>
                    <AlertIcon size={12} />
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => removeFile(pf.id)}
                  aria-label={t('removeNamed', { name: pf.file.name })}
                  className="chatinput-file-remove"
                >
                  <XIcon size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      {attachError && (
        <div role="alert" className="alert error u-mb-1-5 chatinput-meta">{attachError}</div>
      )}
      {/* Voice-phase announcements (CHAT-7/A11Y-8): one polite status region;
          latest phase word wins, cleared after 3s. */}
      {liveVoice ? <span className="sr-only" role="status">{phaseAnnounce}</span> : null}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={fileLane ? fileLane.accept : ATTACHMENT_ACCEPT}
        onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
        className="u-hidden"
        aria-hidden="true"
        tabIndex={-1}
      />
      {leadingControls && (
        <div className="chatinput-modifiers">{leadingControls}</div>
      )}
      {/* M3 (ADR 1267): the bar is a row of two parts. The pill field holds the
          text and its in-field actions (attach, `/`, `@`, mic); Send, or Stop
          while a reply streams, is the filled circle after it. DOM order is the
          tab order: text, in-field actions, then Send/Stop. */}
      <div className="chatinput-bar">
        <div className="chatinput-field">
        <textarea
          ref={taRef}
          data-walkthrough="chat.composer"
          rows={1}
          value={text}
          onChange={(e) => { setText(e.target.value); setCursorPos(e.target.selectionStart ?? 0); }}
          onKeyDown={onKey}
          onKeyUp={syncCursor}
          onSelect={syncCursor}
          onClick={syncCursor}
          placeholder={liveVoice?.active ? phaseWord : recorder.isRecording ? t('recordingPlaceholder') : (placeholder ?? t('askAnythingPlaceholder'))}
          aria-label={t('composerAriaLabel')}
          // ADR 0770 (row-1 gap) — ARIA 1.2 editable combobox. `aria-expanded` is
          // not valid on the implicit textbox role, so without this a screen
          // reader was never told the picker popup opened.
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={activeKey !== null}
          aria-controls={activeKey ? wiring[activeKey].listboxId : pickersId}
          {...(activeKey ? { 'aria-activedescendant': activeOption[activeKey]! } : {})}
          // Typing stays open while a reply streams — only SENDING waits
          // (`submit` returns early and Send is Stop). Disabling the field threw
          // the caret out of it on every send and blocked writing the next turn.
          spellCheck={false}
          className="chatinput-textarea"
        />
        {plainText ? (fileLane ? (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
            title={fileLane.hint}
            aria-label={t('attachFile')}
            className="chatinput-attach-btn"
          >
            <PaperclipIcon size={18} />
          </button>
        ) : null) : narrowComposer ? (
          // ADR 0768 P6 — on a narrow composer the chips would squeeze the text
          // area to nothing; the same four actions live behind the `+` menu.
          <Menu
            label={t('composerMoreActions')}
            triggerTitle={t('composerMoreActions')}
            triggerClassName="chatinput-attach-btn"
            triggerContent={<PlusIcon size={18} />}
            disabled={disabled ?? false}
            dropUp
            items={[
              { id: 'attach', label: t('attachFile'), onSelect: () => fileInputRef.current?.click() },
              { id: 'workflow', label: t('sigilWorkflowAria'), onSelect: seedSlash, disabled: !canSeedSlash, ...(canSeedSlash ? {} : { title: t('sigilWorkflowBlockedTitle') }) },
              { id: 'agent', label: t('sigilAgentAria'), onSelect: seedAgent },
              ...(boardSigil ? [{ id: 'board', label: t('sigilBoardAria'), onSelect: seedBoard }] : []),
            ]}
          />
        ) : (
        <>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled}
          title={t('attachFileTitle')}
          aria-label={t('attachFile')}
          className="chatinput-attach-btn"
        >
          <PlusIcon size={18} />
        </button>
        {/* ADR 0768 P1 — the composer's sigils made visible. They only SEED the
            text; the existing `/` and `@` autocompletes do the rest, so there is
            one picker per sigil, not a second one. `/` opens only on an empty
            message or an `@agent ` hand-off prefix (detectSlashTrigger's grammar),
            so it is disabled — with a reason — once other text is typed. */}
        <Button
          variant="quiet"
          onClick={seedSlash}
          disabled={disabled || !canSeedSlash}
          title={canSeedSlash ? t('sigilWorkflowTitle') : t('sigilWorkflowBlockedTitle')}
          aria-label={t('sigilWorkflowAria')}
          className="chatinput-sigil-btn"
        >
          <span aria-hidden="true">/</span>
        </Button>
        <Button
          variant="quiet"
          onClick={seedAgent}
          disabled={disabled}
          title={t('sigilAgentTitle')}
          aria-label={t('sigilAgentAria')}
          className="chatinput-sigil-btn"
        >
          <span aria-hidden="true">@</span>
        </Button>
        {boardSigil ? (
          <Button
            variant="quiet"
            onClick={seedBoard}
            disabled={disabled}
            title={t('sigilBoardTitle')}
            aria-label={t('sigilBoardAria')}
            className="chatinput-sigil-btn chatinput-sigil-btn--wide"
          >
            <span aria-hidden="true">@@</span>
          </Button>
        ) : null}
        </>
        )}
        {(() => {
          // ADR 0147 — ONE mic. A clip needs a multimodal model; live needs the
          // voice feature. Active session → a hot stop button (clay=live,
          // danger=clip). Idle → a menu when both modes apply, else direct, else
          // nothing (which subsumes "hide the mic when audio is unsupported").
          const canSendAudio = recorder.isSupported && supportsAudioInput !== false;
          const canLive = liveVoice?.available === true;
          const startBlocked = canStartVoice?.() === false;
          if (liveVoice?.active) {
            // RT-8 — the live pill: the real-audio waveform (mic = clay, model = azure)
            // beside the hot stop button. The waveform only renders once the session's
            // analyser graph exists (realtime path); the walkie fallback keeps the
            // plain hot button. Canvas is decorative — the button carries the state.
            return (
              <span className="chatinput-live-pill">
                {(liveVoice.degraded?.length ?? 0) > 0 ? (
                  /* ADR 0277 OQ-1 — the quiet degraded-context signal: the session
                     opened with reduced context (persona/knowledge/identity block
                     failed to compose). Names enumerated in the title only. */
                  <span
                    className="chip chip--muted"
                    title={t('voiceReducedContextTitle', { blocks: voiceCtxBlockLabels(t, liveVoice.degraded ?? []) })}
                  >
                    {t('voiceReducedContext')}
                    {/* SR users get the block detail inline (the title attribute is
                        mouse-only — the STRATUX-5 a11y precedent). */}
                    <span className="sr-only">{t('voiceReducedContextTitle', { blocks: voiceCtxBlockLabels(t, liveVoice.degraded ?? []) })}</span>
                  </span>
                ) : null}
                {liveVoice.audioGraph ? (
                  <Suspense fallback={null}>
                    <VoiceWaveform graph={liveVoice.audioGraph} />
                  </Suspense>
                ) : (
                  /* CHAT-7: while the session is being established (no audio
                     graph yet) the waveform slot carries the phase word, so
                     "Connecting…" is visible instead of dead air — same width
                     as the wave, zero layout shift when the canvas takes over. */
                  <span className="chatinput-live-phase" aria-hidden>{phaseWord}</span>
                )}
                {liveVoice.boardVoice ? (
                  /* ADR 0304 — the boardroom floor: skip the current speaker /
                     mute the voices (transcription keeps running either way). */
                  <>
                    <button type="button" onClick={() => liveVoice.boardVoice?.onSkip()}
                      disabled={voicePhase !== 'speaking'}
                      title={t('voiceSkipTurnTitle')} aria-label={t('voiceSkipTurnAria')}
                      className="chatinput-mic-btn">
                      <SkipForwardIcon size={16} />
                    </button>
                    <button type="button" onClick={() => liveVoice.boardVoice?.onToggleMute()}
                      title={liveVoice.boardVoice.muted ? t('voiceUnmuteTitle') : t('voiceMuteTitle')}
                      aria-label={liveVoice.boardVoice.muted ? t('voiceUnmuteTitle') : t('voiceMuteTitle')}
                      aria-pressed={liveVoice.boardVoice.muted}
                      className="chatinput-mic-btn">
                      {liveVoice.boardVoice.muted ? <VolumeOffIcon size={16} /> : <Volume2Icon size={16} />}
                    </button>
                  </>
                ) : null}
                <button type="button" onClick={() => liveVoice.onToggle()}
                  title={t('voiceLiveStopTitle')} aria-label={t('voiceLiveStopAria')} aria-pressed
                  className="chatinput-mic-btn is-live">
                  <MicIcon size={18} />
                </button>
              </span>
            );
          }
          if (recorder.isRecording) {
            // RT-8 (clip variant) — the recording pill: the same real-audio waveform
            // (danger tone, input-only) beside the hot stop button. Falls back to the
            // plain button when no analyser exists (AudioContext unavailable) — no
            // fake bars, no empty pill chrome.
            const stopBtn = (
              <button type="button" onClick={() => { void toggleVoice(); }}
                title={t('stopRecordingTitle')} aria-label={t('stopVoiceRecording')} aria-pressed
                className="chatinput-mic-btn is-recording">
                <MicIcon size={18} />
              </button>
            );
            return recorder.inputAnalyser ? (
              <span className="chatinput-live-pill is-rec">
                <Suspense fallback={null}>
                  <VoiceWaveform graph={{ input: recorder.inputAnalyser, output: null }} tone="recording" />
                </Suspense>
                {stopBtn}
              </span>
            ) : stopBtn;
          }
          const liveItem = {
            id: 'live',
            label: (
              <span className="u-flex u-items-center u-gap-2">
                <ActivityIcon size={16} />
                <span className="u-grid"><span>{t('voiceMenuLive')}</span><span className="chatinput-meta u-text-muted">{t('voiceMenuLiveHint')}</span></span>
              </span>
            ),
            onSelect: () => liveVoice?.onToggle(),
          };
          const audioItem = {
            id: 'audio',
            label: (
              <span className="u-flex u-items-center u-gap-2">
                <MicIcon size={16} />
                <span className="u-grid"><span>{t('voiceMenuAudio')}</span><span className="chatinput-meta u-text-muted">{t('voiceMenuAudioHint')}</span></span>
              </span>
            ),
            onSelect: () => { void toggleVoice(); },
          };
          if (canSendAudio && canLive) {
            return (
              <Menu label={t('voiceMenuLabel')} triggerTitle={t('voiceMenuLabel')}
                triggerClassName="chatinput-mic-btn" triggerContent={<MicIcon size={18} />}
                items={[liveItem, audioItem]} disabled={!!disabled || startBlocked} dropUp />
            );
          }
          if (canSendAudio) {
            return (
              <button type="button" onClick={() => { void toggleVoice(); }} disabled={disabled}
                title={t('recordVoiceTitle')} aria-label={t('startVoiceRecording')} className="chatinput-mic-btn">
                <MicIcon size={18} />
              </button>
            );
          }
          if (canLive) {
            return (
              <button type="button" onClick={() => liveVoice?.onToggle()} disabled={!!disabled || startBlocked}
                title={t('voiceLiveStartTitle')} aria-label={t('voiceLiveStartAria')} className="chatinput-mic-btn">
                <MicIcon size={18} />
              </button>
            );
          }
          return null;
        })()}
        </div>
        {disabled && onCancel ? (
          <button
            type="button"
            onClick={() => { void onCancel(); }}
            title={t('stopGeneratingTitle')}
            aria-label={t('stopGenerating')}
            className="chatinput-stop-btn"
          >
            <StopIcon size={12} />
          </button>
        ) : (
          <Button
            variant="accent-solid" className="chatinput-send-btn"
            data-walkthrough="chat.send"
            onClick={() => { void submit(); }}
            disabled={!canSend}
            title={!canSend && disabledReason ? disabledReason : t('sendTitle')}
            aria-label={t('send')}
          >
            <SendIcon size={16} />
          </Button>
        )}
      </div>
      {recorder.error && (
        <div role="alert" className="alert error u-mt-1-5 chatinput-meta">{recorder.error}</div>
      )}
    </div>
  );
}

/**
 * ADR 0147 — the unified composer mic gating matrix.
 * none / send-only / live-only / both, plus the two active hot states (a live
 * conversation and a recording clip). Breaks it: a mic offered to a model that
 * cannot take audio, a menu that stays clickable mid-turn, a hot state whose
 * stop button lost its label/pressed state, or a menu item that does nothing.
 */
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Control the recorder capability per-test.
const recorderState = { isSupported: true, isRecording: false };
vi.mock('../hooks/useAudioRecorder.js', () => ({
  useAudioRecorder: () => ({
    isSupported: recorderState.isSupported,
    isRecording: recorderState.isRecording,
    error: null,
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
  }),
  blobToBase64: vi.fn(),
}));
// i18n: echo the key so assertions don't depend on a locale being loaded.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
// ChatInput's mount-time readers — the pickers' directories and the workflow
// mention cache — are not under test here; mock them so nothing fetches.
vi.mock('../AgentMentionAutocomplete.js', () => ({ AgentMentionAutocomplete: () => null }));
vi.mock('../SlashAutocomplete.js', () => ({ SlashAutocomplete: () => null }));
vi.mock('../BoardMentionAutocomplete.js', () => ({ BoardMentionAutocomplete: () => null }));
vi.mock('../lib/workflowMentions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/workflowMentions.js')>()),
  refreshWorkflowMentionCache: vi.fn(async () => undefined),
}));

import { ChatInput } from '../ChatInput.js';

const mic = (c: HTMLElement) => c.querySelector('.chatinput-mic-btn');
const baseProps = { onSend: vi.fn() };

beforeEach(() => { recorderState.isSupported = true; recorderState.isRecording = false; });
afterEach(cleanup);

describe('unified composer mic (ADR 0147)', () => {
  it('hides the mic when the model cannot take audio and there is no live mode', () => {
    const { container } = render(<ChatInput {...baseProps} supportsAudioInput={false} />);
    expect(mic(container)).toBeNull();
  });

  it('shows a record mic when only send-audio is available', () => {
    const { container } = render(<ChatInput {...baseProps} supportsAudioInput />);
    const btn = mic(container)!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('aria-label')).toBe('startVoiceRecording');
  });

  it('shows a live mic when only live conversation is available', () => {
    const { container } = render(
      <ChatInput {...baseProps} supportsAudioInput={false}
        liveVoice={{ available: true, active: false, phase: 'idle', onToggle: vi.fn() }} />,
    );
    const btn = mic(container)!;
    expect(btn.getAttribute('aria-label')).toBe('voiceLiveStartAria');
  });

  it('opens a menu with both options when both are available, and the live item starts live', () => {
    const onToggle = vi.fn();
    render(
      <ChatInput {...baseProps} supportsAudioInput
        liveVoice={{ available: true, active: false, phase: 'idle', onToggle }} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'voiceMenuLabel' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getByText('voiceMenuLive')).toBeTruthy();
    expect(screen.getByText('voiceMenuAudio')).toBeTruthy();
    expect(onToggle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: /voiceMenuLive/ }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('disables the voice menu while a turn is in flight (consistent with the direct buttons)', () => {
    const { container } = render(
      <ChatInput {...baseProps} disabled supportsAudioInput
        liveVoice={{ available: true, active: false, phase: 'idle', onToggle: vi.fn() }} />,
    );
    expect((mic(container) as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders the clay hot mic while a live conversation is active', () => {
    const onToggle = vi.fn();
    const { container } = render(
      <ChatInput {...baseProps} supportsAudioInput
        liveVoice={{ available: true, active: true, phase: 'listening', onToggle }} />,
    );
    const btn = mic(container)!;
    expect(btn.className).toContain('is-live');
    expect(btn.getAttribute('aria-label')).toBe('voiceLiveStopAria');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalled();
  });

  it('renders the danger hot mic while a clip is recording', () => {
    recorderState.isRecording = true;
    const { container } = render(<ChatInput {...baseProps} supportsAudioInput />);
    const btn = mic(container)!;
    expect(btn.className).toContain('is-recording');
    expect(btn.getAttribute('aria-label')).toBe('stopVoiceRecording');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
  });
});

// Folded from composerPillLayout.test.tsx (test-file cap; ADR 1267 M3 composer,
// and the IME Enter cases). The recorder reports isSupported: true here (beforeEach).
describe('M3 composer pill and IME Enter', () => {
  const FOCUSABLE = 'textarea, button, input, [tabindex]';
  /** The bar's tab stops in DOM order: focusable, enabled, not tabindex -1. */
  function tabStops(bar: Element): Element[] {
    return Array.from(bar.querySelectorAll(FOCUSABLE)).filter((el) =>
      !(el as HTMLButtonElement).disabled && el.getAttribute('tabindex') !== '-1');
  }
  const name = (el: Element): string => el.getAttribute('aria-label') ?? el.tagName.toLowerCase();

  describe('M3 composer pill', () => {
    it('puts the text and the in-field actions in the pill and Send after it', () => {
      const { container } = render(<ChatInput onSend={vi.fn()} supportsAudioInput />);
      const bar = container.querySelector('.chatinput-bar')!;
      const field = bar.querySelector(':scope > .chatinput-field')!;
      expect(field).not.toBeNull();
      for (const sel of ['textarea', '.chatinput-attach-btn', '.chatinput-sigil-btn', '.chatinput-mic-btn']) {
        expect(field.querySelector(sel), `${sel} is inside the pill`).not.toBeNull();
      }
      const send = bar.querySelector(':scope > .chatinput-send-btn');
      expect(send, 'Send is the bar child after the pill').not.toBeNull();
      expect(field.contains(send)).toBe(false);
      expect(field.nextElementSibling).toBe(send);
    });

    it('keeps the focus order: text, attach, /, @, mic, Send', () => {
      const { container, getByRole } = render(<ChatInput onSend={vi.fn()} supportsAudioInput />);
      const bar = container.querySelector('.chatinput-bar')!;
      // Empty: Send is disabled, so it is not a stop yet.
      expect(tabStops(bar).map(name)).toEqual([
        'composerAriaLabel', 'attachFile', 'sigilWorkflowAria', 'sigilAgentAria', 'startVoiceRecording',
      ]);
      // With text: `/` disables (it seeds only an empty message) and Send joins last.
      fireEvent.change(getByRole('combobox'), { target: { value: 'hi' } });
      expect(tabStops(bar).map(name)).toEqual([
        'composerAriaLabel', 'attachFile', 'sigilAgentAria', 'startVoiceRecording', 'send',
      ]);
      expect(container.querySelector('input[type="file"]')?.getAttribute('tabindex')).toBe('-1');
      expect(bar.querySelector('[tabindex]:not([tabindex="-1"]):not([tabindex="0"])')).toBeNull();
    });

    it('sends on Enter, not on Shift+Enter', async () => {
      const onSend = vi.fn();
      const { getByRole } = render(<ChatInput onSend={onSend} />);
      const ta = getByRole('combobox') as HTMLTextAreaElement;
      fireEvent.change(ta, { target: { value: '  draft the note  ' } });
      await act(async () => { fireEvent.keyDown(ta, { key: 'Enter', shiftKey: true }); });
      expect(onSend).not.toHaveBeenCalled();
      await act(async () => { fireEvent.keyDown(ta, { key: 'Enter' }); });
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend.mock.calls[0]![0]).toBe('draft the note');
      expect(ta.value).toBe('');
    });

    it('disables Send on an empty message', () => {
      const { container } = render(<ChatInput onSend={vi.fn()} />);
      expect((container.querySelector('.chatinput-send-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    it('holds a labelled Stop in the Send slot while a reply streams; Escape stops', () => {
      const onCancel = vi.fn();
      const { container, getByRole } = render(<ChatInput onSend={vi.fn()} disabled onCancel={onCancel} />);
      const bar = container.querySelector('.chatinput-bar')!;
      const stop = bar.querySelector(':scope > .chatinput-stop-btn')!;
      expect(stop.getAttribute('aria-label')).toBe('stopGenerating');
      expect(bar.querySelector('.chatinput-send-btn')).toBeNull();
      expect(bar.querySelector(':scope > .chatinput-field')!.nextElementSibling).toBe(stop);
      fireEvent.keyDown(getByRole('combobox'), { key: 'Escape' });
      expect(onCancel).toHaveBeenCalledTimes(1);
      fireEvent.click(stop);
      expect(onCancel).toHaveBeenCalledTimes(2);
    });
  });

  // Folded from composerImeEnter.test.tsx (test-file cap). The voice mock here reports
  // isSupported: true; Enter handling does not read it.
  function imeSetup() {
    const onSend = vi.fn();
    const { container } = render(<ChatInput onSend={onSend} />);
    const box = container.querySelector('textarea')!;
    fireEvent.change(box, { target: { value: '你好' } });
    return { onSend, box };
  }

  describe('composer Enter during IME composition', () => {
    it('does not send while composing', () => {
      const { onSend, box } = imeSetup();
      fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
      fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
      expect(onSend).not.toHaveBeenCalled();
    });

    it('sends on a plain Enter once composition ends', async () => {
      const { onSend, box } = imeSetup();
      fireEvent.keyDown(box, { key: 'Enter' });
      await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    });
  });
});

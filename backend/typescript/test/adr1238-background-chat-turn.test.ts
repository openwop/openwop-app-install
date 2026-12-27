/**
 * ADR 1238 — the background chat turn is logged and bounded.
 *
 * Prod 2026-12-09: a Google BYOK turn on the async path stayed on "Thinking"
 * and logged NOTHING; the detached promise had no deadline, and a failed write
 * of its error event was swallowed. Red when: the start/settle/failure lines go
 * missing, a failed error-event write is silent, the deadline stops writing a
 * typed failure or releasing the claim, a late reply can still commit after the
 * deadline, a late failure releases a claim a retry may now hold, a deadline
 * during the commit aborts a landing reply, or a log line carries content.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenwopError } from '../src/types.js';
import {
  runBackgroundTurn, turnDeadlineMs, DEFAULT_TURN_DEADLINE_MS, TURN_DEADLINE_REASON, TurnAbandonedError, type TurnGuard,
} from '../src/host/exchange/backgroundTurn.js';

type Line = Record<string, unknown>;
let lines: Line[] = [];
const capture = (chunk: unknown): boolean => {
  for (const l of String(chunk).split('\n')) {
    if (!l.trim()) continue;
    try { lines.push(JSON.parse(l) as Line); } catch { /* not a log line */ }
  }
  return true;
};
const byMsg = (msg: string) => lines.filter((l) => l.msg === msg && l.component === 'host.chatTurn');

const ctx = { runId: 'run_1', conversationId: 'run_1:gate:0', turnIndex: 4, provider: 'google', model: 'gemini-2.5-flash', toolAgent: true };
const SECRET_TEXT = 'the user asked about their tax return';

beforeEach(() => {
  lines = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('runBackgroundTurn — logging', () => {
  it('logs start and settle with ids, provider, model and duration', async () => {
    const writeErrorEvent = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    await runBackgroundTurn(ctx, { writeErrorEvent, release, deadlineMs: 5_000 }, async () => SECRET_TEXT);
    const [start] = byMsg('chat_turn_started');
    expect(start).toMatchObject({ runId: 'run_1', conversationId: 'run_1:gate:0', turnIndex: 4, provider: 'google', model: 'gemini-2.5-flash', toolAgent: true, deadlineMs: 5_000 });
    const [settled] = byMsg('chat_turn_settled');
    expect(settled).toMatchObject({ runId: 'run_1', provider: 'google' });
    expect(typeof settled!.durationMs).toBe('number');
    expect(writeErrorEvent).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(JSON.stringify(lines)).not.toContain(SECRET_TEXT);
  });

  it('a failure is logged with its code and reason, writes the typed event and releases the claim', async () => {
    const writeErrorEvent = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    await runBackgroundTurn(ctx, { writeErrorEvent, release, deadlineMs: 5_000 }, async () => {
      throw new OpenwopError('internal_error', `Agent tool turn failed: ${SECRET_TEXT}`, 502, { toolError: 'provider_timed_out' });
    });
    const [failed] = byMsg('chat_turn_failed');
    expect(failed).toMatchObject({ runId: 'run_1', provider: 'google', code: 'internal_error', toolError: 'provider_timed_out', level: 'error' });
    expect(writeErrorEvent).toHaveBeenCalledWith(expect.objectContaining({ code: 'internal_error' }));
    expect(release).toHaveBeenCalledTimes(1);
    // The message rides the (secret-stripped) event, never the log line.
    expect(JSON.stringify(lines)).not.toContain(SECRET_TEXT);
  });

  it('the settle and failure lines name the models that were really called; the start line names the chosen one', async () => {
    const io = { writeErrorEvent: async () => {}, release: async () => {}, deadlineMs: 5_000 };
    const modelsCalled: string[] = [];
    await runBackgroundTurn({ ...ctx, modelsCalled }, io, async () => { modelsCalled.push('google/a', 'google/b'); });
    await runBackgroundTurn({ ...ctx, modelsCalled }, io, async () => { throw new Error('google_503: busy'); });
    await runBackgroundTurn(ctx, io, async () => {});
    expect(byMsg('chat_turn_started')[0]).not.toHaveProperty('modelsCalled');
    expect(byMsg('chat_turn_settled')[0]).toMatchObject({ model: ctx.model, modelsCalled: ['google/a', 'google/b'] });
    expect(byMsg('chat_turn_failed')[0]).toMatchObject({ modelsCalled: ['google/a', 'google/b'] });
    expect(byMsg('chat_turn_settled')[1], 'nothing called, nothing named').not.toHaveProperty('modelsCalled');
  });

  it('a failed write of the error event is itself logged (it used to be swallowed)', async () => {
    const release = vi.fn(async () => {});
    await runBackgroundTurn(ctx, {
      writeErrorEvent: async () => { throw new Error('storage down'); }, release, deadlineMs: 5_000,
    }, async () => { throw new Error('google_500: boom'); });
    expect(byMsg('chat_turn_error_event_write_failed')).toHaveLength(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe('runBackgroundTurn — the deadline', () => {
  it('a turn that never settles gets a typed failure event and a released claim at the deadline', async () => {
    vi.useFakeTimers();
    const writeErrorEvent = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    const done = runBackgroundTurn({ ...ctx, modelsCalled: ['google/a'] }, { writeErrorEvent, release, deadlineMs: 1_000 }, () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(999);
    expect(writeErrorEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(writeErrorEvent).toHaveBeenCalledWith({ code: 'internal_error', message: expect.any(String), reason: TURN_DEADLINE_REASON });
    expect(release).toHaveBeenCalledTimes(1);
    expect(byMsg('chat_turn_deadline_exceeded')[0]).toMatchObject({ runId: 'run_1', reasonCode: 'turn_deadline_exceeded', deadlineMs: 1_000, modelsCalled: ['google/a'] });
  });

  it('a reply that arrives after the deadline cannot commit, and its late failure releases nothing', async () => {
    vi.useFakeTimers();
    const writeErrorEvent = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    let finish!: () => void;
    let committed = false;
    let caught: unknown;
    const done = runBackgroundTurn(ctx, { writeErrorEvent, release, deadlineMs: 1_000 }, async (guard: TurnGuard) => {
      await new Promise<void>((r) => { finish = r; });
      try { guard.beginCommit(); committed = true; } catch (e) { caught = e; throw e; }
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(committed).toBe(false);
    expect(caught).toBeInstanceOf(TurnAbandonedError);
    expect(writeErrorEvent).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a deadline that fires while the reply is being written does nothing', async () => {
    vi.useFakeTimers();
    const writeErrorEvent = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    let finish!: () => void;
    const done = runBackgroundTurn(ctx, { writeErrorEvent, release, deadlineMs: 1_000 }, async (guard: TurnGuard) => {
      guard.beginCommit();
      await new Promise<void>((r) => { finish = r; });
    });
    await vi.advanceTimersByTimeAsync(1_500);
    finish();
    await done;
    expect(writeErrorEvent).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(byMsg('chat_turn_settled')).toHaveLength(1);
  });

  it('the deadline is configurable and defaults above the 120 s provider cap, below the 180 s claim window', () => {
    expect(turnDeadlineMs({})).toBe(DEFAULT_TURN_DEADLINE_MS);
    expect(DEFAULT_TURN_DEADLINE_MS).toBeGreaterThan(120_000);
    expect(DEFAULT_TURN_DEADLINE_MS).toBeLessThan(180_000);
    expect(turnDeadlineMs({ OPENWOP_CONVERSATION_TURN_DEADLINE_MS: '90000' })).toBe(90_000);
    expect(turnDeadlineMs({ OPENWOP_CONVERSATION_TURN_DEADLINE_MS: 'nope' })).toBe(DEFAULT_TURN_DEADLINE_MS);
    expect(turnDeadlineMs({ OPENWOP_CONVERSATION_TURN_DEADLINE_MS: '-1' })).toBe(DEFAULT_TURN_DEADLINE_MS);
  });
});

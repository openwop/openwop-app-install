/**
 * ADR 1238 D4 — a turn that produced no reply in time gets a named card with
 * Retry, whether the server's deadline fired (`reason: turn_deadline_exceeded`
 * on an `internal_error`) or the client stopped waiting (`reply_timed_out`).
 * Before, both fell to "Something went wrong" with the raw message.
 */
import { describe, expect, it } from 'vitest';
import { classifyChatError } from '../errorClassify.js';

describe('classifyChatError — the reply timeout', () => {
  it('the server deadline reason gets the timeout card with Retry', () => {
    const k = classifyChatError({ code: 'internal_error', message: 'The reply did not finish within 170 s.', reason: 'turn_deadline_exceeded' });
    expect(k.title).toBe('The reply took too long');
    expect(k.action?.kind).toBe('retry');
  });

  it('the client-side timeout code gets the same card', () => {
    const k = classifyChatError({ code: 'reply_timed_out', message: 'The reply timed out. Please try again.' });
    expect(k.title).toBe('The reply took too long');
    expect(k.action?.kind).toBe('retry');
  });

  it('an internal_error without the reason keeps its existing path', () => {
    expect(classifyChatError({ code: 'internal_error', message: 'boom' }).title).not.toBe('The reply took too long');
  });
});

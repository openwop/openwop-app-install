/**
 * No DSAR erasure log line carries the raw subject key.
 *
 * The erasure fan-out's failure paths (`subject_key_resolver_failed`,
 * `subject_eraser_failed`, `subject_eraser_timeout`,
 * `subject_erasure_incomplete`, `subject_erasure_zero_rows`) logged the key the
 * request was erasing, and the resolved keys, verbatim. They now go through
 * `subjectHashingLogger` (host/subjectErasureLog.ts), which writes
 * `dsarSubjectHash(tenantId, key)` instead.
 *
 * Measured on the real stdout lines, not on the wrapper alone: a raw key in any
 * line `eraseSubject` writes turns this red.
 *
 * Sabotage-witnessed: building the file's logger with a bare `createLogger`
 * (no wrapper) reds the end-to-end case.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  eraseSubject, registerSubjectEraser, registerSubjectKeyResolver,
  __resetSubjectErasers, __resetSubjectKeyResolvers,
} from '../src/host/subjectErasure.js';
import { hashErasureLogFields } from '../src/host/subjectErasureLog.js';
import { dsarSubjectHash } from '../src/host/dsarSubjectHash.js';

const T = 't-erasure-log-redaction';
// Distinctive, and not email- or phone-shaped, so the logger's own PII masks
// cannot be what hides it.
const RAW = 'rawsubjectkey-Q7Z9X2';
const DERIVED = 'derivedkey-K4M8P1';

let lines: string[] = [];
let restore: (() => void) | undefined;

beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  __resetSubjectErasers();
  __resetSubjectKeyResolvers();
  lines = [];
  // The logger writes `error` lines to stderr and the rest to stdout: capture both.
  const capture = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stdout.write;
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
  restore = () => { out.mockRestore(); err.mockRestore(); };
});

afterEach(() => { restore?.(); __resetSubjectErasers(); __resetSubjectKeyResolvers(); delete process.env.OPENWOP_ERASER_TIMEOUT_MS; });

describe('hashErasureLogFields', () => {
  it('hashes subjectKey, resolvedKey and input with the DSAR subject hash', () => {
    const out = hashErasureLogFields({ tenantId: T, subjectKey: RAW, resolvedKey: DERIVED, input: DERIVED, other: 1 });
    expect(out).toEqual({
      tenantId: T, other: 1,
      subjectHash: dsarSubjectHash(T, RAW), resolvedKeyHash: dsarSubjectHash(T, DERIVED), inputHash: dsarSubjectHash(T, DERIVED),
    });
  });

  it('drops a key it cannot salt (no tenantId) rather than writing it raw', () => {
    expect(hashErasureLogFields({ subjectKey: RAW })).toEqual({ subjectKeyRedacted: true });
  });

  it('leaves a line without subject fields untouched', () => {
    const f = { tenantId: T, eraser: 'x' };
    expect(hashErasureLogFields(f)).toBe(f);
  });
});

describe('eraseSubject failure paths write no raw subject key', () => {
  it('resolver failure, eraser failure, eraser timeout, incomplete and zero-rows lines all carry the hash only', async () => {
    process.env.OPENWOP_ERASER_TIMEOUT_MS = '20';
    // Hop 1 derives DERIVED; hop 2 (fed DERIVED) throws, so the failure line names
    // a resolved key as `input`.
    registerSubjectKeyResolver(async function resolverThatThrowsOnHop2(_t, key) {
      if (key === RAW) return [DERIVED];
      throw new Error('link store down');
    });
    registerSubjectEraser(async function eraserThatThrows() { throw new Error('store down'); });
    registerSubjectEraser(async function eraserThatHangs() { await new Promise(() => {}); });
    registerSubjectEraser(async function eraserThatFindsNothing() { return { rowsTouched: 0 }; });

    const out = await eraseSubject(T, RAW);
    expect(out.failed).toBeGreaterThanOrEqual(3); // resolver + throw + timeout

    const text = lines.join('');
    for (const event of ['subject_key_resolver_failed', 'subject_eraser_failed', 'subject_eraser_timeout', 'subject_erasure_incomplete', 'subject_erasure_zero_rows']) {
      expect(text, `${event} must be logged for this case to mean anything`).toContain(event);
    }
    expect(text).not.toContain(RAW);
    expect(text).not.toContain(DERIVED);
    expect(text).toContain(dsarSubjectHash(T, RAW));
    expect(text).toContain(dsarSubjectHash(T, DERIVED));
  });
});

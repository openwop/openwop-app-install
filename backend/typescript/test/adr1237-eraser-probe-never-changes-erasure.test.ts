/**
 * ADR 1237 P5 (#6710 review) — the subject-eraser probe (`__setSubjectEraserProbe`,
 * set only by the Proofline subject probe) is measurement. A probe that throws must
 * neither abort the fan-out nor be booked as the eraser failing.
 *
 * Sabotage-witnessed: red when the probe call loses its own try (a throwing probe
 * then aborts eraseSubject), and red when it is moved inside the eraser's try (every
 * eraser is then reported failed).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { eraseSubject, registerSubjectEraser, __resetSubjectErasers, __setSubjectEraserProbe } from '../src/host/subjectErasure.js';

const T = 'tenant-probe-safety';

beforeEach(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1237-probe-')) });
  initHostExtPersistence(await openStorage('memory://'));
  __resetSubjectErasers();
});
afterEach(() => { __setSubjectEraserProbe(undefined); __resetSubjectErasers(); });

describe('ADR 1237 P5 — the eraser probe never changes an erasure', () => {
  it('a throwing probe: every eraser still runs, none is reported failed', async () => {
    const ran: string[] = [];
    registerSubjectEraser(async function eraseA() { ran.push('a'); return { rowsTouched: 1 }; });
    registerSubjectEraser(async function eraseB() { ran.push('b'); return { rowsTouched: 1 }; });
    const seen: string[] = [];
    __setSubjectEraserProbe((name) => { seen.push(name); throw new Error('probe broke'); });
    const res = await eraseSubject(T, 'user:alice');
    expect(seen).toEqual(['eraseA', 'eraseB']); // (non-vacuity) the probe was called, and threw
    expect(ran).toEqual(['a', 'b']);
    expect(res.failed).toBe(0);
    expect(res.failedFeatures ?? []).toEqual([]);
  });

  it('baseline: a throwing ERASER is still reported failed and the next still runs', async () => {
    const ran: string[] = [];
    registerSubjectEraser(async function eraseBad() { throw new Error('bad row'); });
    registerSubjectEraser(async function eraseGood() { ran.push('good'); return { rowsTouched: 1 }; });
    const res = await eraseSubject(T, 'user:alice');
    expect(ran).toEqual(['good']);
    expect(res.failed).toBe(1);
    expect(res.failedFeatures).toEqual(['eraseBad']);
  });
});

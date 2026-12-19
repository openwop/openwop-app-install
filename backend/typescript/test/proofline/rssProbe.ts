/**
 * ADR 1237 E2 — per-file RSS probe. Appends {pid, file, rss} after each file so
 * the measurement can report peak RSS per worker in each pool mode.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, expect } from 'vitest';

afterAll(() => {
  const out = process.env.PROOFLINE_RSS;
  if (!out) return;
  const file = expect.getState().testPath ?? '?';
  appendFileSync(out, `${JSON.stringify({ pid: process.pid, file, rssMb: Math.round(process.memoryUsage().rss / 1e6) })}\n`);
});

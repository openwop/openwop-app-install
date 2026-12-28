#!/usr/bin/env node
/**
 * ADR 1372 — the RFC 0158 observation ceiling for a cert cut, DERIVED from the
 * side service's own declared recovery bound (`GET /host/durability/bound`).
 *
 *   curl … /host/durability/bound | node scripts/lib/cert-side-durability.mjs
 *   → prints the ceiling in ms (exit 0), or a reason (exit 1).
 *
 * The suite waits at most `OPENWOP_DURABILITY_OBSERVATION_CEILING_MS` (default
 * 240 s) for a resumption. A host whose declared bound is longer records
 * `0158.kill-during-execution` as BLOCKED, and a blocked row denies the cut
 * (MEASURED 2026-12-26, the fourth attempt: bound 750000 ms, ceiling 240000 ms).
 * The ceiling is the LONGEST bound over every class the host names, plus a
 * margin for the sweep's own tick, never below the suite's default. A body with
 * no readable bound is refused rather than guessed.
 */
import { readFileSync } from 'node:fs';
import { isEntryModule } from './entry-module.mjs';

export const SUITE_DEFAULT_CEILING_MS = 240_000;
export const MARGIN_MS = 120_000;

/** @returns {number | null} the ceiling in ms, or null when no bound is readable. */
export function observationCeilingMs(body, marginMs = MARGIN_MS) {
  if (!body || typeof body !== 'object') return null;
  const bounds = [];
  const take = (v) => { if (typeof v === 'number' && Number.isFinite(v) && v > 0) bounds.push(v); };
  take(body.bound);
  const classes = body.classes;
  if (Array.isArray(classes)) for (const c of classes) take(c?.bound);
  else if (classes && typeof classes === 'object') for (const c of Object.values(classes)) take(c?.bound);
  if (bounds.length === 0) return null;
  return Math.max(SUITE_DEFAULT_CEILING_MS, Math.max(...bounds) + marginMs);
}

if (isEntryModule(import.meta.url)) {
  let body = null;
  try { body = JSON.parse(readFileSync(0, 'utf8')); } catch { /* refused below */ }
  const ms = observationCeilingMs(body);
  if (ms === null) { process.stderr.write('no declared recovery bound in the host\'s /host/durability/bound answer\n'); process.exit(1); }
  process.stdout.write(`${ms}\n`);
}

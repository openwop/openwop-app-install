/**
 * ADR 0330 correction 2026-12-15 — feature work that is due at a time rides the timer
 * sweep's tick (`timerSweepDaemon.ts`, every 30 seconds on every instance) instead of
 * starting a daemon of its own.
 *
 * A pass claims its own work: ticks on two instances, or a slow pass and the next tick,
 * may overlap. It returns at once when nothing is due.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('timerSweepPasses');
const passes = new Map<string, () => Promise<void>>();

/** Re-registering a name replaces the pass (idempotent boot). */
export function onTimerSweep(name: string, run: () => Promise<void>): void {
  passes.set(name, run);
}

/** Start every pass. One failing never stops another, or the tick. */
export function runTimerSweepPasses(): void {
  for (const [name, run] of passes) {
    void run().catch((err) => log.warn('timer_sweep_pass_failed', { pass: name, error: err instanceof Error ? err.message : String(err) }));
  }
}

/**
 * The model a provider SAYS served a call, when its answer names one (Gemini
 * `modelVersion`, OpenAI `model`, Anthropic `message.model`). A provider may answer a
 * request for a deprecated model with a newer one, and only the answer shows it.
 *
 * A side channel on purpose. The provider results are recorded and decoded for
 * replay, and this is display information about a live call: a replayed call reports
 * nothing, so nothing is shown. The chat exchange opens a scope around its dispatch
 * and reads the reports of ITS model after it; outside a scope a report is dropped.
 *
 * The text comes from the provider, so only an id-shaped value is kept.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface ServedModelReport { provider: string; requested: string; reported: string }

const scope = new AsyncLocalStorage<ServedModelReport[]>();
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** Called by a dispatcher with whatever the answer carried. */
export function noteServedModel(provider: string, requested: string, reported: unknown): void {
  const reports = scope.getStore();
  if (!reports || typeof reported !== 'string') return;
  const id = reported.replace(/^models\//, '');
  if (!MODEL_ID.test(id)) return;
  const last = reports[reports.length - 1];
  // A stream repeats it on every chunk.
  if (last && last.provider === provider && last.requested === requested && last.reported === id) return;
  reports.push({ provider, requested, reported: id });
}

export function withServedModelReports<T>(reports: ServedModelReport[], fn: () => Promise<T>): Promise<T> {
  return scope.run(reports, fn);
}

/** The last report for exactly this provider and requested model. A tool that called
 *  another model inside the turn is not what answered the turn. */
export function reportedModelFor(reports: readonly ServedModelReport[], provider: string, requested: string): string | undefined {
  return reports.filter((r) => r.provider === provider && r.requested === requested).pop()?.reported;
}

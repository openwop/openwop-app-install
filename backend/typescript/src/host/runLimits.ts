/**
 * ADR 0787 (note of 2026-12-26) — a workflow runs with the limits of whoever
 * last changed it.
 *
 * A run used to carry only the authority of the person it acts for: a schedule's
 * owner, or whoever pressed Run. What the run DOES is decided by whoever last
 * wrote the definition. When that was an API key, the run now carries the key's
 * limits too, whoever or whatever starts it.
 *
 * Two halves:
 *
 *  1. The writer (`host/workflowWriter.ts`). `metadata.lifecycle.writtenByKey` on the definition names the
 *     key. It lives inside the stored definition so that one write stores both;
 *     the revision hash strips `lifecycle`, so a stamp never makes a revision.
 *     Only `workflowsRegistry` sets it (every call in `src/` must name a writer; a test holds that), and
 *     what a caller put there is discarded.
 *  2. The run (here). `run.metadata['openwop-app.runLimits']` lists every key whose
 *     limits bind the run and every person who was behind it. The run then ACTS AS
 *     the first key, so every check, credential lookup and record that already
 *     understands a key applies unchanged. The scope resolvers narrow that key's
 *     scopes by all the others (`narrowByRunLimits`, `accessControlService`).
 *
 * It only ever narrows. A key that was revoked, or whose issuer left, holds
 * nothing, so its workflow is refused until a person changes and saves it.
 * A definition with no writer recorded (saved before this existed) runs as before.
 */

import type { WorkflowDefinition } from '../executor/types.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunRecord } from '../types.js';
import { currentEffectContext } from './runEffectContext.js';
import { isDelegatedSubject } from './delegatedSubject.js';
import { definitionWriterKey } from './workflowWriter.js';

/** Reserved run metadata: host-written, never accepted from a caller. */
export const RUN_LIMITS_METADATA_KEY = 'openwop-app.runLimits';

export interface RunLimits {
  /** Key subjects (`apikey:<id>`). The run acts as the first. */
  readonly keys: readonly string[];
  /** The people the run was started by or for. They narrow; they grant nothing. */
  readonly people: readonly string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function runLimitsOf(metadata: Record<string, unknown> | null | undefined): RunLimits | undefined {
  const raw = metadata?.[RUN_LIMITS_METADATA_KEY];
  if (!raw || typeof raw !== 'object') return undefined;
  const { keys, people } = raw as { keys?: unknown; people?: unknown };
  const k = strings(keys).filter((s) => isDelegatedSubject(s));
  return k.length > 0 ? { keys: k, people: strings(people) } : undefined;
}

/** What `withRunLimits` set, and the step it was set inside, if any. */
interface Bound { readonly limits: RunLimits | undefined; readonly step: ReturnType<typeof currentEffectContext> }
const bound = new AsyncLocalStorage<Bound>();

/**
 * Run `fn` as part of the run with this metadata. A step has the limits from its effect
 * context; this is for work a run does between steps, and for a conversation's turn,
 * which the interrupt route executes. A run without limits clears those of the run
 * that happened to start it.
 */
export function withRunLimits<T>(metadata: Record<string, unknown> | null | undefined, fn: () => T): T {
  return bound.run({ limits: runLimitsOf(metadata), step: currentEffectContext() }, fn);
}

/** The limits of the run this code is executing inside, if it has any. The nearest
 *  one counts: a step entered since `withRunLimits` has its own. */
export function currentRunLimits(): RunLimits | undefined {
  const step = currentEffectContext();
  const near = bound.getStore();
  return near && near.step === step ? near.limits : step?.runLimits;
}

/**
 * Bind `run` to the key that wrote `definition`, to `extraKeys` (a key that
 * started it) and to whatever limits its metadata already carries. Idempotent.
 * A run bound to no key is left exactly as it was.
 */
export function applyRunLimits(run: RunRecord, definition: WorkflowDefinition | undefined, extraKeys: readonly string[] = []): void {
  const m = (run.metadata ?? {}) as Record<string, unknown>;
  const prior = runLimitsOf(m);
  const writer = definition ? definitionWriterKey(definition) : undefined;
  const keys = new Set<string>([...(prior?.keys ?? []), ...(writer ? [writer] : []), ...extraKeys.filter((k) => isDelegatedSubject(k))]);
  if (keys.size === 0) return;
  const people = new Set<string>(prior?.people ?? []);
  for (const subject of [text(m.actingUserId), text(m.orgScopeSubject)]) {
    if (!subject) continue;
    if (isDelegatedSubject(subject)) keys.add(subject); else people.add(subject);
  }
  const next: Record<string, unknown> = { ...m, [RUN_LIMITS_METADATA_KEY]: { keys: [...keys], people: [...people] } };
  next.actingUserId = [...keys][0];
  // The personal-owner stamp says "this run is the workspace's owner". It no longer is.
  // The operator's plan exemption is not access; it keeps the record it is re-checked by.
  if (next.personalTenant !== undefined) {
    if (next.planExempt === true && next.planExemptPersonalTenant === undefined) next.planExemptPersonalTenant = next.personalTenant;
    delete next.personalTenant;
  }
  run.metadata = next;
}

/**
 * The limits a run copied from another run starts with (`:fork`, redrive): the
 * keys stay, the people do not. The new run has its own caller, stamped as its
 * actor, and `applyRunLimits` records them.
 */
export function limitsForCopiedRun(source: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const limits = runLimitsOf(source);
  return limits ? { [RUN_LIMITS_METADATA_KEY]: { keys: [...limits.keys], people: [] } } : {};
}

/** The limits a run started by another run inherits, whole. */
export function limitsForChildRun(parent: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const limits = runLimitsOf(parent);
  return limits ? { [RUN_LIMITS_METADATA_KEY]: limits } : {};
}

/** Both sets of limits. The first one's key stays the one a run acts as. */
export function joinRunLimits(a: RunLimits | undefined, b: RunLimits | undefined): RunLimits | undefined {
  if (!a || !b) return a ?? b;
  return { keys: [...new Set([...a.keys, ...b.keys])], people: [...new Set([...a.people, ...b.people])] };
}

/** The same for a run started from inside another one, by `startWorkflowRun`, and for one
 *  whose schedule was set up inside a limited run (`stored`). */
export function limitsOfStartingRun(stored: RunLimits | undefined): Record<string, unknown> {
  const limits = joinRunLimits(stored, currentRunLimits());
  return limits ? { [RUN_LIMITS_METADATA_KEY]: limits } : {};
}

/**
 * The other subjects `subject`'s scopes must be narrowed by, in the run this code
 * executes inside. Empty outside a limited run, and for a subject the run is not
 * about: asking who else may approve a gate is a question about that person.
 */
export function runLimitPeers(subject: string | undefined): readonly string[] {
  const limits = currentRunLimits();
  if (!limits || !subject) return [];
  const all = [...limits.keys, ...limits.people];
  return all.includes(subject) ? all.filter((s) => s !== subject) : [];
}

/** The person behind a limited run: where a notice to "yourself" still goes. */
export function currentRunPerson(): string | undefined {
  return currentRunLimits()?.people[0];
}

/**
 * Who asked for what a limited run asks for: the people behind it and every one of its keys.
 * The run acts as the first key only, so a second one (a key that started a run of a workflow
 * another key wrote) is named nowhere else. The identity checks trace a key to its issuer.
 */
export function runCausesOf(limits: RunLimits | undefined): string[] {
  return limits ? [...new Set([...limits.people, ...limits.keys])] : [];
}

/**
 * `causes` and whoever is behind the limited run this code executes inside. A run bound
 * by a key acts as the key, so whoever records who asked for something would name only
 * that key. The others asked too: they may not approve it.
 */
export function withRunCauses(causes: readonly string[] | undefined): string[] {
  return [...new Set([...(causes ?? []), ...runCausesOf(currentRunLimits())])];
}

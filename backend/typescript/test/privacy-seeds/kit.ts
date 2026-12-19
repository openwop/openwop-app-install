/**
 * ADR 1227 D1 — the privacy end-to-end harness's seed kit.
 *
 * A SEED is a small function, one file per owning feature, that writes rows about
 * the test's subject through that feature's own service functions (so indexes and
 * linked keys are real). Each seed names the catalog namespaces it covers and, for
 * each, returns the EVIDENCE that ties the namespace to the round trip:
 *
 *  - `kind: 'canary'` — the seed put the namespace's canary
 *    (`PRV5-<tag>-<namespace hash>`) in one of the namespace's declared PII fields.
 *    The canary must be in the raw rows (step 2), in the export (step 3), and gone
 *    after erasure (step 5: it contains the run tag, a marker).
 *  - `kind: 'subject'` — the namespace's PII fields are all identifiers of the
 *    subject (a `subjectRef`, an `ownerUserId`), so there is no free field to hold
 *    a canary. The row must hold the user-id marker AND the seed's `probe` (a
 *    random id that is not a marker, e.g. the conversation id the row is keyed by);
 *    the export must contain the probe. After erasure the probe may remain (it is
 *    not personal data) but the marker may not (step 5).
 *
 * NOTE 2026-12-10 (ADR 1227 P1, a decision where the ADR is silent): the ADR asks
 * for a canary "in a PII field". Some namespaces have no PII field that can carry
 * text; `subject` evidence is how they are covered without placing a canary in a
 * non-PII field (where it would survive a correct erasure and read as a defect).
 */
import { createHash } from 'node:crypto';

/** Who the seeds write about, in one workspace. */
export interface PrivacySubject {
  /** The workspace the rows are written in. */
  tenantId: string;
  /** An org in that workspace (some stores are org-scoped). */
  orgId: string;
  /** The subject's user id, as the app mints it (`user:<32 hex>`). */
  userId: string;
  /** The subject's email (lower case). */
  email: string;
  /** The run tag: random, in every canary. */
  tag: string;
}

/** A minimal JSON HTTP client bound to one signed-in session. */
export interface SeedHttp {
  get<T>(path: string): Promise<{ status: number; body: T | undefined }>;
  post<T>(path: string, body?: unknown): Promise<{ status: number; body: T | undefined }>;
  patch<T>(path: string, body?: unknown): Promise<{ status: number; body: T | undefined }>;
  delete<T>(path: string): Promise<{ status: number; body: T | undefined }>;
}

export interface SeedContext {
  subject: PrivacySubject;
  /** `'home'` for the workspace the test erases in, `'other'` for the second
   *  workspace that must be left untouched (WF-TWIN-3). */
  role: 'home' | 'other';
  /** The namespace's canary in this workspace. */
  canary(namespace: string): string;
  /** A random id that is NOT a marker, stable per namespace and workspace. */
  probe(namespace: string): string;
  /** The workspace admin's session (owner of `subject.orgId`). */
  admin: SeedHttp;
}

export type Evidence = (
  | { namespace: string; kind: 'canary'; value: string }
  | { namespace: string; kind: 'subject'; probe: string }
) & {
  /** The namespace's eraser has a REVIEWED export exemption
   *  (`declareSubjectExportExempt`): step 3 then requires that the live coverage
   *  report lists this eraser as exempt, instead of requiring the evidence in the
   *  export. A stale or invented exemption fails. */
  exportExemptBy?: string;
};

export interface PrivacySeed {
  /** File-level id, for messages. */
  id: string;
  /** The catalog owner of the namespaces it covers. */
  owner: string;
  /** Catalog namespaces this seed covers. Each must come back in `run`'s evidence. */
  covers: readonly string[];
  /** `false` when the store cannot hold the same subject in a second workspace
   *  (e.g. the user row is one per user id). Default true. */
  otherTenant?: boolean;
  run(ctx: SeedContext): Promise<Evidence[]>;
}

const h = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `PRV5-<tag>-<namespace hash>`; the other workspace's canaries carry `-o`. */
export function canaryFor(tag: string, namespace: string, role: 'home' | 'other'): string {
  return `PRV5-${tag}-${role === 'other' ? 'o' : ''}${h(namespace).slice(0, 10)}`;
}

/** A probe id derived from a salt that is not a marker. */
export function probeFor(salt: string, namespace: string, role: 'home' | 'other'): string {
  return `prb${h(`${salt}|${role}|${namespace}`).slice(0, 16)}`;
}

export function canary(ctx: SeedContext, namespace: string): Evidence {
  return { namespace, kind: 'canary', value: ctx.canary(namespace) };
}

export function subjectEvidence(ctx: SeedContext, namespace: string): Evidence {
  return { namespace, kind: 'subject', probe: ctx.probe(namespace) };
}

/** The raw form of a `user:<id>` key (what many stores hold). */
export function rawUserId(userId: string): string {
  return userId.startsWith('user:') ? userId.slice('user:'.length) : userId;
}

/** Fail a seed loudly when a door refuses it. */
export function expectStatus(what: string, got: { status: number; body: unknown }, ...ok: number[]): void {
  if (!ok.includes(got.status)) throw new Error(`${what}: HTTP ${got.status} ${JSON.stringify(got.body)}`);
}

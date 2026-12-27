/**
 * A subject's last-active workspace (ADR 0434 Phase 4).
 *
 * Before this, switching workspaces produced exactly ONE side effect: a
 * `Set-Cookie`. An exhaustive grep for any server-side persistence of the
 * active workspace returned zero hits, and every session-mint path hard-coded
 * `tenantId = personalTenant`. So the active workspace was device-local: switch
 * into a shared workspace on your laptop, open the app on your desktop, and you
 * silently landed in your personal tenant looking at different data — with no
 * error and no indication. That alone reproduces the "same account, different
 * data" report, with no failure condition required.
 *
 * OWNERSHIP. This is a genuinely NEW concept — "which workspace does this
 * subject default to" — and NOT a second copy of membership, which
 * `accessControlService` continues to own exclusively. Two candidate homes were
 * rejected in review:
 *   - the `User` record: keyed `(tenantId, principalId)`, so one human has
 *     MULTIPLE rows, one per tenant. Storing a cross-tenant preference there is
 *     circular — you would need to know the tenant to find the row that tells
 *     you the tenant.
 *   - `navigation-settings`: a menu-config store. Putting workspace state there
 *     would make it a second owner of a concept ADR 0015 assigns to workspaces.
 *
 * Keyed on SUBJECT, never tenant — that is the whole point.
 */

import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.activeWorkspacePref');

export interface ActiveWorkspacePref {
  /** The RBAC subject (`oidc:<sub>` or a durable `userId`). The primary key. */
  subject: string;
  /** The tenant id the subject last switched into. */
  workspaceId: string;
  updatedAt: string;
  /** ADR 1360 D9 — who wrote the row. `switch` = the subject chose it through
   *  the switch route; `auto-join` = a feature's default-workspace auto-join
   *  wrote it on their behalf. Only a `switch` row moves a cookieless OIDC
   *  bearer (user decision 2026-12-23). A row written before this field existed
   *  has no `via` and reads as NOT deliberate, so it never moves a bearer. The
   *  cookie sign-in lane honours every row, as it did before. */
  via?: 'switch' | 'auto-join';
}

const store = new DurableCollection<ActiveWorkspacePref>(
  'workspaces:active-pref',
  (p) => p.subject,
);
declareCollection('workspaces:active-pref', { // ADR 1169 P2
  owner: 'host', description: 'The workspace a subject last switched into, keyed by the subject (not the tenant), honoured at session mint only while they are still a member', tenantKey: 'host-global', pii: ['subject'], erasure: 'eraser', eraser: 'eraseOperatorAttributionSubject', retention: { kind: 'permanent', reason: 'kept until the subject switches, leaves that workspace or deletes their account' },
});

/**
 * ADR 1360 D5 — the bearer lane's per-process read cache: the row (or its
 * absence) per subject, for 30 s, at most 10,000 entries. Every writer in this
 * module drops the subject's entry, so no caller can forget to (review R5).
 * Membership is NEVER cached here: the auth middleware re-checks it on every
 * request, so a revocation bites on the next request whatever this holds.
 */
const PREF_CACHE_TTL_MS = 30_000;
const PREF_CACHE_MAX = 10_000;
const prefCache = new Map<string, { row: ActiveWorkspacePref | null; at: number }>();

function dropCached(subject: string): void {
  prefCache.delete(subject);
}

/** Drop the whole bearer-lane cache (tests; a storage swap). */
export function invalidateActiveWorkspacePrefCache(): void {
  prefCache.clear();
}

/** Record the subject's active workspace. Best-effort: a failure here must
 *  never break the switch itself, which has already succeeded on the session.
 *  `via` says who chose it (ADR 1360 D9): only `switch` moves a cookieless
 *  bearer. */
export async function setActiveWorkspace(subject: string, workspaceId: string, via: 'switch' | 'auto-join'): Promise<void> {
  try {
    await store.put({ subject, workspaceId, updatedAt: new Date().toISOString(), via });
  } catch (err) {
    log.warn('active-workspace preference not persisted', { subject, workspaceId, err: String(err) });
  } finally {
    dropCached(subject);
  }
}

/** ADR 1360 D7 — the kill switch, read per request so an env update applies
 *  without a rebuild. Default ON (user decision 2026-12-23). */
export function bearerActiveWorkspacePrefEnabled(): boolean {
  return String(process.env['OPENWOP_BEARER_ACTIVE_WORKSPACE_PREF'] ?? '').trim().toLowerCase() !== 'off';
}

/**
 * ADR 1360 D1/D4/D9 — the DELIBERATE preference a cookieless OIDC bearer may be
 * moved by: the first of `spellings` (in order) that has a row, and only when
 * that row was written by the switch route (`via === 'switch'`). An auto-join
 * row, or a row older than the `via` field, returns null. So does any read
 * error: the caller falls back to the personal tenant.
 *
 * This decides NOTHING about access. The caller feeds the result into the auth
 * middleware's one membership check (review R1), which re-runs on every
 * request. `fromCache` lets the caller log the first fill only (D6).
 */
export async function readDeliberateActiveWorkspace(
  spellings: ReadonlyArray<string | undefined>,
  now: number = Date.now(),
): Promise<{ subject: string; workspaceId: string; fromCache: boolean } | null> {
  for (const subject of spellings) {
    if (!subject) continue;
    let row: ActiveWorkspacePref | null;
    let fromCache = false;
    const hit = prefCache.get(subject);
    if (hit && now - hit.at < PREF_CACHE_TTL_MS) {
      row = hit.row;
      fromCache = true;
    } else {
      try {
        row = (await store.get(subject)) ?? null;
      } catch (err) {
        log.warn('active-workspace preference read failed; using personal tenant', { subject, err: String(err) });
        return null;
      }
      if (prefCache.size >= PREF_CACHE_MAX) prefCache.clear();
      prefCache.set(subject, { row, at: now });
    }
    if (!row) continue;
    // The first spelling WITH a row wins (D4), deliberate or not: an auto-join
    // row under the first spelling is not skipped to find a switch row under a
    // later one, because it is the newer record of where this subject is.
    return row.via === 'switch' ? { subject, workspaceId: row.workspaceId, fromCache } : null;
  }
  return null;
}

/**
 * The workspace to activate for `subject` at session-mint time, or null to use
 * their personal tenant.
 *
 * FAIL-CLOSED, and this is the security-critical part: the stored preference is
 * only honored after `isMember` confirms the subject is STILL a member. The
 * per-request revalidation in the auth middleware is not sufficient on its own —
 * without this check a removed member's stale preference would resurrect their
 * access for the life of the minted session. A revoked membership must not be
 * re-granted by a preference the user set while they still had it.
 */
export async function resolveActiveWorkspace(
  subject: string,
  personalTenant: string,
  isMember: (subject: string, workspaceId: string) => Promise<boolean>,
): Promise<string> {
  try {
    const pref = await store.get(subject);
    if (!pref) return personalTenant;
    if (pref.workspaceId === personalTenant) return personalTenant;
    if (!(await isMember(subject, pref.workspaceId))) {
      log.info('stored active workspace dropped — no longer a member', { subject, workspaceId: pref.workspaceId });
      return personalTenant;
    }
    return pref.workspaceId;
  } catch (err) {
    // Any doubt resolves to the personal tenant, which the caller always owns.
    log.warn('active-workspace resolution failed; using personal tenant', { subject, err: String(err) });
    return personalTenant;
  }
}

/** Forget the preference (used when a subject leaves a workspace). */
export async function clearActiveWorkspace(subject: string): Promise<void> {
  try {
    await store.delete(subject);
  } catch { /* best-effort */ } finally {
    dropCached(subject);
  }
}

/**
 * Clear the preference only if it currently points at `workspaceId` (ADR 0434
 * IDN-9). Used when a subject loses membership: their preference for OTHER
 * workspaces must survive, so an unconditional clear would be wrong.
 */
export async function clearActiveWorkspaceIfPointingAt(
  subject: string,
  workspaceId: string,
): Promise<void> {
  try {
    const pref = await store.get(subject);
    if (pref?.workspaceId === workspaceId) await store.delete(subject);
  } catch { /* best-effort — resolution fail-closes regardless */ } finally {
    dropCached(subject);
  }
}

/** ADR 1169/1170 CAT-10 — DSAR erasure: the row IS the subject's preference
 *  (keyed by their subject id), so it is DELETED — but only when it points INTO
 *  the erasing tenant. The row is host-global, and the consent erase door
 *  accepts any subject key, so a delete keyed to the key alone would let one
 *  workspace's admin delete another workspace's member's preference (CAT-10
 *  review). A pref pointing elsewhere is that workspace's to erase. The delete
 *  is compare-and-delete, so a switch made meanwhile survives. The next session
 *  mints into the personal tenant, the fail-closed default anyway. */
export async function eraseActiveWorkspacePrefSubject(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  let touched = 0;
  for (const f of forms) {
    const p = await store.get(f);
    if (p && p.workspaceId === tenantId && (await store.compareAndDelete(p))) touched += 1;
    dropCached(f);
  }
  return touched;
}

/** ADR 1170 — the read twin of `eraseActiveWorkspacePrefSubject`: the subject's
 *  pref when it points into this tenant. Read only. */
export async function activeWorkspacePrefsForSubjectExport(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const f of forms) {
    const p = await store.get(f);
    if (p && p.workspaceId === tenantId) out.push({ subject: p.subject, workspaceId: p.workspaceId, updatedAt: p.updatedAt });
  }
  return out;
}

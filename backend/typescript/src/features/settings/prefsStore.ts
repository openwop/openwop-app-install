/**
 * Per-user server-authoritative settings (ADR 0396 §4) — the KV-blob pattern
 * (ADR 0383): a durable row per (tenant, user) in `host_ext_kv`, no SQL
 * migration. Holds ONLY enforcement-bearing prefs (personal budget cap,
 * reasoning-directive override, privacy opt-outs) — cosmetic prefs stay
 * localStorage (the ThemeToggle/a11yPrefs tier).
 *
 * Every read/write is keyed by the AUTHENTICATED user's own id — never a
 * request-supplied id (IDOR-safe by construction, matrix row 8).
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { foldAgeOutIntoClassSweep } from '../../host/retentionClassSweep.js';
import type { ReasoningDirectiveStrength } from '../../host/envelopeDirective.js';
import type { SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';

export interface PersonalBudgetPref {
  /** Daily BYOK token cap (0 ⇒ no personal cap). Tokens, never USD (the ADR
   *  0178/0106 staleness ruling). Can only LOWER the org cap (min()). */
  dailyTokenCap: number;
  /** Soft-warning threshold percent (default 80). */
  softWarningPct?: number;
}

export interface PrivacyPrefs {
  analyticsOptOut?: boolean;
  crashReportsOptOut?: boolean;
  recentFilesOptOut?: boolean;
}

export interface UserPrefs {
  id: string; // `${tenantId}:${userId}`
  tenantId: string;
  userId: string;
  personalBudget?: PersonalBudgetPref;
  /** Per-user RFC 0030 reasoning-directive override ('off'|'advisory'|'mandatory');
   *  absent ⇒ the host-wide posture. Strength only — no confidence threshold
   *  exists to expose (ADR 0396 OQ-4, honestly omitted). */
  reasoningDirective?: ReasoningDirectiveStrength;
  privacy?: PrivacyPrefs;
  updatedAt: string;
}

const rows = new DurableCollection<UserPrefs>(
  'settings:user-prefs',
  (r) => r.id,
  undefined,
  (r) => r.tenantId,
);
declareCollection('settings:user-prefs', { // ADR 1169 P2
  owner: 'settings', description: 'The personal settings of one user in a tenant: daily BYOK token cap, reasoning directive override and privacy opt-outs', tenantKey: 'indexed', pii: ['userId', 'id'], erasure: 'eraser', eraser: 'eraseSettingsSubject', retention: { kind: 'permanent', reason: 'one row per user, kept until the user is erased' },
});

const key = (tenantId: string, userId: string): string => `${tenantId}:${userId}`;

export async function getUserPrefs(tenantId: string, userId: string): Promise<UserPrefs | null> {
  return rows.get(key(tenantId, userId));
}

export async function putUserPrefs(
  tenantId: string,
  userId: string,
  input: { personalBudget?: PersonalBudgetPref | null; reasoningDirective?: ReasoningDirectiveStrength | null; privacy?: PrivacyPrefs | null },
): Promise<UserPrefs> {
  // GRADE-DATA 2026-07-17 — CAS-retry, not read-merge-put: two tabs saving
  // different pref GROUPS concurrently must both keep their fields.
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await rows.get(key(tenantId, userId));
    const next: UserPrefs = {
      id: key(tenantId, userId),
      tenantId,
      userId,
      // A field passed as null clears it; undefined keeps the stored value.
      ...(input.personalBudget === null ? {} : input.personalBudget !== undefined ? { personalBudget: input.personalBudget } : existing?.personalBudget ? { personalBudget: existing.personalBudget } : {}),
      ...(input.reasoningDirective === null ? {} : input.reasoningDirective !== undefined ? { reasoningDirective: input.reasoningDirective } : existing?.reasoningDirective ? { reasoningDirective: existing.reasoningDirective } : {}),
      ...(input.privacy === null ? {} : input.privacy !== undefined ? { privacy: input.privacy } : existing?.privacy ? { privacy: existing.privacy } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (await rows.compareAndSwap(existing ?? null, next)) return next;
  }
  throw new Error('settings prefs write lost the CAS race 5 times');
}

// ── Per-user BYOK usage counters (the personal accounting lane) ─────────────
// Keyed (tenant, user, UTC-day); CAS-retry increment (the lineage precedent) so
// concurrent turns both count.

interface UserUsageRow {
  id: string; // `${tenantId}:${userId}:${day}`
  tenantId: string;
  /** CHAN-F19 #4 — the counter's person, also in the key. Rows written before
   *  this field existed lack it; the eraser reads those from the key. */
  userId?: string;
  inputTokens: number;
  outputTokens: number;
  updatedAt: string;
}
const usage = new DurableCollection<UserUsageRow>(
  'settings:byok-usage',
  (r) => r.id,
  undefined,
  (r) => r.tenantId,
);
declareCollection('settings:byok-usage', { // ADR 1169 P2
  owner: 'settings', description: 'The BYOK input and output token counter of one user for one UTC day', tenantKey: 'indexed', pii: ['userId', 'id'], erasure: 'eraser', eraser: 'eraseSettingsSubject', retention: { kind: 'operational', days: 90 },
});
// GRADE-DATA 2026-07-17 — per-(user,day) rows mint forever but only "today" is
// ever read; age them out after 90 days. ADR 1221 P7b: in the retention class
// sweep, which was the kvAgeOut daemon (the one writer stamps `updatedAt` now).
// `acceptIndexed` (review F3): this collection IS tenant-indexed — the sweep
// deletes via the collection so its `hostextidx:` markers clean up with the
// rows (WF-ORGINV-1 marker-aware sweep); index markers would strand if deletes
// ever bypassed the collection again.
foldAgeOutIntoClassSweep('settings:byok-usage', { days: 90 });
const usageKey = (tenantId: string, userId: string, day: string): string => `${tenantId}:${userId}:${day}`;

export async function getUserByokUsage(tenantId: string, userId: string, day: string): Promise<{ inputTokens: number; outputTokens: number }> {
  const row = await usage.get(usageKey(tenantId, userId, day));
  return { inputTokens: row?.inputTokens ?? 0, outputTokens: row?.outputTokens ?? 0 };
}

export async function incrementUserByokUsage(tenantId: string, userId: string, day: string, inputTokens: number, outputTokens: number): Promise<void> {
  const k = usageKey(tenantId, userId, day);
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await usage.get(k);
    const next: UserUsageRow = {
      id: k,
      tenantId,
      userId,
      inputTokens: (cur?.inputTokens ?? 0) + inputTokens,
      outputTokens: (cur?.outputTokens ?? 0) + outputTokens,
      updatedAt: new Date().toISOString(),
    };
    if (await usage.compareAndSwap(cur ?? null, next)) return;
  }
  // A persistent CAS loser under-counts one turn — acceptable for a personal
  // soft budget; the org lane (ADR 0178) still counts it authoritatively.
}

/** The user a usage row counts: its `userId`, or (rows written before that
 *  field) the middle of its key, which is `${tenantId}:${userId}:${day}`. A user
 *  id may contain ':' and a day never does, so the key is cut at its last ':'. */
function usageRowUser(tenantId: string, r: UserUsageRow): string | null {
  if (r.userId) return r.userId;
  const prefix = `${tenantId}:`;
  const end = r.id.lastIndexOf(':');
  return r.id.startsWith(prefix) && end > prefix.length ? r.id.slice(prefix.length, end) : null;
}

/**
 * CHAN-F19 #4 (ADR 0464 §9) — a person's settings: their prefs row and their
 * per-day BYOK usage counters. Both are deleted, not scrubbed: every row in
 * these two stores is keyed to one person, so neither holds a shared or
 * tenant-level setting. A personal pref means nothing without its person, and
 * the counters are personal accounting (the org lane, ADR 0178, keeps its own
 * count). Tenant-scoped only: a user id is never matched in another tenant.
 */
export async function eraseSettingsSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 }; // never an unscoped sweep
  const { forms } = subjectKeyForms(subjectKey);
  let rowsTouched = 0;
  for (const userId of forms) if (await rows.delete(key(tenantId, userId))) rowsTouched++;
  for (const r of await usage.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId) continue;
    const user = usageRowUser(tenantId, r);
    if (user !== null && forms.has(user) && await usage.delete(r.id)) rowsTouched++;
  }
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSettingsSubject`, matched the
 * SAME way (a point read per `subjectKeyForms` spelling for prefs; this tenant's
 * index for usage counters, the user read from the row or its key).
 *  - `settingsPreferences`: the personal budget, reasoning-directive and privacy
 *    preferences, last update;
 *  - `settingsByokUsage`: each day's personal BYOK token counters.
 * Read only.
 */
export async function exportSettingsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const prefs: unknown[] = [];
  for (const userId of forms) {
    const r = await rows.get(key(tenantId, userId));
    if (!r || r.tenantId !== tenantId || r.userId !== userId) continue;
    prefs.push({
      userId: r.userId, ...(r.personalBudget ? { personalBudget: r.personalBudget } : {}),
      ...(r.reasoningDirective ? { reasoningDirective: r.reasoningDirective } : {}), ...(r.privacy ? { privacy: r.privacy } : {}),
      updatedAt: r.updatedAt,
    });
  }
  const used: unknown[] = [];
  for (const r of await usage.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId) continue;
    const user = usageRowUser(tenantId, r);
    if (user === null || !forms.has(user)) continue;
    used.push({ userId: user, day: r.id.slice(r.id.lastIndexOf(':') + 1), inputTokens: r.inputTokens, outputTokens: r.outputTokens, updatedAt: r.updatedAt });
  }
  return {
    ...(prefs.length ? { settingsPreferences: prefs } : {}),
    ...(used.length ? { settingsByokUsage: used } : {}),
  };
}

/** Test-only. */
export async function __resetSettingsStores(): Promise<void> {
  await rows.__clear();
  await usage.__clear();
}

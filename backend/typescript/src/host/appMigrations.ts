/**
 * App-tier migration runner (ADR 0052 §D5).
 *
 * The DB schema runner (`storage/{sqlite,postgres}/schema.ts`) owns DDL keyed by
 * `LATEST_SCHEMA_VERSION`. THIS runner owns **non-schema, app-level** one-shots —
 * re-seeding a pack, moving a config key, rewriting stored blobs, backfilling
 * from an external source — expressed over the `Storage` API rather than raw
 * DDL. It runs on boot AFTER the schema migrations, in order, exactly once,
 * keyed by its own monotonic counter in `__app_meta.app_migration_version`.
 *
 * Discipline (mirrors the schema runner):
 *  - **Forward-only** — append entries; never renumber or mutate a shipped one.
 *  - **Skip-intermediate** — apply every entry above the recorded counter.
 *  - **Idempotent** — a re-run MUST be a no-op. This is what lets the runner be
 *    safe on a fresh install (nothing to backfill → each entry no-ops) AND on an
 *    install that predates app-version tracking (counter defaults to 0 → the gap
 *    replays correctly), without needing to distinguish the two.
 *  - **Concurrency-safe** — there is NO advisory lock (matching the DB schema
 *    runner, which relies on `IF NOT EXISTS` DDL). On a multi-instance rolling
 *    deploy several instances boot at once and EACH calls this, so an entry's
 *    `run` MUST tolerate concurrent execution (e.g. upsert / `ON CONFLICT`, not a
 *    naive read-then-insert) — idempotent-under-serial is not enough. A migration
 *    that cannot be made concurrency-safe MUST ship in a release flagged a
 *    required stop (ADR 0052 §D2) so it runs against a single drained instance.
 */

import { MigrationLockTimeoutError, type Storage } from '../storage/storage.js';
import type { BackendFeature } from '../features/types.js';
import { createLogger } from '../observability/logger.js';
import { backfillProfileReadPermissions } from './agentProfileService.js';
import { migratePagesToKernel } from '../features/cms/cmsService.js';
import { builtinToolNamespaces } from './agentToolProvider.js';
import { featureAppMigration, featureComposed, featureCompositionHoles, featureHostContributionsRecorded } from './featureContributions.js';

const log = createLogger('host.appMigrations');

// ADR 1180 P2 / KV-4 (grade-data): the raw `kvSet` writes below stamp the same
// columns the owning collection's own `put` would — `ns` always, `tenant_id`
// only for a collection that declares `tenantOf` (`walkthrough-progress`, at
// its call site). `roster`, `agent-profile` and `feature-toggle` declare none,
// so they get `ns` only: a tenant is never guessed from the JSON.
export const TOGGLE_META = { ns: 'feature-toggle' } as const;
const ROSTER_META = { ns: 'roster' } as const;
const AGENT_PROFILE_META = { ns: 'agent-profile' } as const;

export const APP_MIGRATION_KEY = 'app_migration_version';
/** ADR 1241 S4 review — the (slot, owner) pairs an owned slot skipped because the owner
 *  was not composed. JSON `PendingOwnerPair[]`, next to the counter in `__app_meta`. */
export const APP_MIGRATION_PENDING_OWNERS_KEY = 'app_migration_pending_owners';

/** One skipped owner body, replayed once its owner is composed again. */
export interface PendingOwnerPair { version: number; name: string; owner: string; }

/** A single app-tier migration. `version` is its position in the monotonic
 *  sequence; `run` MUST be idempotent. */
export interface AppMigration {
  version: number;
  name: string;
  /**
   * ADR 1169 F6: what this migration does to the data the PREVIOUS binary reads.
   * `expand` keeps the old shape readable (a code rollback stays safe); `contract`
   * removes or rewrites it. Read by `scripts/migration-guard.mjs` only, never at
   * runtime. An entry without it is `unknown`, and the guard holds a deploy that
   * adds one (the SQL rules cannot read Storage-API code).
   */
  kind?: 'expand' | 'contract';
  /** For a `contract`: the expand it completes, `'pg:N'` or `'app:N'`. The guard
   *  requires that expand live and healthy for 7 days first. */
  expands?: string;
  /**
   * ADR 1241 S4 — the features whose contributed body (`hostContributions.
   * appMigrations[name]`) this slot runs, in this order. Absent for a host-owned
   * entry. The slot stays here whatever is composed, so the numbering and the
   * derived latest version never change; an owner that is not composed is skipped
   * with a log line (it has no rows to migrate).
   */
  owners?: readonly string[];
  /**
   * MUST be idempotent, and MUST tolerate a CONCURRENT second execution.
   *
   * `runAppMigrations` is a bare read-then-write — `getAppMeta` → run pending →
   * `setAppMeta` — with **no lock and no CAS** (`Storage` exposes neither). Cloud
   * Run boots several instances at once on a deploy, so they all read the same
   * recorded version and they ALL run every pending migration, overlapping.
   *
   * That has been safe only because every entry so far happens to be idempotent.
   * This comment plus `app-migration-idempotence.test.ts` turn that from folklore
   * into an enforced property: the test executes the real `APP_MIGRATIONS` set
   * twice CONCURRENTLY and asserts the recorded version and observable effects are
   * unchanged.
   *
   * A lock was considered and rejected (MIG-LOCK-1): it would need a new `Storage`
   * primitive across both adapters, and it protects only the concurrent-boot case
   * — idempotency additionally covers retries, partial failure, and a manual
   * re-run. If you add an entry that CANNOT be made idempotent, the lock becomes
   * necessary; say so on the entry rather than silently relying on timing.
   *
   * > **CORRECTED 2026-11-26 (ADR 1163) — the lock now exists.** MIG-LOCK-1's
   * > objection ("a new `Storage` primitive across both adapters") was paid:
   * > `Storage.withMigrationLock` is a Postgres session advisory lock / a SQLite
   * > in-process queue, and `runAppMigrations` takes it and re-reads the counter
   * > inside. **The idempotency requirement above is NOT relaxed.** The lock is a
   * > second layer: it stops N instances doing the same work N times on a
   * > deploy, and on a lock timeout the runner proceeds UNLOCKED, which is safe
   * > only because every entry is still idempotent and concurrency-tolerant.
   * > The counter is also written after each entry now, not once at the end.
   */
  run(storage: Storage): Promise<void>;
}

/**
 * ADR 1241 S4 — a slot whose body the owning feature(s) contribute. The host keeps
 * `version` + `name` + `owners`; `run` calls each owner's body in `owners` order.
 *
 * Never runs against an unrecorded registry: without the contributions every owned
 * slot would silently no-op and the counter would move past it for good. In the app
 * the registry is loaded long before `createApp` migrates; a bare caller (a script,
 * a test) gets it loaded here, as entry 23 already did before S4. If it still is not
 * recorded after that, the slot throws.
 *
 * Per owner (S4 review correction — "an excluded owner has no rows" is not something
 * the runner can know, and the counter moves past the slot regardless):
 *  - composed, with a body → run it;
 *  - composed, WITHOUT a body → throw (fail closed: a dropped declaration or a broken
 *    import must not let the counter skip the slot);
 *  - not composed → log `app_migration_owner_absent` and RECORD the pair durably
 *    (`APP_MIGRATION_PENDING_OWNERS_KEY`). `runAppMigrations` replays it, once, on the
 *    first boot that composes the owner again.
 * A composed list with an import-cycle hole fails closed too: a hole has no id, so an
 * absent owner cannot be told from a broken one.
 */
async function ensureRegistryRecorded(what: string): Promise<void> {
  if (!featureHostContributionsRecorded()) await import('../features/index.js');
  if (!featureHostContributionsRecorded()) {
    throw new Error(`${what} ran before the feature registry recorded its contributions (ADR 1241 S4)`);
  }
  if (featureCompositionHoles() > 0) {
    throw new Error(`${what}: the composed feature list has ${featureCompositionHoles()} import-cycle hole(s), so an absent owner cannot be told from a broken one (ADR 1241 S4)`);
  }
}

function ownerBodyOrThrow(version: number, name: string, owner: string): AppMigrationRunFn {
  const body = featureAppMigration(name, owner);
  if (!body) throw new Error(`app migration ${version} '${name}': feature '${owner}' is composed but contributes no body for it (ADR 1241 S4) — refusing to advance past it`);
  return body;
}
type AppMigrationRunFn = (storage: Storage) => Promise<void>;

async function readPendingOwners(storage: Storage): Promise<PendingOwnerPair[]> {
  const raw = await storage.getAppMeta(APP_MIGRATION_PENDING_OWNERS_KEY);
  if (!raw) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${APP_MIGRATION_PENDING_OWNERS_KEY} is not an array`);
  return parsed as PendingOwnerPair[];
}
async function writePendingOwners(storage: Storage, pairs: readonly PendingOwnerPair[]): Promise<void> {
  await storage.setAppMeta(APP_MIGRATION_PENDING_OWNERS_KEY, JSON.stringify(pairs));
}
const samePair = (a: PendingOwnerPair, b: PendingOwnerPair): boolean => a.version === b.version && a.name === b.name && a.owner === b.owner;

function owned(slot: { version: number; name: string; owners: readonly string[] }): AppMigration {
  return {
    ...slot,
    async run(storage: Storage): Promise<void> {
      await ensureRegistryRecorded(`app migration ${slot.version} '${slot.name}'`);
      for (const owner of slot.owners) {
        if (!featureComposed(owner)) {
          log.info('app_migration_owner_absent', { version: slot.version, name: slot.name, feature: owner });
          // Recorded BEFORE the runner advances the counter past this slot. A union
          // (idempotent): a re-run, or a concurrent boot, adds the same pair once.
          const pair: PendingOwnerPair = { version: slot.version, name: slot.name, owner };
          const pending = await readPendingOwners(storage);
          if (!pending.some((p) => samePair(p, pair))) await writePendingOwners(storage, [...pending, pair]);
          continue;
        }
        await ownerBodyOrThrow(slot.version, slot.name, owner)(storage);
      }
    },
  };
}

/** Slot order: version, then the owner's position in that slot's `owners`. */
function pendingOrder(migrations: readonly AppMigration[]): (a: PendingOwnerPair, b: PendingOwnerPair) => number {
  const pos = (p: PendingOwnerPair): number => {
    const owners = migrations.find((m) => m.version === p.version)?.owners ?? [];
    const i = owners.indexOf(p.owner);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return (a, b) => a.version - b.version || pos(a) - pos(b);
}

/**
 * ADR 1241 S4 review — run every recorded (slot, owner) pair whose owner is composed
 * NOW, in slot order, each once: the body runs, then its pair is cleared (a crash in
 * between re-runs an idempotent body, never skips it). Pairs whose owner is still
 * absent stay recorded. Same logger and `app_migration_apply` event as a slot, with the
 * feature and `replay: true`.
 */
async function replayPendingOwners(storage: Storage, migrations: readonly AppMigration[]): Promise<PendingOwnerPair[]> {
  const pending = await readPendingOwners(storage);
  if (pending.length === 0) return [];
  await ensureRegistryRecorded('app-migration owner replay');
  const due = pending.filter((p) => featureComposed(p.owner)).sort(pendingOrder(migrations));
  const replayed: PendingOwnerPair[] = [];
  for (const p of due) {
    log.info('app_migration_apply', { version: p.version, name: p.name, feature: p.owner, replay: true });
    await ownerBodyOrThrow(p.version, p.name, p.owner)(storage);
    const left = (await readPendingOwners(storage)).filter((q) => !samePair(q, p));
    await writePendingOwners(storage, left);
    replayed.push(p);
  }
  return replayed;
}

/** The ordered app-migration set. Append-only — the first real entry lands with
 *  the feature that needs a non-schema backfill. Empty is valid (no-op runner). */
export const APP_MIGRATIONS: readonly AppMigration[] = [
  {
    // ADR 0102 — backfill existing agent profiles so the per-tool permission
    // gate permits the host's builtin tools (web research / knowledge / fetch /
    // compute). Without this, a profile whose `permissions.read/write` only lists
    // illustrative domain ids would have ALL builtin tool calls blocked once
    // `OPENWOP_AGENT_TOOL_PERMISSIONS_ENABLED` is flipped on. Idempotent set-union
    // on `permissions.read`; profiles with no `permissions` block stay ungated.
    version: 1,
    name: 'backfill-builtin-tool-permissions',
    async run(): Promise<void> {
      const updated = await backfillProfileReadPermissions(builtinToolNamespaces());
      log.info('app_migration_backfill_tool_permissions', { profilesUpdated: updated });
    },
  },
  {
    // ADR 0376 Phase 2 — the tour → walkthrough persisted-id migration. COPIES
    // (never deletes) the stored state whose ids the rename changed, so the
    // deployed canary + existing progress survive under the new ids while the
    // old rows stay put (reversible). Concurrency-safe: kvSet is last-writer-wins
    // with deterministic values, and the toggle copy is first-write-wins.
    version: 2,
    name: 'rename-guided-tours-to-walkthroughs',
    async run(storage: Storage): Promise<void> {
      // 1. Toggle row: copy hostext:feature-toggle:guided-tours -> :walkthroughs,
      //    preserving status + tenantOverrides (the prod canary). First-write-wins
      //    so a later admin edit to the new toggle is never clobbered by a re-run.
      const OLD_TOGGLE = 'hostext:feature-toggle:guided-tours';
      const NEW_TOGGLE = 'hostext:feature-toggle:walkthroughs';
      const oldToggle = await storage.kvGet(OLD_TOGGLE);
      if (oldToggle && !(await storage.kvGet(NEW_TOGGLE))) {
        let toWrite = oldToggle;
        try {
          const cfg = JSON.parse(oldToggle) as Record<string, unknown>;
          cfg.id = 'walkthroughs'; // the config's own id must match the new key
          toWrite = JSON.stringify(cfg);
        } catch { /* opaque value — copy verbatim */ }
        await storage.kvSet(NEW_TOGGLE, toWrite, TOGGLE_META);
        log.info('app_migration_walkthrough_toggle_copied', {});
      }

      // 2. Progress rows: copy hostext:guided-tour-progress:* -> walkthrough-progress:*,
      //    renaming the `tourId` field -> `walkthroughId` and rewriting the legacy
      //    builtin workflow id value. Idempotent (deterministic target key + value).
      // NOTE (grade-pass): these copies use raw kvSet, so they carry no
      // hostextidx: tenant-index marker. Harmless while every reader full-scans
      // (the documented demo-scale stance); if this collection ever moves to
      // indexed reads, ensureTenantIndex's backfill repairs them.
      const rows = await storage.kvList('hostext:guided-tour-progress:');
      let copied = 0;
      for (const { value } of rows) {
        let rec: Record<string, unknown>;
        try { rec = JSON.parse(value) as Record<string, unknown>; } catch { continue; }
        const tenantId = typeof rec.tenantId === 'string' ? rec.tenantId : undefined;
        const oldId = typeof rec.tourId === 'string' ? rec.tourId : undefined;
        if (!tenantId || !oldId) continue;
        const walkthroughId = oldId === 'tour.campaign-studio.first-brief'
          ? 'walkthrough.campaign-studio.first-brief' : oldId;
        const key = `${tenantId}:${walkthroughId}`;
        const next = {
          key,
          tenantId,
          walkthroughId,
          status: rec.status,
          runId: rec.runId,
          updatedAt: rec.updatedAt,
        };
        await storage.kvSet(`hostext:walkthrough-progress:${key}`, JSON.stringify(next), { ns: 'walkthrough-progress', tenantId });
        copied += 1;
      }
      if (copied > 0) log.info('app_migration_walkthrough_progress_copied', { rows: copied });
    },
  },
  {
    // ADR 0380 §2 — delete agent_run_activity rows orphaned by runs swept
    // BEFORE the deleteRun cascade covered the table (probe-confirmed: 24 rows
    // in prod, 2026-07-16). Idempotent (already-clean → deletes 0) and
    // concurrency-safe (a guarded DELETE; concurrent executions race to delete
    // the same rows, which is harmless). Future orphans can't occur — the
    // cascade now owns the invariant.
    version: 3,
    name: 'delete-orphan-agent-run-activity',
    async run(storage: Storage): Promise<void> {
      const deleted = await storage.deleteOrphanAgentRunActivity();
      log.info('app_migration_orphan_agent_run_activity', { deleted });
    },
  },
  owned({
    // ADR 0383 (CRM-2) — the company `size` field was promoted from
    // `customFields.employees`. Lift existing rows' numeric `employees` onto the
    // first-class `size` and drop the customField. Idempotent (a row already
    // carrying `size`, or with no numeric `employees`, is skipped); forward-only.
    version: 4,
    name: 'backfill-company-size-from-employees',
    owners: ['crm'],
  }),
  {
    // ADR 0379 P2 (PR-A) — rekey roster rows to the tenant-qualified key
    // scheme (`hostext:roster:<rosterId>` → `hostext:roster:<tenant>:<rosterId>`).
    // Old-shape keys are recognizable by their `host:` remainder prefix (every
    // rosterId is `host:<slug>-…`; no tenant id is 'host'). Idempotent +
    // concurrency-safe: first-write-wins on the new key, delete-old only after
    // the new row exists; a re-run finds no old-shape keys and no-ops. A row
    // written by a still-old instance during a rolling deploy is caught by the
    // identical re-sweep shipping with PR-B.
    version: 5,
    name: 'rekey-roster-rows-tenant-qualified',
    async run(storage: Storage): Promise<void> {
      let rekeyed = 0;
      for (const { key, value } of await storage.kvList('hostext:roster:host:')) {
        try {
          const entry = JSON.parse(value) as { tenantId?: string };
          if (typeof entry.tenantId !== 'string' || !entry.tenantId) continue; // never guess
          const rosterId = key.slice('hostext:roster:'.length);
          const newKey = `hostext:roster:${entry.tenantId}:${rosterId}`;
          if (!(await storage.kvGet(newKey))) await storage.kvSet(newKey, value, ROSTER_META);
          await storage.kvDelete(key);
          rekeyed += 1;
        } catch { /* skip an unparseable row — leave it for inspection */ }
      }
      if (rekeyed > 0) log.info('app_migration_roster_rekey', { rekeyed });
    },
  },
  {
    // ADR 0379 P2 (PR-B) — the promised re-sweep of v5: catches roster rows
    // written under the OLD key shape by a still-old instance during PR-A's
    // rolling deploy window. Identical logic, idempotent (no old-shape keys ⇒
    // no-op).
    version: 6,
    name: 'rekey-roster-rows-tenant-qualified-resweep',
    async run(storage: Storage): Promise<void> {
      let rekeyed = 0;
      for (const { key, value } of await storage.kvList('hostext:roster:host:')) {
        try {
          const entry = JSON.parse(value) as { tenantId?: string };
          if (typeof entry.tenantId !== 'string' || !entry.tenantId) continue;
          const rosterId = key.slice('hostext:roster:'.length);
          const newKey = `hostext:roster:${entry.tenantId}:${rosterId}`;
          if (!(await storage.kvGet(newKey))) await storage.kvSet(newKey, value, ROSTER_META);
          await storage.kvDelete(key);
          rekeyed += 1;
        } catch { /* leave unparseable rows for inspection */ }
      }
      if (rekeyed > 0) log.info('app_migration_roster_rekey_resweep', { rekeyed });
    },
  },
  {
    // ADR 0379 P2 (PR-B) — rekey agent-profile rows to the tenant-qualified
    // scheme (profileId = rosterId, which is deterministic per persona now, so
    // a bare-profileId key would collide across tenants). Shape-agnostic: move
    // any row whose key is not `hostext:agent-profile:<its-tenant>:<its-id>`.
    // Idempotent first-write-wins, mirrors v5/v6.
    version: 7,
    name: 'rekey-agent-profiles-tenant-qualified',
    async run(storage: Storage): Promise<void> {
      let rekeyed = 0;
      for (const { key, value } of await storage.kvList('hostext:agent-profile:')) {
        try {
          const row = JSON.parse(value) as { tenantId?: string; profileId?: string };
          if (typeof row.tenantId !== 'string' || !row.tenantId || typeof row.profileId !== 'string' || !row.profileId) continue;
          const expected = `hostext:agent-profile:${row.tenantId}:${row.profileId}`;
          if (key === expected) continue;
          if (!(await storage.kvGet(expected))) await storage.kvSet(expected, value, AGENT_PROFILE_META);
          await storage.kvDelete(key);
          rekeyed += 1;
        } catch { /* leave unparseable rows for inspection */ }
      }
      if (rekeyed > 0) log.info('app_migration_agent_profile_rekey', { rekeyed });
    },
  },
  {
    // Grade-pass fix (ADR 0379): the REAL rolling-window re-sweep. v6 was
    // meant to catch bare-shape rows written by still-old instances during
    // PR-A's rollout, but v5+v6+v7 all shipped in ONE deploy (rev 00523), so
    // they ran back-to-back in the same boot — any roster/profile row written
    // by an old instance DURING that rollout was stranded (invisible to the
    // tenant-qualified readers, no future sweep). This v8 runs on the NEXT
    // deploy and catches exactly those stragglers: the v5 roster sweep + the
    // v7 profile sweep, verbatim, idempotent (clean stores ⇒ no-op).
    version: 8,
    name: 'rekey-roster-and-profile-rows-post-rollout-resweep',
    async run(storage: Storage): Promise<void> {
      // Grade-pass refinement over v5/v6's plain first-write-wins: a bare-shape
      // straggler is a write made by an OLD instance DURING the rollout — i.e.
      // potentially FRESHER than the row already at the new key. Compare
      // updatedAt and keep the newer copy instead of silently dropping the
      // straggler's update.
      const fresher = (a: string, b: string | null): boolean => {
        if (!b) return true;
        try {
          const ta = (JSON.parse(a) as { updatedAt?: string }).updatedAt ?? '';
          const tb = (JSON.parse(b) as { updatedAt?: string }).updatedAt ?? '';
          return ta > tb;
        } catch { return false; }
      };
      let rekeyed = 0;
      for (const { key, value } of await storage.kvList('hostext:roster:host:')) {
        try {
          const entry = JSON.parse(value) as { tenantId?: string };
          if (typeof entry.tenantId !== 'string' || !entry.tenantId) continue;
          const rosterId = key.slice('hostext:roster:'.length);
          const newKey = `hostext:roster:${entry.tenantId}:${rosterId}`;
          if (fresher(value, await storage.kvGet(newKey))) await storage.kvSet(newKey, value, ROSTER_META);
          await storage.kvDelete(key);
          rekeyed += 1;
        } catch { /* leave unparseable rows for inspection */ }
      }
      for (const { key, value } of await storage.kvList('hostext:agent-profile:')) {
        try {
          const row = JSON.parse(value) as { tenantId?: string; profileId?: string };
          if (typeof row.tenantId !== 'string' || !row.tenantId || typeof row.profileId !== 'string' || !row.profileId) continue;
          const expected = `hostext:agent-profile:${row.tenantId}:${row.profileId}`;
          if (key === expected) continue;
          if (fresher(value, await storage.kvGet(expected))) await storage.kvSet(expected, value, AGENT_PROFILE_META);
          await storage.kvDelete(key);
          rekeyed += 1;
        } catch { /* leave unparseable rows for inspection */ }
      }
      if (rekeyed > 0) log.info('app_migration_post_rollout_resweep', { rekeyed });
    },
  },
  {
    // ADR 0408 Phase C — pages move into the content kernel (the entities
    // engine): every legacy `cms:page` row becomes a `cms.page` system-type
    // row, id-preserving (pageId = entityId — versions/redirects/experiments
    // keys untouched). Idempotent (already-migrated pages skip) and
    // concurrency-safe (the kernel write is CAS-guarded; a losing instance
    // sees the winner's row on re-check). Legacy rows stay READ-DARK for one
    // release — the next release's cleanup migration removes them.
    version: 9,
    name: 'cms-pages-to-content-kernel',
    async run(): Promise<void> {
      await migratePagesToKernel();
    },
  },
  owned({
    // ADR 0409 Phase 2 — companies move into the content kernel: every legacy
    // `crm:company` row becomes a `crm.company` system-type row, id-preserving
    // (companyId = entityId — deal.companyId refs + key-claims + merge-events
    // untouched). `crm.company` is `neverPublic` (CRM records are never served
    // anonymously). Idempotent + concurrency-safe; legacy rows read-dark one
    // release. Runs AFTER APP_MIGRATION 4 (employees→size backfill) so
    // firmographics are already promoted before the move.
    version: 10,
    name: 'crm-companies-to-content-kernel',
    owners: ['crm'],
  }),
  owned({
    // ADR 0409 Phase 3 — deals move into the content kernel: every legacy
    // `crm:deal` row becomes a `crm.deal` system-type row, id-preserving
    // (dealId = entityId — stage-history + pipeline refs untouched).
    // `neverPublic`. Idempotent + concurrency-safe; legacy rows read-dark one
    // release. Stage history (`crm:stagehistory`) stays its own façade store.
    version: 11,
    name: 'crm-deals-to-content-kernel',
    owners: ['crm'],
  }),
  owned({
    // ADR 0410 Phase 1 — the product CATALOG moves into the content kernel:
    // every legacy `commerce:product` row becomes a `commerce.product`
    // system-type row, id-preserving (productId = entityId — order/cart/
    // stock-movement/price-list refs untouched). Only the catalog moves; the
    // money path (orders/carts/refunds/stock-movement/payouts) STAYS.
    // commerce.product is publicRead-eligible but v1 sets neither flag (façade-
    // only; storefront read stays the commerce route). Idempotent; legacy
    // read-dark one release.
    version: 12,
    name: 'commerce-products-to-content-kernel',
    owners: ['commerce'],
  }),
  owned({
    // ADR 0409 Phase 2 correction — re-run the employees→size promotion AFTER
    // the companies are in the kernel. APP_MIGRATION 4
    // (`backfillCompanySizeFromEmployees`) reads the kernel via
    // `listAllSystemRows`, but it runs BEFORE version 10 populates the kernel —
    // so a skip-upgrader recorded at counter < 4 (deployed before ADR 0383)
    // would run mig 4 against an empty kernel (no-op) and then mig 10 moves the
    // companies with `customFields.employees` still un-promoted. Re-running the
    // (idempotent) promotion here, post-move, closes that gap for every install
    // ordering without mutating the already-shipped mig 4. Installs that already
    // promoted correctly re-run it to a no-op.
    version: 13,
    name: 'crm-company-size-backfill-post-kernel',
    owners: ['crm'],
  }),
  {
    // ADR 0507 — re-expand the seeded chain definitions in RFC 0124 deferred mode.
    //
    // The seeder is register-if-missing (`getRegisteredWorkflowAsync` at
    // `seedWorkflows.ts`), so changing the expansion mode fixes only definitions
    // that have never been minted. Every existing install keeps rows whose params
    // froze to `undefined` — and because the row is GLOBAL (keyed by workflowId
    // with no tenant component), a tenant seeding later hits the cached broken def
    // too. Without this the seeder change is inert for every deployed host.
    //
    // Deliberately a MIGRATION and not boot-path logic. A conditional re-seed on
    // the boot path runs on every cold boot of every instance, and
    // read-then-`registerWorkflowDurable` has no CAS — precisely the shape of the
    // §Correction (grade-data RI-1) incident where "one cold boot silently rewrote
    // the definition every tenant runs". `APP_MIGRATIONS` is versioned, recorded
    // and single-shot by construction.
    //
    // Replay-safe: node ids are byte-identical between the two modes (measured
    // 169/169), so a run that resolves HEAD still matches its checkpoints by
    // nodeId; a run that pinned `definitionRevision` keeps resolving its own
    // revision row, which is content-addressed and additive — re-seeding ADDS a
    // row, it never deletes the pinned one.
    version: 14,
    name: 'reseed-chain-workflows-deferred',
    async run(): Promise<void> {
      const { reseedChainWorkflowsDeferred } = await import('./seedWorkflows.js');
      const result = await reseedChainWorkflowsDeferred();
      log.info('app_migration_reseed_deferred', result);
    },
  },
  {
    // ADR 0498 DATA-1 — already-seeded definitions still carry the retired
    // `core.openwop.integration.notification-push`, whose required `deviceToken`
    // no chain author can supply: it POSTs `to: undefined` and reports
    // `status:'success'` with `sent:false`. Packs are retargeted, but
    // `seedWorkflows` is "seeded once, never rewritten", so existing tenants keep
    // the broken node.
    //
    // The edit is SURGICAL: only the retired node's `typeId`/`config`/`inputs`
    // change, copied from the pack. It does NOT re-expand the chain.
    //
    // That is load-bearing twice over. (1) Re-expansion re-rolls every node id
    // (`deterministicExpansionId` hashes `chainId@version:params` and all 23 packs
    // were bumped), so a run resolving HEAD would find no matching checkpoints —
    // the #2671 hazard, which a re-expanding version had to buy off with a per-run
    // guard that stranded the heaviest users permanently. Preserving node ids
    // removes the hazard AND the guard. (2) These `wf.seed.*` rows are tenant-owned
    // and builder-editable, so rebuilding from the pack would revert tenant edits
    // and drop `metadata` other code depends on (`requiresAgentId`, `retention`,
    // `lifecycle`) — data loss, caught in review before it shipped.
    //
    // `storage` is unused by design: with node ids preserved there is no run
    // history to consult. The parameter stays for the AppMigration signature.
    //
    // Idempotent: after the rewrite the retired typeId is gone, so a second (or
    // concurrent) execution finds nothing to rewrite.
    version: 15,
    name: 'retarget-seeded-notification-push',
    async run(storage: Storage): Promise<void> {
      const { retargetSeededNotifyNodes } = await import('./seedWorkflows.js');
      const result = await retargetSeededNotifyNodes(storage);
      log.info('app_migration_retarget_notify', result);
    },
  },
  {
    // PHBC-5 — migration 14 ran, converted NOTHING, and recorded itself complete.
    //
    // It iterates the chain corpus and looks up a DERIVED id, so a stored
    // definition whose chain has left the corpus is invisible to it. Measured in
    // production: 71 rows written 2026-07-28; migration 14 ran 2026-08-01 logging
    // `{examined: 52, absent: 52, rewritten: 0}`; all 71 are still
    // `expansion-time`. One-shot, so it never looked again.
    //
    // THIS ONE DERIVES THE POPULATION FROM THE ROWS, which is what makes its no-op
    // DISTINGUISHABLE from a fresh install's: a fresh install has `total === 0`.
    // Migration 14 could not tell those apart, and that — not being one-shot — is
    // why it failed silently.
    version: 16,
    name: 'reseed-seeded-rows-deferred',
    async run(storage: Storage): Promise<void> {
      const { reseedSeededRowsDeferred } = await import('./seedWorkflows.js');
      const r = await reseedSeededRowsDeferred(storage);
      log.info('app_migration_reseed_rows', {
        total: r.total, alreadyDeferred: r.alreadyDeferred, converted: r.converted,
        chainGone: r.chainGone.length, inputBearing: r.inputBearing.length, failed: r.failed,
      });

      // ── The invariants. Falsifiable, not comments. ──

      // 1. EVERY row lands in exactly one bucket. A row that falls through every
      //    branch is a classifier bug; this makes it loud instead of silent.
      const accounted = r.alreadyDeferred + r.converted + r.chainGone.length
        + r.inputBearing.length + r.failed;
      // Throwing here DOES crash boot (see invariant 4's note). Kept as a throw
      // because an unaccounted row means a branch bug in this migration's own
      // classifier — a code defect that no data state can produce, and precisely
      // when refusing to record success is right.
      if (accounted !== r.total) {
        throw new Error(
          `reseed-seeded-rows-deferred: ${r.total} rows scanned but ${accounted} accounted for — `
          + 'a row matched no branch, so this migration cannot claim to have seen the population.',
        );
      }

      // 2. A row whose chain is GONE is NAMED. Silence about these is exactly what
      //    hid migration 14 — it counted them "absent" and said nothing.
      if (r.chainGone.length > 0) {
        log.warn('app_migration_reseed_rows_chain_gone', {
          count: r.chainGone.length, workflowIds: r.chainGone.slice(0, 50),
          note: 'cannot convert — the originating chain is no longer loadable',
        });
      }

      // 3. An input-bearing head is NAMED and left alone. Deferred expansion MOVES
      //    params out of node `inputs`, so converting one relocates data the other
      //    rows do not have — a decision, not a sweep.
      if (r.inputBearing.length > 0) {
        log.warn('app_migration_reseed_rows_input_bearing', {
          count: r.inputBearing.length, workflowIds: r.inputBearing.slice(0, 50),
          note: 'left unconverted: deferred mode relocates node inputs to variables[]',
        });
      }

      // 4. Rows exist but NOTHING was convertible. This is the production state as
      //    measured (71 rows whose chains have left the corpus), so it must be LOUD
      //    but MUST NOT THROW.
      //
      //    Throwing here would crash boot: `runAppMigrations` has no try/catch,
      //    `recordAppVersion` is unguarded at `index.ts:187`, and `main()`'s catch
      //    does `process.exit(1)`. My first draft threw on exactly this condition —
      //    it would have taken every instance down on deploy while "fixing" a
      //    silent-no-op bug. A migration that turns a data problem into an outage is
      //    strictly worse than the problem.
      if (r.total > 0 && r.converted === 0 && r.alreadyDeferred === 0) {
        log.error('app_migration_reseed_rows_nothing_convertible', {
          total: r.total, chainGone: r.chainGone.length, inputBearing: r.inputBearing.length,
          failed: r.failed,
          note: 'every seeded row is still expansion-time and none could be converted — the chains that '
            + 'produced them are no longer loadable. Restoring those packs and re-running a later '
            + 'migration version is the fix; this one records complete rather than blocking boot.',
        });
      }
    },
  },
  {
    // WF-ORGINV-1 follow-up (review F2) — `orgs:invite-hashidx` dropped its
    // `tenantOf` secondary index (nothing reads the tenant slice; teardown
    // rides the jsonTenantId content probe). That orphans every marker the
    // indexed era minted: with no `tenantOf`, `delete()`/`purgeTenantRows` no
    // longer touch the `hostextidx:orgs:invite-hashidx:*` keyspace, so the
    // stale markers (and the one-time backfill sentinel) would sit there
    // FOREVER — tenant teardown residue, breaking the GEN-1d no-residue
    // property for this namespace. One-time sweep of the whole slice: the
    // markers are pure duplicates of live rows' identity (the rows themselves
    // are untouched), so deleting all of them loses nothing. Idempotent and
    // concurrency-safe: kvDelete of an absent key is a no-op.
    version: 17,
    name: 'drop-orphaned-invite-hashidx-markers',
    async run(storage: Storage): Promise<void> {
      let deleted = 0;
      for (const { key } of await storage.kvList('hostextidx:orgs:invite-hashidx:')) {
        if (await storage.kvDelete(key)) deleted += 1;
      }
      const sentinel = await storage.kvDelete('hostextidxmeta:orgs:invite-hashidx:backfilled');
      log.info('app_migration_invite_hashidx_markers_dropped', { deleted, sentinel });
    },
  },
  {
    // PROF-1 review F4 — profiles stored before the durable-lane promotion hold
    // SCRATCH-lane avatar/portfolio tokens (7-day TTL): live ones are promoted
    // in place; refs whose asset is already gone are CLEARED from the row (a
    // dead ref renders as a broken image forever). Idempotent: promotion is a
    // monotonic no-op on a durable token; a cleared ref stays cleared.
    // Concurrency-safe: promotion is monotonic and the row edit is a per-row
    // CAS mutate, so concurrent boots converge on the same state. Never fatal —
    // per-row failures are counted + logged (a broken image is strictly better
    // than a crash-looping deploy; see migration 16's invariant-4 note).
    version: 18,
    name: 'promote-profile-media-tokens-durable',
    async run(): Promise<void> {
      const { backfillProfileMediaDurability } = await import('../features/profiles/profilesService.js');
      const r = await backfillProfileMediaDurability();
      if (r.failed > 0) {
        log.error('app_migration_profile_media_promotion_failures', {
          ...r, note: 'some rows could not be promoted/cleared — re-check on the next deploy or run the backfill manually',
        });
      }
      log.info('app_migration_profile_media_promoted', { examined: r.examined, promoted: r.promoted, cleared: r.cleared, failed: r.failed });
    },
  },
  owned({
    // ADR 0508 fold-in (B3) — re-tenant the CRM rows the shared-workspace defect
    // misfiled. ADR 0508 concluded "no migration" on the premise that the 404
    // prevented a handler from writing `user.tenantId` while authorized in `ws:`.
    // Phase 2 REMOVED that 404, and CRM's 95 gate-bound handlers kept re-deriving
    // the home tenant for the whole window between the phases — so rows were written
    // in exactly the state the premise called impossible. After the CRM fix they are
    // unreachable by reads AND by every reclaim path (`ws:` teardown, the retention
    // purger, the new subject eraser all enumerate per tenant), which makes them
    // undeletable PII in the wrong partition.
    //
    // Narrow by construction (all four conditions in the module header), idempotent
    // (a moved row no longer matches), concurrency-safe (per-row CAS — several
    // instances run this at once on a rolling deploy), and NEVER fatal: per-row
    // failures are counted, never thrown, because `runAppMigrations` is unguarded
    // and a throw here would take every instance down on deploy (APP_MIGRATION 16's
    // invariant-4 lesson).
    version: 19,
    name: 'retenant-misfiled-crm-org-rows',
    owners: ['crm'],
  }),
  {
    // ADR 0622 D7 review S2 — `User.emailProvenance` landed with "a row with no
    // provenance PASSES the invitation gate", which made every pre-D7 row (and
    // any write that forgot the field) a free pass: fail-open. The gate now
    // reads a missing provenance as `'self'` (fail-closed), and THIS one-shot
    // stamp keeps that from refusing every legitimate legacy accept: each
    // unstamped row gets the provenance its LANE implies — `'idp'` iff
    // `source ∈ {saml, scim}`, `'self'` iff the row lives in a personal tenant
    // (`isPersonalTenantId`), else `'admin'`. Idempotent (a stamped row no
    // longer matches), per-row CAS (concurrent boots converge), never fatal
    // (per-row failures are counted — migration 16's invariant-4 lesson).
    version: 20,
    name: 'stamp-user-email-provenance',
    async run(): Promise<void> {
      const { backfillEmailProvenance } = await import('../features/users/usersService.js');
      const r = await backfillEmailProvenance();
      log.info('app_migration_user_email_provenance_stamped', {
        examined: r.examined, stamped: r.stamped, idp: r.idp, self: r.self, admin: r.admin, casLost: r.casLost, failed: r.failed,
      });
      if (r.casLost > 0 || r.failed > 0) {
        log.error('app_migration_user_email_provenance_incomplete', {
          casLost: r.casLost, failed: r.failed,
          note: 'unstamped rows read as self (fail-closed) — their invitation accepts refuse until an IdP or admin re-asserts the address; re-run the backfill manually or ship a sweep version.',
        });
      }
    },
  },
  {
    // ADR 0722 — the demo auto-ingest subscription was minted as
    // `demo:agent-knowledge:auto-ingest:<tenant>`, three `:` inside an id the
    // v2 opaque grammar forbids, and `subscriptionId` goes out on the v2 wire
    // raw. The mint moved to a hashed, grammar-safe spelling; this re-keys the
    // rows already registered so the (idempotent-by-id) seed finds them instead
    // of registering a SECOND demo subscription per tenant on the next boot.
    // Idempotent (a re-keyed row no longer matches the prefix); never fatal.
    version: 21,
    name: 'rekey-demo-auto-ingest-subscription-ids',
    async run(): Promise<void> {
      const { LEGACY_DEMO_AUTO_INGEST_PREFIX, demoAutoIngestSubscriptionId, listLegacyDemoAutoIngestIds, rekeySubscription } =
        await import('./triggerBridgeService.js');
      const counts = { moved: 0, absent: 0, 'target-exists': 0, failed: 0 };
      for (const oldId of await listLegacyDemoAutoIngestIds()) {
        const tenantId = oldId.slice(LEGACY_DEMO_AUTO_INGEST_PREFIX.length);
        // Per-row, never fatal (migration 16's invariant-4 lesson, kept by v20):
        // `runAppMigrations` has no try/catch around `run()`, so an uncaught
        // per-row failure here would abort BOOT over a demo row. Counted and
        // logged instead; the row stays under its legacy id and the next boot
        // retries it (it still matches the prefix).
        try {
          counts[await rekeySubscription(oldId, demoAutoIngestSubscriptionId(tenantId))] += 1;
        } catch (err) {
          counts.failed += 1;
          log.error('app_migration_demo_auto_ingest_rekey_failed', { oldId, error: err instanceof Error ? err.message : String(err) });
        }
      }
      log.info('app_migration_demo_auto_ingest_rekeyed', counts);
    },
  },
  {
    // ADR 0789 — §Correction (the failed 2026-09-30 deploy): this version used to
    // RUN the internal-seed ownership retract. App migrations run inside
    // `createApp` → `recordAppVersion`, i.e. BEFORE `listen`, and in production
    // the retract took longer than Cloud Run's 4-minute startup probe (~1,000
    // rows at ~0.4 rows/s — a full scheduler-job scan per row), so the revision
    // never became Ready and was rolled back, partially applied.
    //
    // The version is KEPT as a no-op marker, not deleted: a host that already ran
    // the old v22 has recorded it, and renumbering would re-run whatever took its
    // place. The work moved to `BACKGROUND_APP_JOBS` below, which runs AFTER
    // listen, batched, resumable, with its own durable done-marker.
    version: 22,
    name: 'retract-internal-seed-ownership',
    async run(): Promise<void> {
      log.info('app_migration_internal_seed_retract_deferred', {
        note: 'moved to the post-listen background job `internal-seed-retract` (ADR 0789 §Correction)',
      });
    },
  },
  owned({
    // ADR 0892 — CRM's compiled default moved `on` → `off` (an opt-in bundle). An
    // install that already USES CRM but never saved a `crm` toggle row was riding
    // the old default and would lose its CRM UI and API on upgrade, and any
    // enabled CRM dependent (commerce, csm, …) would keep running with CRM off.
    // So: when no `crm` row exists AND (any CRM contact exists OR a stored row
    // enables a CRM dependent), write the CRM default with status `on`.
    // Insert-if-absent, re-checked just before the write, so an admin's row (and
    // a concurrent boot) always wins; a fresh install has neither and stays off.
    version: 23,
    name: 'grandfather-crm-on-for-existing-users',
    owners: ['crm'],
  }),
  owned({
    // ADR 0892 (extension) — `strategy`, `priority-matrix` and `advisory-board` also
    // moved `on` → `off` (ADR 0229 had made them default-on). Same shape as
    // migration 23, per toggle: an install with data for that feature and no saved
    // row keeps it on; a fresh install, or one with a saved row, is unchanged.
    version: 24,
    name: 'grandfather-planning-on-for-existing-users',
    owners: ['strategy', 'priority-matrix', 'advisory-board'],
  }),
  owned({
    // ADR 1034 D9 — partner-portal tokens were stored in PLAINTEXT as the row key, so a
    // database or backup read yielded working partner links, and they never expired.
    // Re-key every legacy row to `ptokh:<sha256>` with an expiry (createdAt + 180 d, else
    // now + 180 d). Existing links keep working: the link carries the raw token and the
    // lookup hashes it. Idempotent + concurrency-safe (putIfAbsent, then compareAndDelete
    // of the exact legacy row).
    version: 25,
    name: 'rekey-partner-tokens-hashed',
    owners: ['dealers'],
  }),
  owned({
    // ADR 1034 D11 — the geocode cache key was `${tenantId}:${orgId}:${address}`, ambiguous
    // because tenant ids contain `:`. Move every row to the length-prefixed key. Same
    // idempotent, concurrency-safe shape as entry 25.
    version: 26,
    name: 'rekey-geocode-cache',
    owners: ['sales-maps'],
  }),
  {
    // Roster autonomy now defaults to `review` and every write persists the level.
    // Before that, `auto` was stored as ABSENT, so stamp an explicit `auto` on every
    // absent row: existing agents keep running as they do today, and only agents
    // created from now on default to review. Idempotent + concurrency-safe (skip rows
    // with a level; compareAndSwap per row).
    version: 27,
    name: 'stamp-legacy-roster-autonomy',
    async run(): Promise<void> {
      const { stampLegacyAutonomyLevels } = await import('./rosterService.js');
      log.info('app_migration_roster_autonomy_stamped', { stamped: await stampLegacyAutonomyLevels() });
    },
  },
  owned({
    // ADR 1362 D5 — `custom-domains.designed-pages` moved `off` → `on` for new sites.
    // A workspace that already has a domain, on an install with no saved row for this
    // toggle, is recorded as off, so its live site keeps its look.
    version: 28,
    name: 'keep-existing-sites-undesigned',
    owners: ['custom-domains'],
  }),
];

/**
 * ADR 0892 — every toggle whose `dependsOn` closure reaches `crm`.
 *
 * ADR 1031 P2: DERIVED from the feature registry instead of a hand-kept list.
 * The list it replaces was pinned equal to exactly this closure by
 * `app-migration-crm-grandfather.test.ts`, so the set is unchanged; deriving it
 * means a feature's own `dependsOn` is what enrolls it (`kicktodo-commerce`,
 * via `commerce`), and an adopter feature that depends on CRM counts without an
 * edit here. Iteration order is registry order; it only decides which enabled
 * dependent the migration's log line names when several are enabled.
 */
export function crmDependentToggles(features: readonly Pick<BackendFeature, 'id' | 'toggleDefault' | 'dependsOn'>[]): string[] {
  const deps = new Map(features.map((f) => [f.toggleDefault?.id ?? f.id, f.dependsOn ?? []] as const));
  const reaches = (id: string, seen: Set<string>): boolean => {
    for (const d of deps.get(id) ?? []) {
      if (d === 'crm') return true;
      if (!seen.has(d)) { seen.add(d); if (reaches(d, seen)) return true; }
    }
    return false;
  };
  return [...deps.keys()].filter((id) => id !== 'crm' && reaches(id, new Set()));
}

export async function hasAnyKey(storage: Storage, prefix: string): Promise<boolean> {
  if (storage.kvListPage) return (await storage.kvListPage(prefix, { limit: 1 })).length > 0;
  if (storage.kvCount) return (await storage.kvCount(prefix)) > 0;
  return (await storage.kvList(prefix)).length > 0;
}

/** A stored toggle row enables its feature globally (`on`/`beta`, not killed) or
 *  for at least one tenant. */
export async function storedToggleEnables(storage: Storage, id: string): Promise<boolean> {
  const raw = await storage.kvGet(`hostext:feature-toggle:${id}`);
  if (raw === null) return false;
  let cfg: { status?: unknown; killed?: unknown; tenantOverrides?: Record<string, { status?: unknown }> };
  try { cfg = JSON.parse(raw) as typeof cfg; } catch { return false; }
  if (cfg.killed === true) return false;
  if (cfg.status === 'on' || cfg.status === 'beta') return true;
  return Object.values(cfg.tenantOverrides ?? {}).some((o) => o?.status === 'on' || o?.status === 'beta');
}

/**
 * ADR 0892 (extension) — APP_MIGRATION 24's step for ONE planning toggle, unchanged:
 * a feature with data and no saved toggle row keeps its feature on. ADR 1241 S4 —
 * the loop over the three targets became the slot's `owners` order
 * (strategy, priority-matrix, advisory-board); each owner calls this with its own
 * target, so an excluded feature's step leaves with it.
 */
export async function grandfatherPlanningToggle(
  storage: Storage,
  t: { id: string; dataPrefixes: string[]; load: () => Promise<{ toggleDefault?: { bucketUnit?: unknown; salt?: unknown; variants?: unknown; status: string } }> },
): Promise<void> {
  const key = `hostext:feature-toggle:${t.id}`;
  if ((await storage.kvGet(key)) !== null) { log.info('app_migration_planning_grandfather', { id: t.id, outcome: 'row-exists' }); return; }
  let inUse = false;
  for (const prefix of t.dataPrefixes) { if (await hasAnyKey(storage, prefix)) { inUse = true; break; } }
  if (!inUse) { log.info('app_migration_planning_grandfather', { id: t.id, outcome: 'not-in-use' }); return; }
  const def = (await t.load()).toggleDefault;
  if (!def) throw new Error(`${t.id} toggleDefault missing`);
  const row = {
    id: t.id,
    status: 'on',
    bucketUnit: def.bucketUnit,
    salt: def.salt,
    ...(def.variants !== undefined ? { variants: def.variants } : {}),
    updatedAt: new Date().toISOString(),
    updatedBy: 'app-migration:24',
    overriddenDefaultStatus: def.status,
  };
  if ((await storage.kvGet(key)) !== null) return; // first write wins
  await storage.kvSet(key, JSON.stringify(row), TOGGLE_META);
  log.info('app_migration_planning_grandfather', { id: t.id, outcome: 'kept-on' });
}

/** Highest version present in `migrations` (0 when empty). */
export function latestAppMigration(migrations: readonly AppMigration[] = APP_MIGRATIONS): number {
  return migrations.reduce((max, m) => Math.max(max, m.version), 0);
}

/**
 * Apply every migration above the recorded counter, in ascending order, then
 * record the new counter. `migrations` is injectable for tests; production uses
 * the module-level `APP_MIGRATIONS`. Forward-only + idempotent (see header), so
 * calling it on every boot is safe.
 */
export async function runAppMigrations(
  storage: Storage,
  migrations: readonly AppMigration[] = APP_MIGRATIONS,
): Promise<{ applied: number[]; replayed?: PendingOwnerPair[] }> {
  // Cheap unlocked pre-check: the common boot has nothing pending and must not
  // open a lock connection for it. ADR 1241 S4 review: "nothing pending" also means
  // no recorded owner pair whose owner is composed now.
  const before = Number((await storage.getAppMeta(APP_MIGRATION_KEY)) ?? '0');
  if (!migrations.some((m) => m.version > before)) {
    const pairs = await readPendingOwners(storage);
    if (pairs.length === 0) return { applied: [] };
    await ensureRegistryRecorded('app-migration owner replay');
    if (!pairs.some((p) => featureComposed(p.owner))) return { applied: [] };
  }

  const runPending = async (): Promise<{ applied: number[]; replayed?: PendingOwnerPair[] }> => {
    // RE-READ inside the lock: a peer that held it may have applied everything
    // while this instance waited. Without the re-read the wait would be pointless.
    const recorded = Number((await storage.getAppMeta(APP_MIGRATION_KEY)) ?? '0');
    const pending = migrations
      .filter((m) => m.version > recorded)
      .sort((a, b) => a.version - b.version);
    const applied: number[] = [];
    for (const m of pending) {
      log.info('app_migration_apply', { version: m.version, name: m.name });
      await m.run(storage);
      // ADR 1163 — record the counter after EACH migration, so a crash mid-set
      // resumes at the first unapplied one. (It used to be written once at the
      // end: a crash after 3 of 5 re-ran all 5.)
      await storage.setAppMeta(APP_MIGRATION_KEY, String(m.version));
      applied.push(m.version);
    }
    // ADR 1241 S4 review — then the skipped owner bodies whose owner is back.
    const replayed = await replayPendingOwners(storage, migrations);
    return replayed.length > 0 ? { applied, replayed } : { applied };
  };

  if (!storage.withMigrationLock) return runPending();
  try {
    return await storage.withMigrationLock(runPending, { timeoutMs: APP_MIGRATION_LOCK_TIMEOUT_MS });
  } catch (err) {
    if (!(err instanceof MigrationLockTimeoutError)) throw err;
    // FAIL OPEN, deliberately. Every entry is idempotent and tolerates a
    // concurrent second execution — `app-migration-idempotence.test.ts` enforces
    // it — so running unlocked is the pre-ADR-1163 behaviour, not a new risk.
    // Refusing to boot here would turn a slow peer into an outage. (The SCHEMA
    // runner fails closed instead: a half-migrated schema is not survivable.)
    log.warn('app_migration_lock_timeout', { waitedMs: err.waitedMs, note: 'proceeding unlocked — entries are idempotent' });
    return runPending();
  }
}

/** How long a boot waits for a peer's app migrations before proceeding unlocked. */
export const APP_MIGRATION_LOCK_TIMEOUT_MS = 5 * 60_000;

/**
 * ADR 0789 §Correction — work that must happen ONCE per install but must NEVER
 * gate boot readiness. An app migration runs before `listen` and is awaited, so
 * anything proportional to data volume there is an outage in waiting (it took
 * the 2026-09-30 deploy down). A background job instead:
 *
 *  - starts only AFTER the server is listening (`main()`), never inside
 *    `createApp`, so no readiness probe waits on it;
 *  - must be IDEMPOTENT over a partially-applied state (a crash, a killed
 *    instance, two instances at once on a rolling deploy): re-running it may
 *    only finish the job, never redo or double-count it;
 *  - records a durable done-marker (`app_bg_job:<id>` = `done`) only when a run
 *    reports `complete`; until then every boot resumes it.
 */
export interface BackgroundAppJob {
  id: string;
  run(storage: Storage): Promise<{ complete: boolean }>;
}

export const BACKGROUND_APP_JOBS: readonly BackgroundAppJob[] = [
  {
    // ADR 0883 correction — the Appearance editor used to COPY the default font
    // pairing into the app brand, so a host that had once picked "Editorial
    // (default)" kept Instrument Serif after the default became Bricolage
    // Grotesque. This drops that exact frozen copy; any other font choice is the
    // operator's and stays. A background job, not an app migration: it needs the
    // brand store, which a pre-listen migration cannot rely on. One read + one
    // CAS write on one record; a concurrent super-admin edit wins (`concurrent-edit`)
    // and the job stays pending, so the next boot re-checks.
    id: 'clear-frozen-legacy-default-typography',
    async run(): Promise<{ complete: boolean }> {
      const { clearLegacyDefaultTypography } = await import('./systemBrand.js');
      const r = await clearLegacyDefaultTypography();
      log.info('app_bg_job_legacy_typography', { ...r });
      return { complete: r.reason !== 'concurrent-edit' };
    },
  },
  {
    // ADR 0789 (ADR 0788 § Deferred) — retract the `wf.seed.*` OWNERSHIP rows of
    // chains that became RFC 0135 `internal` (the four zero-config MCP projection
    // chains). Ownership only: definitions + revisions stay, so replay holds; a
    // tenant that edited its copy, or schedules it, keeps it. Idempotent by
    // construction — a retracted row no longer exists to match — so a partial
    // run (the failed deploy left prod at ~55 of 324 on one id) simply resumes.
    id: 'internal-seed-retract',
    async run(): Promise<{ complete: boolean }> {
      const { retractInternalSeedOwnership } = await import('./seedWorkflows.js');
      const { listChains } = await import('./workflowChainPackLoader.js');
      const r = await retractInternalSeedOwnership();
      log.info('app_bg_job_internal_seed_retract', { ...r });
      // The migration-14 lesson: an empty population must never read as "done".
      // An EMPTY corpus (after the retract's own load) is a failed load — a
      // missing pack mount — so the job stays pending and the next boot retries.
      // A loaded corpus with no internal chains genuinely has nothing to do.
      const corpusLoaded = listChains().length > 0;
      if (!corpusLoaded) {
        log.error('app_bg_job_internal_seed_retract_no_corpus', { note: 'the chain corpus is empty — not marked done; the next boot retries' });
      } else if (r.internalSeedIds === 0) {
        log.warn('app_bg_job_internal_seed_retract_vacuous', { note: 'no internal zero-config chains in the loaded corpus — nothing to retract' });
      }
      if (r.failed > 0) log.error('app_bg_job_internal_seed_retract_incomplete', { failed: r.failed, note: 'not marked done — the next boot resumes it' });
      return { complete: r.failed === 0 && corpusLoaded };
    },
  },
  {
    // CC-CHAIN-4b — retract the `wf.seed.*` OWNERSHIP rows of RETIRED chain
    // aliases (the seeder skips them since CC-CHAIN-4 but never retracts). Same
    // contract as `internal-seed-retract`: ownership only (the alias stays
    // registered, so old runs replay and fork), edited or scheduled copies kept,
    // idempotent over a partial run, never "done" on an empty corpus. Its own id
    // because `internal-seed-retract` is already marked done where it ran.
    id: 'retired-alias-seed-retract',
    async run(): Promise<{ complete: boolean }> {
      const { retractRetiredAliasSeedOwnership } = await import('./seedWorkflows.js');
      const { listChains } = await import('./workflowChainPackLoader.js');
      const r = await retractRetiredAliasSeedOwnership();
      log.info('app_bg_job_retired_alias_seed_retract', { ...r });
      const corpusLoaded = listChains().length > 0;
      if (!corpusLoaded) {
        log.error('app_bg_job_retired_alias_seed_retract_no_corpus', { note: 'the chain corpus is empty — not marked done; the next boot retries' });
      } else if (r.internalSeedIds === 0) {
        log.warn('app_bg_job_retired_alias_seed_retract_vacuous', { note: 'no retired zero-config alias in the loaded corpus — nothing to retract' });
      }
      if (r.failed > 0) log.error('app_bg_job_retired_alias_seed_retract_incomplete', { failed: r.failed, note: 'not marked done — the next boot resumes it' });
      return { complete: r.failed === 0 && corpusLoaded };
    },
  },
  {
    // ADR 1112 DG-1112-6 / RI-1112-1 — a stored locale overlay whose item states differ
    // from its base (written before ADR 1038 D8 / ADR 1112 D6 aligned them) keeps serving
    // its own numbers until someone saves the page; a serve-time restore would break the
    // RFC 0103 §C byte-identical merge. This puts the base's states back, the write path's
    // own `restoreItemStates`, the same test the CMS integrity gauge counts. Off unless
    // OPENWOP_CMS_OVERLAY_REALIGN is `report` (counts, stays pending) or `apply` (CAS per
    // page; done when nothing conflicted and no tenant was truncated). Idempotent: an
    // aligned page no longer matches.
    id: 'cms-overlay-realign',
    async run(): Promise<{ complete: boolean }> {
      const v = process.env.OPENWOP_CMS_OVERLAY_REALIGN?.trim().toLowerCase();
      const mode = v === 'report' || v === 'apply' ? v : null;
      if (mode === null) return { complete: false };
      const { realignStoredOverlays } = await import('../features/cms/cmsService.js');
      const r = await realignStoredOverlays(mode);
      log.info('app_bg_job_cms_overlay_realign', { mode, ...r });
      return { complete: mode === 'apply' && r.conflicts === 0 && r.truncatedTenants === 0 };
    },
  },
  {
    // #5922 — every idle chat used to file an "Input needed" item that nothing
    // retires. The suspend manager no longer files them; this marks the ones
    // already sent `withdrawn` (read, out of "Action needed", not archived), via
    // the ADR 1114 stamp. One UPDATE, idempotent (a stamped row no longer
    // matches) and safe on two instances at once.
    id: 'retire-conversation-requests',
    async run(storage: Storage): Promise<{ complete: boolean }> {
      const { retireConversationRequests } = await import('../notifications/retireRequests.js');
      const retired = await retireConversationRequests(storage);
      log.info('app_bg_job_retire_conversation_requests', { retired });
      return { complete: retired !== null };
    },
  },
  {
    // ADR 1124 D2 (#5933) — stamp the request rows ADR 1114 never stamped (filed
    // before its subscriber, or whose run was deleted before ADR 1124 D1). A prod
    // data write, so OFF unless OPENWOP_NOTIF_STALE_RECONCILE is `report` (counts
    // per tenant, writes nothing, stays pending) or `apply` (stamps; done when the
    // scan finishes). The operator runs report, reads the counts, then apply.
    // Idempotent: a stamped row no longer matches the page predicate.
    id: 'stale-request-reconcile',
    async run(storage: Storage): Promise<{ complete: boolean }> {
      const { reconcileStaleRequests, staleReconcileMode } = await import('../notifications/retireRequests.js');
      const mode = staleReconcileMode();
      if (mode === null) return { complete: false };
      const r = await reconcileStaleRequests(storage, mode);
      if (r === null) return { complete: false };
      log.info('app_bg_job_stale_request_reconcile', { mode, scanned: r.scanned, stamped: r.stamped, tenants: Object.keys(r.byTenant).length });
      for (const [tenantId, counts] of Object.entries(r.byTenant)) log.info('app_bg_job_stale_request_reconcile_tenant', { mode, tenantId, ...counts });
      return { complete: mode === 'apply' };
    },
  },
  {
    // #6053 step 1 — rewrite stored undeclared (`[]`) API keys to `['*']`: the same
    // authority, now declared. A prod data write, so OFF unless
    // OPENWOP_API_KEY_UNDECLARED_REWRITE is `report` (counts per tenant, writes
    // nothing, stays pending) or `apply` (rewrites; done when the scan finishes).
    // Idempotent: a rewritten row no longer matches.
    id: 'api-key-undeclared-rewrite',
    async run(): Promise<{ complete: boolean }> {
      const { rewriteUndeclaredKeys, undeclaredRewriteMode } = await import('../features/developer-keys/apiKeyService.js');
      const mode = undeclaredRewriteMode();
      if (mode === null) return { complete: false };
      const r = await rewriteUndeclaredKeys(mode);
      log.info('app_bg_job_api_key_undeclared_rewrite', { mode, scanned: r.scanned, undeclared: r.undeclared, inactive: r.inactive, rewritten: r.rewritten, tenants: Object.keys(r.byTenant).length });
      for (const [tenantId, count] of Object.entries(r.byTenant)) log.info('app_bg_job_api_key_undeclared_rewrite_tenant', { mode, tenantId, undeclared: count });
      return { complete: mode === 'apply' };
    },
  },
];

const bgMarkerKey = (id: string): string => `app_bg_job:${id}`;
/** A single background job that has not settled after this long is treated as
 *  HUNG: the runner stops waiting (the job stays not-done, so the next boot
 *  retries it) and moves on. `finally` alone cannot cover a hang — a promise
 *  that never settles never runs its `finally` (the #3056 wedge class). */
export const BG_JOB_WEDGE_MS = 30 * 60_000;
let bgRunning: Promise<void> | null = null;
let bgRunningStartedAt = 0;

/** Race `p` against a deadline; resolves `'timeout'` if it has not settled. */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); timer.unref?.(); });
  return Promise.race([p, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Start every not-yet-done background job, sequentially, WITHOUT awaiting them:
 * returns immediately with a handle the caller may ignore. One run per process
 * (a second call returns the in-flight handle) — unless that run has been in
 * flight longer than every job's deadline combined, in which case it is wedged
 * and a fresh run starts (the jobs are idempotent, so overlap is safe). Never
 * throws — a job failure or hang is logged and retried on the next boot.
 */
export function startBackgroundAppJobs(
  storage: Storage,
  jobs: readonly BackgroundAppJob[] = BACKGROUND_APP_JOBS,
  opts: { jobDeadlineMs?: number } = {},
): Promise<void> {
  const jobDeadlineMs = opts.jobDeadlineMs ?? BG_JOB_WEDGE_MS;
  if (bgRunning && Date.now() - bgRunningStartedAt < jobDeadlineMs * Math.max(1, jobs.length) + 60_000) return bgRunning;
  if (bgRunning) log.error('app_bg_jobs_wedged', { startedAt: new Date(bgRunningStartedAt).toISOString(), note: 'the previous run never settled — starting a fresh one' });
  bgRunningStartedAt = Date.now();
  const run = (async () => {
    // Let the caller (the listen callback) return first.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const job of jobs) {
      try {
        if ((await storage.getAppMeta(bgMarkerKey(job.id))) === 'done') continue;
        const started = Date.now();
        log.info('app_bg_job_start', { id: job.id, startedAt: new Date(started).toISOString() });
        const outcome = await withDeadline(job.run(storage), jobDeadlineMs);
        if (outcome === 'timeout') {
          log.error('app_bg_job_timeout', { id: job.id, ms: Date.now() - started, note: 'not marked done — the next boot retries it' });
          continue;
        }
        if (outcome.complete) await storage.setAppMeta(bgMarkerKey(job.id), 'done');
        log.info('app_bg_job_end', { id: job.id, complete: outcome.complete, ms: Date.now() - started });
      } catch (err) {
        log.error('app_bg_job_failed', { id: job.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  })();
  // Clear on settle, so a finished run never pins the latch (only the in-flight
  // one dedupes). Identity-checked: a wedged run settling late must not clear
  // the fresh run that replaced it.
  const tracked: Promise<void> = run.finally(() => { if (bgRunning === tracked) bgRunning = null; });
  bgRunning = tracked;
  return tracked;
}

/** Test seam: forget the in-process run handle. */
export function __resetBackgroundAppJobsForTests(): void {
  bgRunning = null;
}

# ADR 0566 — Notification retention: bounded rows, with unactioned HITL approvals exempt

Status: implemented (P1 + P2), 2026-12-19. Default OFF: both knobs unset delete
nothing. Turning it on in production is the user's call and is not done here.

> **DECIDED 2026-12-19 (user, release manager session 76):** accept and build retention: a 180-day age-out, a cap of 2000 rows per recipient, and open approvals exempt. This makes ADR 0816 D6 ("pre-0816 shared rows … age out under ADR 0566") true.
>
> Prior Status lines, kept for the record: Proposed; then "Accepted (decided 2026-12-19); build the retention sweep" (superseded the same day when P1 + P2 landed in #7072).

Date: 2026-08-14
Feature: notifications (core, ADR 0010) — data-lifecycle pass
Origin: UX_UPGRADE-inbox IB-SP-14 ("notification rows grow unbounded — GitHub
bounds at 5 months, Linear at 2000"), deferred in R2 with the rule this ADR
formalizes: **"never auto-expire an unactioned HITL approval."**

## Context

Notification rows are written by every feature's emit site and never deleted
except by the user's per-row delete. A long-lived tenant accumulates rows
without bound — a real cost on the primary store AND the reason the >100-row
count-truthfulness regime (IB-SP-6) arrives for every tenant eventually.
Both market anchors bound retention (GitHub 5mo, Linear 2000 rows).

## Boundaries audit

- **Storage**: notifications live in the primary storage adapters
  (`storage.listNotifications`/`updateNotificationStatus`/…), NOT in
  `hostExtPersistence` KV — so the existing `registerKvAgeOut` reaper
  (invitations precedent, `invitationsService.ts:20`) does NOT apply as-is;
  its PATTERN (boot-registered age-out with a TTL + timestamp field) does.
- **HITL linkage**: an approval-bearing notification carries
  `interruptId`/`metadata.approvalId`; the approval's own lifecycle lives in
  the interrupts surface. A notification row is the USER'S POINTER to a
  pending decision — deleting the pointer can orphan a live approval.
- **Emitter**: `notifications/emitter.ts` is the single write door — a
  retention sweep belongs beside it (one owner), never per-feature.

## Decision (proposed)

> **DECIDED 2026-12-19 (user, release manager session 76):** "ACCEPT + BUILD
> retention (180 d age-out, 2000/recipient cap, open approvals exempt) — makes
> ADR 0816 D6 true". The release manager added one condition: the sweep deletes
> rows, so it ships **OFF by default**. 180 and 2000 are therefore the
> *recommended* values, documented in DEPLOY.md, not defaults; enabling it in
> production is a separate decision of the user's. See § Implementation record
> for where the build departs from the text below.

1. **Policy**: age out notification rows past a retention window (default
   **180 days**, `OPENWOP_NOTIFICATIONS_RETENTION_DAYS`, 0 = disabled), and
   additionally cap per-recipient rows at **2000** (Linear's anchor; oldest
   non-exempt archived/read rows evicted first). Both knobs operator-visible.
2. **The exemption rule (the R2 rule, verbatim)**: a row whose linked HITL
   approval/interrupt is still OPEN is **never** auto-expired — regardless of
   age. Exemption is resolved at sweep time against the interrupts surface
   (read the linked interrupt's state; unresolvable link = NOT exempt after
   the window ×2, so a dangling pointer cannot pin rows forever — the
   double-window grace is the honesty valve, named here deliberately).
3. **Mechanism**: a boot-registered periodic sweep beside the emitter
   (the kvAgeOut pattern applied to the storage adapter; batched deletes,
   per-tenant bounded per pass), with a `notification_retention_swept` log
   line carrying counts (`deleted`, `exempt`, `tenants`).
4. **Order of eviction**: archived → read → unread (an unread row only falls
   to the age window, never the count cap — silence about unseen items is
   worse than an over-long list).

## Alternatives weighed

- **Pure count cap (Linear)** — simple but a burst evicts recent unread rows;
  rejected alone, kept as the secondary bound with the unread carve-out.
- **Pure age window (GitHub)** — unbounded within the window for noisy
  tenants; kept as primary with the count cap as backstop.
- **Archive instead of delete** — retention that never deletes is not
  retention; archived rows are already reachable and count toward growth.
  Rejected.

## Open questions

1. Should per-tenant operators get a knob (per-tenant override) or is the
   host-global envelope enough for v1? (Assume host-global.)
2. Does the erasure/GDPR lane need notification rows in its reachability
   audit regardless of this ADR? (Flag for the LLM-EXCHANGE/erasure steward —
   likely yes, independently.)

## RFC verdict

Host work only — storage lifecycle + boot sweep; nothing on the OpenWOP wire.

## Phased implementation record

| Phase | Scope | Status |
|---|---|---|
| 1 | sweep + age window + exemption rule + log line + tests (incl. the dangling-pointer double-window case) | implemented 2026-12-19 (see below) |
| 2 | per-recipient count cap + eviction order tests | implemented 2026-12-19 (see below) |

## Implementation record (2026-12-19)

| Phase | Commit / PR | Code | Witness |
|---|---|---|---|
| P1 age window, exemption, dangling grace, holds, audit, log line, dry run | `add0825465` (PR #7041) | `notifications/retention.ts`, `retentionSweepDaemon.ts` (`pruneEngineTables`, `reportRetentionDryRun`), `listNotificationRetentionCandidates` + `deleteNotificationsForRetention` on Postgres and SQLite | `test/adr0566-notification-retention.test.ts`, the two `retention candidates` contract cases (`test/support/storageContractCases.ts`) |
| P2 per-recipient cap, archived → read, never unread | same commit | same files | same tests |

What was built, and where it departs from the Decision text above:

- **Knobs, both OFF unless set** (decision note above): `OPENWOP_NOTIFICATIONS_RETENTION_DAYS`
  (recommended 180) and `OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT` (recommended 2000).
  Unset, `0` or not a number = off. Both are read per tick and, like every other
  engine-table leg, run only when `OPENWOP_RETENTION_SWEEP_ENABLED=true`.
- **Mechanism:** not a separate boot-registered sweep beside the emitter (Decision 3),
  but a leg of the ONE retention loop: `pruneEngineTables` calls
  `pruneNotificationRetention`, which lives in `notifications/` beside the emitter,
  so the feature still owns it. A second daemon would have duplicated the hourly
  loop, the dry run and the opt-in gate.
- **Batched and bounded:** pages of 500, at most 10 pages per leg per tick. The age
  leg is keyset-paged by `(created_at, notification_id)`, so a kept row is read
  once a tick. The age query has no tenant-leading predicate, so on Postgres it is
  a scan of `notifications` once an hour while the knob is on; an index on
  `created_at` is a follow-up if the table grows enough for that to matter.
- **Exemption (Decision 2):** read at sweep time. `interruptId` → `getInterrupt`:
  open while `resolvedAt` is unset. `metadata.approvalId` → the approvals store:
  open while `pending`. An approval of another tenant counts as dangling. Either link
  open = exempt from BOTH legs. Dangling = exempt until the row is twice the window
  old (with the age knob off, the cap leg uses 2 × 180 days). A lookup that throws
  keeps the row for that tick. An unresolved interrupt on a finished run is not
  reached in practice: a cancel resolves its interrupts, and run retention deletes
  a run's notifications with the run.
- **Cap groups:** a group is (tenant, stored `recipient_user_id`). Rows with no
  recipient (tenant broadcasts and role rows) form one group per tenant.
  Unread rows count toward the cap and are never evicted by it; the delete
  re-checks `status IN ('read','archived')`, so a row marked unread between the
  read and the delete is kept.
- **Legal holds:** `listHeldTenantsFrom` once per tick; held tenants are excluded in
  the candidate query. If the hold read throws, the leg is skipped for the tick.
  Censused in `destructive-lane-census.test.ts` as an `asserts` lane, and the new
  delete is a censused primitive.
- **Audit + log:** one `governance.retention.purged` row per tenant that lost rows
  (resource `governance:<tenant>`, feature `notifications`, `deleted`, `byAge`,
  `byCap`, the cutoff and the cap), and one `notification_retention_swept` line
  `{deleted, exempt, tenants, byAge, byCap}`.
- **Dry run:** `reportRetentionDryRun` gains `notifications: {ageWouldDelete,
  capWouldDelete, exempt, tenants, capped} | null` (null when both knobs are off;
  a leg whose knob is off reports null). It runs the same selection and exemption
  and deletes nothing.
- **Row-level security:** `notifications` is in RLS rollout group 3, and its 12
  older methods are on `RLS_UNCLASSIFIED_METHODS`. The two new methods are
  classified instead, as `host('notification-retention')` (tables
  `['notifications']`), a new pinned host reason, so the cross-tenant read is
  on the reviewed list. The shrink-only ceiling stays at 153. Neither live
  enforce file runs them yet, so they are on `RLS_REPLAY_UNCOVERED_METHODS`. While
  the table is unbound, the classification changes nothing at runtime.
  (Release-manager decision 2026-12-19, replacing a first draft that raised the
  ceiling to 155.)
- **Retention-class declaration:** none to update. ADR 1182 collection
  declarations cover `host_ext_kv` namespaces; the `notifications` SQL table
  has no declaration that calls it permanent.
- **Open questions:** Q1 stays host-global (no per-tenant override). Q2 is
  independent of this ADR and unchanged (`listNotificationsForSubject` /
  `deleteNotificationsForSubject` already serve the erasure lane).

## Follow-ups

- notifications → RLS rollout group 1 (14 methods, tenant-stamped insert, rehearsal) — ADR 1185 follow-up.

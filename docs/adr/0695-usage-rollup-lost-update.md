# ADR 0695 — The usage rollup lost 49 of 50 concurrent increments, in ONE process

Status: implemented (#3855, `ccab9131d3`; decided 2026-12-19)

> **DECIDED 2026-12-19 (user, release manager session 76):** implemented by #3855 (`ccab9131d3`), whose subject cites this record under its pre-renumber number, ADR 0694. Witness: `backend/typescript/test/usage-rollup-lost-update.test.ts`. Follow-up: sweep for other read-modify-write counters (budgets, quotas, rollups) and fix any found.
>
> Prior Status line, kept for the record: Proposed
Status: implemented (#3855; D2 sweep 2026-12-19, below)

> **DECIDED 2026-12-19 (user, release manager session 76):** "implemented + audit
> similar counters". D1 shipped in #3855 (whose title says ADR 0694; the file was
> renumbered to 0695 after a collision). The D2 class is swept in the section
> "Implementation note — D2 sweep" at the end of this ADR.

Feature loop 2026-09, iteration 35 — Usage analytics (`FEATURES.md` ordinal 203,
ADR 0118). Graded at `origin/main` `79a38937e`. Ids continue the 2026-08-27 passes
(`UAC-`/`UAWF-`).

## Context

The 2026-08-27 passes graded this feature **A− / A− / B+** — a well-graded surface,
and this is deliberately a small iteration. One filed row was worth reopening, and
measuring it changed what it says.

## D1 (Blocker, `UAC-3` — severity raised on measurement)

`recordUsage` was a plain read-modify-write: `rollups.get(key)` then `rollups.put(next)`
with no compare-and-swap.

**MEASURED, in-memory backend, SINGLE process:** 50 concurrent `recordUsage` calls
for one `(tenant, provider, model)` produced **`calls=1, inputTokens=1`**. Forty-nine
of fifty increments were dropped — every caller awaited the same `get`, all read `0`,
all wrote `1`.

### The filed row understated it, and the understatement was the load-bearing part

`UAC-3` said increments drop "on a **multi-instance** deploy". That framing makes it
a scale problem you would reach for `maxScale` to reason about. It is not: **the
interleave is the Node event loop**, so a single instance serving concurrent chat
turns already loses nearly everything. `host/exchange/dispatchTurn.ts:108` fires
`recordUsage` per turn, detached — precisely the concurrent shape.

Had I taken the row at its word I would have reasoned about instance counts and
written a witness that could not fail on one process. **Documented defects are
understated; measure the instance before believing the description.**

### Decision

- **D1a** — a bounded CAS loop, shape copied from the closest in-repo sibling,
  `host/workflowBudgets.ts:192-222` (a spend accumulator): 8 attempts, jittered
  backoff on retries, and **re-read + rebuild inside the loop**.
  `DurableCollection.compareAndSwap` compares the **whole row by value**
  (`hostExtPersistence.ts:659`, `JSON.stringify(expected)`), so a stale `next` can
  never win a swap — rebuilding is not optional.
- **D1b — on exhaustion, THROW; never return the last computed row.** It was never
  persisted, so returning it is success-with-wrong-data: the reporting equivalent of
  the success-with-empty failure this repo forbids on model paths. The only caller is
  fire-and-forget (`void … .catch(…)`), so throwing cannot break a chat turn.
- **D1c** — `logger.warn('usage_rollup_contention')` **inside** `recordUsage`, so a
  systematic loss is visible regardless of what the caller does with the rejection.
- **D1d** — raise the caller's swallow from `debug` to `warn`
  (`dispatchTurn.ts`). Sustained CAS loss is exactly the condition under which usage
  figures silently drift; it must not sit at a level nobody ships.

**MEASURED after the fix:** 50 / 100 / 200 concurrent writers all land with **zero
rejections**, so 8 attempts absorbs well past a realistic turn burst. The witness
asserts **conservation** (`landed + rejected === N`) rather than "never rejects" —
a rejection is visible, a lost update is not, and pinning the weaker invariant keeps
the test honest if the ceiling is ever reached.

## D2 (recorded, NOT fixed here) — this is a CLASS, and the count is a floor

Enumerating by call graph rather than fixing the instance in front of me:

- **212** read-modify-write pairs without CAS corpus-wide. **Most are not defects** —
  last-writer-wins is the intended semantic for an ordinary field set (editing a CMS
  page). The lost-update hazard is specific to **accumulators**, where a dropped
  write loses data permanently and silently.
- Narrowing heuristically to accumulators: **13 candidates**.

**Reported as "13 heuristic candidates, 1 confirmed sibling, 1 confirmed false
positive, 11 unverified" — never as "13 defects".** I spot-checked two, and both
results were corrective:

- `features/kb/embedBudget.ts:45` — **CONFIRMED sibling, and an enforcement gate.**
  `recordEmbedUsage` accumulates `prior + tokens` with a plain put, and
  `checkEmbedBudget:34` reads that counter to decide `exceeded` — so lost increments
  let a tenant **exceed the cap**. *But* the function is documented "best-effort" and
  the check is documented **fail-open**, so the feature already accepts approximate
  accounting by design. That makes it an **Improvement, not a Blocker**: the
  fail-open posture is documented for *errors*; a silent undercount from a *race* is
  a different thing and is undocumented. **Its own iteration, with that nuance
  engaged — not a drive-by fix here.**
- `host/triggerBridgeService.ts:282` — **FALSE POSITIVE.** `dedupCol.get(dedupKey)`
  is a plain existence check, not an accumulator; the regex matched a `+` elsewhere
  in the window. (There does appear to be a genuine TOCTOU there — two concurrent
  deliveries both reading `null` and both firing — but that is a **different class**
  and folding it into this count would corrupt both numbers.)

## Re-verified and dispositioned (do not re-spend)

- **`UAC-4`** ("`usage:rollup` has no `tenantOf` extractor") — **not a teardown gap.**
  `purgeTenantRows` falls back to `jsonTenantId(parsed)` when a collection has no
  extractor, and the row carries `tenantId`. Established in it.34. The CAS path is
  likewise unaffected: `compareAndSwap`'s marker branches are `tenantOf`-guarded and
  simply skipped. A performance note (full scan) at most.
- **`UAC-2`/`-6`** (`:orgId` is a membership proof; stale `costUsd` docstring) —
  unchanged, still Nice-to-have, untouched here.
- **`UAC-5`** (no route-level RBAC/toggle/tenant test) — real and still open. Not
  bundled: it is a route-surface gap, this ADR is a data-integrity fix, and merging
  them would make one witness answer two questions.

## RFC verdict

**No RFC.** Host-ext throughout: an internal write path behind an existing
non-normative route, no wire shape, no capability advertisement, no conformance
claim, no event.

## Open questions

1. Whether `CAS_ATTEMPTS = 8` should be shared with `workflowBudgets` rather than
   duplicated. Two constants is the smaller evil today; a third accumulator is the
   point at which a shared `mutateWithCas` helper earns its place.
2. `embedBudget`'s fail-open posture (D2) — a product call, not a bug fix.

## Implementation note — D2 sweep (2026-12-19, branch `fix/adr0695-counter-sweep`)

**Method.** Three passes over `backend/typescript/src` at `bba90ef223`, then a manual
read of every hit: (1) an awaited `get`/getter followed within 45 lines by a
`put`/`set` on the same receiver with arithmetic between them and no CAS; (2) every
accumulator-shaped expression (`(x ?? 0) + n`, `.count + 1`, `.tokens +`, …) with a
read before and a write after; (3) sequence/version `+ 1` sites and every
`budget|quota|limit|counter|meter|usage|credit|rollup` file. Scope is durable
stores; a synchronous in-process `Map` get/set has no interleave and was not swept.
**Witness:** `test/adr0695-counter-sweep.test.ts`, 40 concurrent callers per leg on
the in-memory backend (one process). With the fixes reverted (the logic only, seams
kept) 11 of its 12 legs went red with the D1 signature: `expected 1 to be 40`
(nav, answer usage, evidence, upload quota, chat messageCount), `expected 40 to be
10` (both budgets granted every taker), `[1]` for 12 strategy revisions. All 12
green with the fixes.

| # | Site | Shape | Verdict |
|---|---|---|---|
| 1 | `features/analytics/navTelemetryService.ts` `recordNav` | weekly nav count get→put | **racy, FIXED** (CAS loop; exhaustion returns `contended`, never `recorded`) |
| 2 | `features/job-search/autopilot/answerBank.ts` `noteAnswerUsed` | `usageCount + 1` | **racy, FIXED** (CAS loop; warn on exhaustion). Residual: `recordAnswer` is a LWW edit that copies `usageCount` and can still overwrite a concurrent increment; an edit-vs-counter overlap, not fixed |
| 3 | `features/team-intent-ledger/decisionSuggester.ts` `takeBudget` | daily model-call cap | **racy, FIXED** (CAS; fails closed). Red showed 40 grants against a cap of 10 |
| 4 | `features/team-intent-ledger/driftCheck.ts` `takeDriftBudget` | daily model-call cap | **racy, FIXED** (CAS; fails closed) |
| 5 | `host/usageEvidence.ts` `record` | count + day/version sets | **racy, FIXED** (CAS loop; lost `days` also corrupted the evidence bar) |
| 6 | `routes/mediaAssets.ts` `chargeUploadQuota` | daily upload bytes/count quota | **racy, FIXED** (CAS; fails closed). Its "acceptable at demo scale" note made D1's multi-instance mistake; corrected inline |
| 7 | `host/customDomains.ts` `bumpDomainsVersion` | cache-coherence version | **racy, FIXED** (CAS loop; low severity, the TTL bounded it) |
| 8 | `features/strategy/revisions.ts` `appendStrategyRevision` | `n` is in the row KEY | **racy, FIXED** (insert-if-absent `compareAndSwap(null, …)`; a collision overwrote a revision) |
| 9 | `host/contentKernel/systemIndex.ts` `indexedTotals` | recount correction put/delete over a pre-recount read | **racy, FIXED** (conditional on the row read; one attempt, a lost swap means a concurrent `bumpCounter` stands). Witness is structural: the public surface cannot schedule the interleave |
| 10 | `host/projectConversations.ts` `postSystemNotice`; `features/voice/realtime/openaiSideband.ts` ×2 | `updateChatSession({ messageCount: session.messageCount + 1 })` AFTER `appendChatMessage` | **racy, FIXED by deletion**: the adapter already bumps `message_count` atomically and its contract says callers must not; the write-back used a pre-append read and clobbered concurrent bumps |
| 11 | `features/kb/embedBudget.ts` `recordEmbedUsage` | D2's "confirmed sibling" | **racy but no caller** (`reserveEmbedBudget` replaced it); still exported, so **FIXED** with the same loop |
| 12 | `routes/messaging.ts:471,544` `upsertMessagingSession` | `messageCount: (existing?.messageCount ?? 0) + 1`; `:544` re-upserts a stale row | **racy, NOT FIXED — needs a storage-adapter change** (no CAS or atomic increment on `messaging_sessions`; both SQL adapters). Reported, per the brief |
| 13 | `features/voice/voiceSession.ts` `advanceVoiceSession` | `turns + 1` | racy in principle; **not fixed**: one client's sequential streamRef protocol, `turns` is display-only, and a CAS would have to decide which concurrent streamRef wins |
| 14 | `host/twinService.ts` `grantTwin` | `version + 1` | safe: `version` is audit attribution only (its own doc), not an accumulator |
| 15 | `host/workflowRevisions.ts` `recordRevision` | `seq + 1` | safe by documented acceptance (review L1): content-addressed key, duplicate seq is ordering ambiguity only |
| 16 | cms shared section/page, document template, catalog feed, campaign/report/post/brief `version + 1` | edit stamp on a LWW edit | not accumulators: intended last-writer-wins edits (D2's "ordinary field set"); edit-conflict detection is a different class |
| 17 | `workflowBudgets`, `usageRollup`, `managedCredits`, `mediaBudget`, `byokChatBudget`, `codeExecBudget`, `planRunLimit`, `evalCounter`, `sharedRateLimit`, `kb reserveEmbedBudget`, `crm suppressionService`, `conversationReadState`, `sharing` view counts + verification, `heatStore`, `media markUsed`, `computer-use sessionStore`, `campaign-ops updateStep`, `hostEventLog`, `auditChainService`, `documentsService` versions, `cdp eventSchemaService`, `collaboratorTurnMemory`, `chat-widget visitorThreads`, `territories assignVersion`, `promotions` ledgers, `systemIndex bumpCounter` | — | safe: already CAS / insert-if-absent / SQL atomic increment |
| 18 | `runBudgetService`, managed/media/BYOK usage | storage `increment*` | safe: atomic in both SQL adapters |
| 19 | `email/sendApproval` cycle, `syncService` backfill progress | — | safe: CAS on a deterministic id / single lease holder |
| 20 | `crm activitySeq`, `cms versionSeq`, `collabRoom.persistMisses`, `evals/toolBoundary seq`, `assistant`/`commerce-connect`/`appMigrations`/`assetGrants` loop tallies, `aiCreditMeter`, `funnels`, `recommendations`, `settings/routes` | — | false positives: in-process counters or read-only aggregation |

**Money/billing:** none of the fixes touch billing or Stripe; `aiCreditMeter` and the
credit ledgers were read only and are already CAS/atomic. **Open:** row 12 needs a
`messaging_sessions` CAS or atomic-increment method in both adapters (a storage
change, user decision). Open question 1 stands in a new form: the sweep added nine
more `CAS_ATTEMPTS = 8` loops, which is the "third accumulator" point; a shared
`mutateWithCas` helper is now worth its own small PR.

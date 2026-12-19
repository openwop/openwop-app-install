# ADR 1188 — A catalog-driven delete engine, in compare mode first

Status: Accepted (2026-11-28) for the compare phase (P1), implemented in the PR
that carries this ADR. P2–P4 are Proposed. The bar that gates P2 was replaced on
2026-12-03 (see the corrections at D4 and under Phases). Data A+ plan Wave 3, WS12
(referential integrity), item REF-2. Builds on ADR 1182 (the data catalog's
`references: [{ field, target, onDelete }]`) and ADR 1181 (the orphan scan and
its resolver). Host-only: no wire change, no RFC.

## Context

Every store declares what it points at and what deleting the target must do
(`cascade`, `unlink`, `refuse`, `keep`; ADR 1182). Nothing acts on that. Deletes
are carried out by about a dozen bespoke seams, each a hand-kept list of the
stores its author remembered:

| Seam | Catalog namespace |
|---|---|
| `host/crmRecordLifecycle.ts` `fireCrmRecordDeleted` | `crm:contact` / `crm:company` / `crm:deal` |
| `features/commerce/productLifecycleSeam.ts` `fireProductDeleted` | `commerce:product` |
| `host/rosterLifecycle.ts` `fireRosterMemberDeleted` | `roster` |
| `host/connectionLifecycle.ts` `fireConnectionRevoked` | `connections:connection` |
| `host/conversationCascade.ts` `deleteConversationCompletely` | `chat:conversation` |
| `host/accessControlService.ts` `deleteOrg` (after `runOrgDeletedHooks`, ADR 1161) | `access-orgs` |
| `host/workflowsRegistry.ts` `deleteRegisteredWorkflow` (after the `onWorkflowDeleted` hooks) | `wfreg` |
| `host/campaignLifecycle.ts` `fireCampaignDeleted` | `campaign-orchestration:campaign` |

The orphan scan (ADR 1181) measures the damage those lists leave behind, a day
later and sampled. It cannot say which delete caused an orphan, and it cannot
tell whether a seam is complete. Replacing the seams with one engine that reads
the declarations is the goal (REF-2b), but switching a delete path over blind
would turn every wrong declaration into deleted data. So the engine first runs
beside the seams and reports where it would have acted differently.

## Decision

### D1 — Compare mode: the engine computes and reports; it deletes nothing

`host/deleteEngine.ts` `compareDelete(storage, collection, tenantId, id)` reads
the catalog's REVERSE index (every declared reference whose `target` is the
deleted collection) and, per inbound reference, counts the rows in the deleted
row's tenant that still hold the deleted id in the declared field:

| Declared `onDelete` | Rows left after the bespoke delete | Recorded as |
|---|---|---|
| `cascade` / `unlink` | > 0 | `missed`: the bespoke path forgot rows the catalog says to delete or clear |
| `refuse` | > 0 | `refuse-violated`: the delete went through a reference that should have blocked it |
| `keep` | > 0 | `kept`: allowed by declaration, never a diff |
| any | 0 | `clean` |

A diff is `missed` + `refuse-violated`. It never writes or deletes a data row.
Its one write is the summary row (D4), outside the `hostext:` keyspace.

Two cases are reported and never counted as a diff:

- `ambiguous`: the field is declared against several targets (polymorphic), so a
  match may point at the other target.

  > **CORRECTED 2026-12-03 (ADR 1222):** ADR 1222 D7 (discriminated references) and D8
  > (registered target resolvers, `retiredField`) are the fixes those five seams wait for.
  > (The open question on the five seams is in the newer ADR 1188 text on
  > `origin/feat/ref2b-evidence-bar`, not in this copy.)

- `suspect`: the last stored orphan report marked this reference `suspect` (its
  ids never resolved while the target held rows, ADR 1181 D3), so its key scheme
  is not trusted.

Limit, stated: compare mode runs after the delete, so it cannot see a bespoke
path that deleted rows a `refuse` reference should have protected (the rows are
gone either way). It sees a refused delete that went through while the rows
stayed. The "before" half needs the engine on the delete's request path, which
is REF-2b.

### D2 — One call per seam: `afterEntityDeleted(collection, tenantId, id)`

Each seam above calls `host/entityDeleted.ts` `afterEntityDeleted` once its own
cascade has finished (after its handlers ran; for workflows, after the
fire-and-forget deletion hooks settle; per known owning tenant, or once with no
tenant for a global registry delete). `entityDeleted.ts` is a leaf module with
no imports. The engine registers itself as its listener when it loads, which
`index.ts` does at boot (`configureDeleteEngine`, which also passes the host
workflow catalog). The leaf exists because importing the engine into the
workflow registry would close a cycle: the engine reuses the orphan scan's
resolver, which imports the chain-backed workflow registry, which imports
`workflowRevisions`, which registers an `onWorkflowDeleted` hook at module load.

The call returns at once; the compare runs in the background and never throws
into, delays or changes a delete. At most 4 compares run at once per instance;
past that a delete is skipped and counted (`skipped` in the summary), never
queued without bound. `OPENWOP_DELETE_ENGINE_COMPARE=false` turns it off. Unset,
it is on, except under `NODE_ENV=test`, where thousands of unrelated test
deletes would each start a background compare and write the summary row; the
engine's own tests call `compareDelete` directly or set the flag.

### D3 — Bounded, and the orphan scan's resolver, not a second one

Per delete:

- The target is re-checked first through `orphanScan.resolveReferencedKey`, the
  one resolver the scan uses (extracted from it in this PR, no behaviour change),
  with the key derived by `planReference` + `referenceKeyFor` from the target's
  declaration alone. A target that still resolves (a soft delete, a chain-backed
  or host-pinned workflow, a seam that fired early) is compared against nothing
  (`target: 'live'`). This is the ADR 1181 D6 rule: REF-2 re-checks every id at
  delete time through the same resolver. A target whose key scheme is not
  declared (`id-prefix` without `rowKey`) is `unchecked`, and the seam's word is
  taken.

  > **CORRECTED 2026-11-29 (end-of-wave grade, DEL-5): "the seam's word is
  > taken" was never true for the bar.** An `unchecked` target makes the compare
  > incomplete, so a collection whose target declares no `rowKey` could never
  > pass REF-2b, and it zeroed the install-wide window too. Three seams were in
  > that state (`chat:conversation`, `roster`, `campaign-orchestration:campaign`);
  > each now declares its `rowKey`. A delete that leaves a retired marker in
  > place of the row (`retired: true`, the campaign delete) reads as gone to the
  > engine only (`resolveReferencedKey`'s `tombstoneIsGone`). `unchecked` is now
  > neutral for the install-wide window and still incomplete for its own
  > collection. See the grade-fix correction at the end of this ADR.
- Each inbound reference is ONE prefix read narrowed in the database to rows
  whose value contains the JSON-quoted id (`kvListContaining`, a superset
  filter). The exact match is `valuesAt(row, field)` (arrays and dotted paths, as
  the scan reads them). A tenant-prefixed source with a `rowKey` is narrowed to
  `hostext:<source>:<tenant><sep>`. Rows of longer namespaces nested under the
  source's prefix are skipped. A backend without `kvListContaining` falls back to
  the scan's bounded `readSource`.
- Tenant: a row's own `tenantId` decides; without one, an `indexed` source is
  checked by its `hostextidx:` marker (one point read), an `id-prefix` key by its
  leading tenant, and a `field` row with no tenant is `skipped`, never counted.
- Bounds: at most `OPENWOP_DELETE_ENGINE_ROWS_PER_REF` (200) matching rows
  examined per reference (`truncated: true` past that, so the count is a floor);
  a per-delete read budget `OPENWOP_DELETE_ENGINE_MAX_READS` (64) and wall-clock
  budget `OPENWOP_DELETE_ENGINE_BUDGET_MS` (2000), checked before each reference.
  References past the budget are `not-reached` and the result says
  `truncated: 'budget'`. The most-referenced target (`access-orgs`, 26 inbound
  references) fits in the default budget.

> **CORRECTED 2026-11-29 (code review of #6414, HIGH-1 / HIGH-2) — the bounds
> above were not real, and an unfinished compare counted as clean.**
> `kvListContaining` had no LIMIT, so "at most 200 rows" was applied in the app
> after the database had returned every match; the budgets were checked only
> between references, so an `indexed` source could spend one read per matching
> row past them; and a reference cut short (`truncated`) or with tenant-unknown
> matches (`skipped`) and nothing found was `clean`. A `live` target, a `suspect`
> or `not-reached` reference all folded into the summary as a compare without a
> diff, so the 14-day bar could pass having checked nothing. Now:
>
> - `Storage.kvListContaining(prefix, needle, limit?)` takes an optional limit
>   (`ORDER BY k LIMIT n` in Postgres and SQLite); the engine asks for `cap + 1`,
>   so `truncated` is the database's word.
> - The read and clock budgets are also checked inside each reference, before
>   every per-row tenant read; a reference stopped there is `truncated` and the
>   compare `truncated: 'budget'`.
> - `keep` references are never read (`kept`, `remaining: 0`): they cannot be a diff.
> - At most 2 compares run at once per instance (was 4).
> - A new status **`incomplete`**: nothing left was found, but the read was
>   `truncated` or `skipped > 0`. Never `clean`, never a diff.
> - `DeleteCompareResult.complete` is true only when `target === 'gone'`, no
>   reference is `not-reached`, `suspect` or `incomplete`, and none was
>   `truncated`.

### D4 — Log line and one summary row

Each compare logs `delete_engine_compare` (warn when there is a diff, info
otherwise): the collection, the deleted id, the tenant id, the totals, and per
differing reference `{ source, field, onDelete, status, remaining, truncated,
sampleIds }`. Sample ids are source row ids with no tenant in them
(`sampleIdFor`), at most five. No row content.

The summary row `delete-engine:summary` is host-global and carries counts and
collection names only, never an id: `since`, `compares`, `withDiff`, `skipped`,
`lastDiffAt`, per deleted collection `{ compares, withDiff, lastDiffAt }`, and
per `source.field>target` `{ onDelete, missed, refuseViolated, lastAt }` (capped
at 200 references and 100 collections). It is folded by CAS with three tries; a
lost race loses a count, never data. `daysWithoutDiff(summary, now, collection?)`
is the REF-2b bar.

> **CORRECTED 2026-11-29 (review HIGH-1) — the bar now needs evidence.** The
> summary (install-wide and per collection) also keeps `complete`, `incomplete`,
> `lastIncompleteAt` and `completeInWindow`. A compare that is not `complete` and
> whose target is not `live` is incomplete (a `live` target is neutral: there was
> nothing to check). The window opens at the later of the last diff and the last
> incomplete compare (or the first compare), and `completeInWindow` counts the
> complete compares inside it. `daysWithoutDiff` is 0 until
> `completeInWindow >= REF2B_MIN_COMPLETE_COMPARES` (20), and otherwise the whole
> days since the window opened. So an incomplete compare restarts the 14 days just
> as a diff does. A summary row written before these counters existed reads them as
> 0 and cannot pass the bar. Data Health carries `complete`, `incomplete`,
> `completeInWindow`, `cleanDays` (the bar) and `minComplete` in the check's params
> and shows the complete/incomplete counts in all four locales; `days` stays the
> days since the last diff, for display.

> **CORRECTED 2026-12-03 (user direction) — `daysWithoutDiff` is no longer the
> REF-2b bar.** The user's direction, verbatim: "You will need to extrapolate
> this information or come up with a solution that doesn't require days of
> observation: Delete engine: needs 14 days of clean compares before it can take
> over." Fourteen days of organic deletes was also weak evidence: a collection
> nobody deletes from never fills its window, and `chat:conversation` could never
> pass at all (its polymorphic `comments:thread.resourceId` reference is never
> `verified`, so every one of its compares is incomplete). The bar is now
> `host/deleteEngine.ts` `ref2bReadiness(entries, orphanReport, summary, now)`,
> per seam collection (`REF2B_SEAM_COLLECTIONS`, ten namespaces), from evidence
> that exists now:
>
> 1. **Census.** Every inbound reference that is not `keep` has a full clean
>    read by the orphan scan no older than 48 hours
>    (`REF2B_CENSUS_MAX_AGE_MS`; the scan is nightly, so 48 hours tolerates one
>    missed night) and is in the report's `verified` list. A child row a bespoke
>    delete ever missed is an orphan today, so one full clean read covers every
>    delete that collection has ever had, which fourteen days of organic deletes
>    never did.
> 2. **Edge coverage, measured in CI only.**
>    `test/adr1188-ref2b-edge-coverage.test.ts` runs the REAL bespoke delete of
>    each seam over a real row on every inbound reference that is not `keep`
>    (plus a decoy row in another tenant holding the same id) and takes the
>    engine's own compare as the verdict per edge. A running install cannot
>    measure this, so the build carries the result: `REF2B_EDGE_COVERED` lists
>    the seams the test shows fully handled, the test fails when that list and
>    what it observes differ, and `ref2bReadiness` reads `edge-uncovered` for
>    any other seam. A completeness ratchet in the test fails when a declared
>    reference of a seam collection has no fixture.
> 3. **No live diff.** No compare of the collection differed or stayed
>    incomplete after the census in (1). **This part is best-effort between
>    scans** (review, 2026-12-03): it sees only deletes that were compared and
>    recorded. A collection nobody deleted from, a compare skipped under load
>    and still held in memory, or a process that exited before recording shows
>    nothing, and "nothing" reads as no diff. The next census is what covers
>    those deletes. With compare mode off (`OPENWOP_DELETE_ENGINE_COMPARE=false`)
>    nothing is observed at all, so every seam reads `live-unobserved` and is
>    not ready; `ref2bReadiness` takes the switch as a required argument.
>
> Where the code did not fit that design as first written, and what was done:
>
> - **The stored orphan report could not answer (1).** It is ONE pass, its
>   coverage rotates under a read budget, and `compactOrphanReport` drops every
>   clean reference, so "clean" could not be told from "not reached" or
>   "sampled". `verified` does not mean clean either (a reference with orphans
>   is verified as soon as one id resolves). The scan now also accumulates
>   `cleanAt` (`OrphanScanReport.cleanAt`, `mergeCleanAt`): per reference, when a
>   pass last read it in full (`truncated: false`, nothing skipped) and found it
>   `clean` or `no-rows`. A pass that reads it and finds anything else removes
>   the entry; a pass that does not reach it leaves it; entries older than 30
>   days go. Freshness is per reference, not the report's `generatedAt`.
> - **The scan samples.** It reads at most `OPENWOP_ORPHAN_SCAN_ROWS_PER_REF`
>   (2000) rows per source. A sampled read is not a census and never sets
>   `cleanAt`, so a collection with a larger source is not ready until that knob
>   covers it. The census is whole-population only where the scan read the whole
>   population.
> - **(3) cannot be "zero diffs and zero incomplete compares" on the summary's
>   counters.** They never reset, and every install has incomplete compares from
>   before its first scan verified anything. The test is a diff or an incomplete
>   compare AFTER the census (`lastDiffAt` / `lastIncompleteAt` later than the
>   oldest `cleanAt` among the collection's required references). One before it
>   is covered by it: the rows it left would be orphans.
> - **`campaign-orchestration:campaign` is census-blind** (`REF2B_CENSUS_BLIND`).
>   Its delete leaves a `retired: true` marker, which the scan reads as a present
>   row (only the engine reads it as gone, DEL-5), so a missed child is not an
>   orphan to the scan. It reads `census-blind` and is never ready until the scan
>   can tell a retired marker from a live row.
> - **A polymorphic reference that is not `keep` blocks** (`census-polymorphic`):
>   neither the scan nor the engine can check it. Today that is
>   `comments:thread.resourceId` → `chat:conversation`, which is wrong twice: the
>   field is declared against seven targets, and for a conversation it stores
>   `<conversationId>#<messageId>`, never the conversation id. The catalog needs
>   a way to say which target a row's value belongs to, and how the value is
>   formed, before that seam can switch.
> - **Three seam targets are kernel-backed** (`crm:company`, `crm:deal`,
>   `commerce:product`). Their live rows are in `entity:record`; the namespace
>   the references name is the read-dark legacy store. The scan and the engine
>   resolve an id against `hostext:<target>:<id>` only, so no reference to them
>   is ever `verified`, the scan reads every such reference as orphans, and the
>   engine reads a live target as gone. They are in `REF2B_CENSUS_BLIND` and are
>   not edge-covered. Neither bar, old or new, could pass them; the resolver has
>   to learn the kernel first.
> - **`campaign-studio:plan-link.campaignId` is declared `unlink` and is not
>   unlinked**: the bespoke path stamps `clearedAt` and leaves `campaignId`.
> - **`refuse` references** are required in (1) like the others. In (2) they
>   cannot be "seed, delete, expect nothing left": `deleteOrg` refuses while the
>   org holds rows, which is the declared behaviour. The test asserts the
>   refusal per edge instead (seventeen references, all to `access-orgs`).
> - **Seeding in (2)** goes through each source store's exported create or put
>   function, except where none is exported (raw rows, each marked in the test)
>   and for the `refuse` rows. Each fixture also runs for a second tenant with
>   the same target id, and the test pins whether that row survived (`DECOYS`).
>   38 decoys survive. Four do not: `deleteOrg` lists teams, members, groups and
>   custom roles by `orgId` in any tenant, so it deletes another tenant's row
>   that names its org. The engine scopes to the deleted row's tenant and would
>   leave those rows, so P2 for `access-orgs` changes that behaviour and must
>   say so. Eighteen edges can hold no decoy (the create path checks the target
>   in the caller's tenant, or the key has no tenant in it).
> - **MEASURED 2026-12-03, first run of that test: a throwing handler deletes
>   nothing and five of the eight seams say nothing.** A raw row with no id in a
>   tenant-indexed store made `ensureTenantIndex` throw inside seven handlers;
>   the product, roster, connection, conversation and campaign seams catch with
>   an empty block. Compare mode did report every leftover as `missed`. Not
>   changed here; recorded for P2, where the engine must not inherit it.
>
> `daysWithoutDiff`, `REF2B_MIN_COMPLETE_COMPARES` and the `cleanDays` /
> `minComplete` params stay, for display. Data Health's `delete-engine` check
> carries `seams`, `ready`, `waitingOnScan`, `waitingOnCompare`,
> `censusMaxAgeHours` and `notReady` (collection names and reason codes, no ids)
> (plus `waitingOnCoverage`) on every code including `not-run`, and the page
> says how many delete paths are ready and what the others wait for, in all four
> locales.
>
> > **CORRECTED 2026-12-03 (static review of this change, same day).**
> >
> > - **Data Health said blocked seams were "waiting for the nightly scan".**
> >   Every `census-*` reason was counted as `waitingOnScan`. The census part
> >   is now one of three counts per seam, the most blocking first: `blocked`
> >   (`census-blind`, `census-polymorphic`: no scan clears it, the code must
> >   change), `needsAction` (`census-orphans`, `census-sampled`,
> >   `census-unchecked`: remove the orphans or raise
> >   `OPENWOP_ORPHAN_SCAN_ROWS_PER_REF`) and `waitingOnScan` (`census-missing`,
> >   `census-not-read`, `census-stale`, `census-unverified`). `needsDecision`
> >   and `compareOff` are new counts (below). *(Corrected 2026-12-06: `compareOff`
> >   was a 0/1 number; it is now the boolean `compareEnabled`.)*
> > - **The per-seam result was built and never shown.** The `notReady` string
> >   param is gone. The check carries a typed `seams` list (collection, state,
> >   reasons with code, kind and reference names). The page renders it, and
> >   the English `detail` ends with the not-ready seams and their codes, so
> >   `scripts/doctor.mjs` prints them. `REF2B_REASON_KIND` is the one table
> >   behind the counts, the state and the doctor text.
> > - **A reference no pass had resolved an id through could read ready
> >   (DEL-12).** An empty source grants `verified` and a clean read. A later
> >   pass that read rows and looked up no id (the field absent from every row)
> >   renewed `cleanAt` and revoked nothing. Such a pass now revokes `verified`
> >   and drops the `cleanAt` entry (`readNoId`). Cost: a reference whose rows
> >   all leave the field unset is not ready, and its compares stay
> >   `unverified`, until one row uses the field.
> > - **A timestamp that did not parse failed open.** A NaN comparison read a
> >   garbage `cleanAt` as fresh and a garbage `lastDiffAt` as before the census,
> >   and `new Date(NaN).toISOString()` threw, which took the whole Data Health
> >   report down. A `cleanAt` that does not parse is `census-not-read`; a
> >   compare stamp that does not parse counts as after the census; nothing
> >   throws.
> > - **`access-orgs` read ready though switching it changes behaviour.** The
> >   four deleted decoys were in this note and the test's `DECOY_DELETED` only.
> >   `REF2B_BEHAVIOUR_CHANGE` now carries the seam in code: it reads
> >   `behaviour-change` and is never ready on evidence alone. The edge-coverage
> >   test pins the map's keys to the seams whose decoys it sees deleted. The
> >   change that switches `access-orgs` removes its entry and says what happens
> >   to another tenant's row that names the org.

### D5 — Data Health: the `delete-engine` check, info level

Data Health (ADR 1167) and `scripts/doctor.mjs` gain a `delete-engine` check:
`not-run`, `clean` or `diff`, always `info`. Compare mode deletes nothing, so a
diff is evidence for the switch-over, not something an operator can act on
before upgrading; `attention` would fail the doctor. The page localizes the three
codes in four locales.

## Alternatives weighed

- **Switch the seams over directly.** Rejected: the declarations have never been
  tested against a real delete, and ADR 1181's own corrections (ORS-1..4, the
  chain-backed workflow false positives) show they are wrong in places. A wrong
  `cascade` would delete live data.
- **Snapshot the inbound rows before the delete and diff after.** Catches a
  bespoke path that cascaded through a `refuse`, but means a hook on every seam's
  request path before the delete, doubling the reads. Deferred to REF-2b, where
  the engine owns the request path anyway.
- **Rely on the nightly orphan scan.** It cannot attribute an orphan to the
  delete that made it, and it samples.
- **Import the engine in each seam.** Closes an import cycle (D2). The leaf
  listener costs one small module.

## Phases

| Phase | What | Status |
|---|---|---|
| P1 (REF-2) | Compare mode: `compareDelete`, `afterEntityDeleted` at the 8 seams, log line, summary row, Data Health check | implemented (this PR) |
| P2 (REF-2b) | Generated subscribers replace the bespoke seams ONE AT A TIME, each only after compare mode has shown zero diff AND zero incomplete compares for that collection for 14 days, with at least `REF2B_MIN_COMPLETE_COMPARES` (20) complete compares in that window (`daysWithoutDiff`, D4 correction); the engine then owns the request path (and the before-snapshot for `refuse`) | Proposed |
| P3 (REF-4) | Org cascade through the engine (ADR 1161's hooks become catalog-driven) | Proposed |
| P4 (REF-5) | Tenant teardown as a catalog walk | Proposed |

> **CORRECTED 2026-12-03 (user direction) — the P2 row's bar is replaced, and
> the switch has rules.** "14 days, at least 20 complete compares" is no longer
> what gates a seam. A seam switches when `ref2bReadiness` reads `ready` for its
> collection on the install being switched (census and no live diff, D4
> correction) AND the edge-coverage test is green for it at the commit being
> deployed. Three rules for the switch itself, recorded here before P2 is built:
>
> - **A flag per seam.** Each seam gets its own switch (for example
>   `OPENWOP_DELETE_ENGINE_OWNS=<collection>[,<collection>…]`), default off. One
>   seam moving never moves another.
> - **The bespoke path stays for one release.** The seam's handlers and its
>   `fire…` call are kept in the tree, behind the flag, for the release that
>   turns the engine on for it, so turning the flag off restores the old delete
>   with no deploy. They are removed in the release after.
> - **The monitor after the switch is what gated it.** The nightly orphan scan
>   keeps running (a reference to a switched collection that shows orphans, or
>   loses its `cleanAt`, turns `ref2bReadiness` not-ready again, which is the
>   signal to turn the flag off), and compare keeps running after every delete
>   of a switched collection, now checking the engine's own work.
>
> P2 itself (the generated subscribers) is still Proposed and is NOT built by
> the PR that carries this correction.

> **ADDED 2026-12-07 (ADR 1235 A2) — what the edge-coverage effect diff sees.**
> `test/adr1188-ref2b-edge-coverage.test.ts` seeds a raw row on every `keep`
> edge and diffs every `hostext:` row, and every user table of the test app's
> SQLite database (found by introspection, rows attributed to a tenant, with a
> canary run per tenant), before and after each bespoke delete.
> `REF2B_BEHAVIOUR_CHANGE` now lists six seams: `access-orgs` (found before
> this note) and five this diff found: `crm:contact`, `chat:conversation`,
> `wfreg`, `campaign-orchestration:campaign`, and, from the SQL half,
> `connections:connection` (its stored secret in `byok_secrets` is deleted on
> revoke; the catalog engine has no SQL step). The SQL half also found the
> chat messages `deleteChatSession` deletes, under the already-listed
> `chat:conversation`. It sees only what this
> test app's SQLite holds, not a Postgres-only table. The `keep` rows are written
> raw (an id, the declared field and an index marker), not through each
> store's own create path, so a bespoke path that finds rows by another key is
> seen only by the store diff.

> **CORRECTED 2026-12-07 (ADR 1235 A1 and A3) — "ready" now needs evidence from
> the install, and the post-switch monitor is three named signals.**
>
> - **The switch rule.** A seam's flag may be set when `ref2bReadiness` reads
>   `ready` for it. It may also be set when it reads `ready-vacuous` AND the
>   operator lists the seam in `OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS`.
>   `ready-vacuous` means no reason holds the seam back, but no required
>   reference's clean read found rows (or none is required): the evidence is the
>   CI edge coverage alone. A complete compare does not lift it: it shows nothing
>   points at the deleted id afterwards, which an empty source shows too.
>   `ref2bSwitchPermitted` is that rule in code; the P2 switch PR calls it.
> - **The monitor, replacing the third rule above.** After a seam switches,
>   compare checks the engine against the catalog it deleted by, so it can only
>   confirm itself. A mismatch is one of three signals:
>   1. the edge-coverage test run with the seam's flag ON disagrees with its
>      pinned `EXPECTED` (the P2 switch PR adds this run for every seam it
>      switches; a red blocks the merge);
>   2. the nightly census shows the delete went wrong: orphans on a required
>      reference (`census-orphans`) or a reference it could no longer check
>      (`census-unchecked`). A `cleanAt` that aged out, was capped or was read
>      only in part (`census-not-read`, `census-stale`, `census-sampled`) says
>      "not known" and is NOT a regression;
>   3. a compare of the engine's own delete reports `missed` or `incomplete`.
>      That is an EXECUTION check (the delete partly failed or ran out of
>      budget), not a plan check.
>   Signals 2 and 3 turn the Data Health delete-engine check to `attention`
>   (`owned-regressed`, the seam marked `regressed`) and log
>   `delete_engine_owned_regressed` with the collection and reference names.
>   Only evidence that the delete went wrong counts (`REF2B_REGRESSION_CODES`:
>   `census-orphans`, `census-unchecked`, `live-diff`, `live-incomplete`). A
>   census that is missing or stale, compare mode off, or a seam that only went
>   `ready-vacuous` says "not known", not "wrong", and is not a regression. The line is written when Data Health is built (the page, the
>   doctor); the P2 switch PR must also write it from the nightly pass, so an
>   alert does not wait for a reader. The response is to turn the seam's flag off.
>   Nothing reverts by itself. The switched set is `DELETE_ENGINE_SWITCHED_SEAMS`,
>   empty until the P2 switch PR makes a delete path honour the flag.

P1 tests: `backend/typescript/test/adr1188-delete-engine-compare.test.ts`: a
forgotten child is one `missed` on the right reference; a complete cascade is
zero diff; a dangling `unlink` is recorded; a `refuse` delete that went through
is recorded and `keep` is not a diff; a polymorphic match is `ambiguous`; another
tenant's row does not count and a tenant-prefixed source is read in its slice; a
live target is not compared; the row bound, read budget and clock budget hold;
the compare step leaves every `hostext:` row byte-identical; the summary row
folds diffs with no ids and Data Health shows it; the end-to-end background path
records one compare; each seam calls `afterEntityDeleted` with its namespace.
Review fixes (2026-11-29), same file: (12) a truncated or tenant-skipped reference
with nothing found is `incomplete` and the compare is not `complete`; (13) the
reference read is LIMITed to `cap + 1` in the database and `truncated` follows it;
(14) the read budget stops a reference mid-way before a per-row tenant read; (15)
the REF-2b bar stays 0 below 20 complete compares and restarts at an incomplete
compare or a diff; (15b) an old summary row never passes it; (11b) the `wfreg`
seam, tenanted and tenantless; (11c) the `access-orgs` and `chat:conversation`
seams. These were written while a peer's merge train held the shared heavy slot,
so they had not been run when they were committed.
Frontend: the `delete-engine/diff` case in `settings/__tests__/dataHealthPage.test.tsx`.

REF-2b evidence bar (2026-12-03): `backend/typescript/test/adr1188-ref2b-readiness.test.ts`
(nothing is ready without a report; one real nightly pass is enough; a missed
row blocks and names its reference; 48-hour freshness; a sampled, unused or
polymorphic reference is never clean; the census map accumulates, revokes and
forgets; a diff or incomplete compare after the census blocks and one before it
does not; the census-blind collection; Data Health carries it) and
`backend/typescript/test/adr1188-ref2b-edge-coverage.test.ts` (part 2 of the
bar). Frontend: the readiness case in `settings/__tests__/dataHealthPage.test.tsx`.

## Open questions

- [ ] Which collections reach 14 clean days first? Read the summary row after a
      week in production before choosing the first REF-2b seam.
      (2026-12-03: superseded by the evidence bar. Read `ready` and `notReady`
      on Data Health's `delete-engine` check after the first nightly scan that
      follows the deploy.)
- [ ] Five of the ten seam collections cannot meet the bar as the code stands:
      `crm:company`, `crm:deal` and `commerce:product` (kernel-backed targets
      the resolver cannot see), `campaign-orchestration:campaign` (retired
      marker; `plan-link` not unlinked) and `chat:conversation` (the
      `comments:thread.resourceId` declaration). Each needs its fix before P2
      reaches it.
- [ ] Liveness of the census under rotation (review L5, not built): the scan's
      coverage rotates under a read budget, so on a large install a seam's
      references may not all be read in full inside one 48-hour window and the
      seam would read `census-stale` for ever. Measure `notReached` on
      production before building anything.
- [ ] Seams not hooked in P1: media asset, form, project and other feature-local
      deletes that have no shared seam. Each gets the one-line call when it is
      next touched, or a seam of its own.
- [ ] `roster` deletes report the standing-member id; references that store the
      member's inventory agent id (`user.<tenant>.<slug>`) are not matched.

## Correction — end-of-wave grade fixes (2026-11-29)

> **CORRECTED 2026-11-29 (`DATA-ASSESSMENT-data-aplus-w1-w2.md`, DEL-1…9, and
> the workflow pass W3WF-2/W3WF-6).** The grade found the REF-2b evidence could
> read clean when it was not. What changed, by ID:
>
> - **DEL-1 (false clean on a prefixed field).** The three `laneKey →
>   connections:connection` references store `conn:<id>`, so a search for the
>   bare id always found nothing and read `clean`. Trust is now POSITIVE: a
>   reference with nothing left reads `clean` only when the stored orphan report
>   lists it in a new `verified` list (a pass read it and at least one id
>   resolved, or the source held no pointer). Otherwise it is `unverified`, and
>   the compare is not complete. The orphan scan accumulates `verified` across
>   its rotating passes (`mergeVerified`). A field that stores the id behind a
>   prefix declares `valuePrefix` on the reference (`ReferenceDeclaration`, the
>   catalog); the engine matches `prefix + id` and the scan strips the prefix
>   before the lookup. The three `laneKey` references declare `valuePrefix:
>   'conn:'`.
> - **DEL-2.** Each collection's window opens at its own first compare
>   (`firstAt`), never at the install's `since`. A row without `firstAt` opens
>   now.
> - **DEL-3.** A skipped compare (in-flight cap) or a thrown one is held in an
>   in-memory tally (`pendingSkips`) and folded into the next recorded compare
>   as incomplete for its collection. No CAS per skip.
> - **DEL-4.** The reference read bounds the SCAN, not the result:
>   `kvScanContaining` with `OPENWOP_DELETE_ENGINE_SCAN_CAP` (5000) and a
>   statement timeout set to the remaining budget; `scanned > cap` is
>   `truncated`. `kvListContaining` on Postgres orders `USING ~<~`.
> - **DEL-5.** See the D3 correction.
> - **DEL-6.** The conversation, workflow-registry and campaign seams report only
>   a delete that happened (`existed` / `removed`). Test (11c) asserted the
>   defect and is flipped.
> - **DEL-7.** A failed read of the orphan report is logged
>   (`delete_engine_orphan_report_unreadable`), recorded on the result
>   (`orphanReport: 'unreadable'`), and makes every reference `unverified`.
> - **DEL-8.** A live-catalog test pins that every seam target resolves and the
>   `laneKey` prefix is declared; a SQLite parity case and a live-Postgres lane
>   (`adr1188-delete-engine-postgres-live.test.ts`) cover the scan read.
> - **DEL-9.** A `field` / `indexed` source is narrowed in SQL to the tenant's
>   ADR 1180 `tenant_id` stamp (unstamped rows kept), child namespaces are
>   excluded in SQL, and three lost summary CAS rounds log
>   `delete_engine_summary_cas_lost`.
> - **W3WF-2.** The background compare runs under
>   `runUnderWorkerContract(…, { job: 'delete-engine-compare' })`, never in the
>   request's tenant scope (under ISO-6 a global compare must see every tenant).
> - **W3WF-6.** A test shows a chain-backed same-id `wfreg` delete reads
>   `target: 'live'`.
>
> The tests for these were written while a peer's merge train held the shared
> heavy slot and were NOT run in the PR that carries them.


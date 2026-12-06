# ADR 1151 — Selected pack roles bind replay outcomes

Status: Accepted — design/source review 2026-11-19; native, full-gate and served acceptance pending

> **Integration status 2026-12-01:** ported onto `main` over ADR 1002 (see "Integration review against ADR 1002" below). Native (local) verification is green: backend typecheck, 96 targeted test files (823 tests), and the sabotage table below. The full gate and served acceptance are still pending.

Source design accepted after3221 primary-source reconciliation and independent3231 review, including the separately reviewed3235 old/current request-oracle correction. Acceptance does not claim executed tests, conformance or production readiness. All implementation phases below remain prospective until actual evidence is recorded.

## Context

Stable major2 replay suppression binds an explicit manifest side-effect role
and requires the matching source terminal. An invocation-log refusal can prevent
new egress while losing a completed node's output after current request shaping
changes. SourceOutcomeIndex and ExecutionOrdinals already provide the required
sourceRunId/nodeId/n identity; no new replay cache is needed.

The staged Phase4 scenario behind ADR0572's historical AI subtraction is
registered for major1 in pinned conformance2.49.7, not current major2. Conditional
refusal divergence remains normative for a legitimately executing unsuppressed
node; it does not require a second model result from a suppressed side effect.

## Decision

1. Apply an actual dispatchable pack module's explicit side-effect declaration
   before the known-build/adopter holdback. Pure declarations cannot subtract
   existing hard floors. Do not add all AI bare typeIds to a global served set.
2. Attach the flag and provenance to the existing NodeModule. Publish runtime
   census decisions only after registerFromPack accepts, and bind each row to
   that same selected object. Rejected/shadowed/superseded candidates are not the
   current owner. Generated sets describe static classification, not loaded
   module identity or native acceptance.
3. Evaluate current refusal/revocation before source serving or applyServed.
   Lift the existing cold stub refusal into internal module metadata so the fast
   path can respect it. Warm operator revocation still denies both placements.
   This preserves ADR0826; old logs grant no current permission. Existing trust,
   break-glass and isolation authorities are unchanged.
4. Retain source terminal indexing and execution ordinals. Serve matching old
   completion or failure, fail missing outcomes closed, and never synthesize or
   re-key a provider record to appease changed current code.
5. A terminal already served from matching history is not a newly obtained
   opposite envelope. Do not compare it with another execution's refusal. Keep
   the unsuppressed comparator and conditional refusal path. Its existing broad
   history search is a separate unresolved concern, not permission for a general
   rewrite here.

> **Separate comparator afterimage (2026-11-20, source proposal; native 0).**
> Decision 5's unresolved broad search is addressed separately from whole-node
> serving. An unsuppressed Phase-4 LLM-family execution compares only its source
> terminal at the existing execution ordinal `n`. The existing open-execution
> fold supplies that identity, including inherited prefixes, retries/revisits
> and orphan exclusion; a narrow helper retains the actual event's sequence/id.
> Completion establishes valid, failed `envelope_refusal` establishes refusal,
> and unrelated failure/open/orphan history establishes neither. A node-wide
> refusal marker or another execution's first completion has no authority.
> Current admission and the matched served-terminal bypass remain unchanged.
> The new same-n, inverse, mixed-retry and explicitly synthetic prefix-fold
> controls are prospective. The synthetic history is not an old-engine provider
> writer or HTTP compatibility witness; the genuine completed old-pack HTTP
> frontier and a pinned pre-P3 engine/writer frontier remain separate.

## Existing seams and compatibility

Use sideEffects, the existing loader/registry/module, pack revocation, source
outcome index, normal run/catalog admission and Storage. Internal refusal data
is the same outcome the stub already returns; no new public field, route,
profile, store, cache fallback or historical executable loader is introduced.
This is a host correction to existing semantics, not a new protocol
exception or RFC. Pack publication/repinning is not proposed. The contrary
ADR0572/1048 rationale remains as history with correction notes; ADR1002's bounded
safety adoption remains distinct from this whole-outcome work.

## Acceptance and phases

* Phase1: bounded source and focused controls for accepted versus rejected
  classification, pure versus hard floors, denied/revoked current owners before
  applyServed, and matching served histories without false refusal divergence.
* Phase2: one genuine current-v2 completed1.5.2→private1.6.0 HTTP journey using
  preserved real artifact/definition/input expectations and closed transport.
  A producer must run through normal createApp/bootstrap/catalog/admission and
  /runs under a real fixture principal, persist real source rows/log/records to
  owned SQLite, then exit. A fresh consumer uses the same storage and normal
  signed installer/trust, observes the accepted selected chat module/entry/role,
  forks through /runs/{wireId}:fork without overlay, and requires exact old nth
  outputs with no new provider/tool/usage/invocation writes. Retain unchanged
  source records, the strict historical consumer/red and a real current LIVE
  positive. No synthetic terminal rows or admission exemptions replace HTTP.
* Phase3: independent source review, real committed-lock installs, actual types,
  affected native checks, exact composition gate/evidence and served acceptance.

All phases are prospective. No implemented/native-green claim is made. Private
1.6.0 fixture bytes are not a registry publication or served identity. Issue86
remains open. Mixed unsuppressed histories and current revocation/refusal
boundaries remain explicit review obligations.

## Alternatives

Throw-only replay remains safe but is not faithful completion. Global AI type
classification loses selected-owner scope. Changing roles/aliases or rewriting a
legacy driver changes the subject. A second provider cache duplicates existing
terminal identity without solving current admission. None is adopted.

## Integration review against ADR 1002 (2026-12-01)

Reviewer: openwop-app-14 (Claude), design call for the release manager, at the
user's direction ("land ADR 1151 after an architecture review against ADR 1002").
`/architect` Track A (host code) plus the replay/fork half of Track B. Codex's
commit `abea9c7769` (2026-11-20) was written against a base that predates five
ADR 1002 commits now on `main`: `05e9a91b06` (refuse unrecorded replay provider
calls), `e8d0a793af` (D1a: source-run v1 dual-read, #6156), `1e806c9a2f` (#6206:
refusal sends the blocked-effect signal), `f6666687e5` (fixture scrubs shell
keys) and `3f20a2bed6` (attempt-fidelity docs). #5362 (replay serves recorded
tool results) is older and unaffected.

### Verdict per area

| Area | 1151 intent | Verdict | Resolution |
|---|---|---|---|
| Adapter: replay miss / unreadable log / recipe mismatch refuses before dispatch (`aiProvidersHost.ts`) | fail closed | **Superseded** — `05e9a91b06` + `1e806c9a2f` already do this on all four lanes | Main's code kept as is. |
| Adapter: closed `reasonCode` diagnosis (ADR 0900 D2) | four codes on a new line `AI replay invocation refused` with NO run identity | **Conflict → main's owner decision wins, 1151's codes added** | The #6206 owner decision puts `runId`, `nodeId`, `effectKind` and the `openwop.effect.blocked` counter on the refusal line. The four codes now ride THAT line as `reasonCode`; there is no second line. The exact-key-set assertion was rewritten to the merged shape. Request text, keys, credentials and exception text are still asserted absent. The storage-error `log.warn` with its cause (#6156) also stays; it is a different line. |
| Adapter: source-run v1 dual-read | 1151's ADR 0549 note says no legacy source-key fallback | **Conflict → main wins** | D1a (`e8d0a793af`) is an owner decision that forks of pre-P3 runs replay rather than refuse. Kept; ADR 0549 and ADR 1002 notes corrected. |
| Adapter comments (no invocation TTL; visit-partitioned ordinals) | correct two stale explanations | **Agrees** | Taken; verified `VISIT_ORDINAL_STRIDE = 2 ** 20` in `host/effectIdentity.ts` and no `invocation_log` TTL (only `deleteRun` and tenant erasure delete rows). |
| Executor: current admission (warm revocation, cold refusal stub, isolation `refuse`) before serving history / `applyServed` | refuse first | **Agrees with ADR 0826/0555; main's code comment was the drift** | ADR 0826 §Replay already says "revocation deliberately breaks replay of runs that used the version (ADR 0555)". Main's executor comment claimed a served outcome "is unaffected, exactly as after a restart", which contradicted it. Taken as written; the old comment is kept with a dated correction. |
| Executor: refusal-divergence compares the same-`n` source terminal (`sourceTerminalAt`) and skips a node already served from a matching terminal | narrower comparator | **Agrees, no ADR 1002 overlap** | Taken. Main's comparator used `storage.listEvents` (first page only, capped at 1000) and the first `envelope.refusal` / `node.completed` for the node anywhere in the run. Since ADR 1007 nothing on this host emits `envelope.refusal`, so the marker arm was dead and the completion arm could match another execution. The new one drains all pages and reads the terminal at the same `n` the suppression path uses. |
| `sideEffects.ts` / `tarballLoader.ts`: an accepted pack module's explicit `role: "side-effect"` binds BEFORE the build's AI holdback; census rows bound to the accepted module object | whole-node serving for AI side-effect nodes | **Conflict with the ADR 0572 / ADR 1048 D5 rationale, and ADR 1002 explicitly declined it → 1151 wins** | See "The one real design change" below. |
| `sideEffectFloor.generated.ts` + generator header | comment only | **Agrees** | Taken; set membership is unchanged (the generator's output sets are byte-identical). |
| `NodeModule.executionRefusal` | internal loader-owned field | **Agrees** | Never serialized, never read from config or pack output. |
| Tests | new 1151 witnesses + replay-safety diagnostics | **Partly superseded** | The adr1002 test edits were already on main byte-for-byte. The ai-replay-safety edits were re-applied on top of main's #6206 / `f6666687e5` versions instead of replacing them (main's shell-scrub case and refusal-signal file are kept). |

### The one real design change

ADR 0572 P3 and ADR 1048 D5 deliberately held every node that reaches a host AI
capability OUT of the replay fast path, even when its manifest says
`role: "side-effect"`: the node re-executed and the ADR 0326 invocation log served
the provider call underneath it, which kept RFC 0041 §B refusal-divergence
injection alive. ADR 1002's 2026-11-18 adoption block says it "does not adopt the
private manifest role floor".

That rationale no longer holds, for three reasons measured on `main`:

1. **The scenario it protected is major-1 only, and this host retired major 1.**
   `scenario-majors.json` in the pinned `@openwop/openwop-conformance` 2.49.9 lists
   `replay-divergence-at-refusal.test.ts` (and `replay-observable-sequence-determinism`)
   under major `[1]` only; they drive `/v1/runs`, which answers `410` here.
2. **With ADR 1002's fail-closed miss, the holdback now converts a faithful replay
   into a refusal.** When current request shaping differs from the source (a pack
   upgrade such as `core.openwop.ai` 1.5.2 → 1.6.0, approved for publish on
   2026-12-01), the invocation-log key misses and the fork fails with
   `replay_source_missing`, although the source run holds the node's completed
   terminal. Serving that terminal is what `replay.md` suppression rule 2 asks for.
3. **`replay.md` requirement 4 makes the manifest role binding on the host**, and a
   host classifier is "a floor ABOVE this declaration and never a substitute".
   The holdback was a host-side subtraction below the declaration.

What is kept: a node with NO side-effect role (or a capability-only declaration,
or `gate` / `streaming-output`) still re-executes live under the invocation log,
and the conditional refusal comparison still runs for it. A `pure` declaration
cannot remove any hard floor (static set, adopter set, feature contributions,
legacy patterns). In-tree (non-pack) AI nodes are unaffected: only the tarball
loader sets the module flag.

### Replay/fork determinism and the wire

- Nothing is re-resolved on `:fork`. Serving reads `(sourceRunId, nodeId, n)` from
  the source event log via the existing `SourceOutcomeIndex` / `ExecutionOrdinals`
  fold; no provider identity is recomputed, no record is synthesized or re-keyed.
- The side-effect floor only grows: the new arm is additive (`role-side-effect`
  is checked first; every pre-existing arm is unchanged).
- No wire change: no event type, payload field, capability, route or error code is
  added. `pack_revoked`, `replay_source_missing` and `replay_diverged_at_refusal`
  already exist. The four `reasonCode`s are log vocabulary (ADR 0900), not wire.
  **No RFC is needed.**

### Not landed here, and why

- Codex's `campaign-channels-landing-replay.test.ts` (from `a5c5feaf16`) reads
  `NodeModule.executionRefusal` (added here) but asserts the landing publisher's
  B8 manifest edit (ADR 0162 rescue, branch `rescue/landing-publish-lease-0162`,
  not yet on `main`). It lands with B8, whichever of the two merges second.
- Phase 2's genuine HTTP upgrade journey and Phase 3's served acceptance remain
  as the ADR states. `adr1151-completed-ai-upgrade-http.test.ts` is the in-repo
  HTTP witness over private fixture bytes; it is not a registry publication.

### Sabotage witnesses (2026-12-01, local vitest on the port)

Each guard was removed alone, its witness files run, then the file restored
byte-for-byte.

| Guard removed | Result |
|---|---|
| `role-side-effect` checked before the build/adopter holdback (`sideEffects.ts`) | RED: 3 in `adr1048-adopter-pack-attestation`, 1 in `workflow-author-node-replay` |
| admission (`executionRefusal`) before serving (`executor.ts`) | RED: cold-stub + warm-revocation (off, fake) in `adr1151-selected-role-replay` |
| cold stub carries `executionRefusal` (`tarballLoader.ts`) | RED: cold-stub case |
| census bound to the accepted module (`recordRuntimeFloorDecision` / `runtimeClassifiedNodes`) | RED: census + cold-stub cases |
| same-`n` comparator (`sourceTerminalAt` at the execution ordinal) | RED: mixed-retry n2 and synthetic-prefix cases |
| `ai_replay_recipe_mismatch` labelling (both adapter lanes) | RED: recipe-mismatch case on all four paths |
| diagnostic sink failure cannot replace the refusal (`try` around the warn) | RED: the sink case |
| `matchedSourceTerminal` skip of the divergence comparison | **GREEN, and provably so.** A served terminal IS the same-`n` source terminal, so once the comparator reads the same `n` the comparison is always same-kind. The skip is kept as an optimisation (it avoids draining the source log) and is labelled as one in the code. It is not a guard, and it is not counted as witnessed. |

### Consequence found while verifying: workflow-author `draft`

`feature.workflow-author.nodes.draft` declares `role:"side-effect"` and calls
`ctx.callAI`. Under this ADR its loaded module is now SERVED on a replay fork
(the recorded definition, zero model calls), where ADR 0673 D1 had left it
re-drafting under the invocation log. `test/workflow-author-node-replay.test.ts`
staged its divergence through exactly that re-draft, so it went red
(`the fork did not diverge`). The witness's subject is `persist`, so the staged
divergence now comes from an in-process unclassified node between `draft` and
`persist`, and the test also pins the new `draft` behaviour (served, staged
program unconsumed). The pack's own header (`packs/feature.workflow-author.nodes/index.mjs`,
"`draft` is held back as an `ai-invocation-log`") is now stale. It is left
unedited here because editing a steward-attested pack file changes its digest
and needs a pack version bump; that is a follow-up for the pack's next release.

### Corrections to the text above

> **CORRECTED 2026-12-01.** "Status: Accepted — … native, full-gate and served
> acceptance pending": source and native (local vitest) acceptance now exist, see
> the implementation table below; the full gate and served acceptance are still
> pending. Decision 3's "Lift the existing cold stub refusal into internal module
> metadata" landed as `NodeModule.executionRefusal`. The 0900/1002/0549 notes this
> commit added originally said the diagnosis carries no run identity and that no
> legacy source-key fallback exists; both were false on `main` and are corrected
> in place in those ADRs.

> **CORRECTED 2026-12-02 — current admission includes a feature's own state
> (the pre-serve replay admission seam).** Decision text says "current admission
> precedes source projection", but as first ported only the executor's own
> refusals (revocation, the cold stub's `executionRefusal`, isolation) preceded
> serving. ADR 0954 D4 broke on that gap. `feature.crm.nodes.assess-lead`
> declares `role:"side-effect"` and calls AI, so the build held it live, and its
> replay arm ran `qualificationFrame` (`features/crm/surface.ts`), which refuses
> an ERASED lead (`conflict`, `replay_source_missing`). Once this ADR served that
> node's recorded success, the replay of an erased lead's qualification
> COMPLETED. `adr0954-p4-lead-qualification` ("a erased-replay cannot obtain
> fresh qualification write authority or dispatch a provider") went red on the
> port and was green on `main`. Moving the `role:"side-effect"` arm back below
> the build holdback fixed it but re-broke `adr1151-completed-ai-upgrade-http`,
> so the two ADRs genuinely collided.
>
> Resolution: a feature can register a **pre-serve replay admission** by exact
> typeId (`hostContributions.replayAdmissions`, `host/featureContributions.ts`).
> On a replay fork, before ANY recorded terminal of a side-effecting node is
> served, `runOneNodeBody` calls `replayAdmissionRefusal` (`executor/executor.ts`)
> with the run's own `BundleScope`. Anything but an explicit `{ admitted: true }`
> fails the node closed with a typed error. A refusal keeps the feature's code;
> a throw or malformed answer becomes `replay_admission_failed`. Nothing is
> served and nothing runs live (metric outcome `admission-refused`).
>
> CRM registers it for `assess-lead` and `grade-lead`. Both use
> `qualificationReplayAdmission`, which calls the same `qualificationFrame`, not
> a copy. `grade-lead` outside `crm-ops.qualify-lead` (the plain grading chain)
> is admitted as before. Witnesses (2026-12-02, local vitest, Node 22):
> - 0954 p4 is 15/15 with the seam. It goes RED when CRM's registration is
>   removed, and RED when the executor skips the call.
> - `adr1151-replay-admission.test.ts` pins the fail-closed answers.
> - The ADR 1151, ai-replay-safety and remaining ADR 0954 suites are unchanged
>   and green.

# ADR 1149 — Committed unsent chat agent intent

Status: Accepted
Date: 2026-11-18
Track: Host frontend; no new wire contract.
Implementation: landed 2026-12-02 through the Codex rescue (openwop-app branch `rescue/chat-1149`, on top of A1's ADR 0327 fences). The merge requires both this ADR's session-lifetime check and A1's load/auth/unmount ownership at every late-work site. The merge-queue train is the composition gate. The "Status remains Proposed" and qualification text below is Codex's original record.

**Dated correction — 2026-11-20, design acceptance only:** Root explicitly
accepted the bounded existing-owner architecture recommendation in the independent
R1 review `campaign-unsent-voice-r1-independent-20261120/REPORT.md`, SHA256
`7007e5e355e41aa0fd2a4230961e02908abcb1216ac21a7e7d8f53bf7b786838`.
The original status was Proposed, including every diagnostic and R1 cutoff below.
Those Proposed statements, the earlier phase table and native3020/3029 narratives
are retained as historical evidence; this correction supersedes their current
design-status wording. Root's decision accepts reuse of the existing shared
chat/session/roster/provider owners and captured lease/resource bookkeeping.
It does not accept a second chat/workspace/credential authority or a remote
cancellation, rollback or settlement guarantee.

At that decision the current implementation verdict remained SOURCE_REVISE with
three finite continuation findings. R2 corrects those findings in private source
and remains unqualified, with native executions0. Independent exact-source review,
current types/lint/canonical build with unchanged entry budget, causal controls,
exact-union gate/evidence and real signed-in browser/media qualification remain
owed. This ADR is Accepted for design; it is not implemented, merge-approved,
complete or runtime-qualified.

## Context

Campaign Studio opens the existing shared chat through agent deep links. A marketer may edit a fresh prompt, change the agent chips or deliberately choose Assistant, then reload before the first turn. The consumed URL alone cannot restore that choice. Cached choices must not override a newer manual selection or cross a user, workspace, client or conversation boundary.

This extends the existing single chat, session, roster and working-set owners. ADR 0001 preserves backend authority and ADR 0073 requires reuse of the shared chat. ADR 1148 governs the workspace facade dependency and expressly excludes this chat/session/persistence/ACK contract; its acceptance does not accept this proposal.

## Proposed decision

1. Store only an optional closed, versioned, bounded ID descriptor in the existing workspace/user tab bookmark. It contains ordered agent IDs, an explicit selected ID or Assistant choice, and the existing client-context hint. It carries no agent objects, prompts, provider configuration, credentials, membership or grant. Legacy user-only adoption drops this optional descriptor.
2. Keep workspace proof issuance/currentness in workspaceClient, auth events in config and storage subject resolution in their existing owners. Deck consumes those facts and exact mounted tab registrations; it cannot mint proof or treat a public revision, raw list or copied payload as authority.
3. Keep actual session state/provenance in chatSession/core, raw reads and write-through in useSessionPersistence, and actual lineup/routing in useActiveAgents. Owned restoration requires current identity/workspace, exact offered catalog IDs, the actual same-owner header and genuinely empty raw history. Loading/default empty state is insufficient.
4. A matching POST acknowledgement is transport acknowledgement only. Verify the returned target with a same-owner header and empty-history read before carrying an unsent choice through not-found recovery. Do not invent tenant data, retry a mutation automatically or promise rollback of dispatched requests.
5. Publish ownership and choice receipts only from actual layout commit and committed readback. Queued, suspended or abandoned updater work grants no persistence receipt. Newer manual Assistant/removal wins over delayed restoration; an A-to-B-to-A lifetime cannot revive old commands.
6. Check current submission admission before the shared pipeline captures routing or participant effects, and again after asynchronous attachment preparation. Preserve text on refusal. Retire the bookmark after the first actual local turn commits, including a failed exchange; this is separate from provider or backend success. Keep the normal feed and NeedsYouTray reachable after hydration.
7. Keep decoding pure and authority local to the facade. workspaceReadDecoder validates/copies/freezes response data only. exampleDataScope is the existing same-binding request assertion/abort helper extracted to a leaf; it is not a workspace proof. Neither extraction weakens validation or permits a larger entry budget. *(Rescue note, 2026-12-02: these two extractions were not part of the landed commit; the facade keeps its existing decoding and request assertion.)*

## Known unresolved recovery finding

The diagnostic Deck can drop a current B proof for an A bootstrap, or clear a contradicted A proof without auth/pending counters changing, and remain on a busy placeholder. It correctly refuses A effects but lacks finite contextual recovery. The new two-case mounted fixture is intentionally present against the old component to establish a native baseline. A proposed manual reload repair exists separately and has not been applied or qualified.

The correction must preserve A's draft/bookmark and refusal, use trusted explicit recovery, and never adopt B into A's deck, automatically mutate/switch/send, or reset private proof authority. Ordinary same-target renewal and failed-read Retry must continue to work. Sticky transport uncertainty needs its own mounted control. A mocked reload callback does not prove actual browser rebinding or remote settlement.

**Correction — 2026-11-18 controlled qualification:** the old-source finding above was reproduced in actual private Linux run3020 on ddff5414: both original cases fail at the missing contextual recovery state after genuine current-workspace proofs. The corrected component retires in-flight read serials before publishing sticky-uncertainty recovery, preserves the mounted draft and refused old commands, and offers the existing explicit page reload. The additional third case proves that a late rejection cannot replace Refresh with Retry. Corrected3 and final3 pass; removing each of the three recovery mechanisms independently fails only its intended case. All original source bytes and modes were restored after the diagnostic. The corrected source is now adopted into the isolated repair branch, not deployed.

The same run's full frontend test typecheck and canonical build pass with the unchanged132096-byte entry limit (gated131635 bytes; served gzip131638). Its ordinary19-file191-case regression is RED (190 pass, one clear-command test reaches feedback after test transport teardown); the separate3-file35-case scope suite passes. That fixture lifetime defect is a separate correction, and the191 regression must pass before integration qualification. These receipts belong to the ddff5414 diagnostic composition, not the newer main merge. No full gate, actual browser reload, served rebinding or release conclusion follows from them.

## Alternatives and trade-offs

Reusing the existing owner chain adds explicit local lifetime bookkeeping while keeping one actual session, lineup and backend authority. Reapplying a consumed URL, persisting agent objects, treating any empty render/POST success as proof, issuing receipts during render, or adding another global chat/auth store would revive stale intent or duplicate ownership. Silently retargeting an A deck to B is rejected.

Local storage remains best effort; quota/crash, other tabs, actual browser reload and already-dispatched requests are separate limits. No server migration, feature toggle, new route, capability, provider path or dependency is added. Functions and private receipts stay in process; the descriptor stays browser-local. No new RFC is proposed for this bounded host change. A future backend expected-tenant or cross-host contract needs separate review.

## Phases and evidence

| Phase | Required result | Status |
| --- | --- | --- |
| Design | Official reservation, independent review, recovery decision | Official1149 reservation; Proposed; source review HOLD |
| Source | Current exact owner composition and relevant producer/caller review | Diagnostic only; existing owners reused; known finding unresolved |
| Causal qualification | Genuine A/B baseline, corrected recovery, no stale effects, manual/neutral/ACK/first-turn controls | New recovery cases UNRUN; earlier focused191 and separate35 baseline belong to earlier compositions |
| Build | Current types/lint and canonical frontend build with unchanged gzip budget | Post-leaf checks UNRUN; prior composition was150 bytes over budget |
| Integration | Exact-tree Hyvemind full gate/evidence and normal merge train | Pending; no PR or release approval |
| Served regression | Backend then frontend, stamps/traffic/assets/pins and real signed-in workflows | Pending for this repair |

Before acceptance: reproduce and resolve the finite recovery finding; review the actual correction and remaining caller/producer boundaries; qualify current source. Before implemented: record exact commits, full gate, normal merge/deployment and served regression. Enumeration or source review is not testing, and partial checks are not production readiness.

## Current diagnostic correction — 2026-11-18

The phase table above retains the earlier diagnostic cutoff. The subsequent
3029 focused run passed the corrected feedback-lifetime regression, original
three-case recovery fixture, ordinary191, separate35 and full test types on its
exact38e0 source. These results do not qualify the current composition. The
fixture-only742 readiness barrier preserves the original announcement oracle
and default wait bounds; its new controlled run is independently tracked. Run3060
was rejected by contradictory private fixture metadata before any application
command, and supplies no runtime result.

The isolated compositiond92b integrates current main82ba, frozen742 chat repairs
and voice sourcec704. Root's follow-up forwards the actual map's `isActive` value
to TabSession; its default remains true for standalone callers. The existing
real Deck voice/agent recovery fixture includes a hidden kept-alive tab control
for this boundary. All64 voice/agent cases are prospective and unexecuted at
this cutoff. Independent source review3078 supports the captured-A approval-card
retirement correction; it does not supply a runtime or release clearance.

Existing ownership/currentness guards remain responsible for a new voice start;
an already admitted live session can still stop. Retired asynchronous setup,
media, approval and terminal callbacks are bounded to their own lifetime. The
stopping transcript predicate is unchanged: the actual transcript consumer still
uses a mutable session reference, so a captured callback is not an A-bound
persistence guarantee during reentrant replacement. Ordinary no-replacement
Stop's two-final positive must remain intact. No broader target-session contract
or transcript delivery claim is accepted here.

Status remains Proposed. Current native positives and meaningful counterfactuals,
types/lint, canonical build and unchanged entry budget, exact-tree full Hyvemind
gate/train, demo deployment and served signed-in regressions remain required.
The separate stable26-path candidate's3067 full gate is RED in tooling; its later
application/browser lanes were not reached. Neither that run nor these source
reviews permits an implemented or production-ready claim.

## Source correction proposed after independent review — 2026-11-20

The preserved37 slice was independently reviewed against main67d2. Findings
UV-U1/U2 identified the reload Button's event argument and the obsolete
retired-no-automatic-exit oracle when composed with corrected ADR1148 recovery.
The Button now calls the leaf with zero arguments. The sticky-uncertainty source
case distinguishes the facade's automatic exit from the person's explicit retry,
while retaining draft/bookmark, refusal, no-extra-POST and no-send assertions.
That case requires the separately reviewed workspace recovery composition; this
slice does not replace the workspace owner or claim a new browser realm exists.

UV-L1–L4 also identified precise existing lifetime obligations. The proposed R1
extends the existing walkie session/operation epoch to held stop, commit,
synthesis and board drain; the shared recorder owns a rearmed mount/start/cancel
identity even when ordinary clip callers supply no options; realtime setup
registers per-call cleanup before awaiting microphone/SDP/host work; and the
existing chat core lease owns local transport subscriptions/timers and fences
future post-await dispatch/persistence for ordinary, embedded and draft callers.
Teardown retires before cleanup, and late resources/results cannot clear or stop
a newer owner's resources. Already dispatched remote work is neither settled nor
rolled back by local teardown. Credentials, workspace proof and backend tenancy
remain in their existing owners.

The original diagnostic37 packet/history remains immutable. New controlled
resource/transport test source preserves current positives, stale A/B checks and
the original85 literal/99 prospective cases; declaration counts are not test
execution. R1 native executions are0. Independent architecture/source acceptance,
configured types/lint/canonical build, meaningful one-variable causal controls,
exact-composition full gate/evidence and real browser/HTTP/cookie/audio disposal
remain pending. Status is still Proposed; this source correction grants no merge,
release, issue-closure or served-identity approval.

## Private source correction R2 — 2026-11-20

The existing persistence owner resets pagination loading and cursor admission
on a current session transition; retired A pagination still cannot clear B's
active page. The actual conversation helper consumes the captured core lease
before and after creation, gate reads, status reads, exchange and tailing, and
its local gate-poll waits register cleanup on that lease. Workflow handlers and
reconciliation consume the same lifetime through their existing context. A
subscription's existing closed bit narrows retained callbacks and retry waits;
current terminal log backfill stays owned by the core lease. A terminal log
applies its node union before closing the stream and needs no further interrupt
read. These checks stop future local work; dispatched remote requests remain
unknown.

The new actual-helper fixture controls lower run/interrupt clients rather than
replacing conversationTransport or workflowRunSubscription. The useful outer
hook fixture keeps its composite conversation mocks and now states that boundary.
Additional source controls cover current B pagination, StrictMode lease renewal,
current healing and retained closed-stream waits. Original37, R1 packets and their
native/diagnostic evidence remain immutable. No R2 test, type, build, browser or
provider execution has run. Accepted design status does not qualify this source.

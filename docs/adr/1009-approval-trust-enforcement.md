# ADR 1009 — an approval in a run that read untrusted content is decided in the app

Status: implemented (2026-10-30), P1. P2 accepted 2026-12-21; P2a (tool labels) and P2b (the hold) implemented.

## Context

RFC 0256 §C says trust restricts who may approve. `SECURITY/threat-model-prompt-injection.md` §2a makes a turn's trust the meet of its inputs.

On this host the error code `untrusted_content_blocks_approval` has no production thrower: its one caller returns early unless a test seam is on (`a2uiSurfaceAdmission.ts:194`).

**Severity, corrected.** The review called this High. That overstated it. Model and tool content cannot resolve a gate, because every resolution comes through an authenticated lane. The real gap is narrower: the capability-token lane proves possession of a link, not who holds it (ISWF-23), and an approval that untrusted content may have shaped could be decided by anyone holding that link. Medium.

## Decision

1. A run carries a sticky bit, `metadata['openwop-app.untrustedContext']`, written with `mergeRunMetadata(..., { ifAbsentKey })`: atomic and write-once.

   > **CORRECTED 2026-12-25:** the write no longer passes `ifAbsentKey`. It always sets `true`, in the same single atomic merge, and a repeat mark writes the same value.

2. `resolveAndResume` refuses a capability-token resolution of an `approval` when the bit is set, when `metadata.trustBoundary === 'untrusted'`, or when the run row is missing. The refusal is `403 forbidden`, reason `approval_requires_session`.
3. Session lanes are not refused. Blocking approval outright would disable it after any read, the case `read-then-egress` sends to a person.
4. Nodes reach the bit through one narrow method, `ctx.markUntrustedContext()`. The agent runner calls it before each tool runs and when a turn's first message carries untrusted content.

   > **CORRECTED 2026-12-21 (P2, user decision):** "before each tool runs" is now "before a tool with `contentOrigin: 'outside'` (or no label) runs", and "untrusted content" in the first message is now an imported document (an untrusted knowledge-base chunk). Memory, a twin's borrowed corpus, a hand-off note and context blocks are the workspace's own data: still fenced, no longer marking. A read of the app's own data does not mark the run.

The check is one row read on a path that already reads the run. ADR 0755 removed a whole-log read here for cost, which rules out deriving the bit from events.

## Alternatives

- **Stamp each interrupt, as ADR 1001 does.** Rejected. Other nodes mint approvals after the agent turn has ended, and the run-lane held-tool path ends the turn without minting one.
- **Derive it from the event log at resolve.** Rejected, per ADR 0755.
- **A shadow period, or an exception for the send-approval flow (ADR 0862).** Rejected by the user on 2026-10-30, who was shown this consequence and chose "Ship it enforced". RFC 0256 R1 is the risk this accepts.

## Consequences

- An emailed approval link for a run where an agent used any tool stops working: it answers 403 and tells the person to decide in the app. In-app approval still works. This is the user's decision of 2026-10-30, enforced from deploy with no shadow period, and it includes the send-approval flow.
- **Correction 2026-10-30, found by the gate (train 298).** The token lane has more users than the email link, and Decision 2 reaches all of them:
  - **MCP.** The `requestState` retry resolves as a capability token and every run on the mount has `trustBoundary: 'untrusted'` (`mcpSemantics.ts`), so no approval on an MCP-started run can be decided over MCP. It answers `isError` with the app text and the gate stays open. This is kept, not excepted: `requestState` carries no approver identity (ADR 0778 D5), and RFC 0256 §C requires the acting person bound to the interrupt. Non-approval interrupts on the mount still resolve.
  - **Triggers.** A trigger-started run is `trustBoundary: 'untrusted'`, so its emailed link is refused even if no agent used a tool.
  - **Bearer callers.** `deriveReviewer` treats a `bearer:` principal as the token lane, so an API key cannot decide an approval on a marked run.

    > **CORRECTED 2026-12-20 — this bullet was half true, and the false half was a hole.** Only an ENV key (`OPENWOP_API_KEYS`) carries a `bearer:` principal. A self-service `owk_` key (ADR 0270) carries `apikey:<keyId>` (`middleware/auth.ts`), so `deriveReviewer` returned `capabilityToken: false` for it and `resolveAndResume` never ran the check. An `owk_` key holding `approvals:respond` decided an approval on a marked run with `200`, on the node route (`POST /runs/:runId/interrupts/:nodeId`) and `/reviews`. Witnessed red on `569a27d78f` by the new key case in `test/adr1009-approval-trust.test.ts` (`expected 200 to be 403`).
    >
    > **Fixed with a positive rule, not a longer deny-list.** `deriveReviewer` now reports `sessionLane`, true only when the principal's provenance is a signed-in subject (cookie session or OIDC bearer) or an anonymous cookie session. `resolveAndResume` refuses an approval in an untrusted-context run when the lane is a capability token OR `sessionLane === false`, so an `owk_` key, the test-seam principal, a principal with no recorded provenance, and any credential kind added later are refused. The `capabilityToken` flag itself is unchanged, so the quorum token-vote rules (`assertTokenQuorumVote`) and the ADR 1001 clarification rule behave as before. An `owk_` key still decides an approval on a TRUSTED run (the key control case). Host-internal callers pass no `sessionLane` and are unaffected. MCP (`mcpSemantics.ts`) and the emailed token routes already pass `capabilityToken: true` and needed no change.
    >
    > **Not changed here, same shape:** the ADR 1001 D4 check for a restricted agent clarification is also keyed on `capabilityToken` alone, so an `owk_` key may answer one. It needs its own witness and decision.
    >
    > **FOLLOW-UP 2026-12-20 — the D4 gap was real, and is closed with the same rule.** On a run with an acting person the clarification names that person in `approverRefs`, and `assertTokenQuorumVote` already refuses a lane with no subject. On a run with NO acting person (a trigger-started run, `trustBoundary: 'untrusted'`, no `actingUserId`) the question carries `untrustedContext: true` and no `approverRefs`: the vote lane returns early, the check above skips a non-approval, and D4 checked `capabilityToken` only. An `owk_` key with `approvals:respond` answered it with `200` (red witness in `test/adr1001-p1-clarification-run.test.ts`). D4 now also refuses `sessionLane === false`; a session lane still answers. See ADR 1001 O5's correction.
- **Correction 2026-12-23 — one more caller follows Decision 2.** App Builder's `resolve-paused-task` tool passes `sessionLane: false`, because an MCP client is not a person in the app. An approval in a marked run is decided in the app, not through that tool. See ADR 0778 D11 for what an approval's resume value must carry.
- Forks copy metadata, so a fork of a marked run stays marked, which is the safe direction.
- This enforces the lane, not named-person binding. A workspace member with a session may still decide, subject to existing approver rules.

A new solution for email approvals is noted for future consideration in `ROADMAP.md` § "Future: email approvals".

## Not covered (P2)

These can consume untrusted content in a run and do not mark it yet:

- `core.openwop.mcp` and `core.openwop.a2a` nodes
- the bootstrap LLM-tools loop (`bootstrap/nodes.ts:2245`)
- pack calls to `ctx.callAIWithTools` (2 files)

## P2 — outside content, the creator-bound hold (accepted 2026-12-21)

**Decided by the user on 2026-12-21**, after being shown that the coarse rule (every tool output is untrusted) together with a default-on hold would hold the second tool call of nearly every multi-tool agent:

1. **Untrusted means outside content only.** That covers web research, HTTP fetch, MCP, inbound email and messages, imported documents, ADR 1012's provider web search, and runs started across the boundary (`trustBoundary: 'untrusted'`). A read of the app's own data no longer marks the run or the turn. This narrows Decision 4 above and ADR 1001 D4.
2. **An unlabelled tool is held, fail-closed,** and every agent tool is labelled in the same work, so genuine reads run freely.
3. **A run with no approver** (a scheduled, trigger or system creator) gets the held call REFUSED. The model receives a refused result, and the run continues. Nothing waits forever.
4. **The approver is the run's creator, through a signed-in session only.** An API key (including the creator's own) and an email or token link are refused, so the 2026-12-20 corrections above stand. Another person in the same tenant gets a 4xx.
5. The hold is **on by default for everyone,** with an operator kill switch for emergencies.

**Where "outside" is declared: on the tool, not in a name list.** `BuiltinTool.contentOrigin: 'outside' | 'workspace'` is REQUIRED, so the compiler is the ratchet, as it is for `contentTrust` and `effect`. It is a different question from `contentTrust`:
- `contentTrust` decides FENCING and is deliberately broad: 199 of the 214 live tools are `untrusted`, because an outsider can reach almost any store. Gating on it would reproduce the coarse rule.
- `contentOrigin` decides whether the turn becomes untrusted. The side-effect label is the existing required `effect: 'read' | 'write'` (ADR 0784). Since the hold, `effect` is a gate input; its own doc note is corrected in P2b.

**P2a — the labels (2026-12-21).** All 214 live agent tools carry `contentOrigin`; 18 are `outside`. `test/safe-mode-baseline-census.test.ts` pins the exact outside set against the live registry, with a reason per row.

Borderline calls, made as `workspace` and open to revision:
- CRM, CDP and analytics records have outsider-supplied FIELDS (a lead's form answers, a referrer string), but they are the app's own records, not inbound message bodies.
- Comments, media and documents are written by workspace members.
- The commerce order tools (`openwop:feature.commerce.nodes.get-order`, `list-orders`) carry buyer-typed storefront fields (names, addresses, order notes) inside the app's own order records.
- The assistant commitments (`openwop:assistant.list-commitments`) record an "extracted from" source, but the commitment itself is the app's own record.

**Corrected 2026-12-21 (review of #7258):** three tools first labelled `workspace` are `outside`, because their results carry outside text: `openwop:runs.diagnose` (it embeds predecessors' outputs verbatim), `openwop:computer-use.status` (its summary and pending action come from visited pages) and `openwop:dealers.list-registrations` (external partners submit through the token portal). That makes 21 outside tools.

The labels live in `src/` registrations, not in pack manifests, so no pack version moves.

**P2b — the hold.** In `runChatToolLoop`, once the turn is untrusted, a call to a `write` tool or to an unlabelled tool is held:
- **Run lane:** an approval interrupt on the node, bound to the run's creator. With no approver, the call is refused.
- **Chat lane:** the existing approval card, with the same binding.
- **Resume:** the approved call runs once, and the loop continues.
- **Decline:** the model gets a refused result.
- **Kill switch:** an operator environment switch.

P2b ships only after P2a.

**P2b — as built (2026-12-21).**
- **Where a turn becomes untrusted** (`runChatToolLoop`, `outsideSeen`): a tool whose `contentOrigin` is not `workspace` has run; a provider web search returned sources; the first message carried an imported document; the run was started across the boundary or already carries the bit; or the turn continues a paused transcript that had any of these.
- **What is held:** a call whose `effect` is not `read` (a write, or no label). It is checked after every other gate, so a call another gate refuses is never put to a person.
- **Modes** (`host/untrustedWriteHold.ts`):
  - `suspend` — the run lane with a person to ask. The turn ends; `runClarifyingDispatch` checkpoints it (a hold row beside the ask rows, one pause count for both) and suspends on an `approval` interrupt with profile `openwop-app.untrusted-write-hold`, `approverRefs: [creator]`, `allowDelegation: false`, `decide: 'signed-in'`. Approved, the call runs once as a host round before the next model call (the ADR 1156 shape), then the model continues. Declined, it gets a refused result and the call is refused if retried with the same arguments.
  - `card` — the chat lane. The call joins the turn's held calls with origin `policy`, and the owner decides it on the ADR 1156 card (`requireToolAuthority`: the owner, in a person session).
  - `refuse` — no one to ask. Typed `untrusted_content_no_approver`; the turn goes on.
- **The creator** (`runCreatorApprover`): the signed-in person whose session, OIDC or SAML login created the run; or the person who minted the `owk_` key that created it (stamped at creation as `openwop-app.keyIssuer`, reserved). An env key, a schedule, a trigger, a collaborator and the host have none.
- **Only that person, in a session** (`routes/interrupts.ts`): for the hold's profile, `resolveAndResume` refuses a capability token, a presented token, any non-session lane (an API key, the creator's own included) and a host lane that names no person, with `403 forbidden`, reason `approval_requires_session`. `approverRefs` then refuses anyone else (`403`). The host's own expiry still closes it.
  > **CORRECTED 2026-12-24 (user decision, PR #7571): "`approverRefs` then refuses anyone else" also refused the creator.**
  > - **The gap.** The RFC 0256 trust-approver bound leg measured a 403 for the right person. The `owk_` key's issuer for an unbound OIDC person is `oidc:<sub>`, but that person's signed-in lane reviews as `user:<id>`. `isEligibleApprover` matched direct `approverRefs` raw only.
  > - **The fix: rule 1b in `host/approverResolution.ts`.** A direct subject is also mapped through the registered subject→userId resolver, and matches only when it names the reviewer's own userId. A resolver that throws or names nobody matches nothing.
  > - **The users resolver now finds an `oidc:` person's row** in their personal tenant, through `resolveCanonicalUserReadOnly`.
  > - **Rejected: recording the canonical `user:<id>` as the key's `createdBy` at a bearer mint.** It would revoke the creator key. An unbound person's member rows keep the `oidc:<sub>` spelling until a bind re-keys members and keys together (`rekeyMemberSubject` / `rekeyIssuedKeys`). A key's liveness and authority are resolved from `createdBy` (`delegationIssuerIsLive` → `subjectHasMembershipStrict`, `r.direct(d.issuer)`). A `user:` issuer with an `oidc:` member row therefore reads as an issuer with no membership, so the key would stop on its next request.
  >   - *Scope, measured afterwards:* that liveness check runs only where membership decides presence (`membershipDefinesPresence`: a shared `ws:` workspace, or `OPENWOP_AUTHORIZATION_ENFORCEMENT=true`). A probe that applied this alternative kept the key working in a test `default` tenant with neither. The hazard is real by reading where teams use keys (a shared `ws:` workspace), and unmeasured there.
  > - **Review finding (same PR): separation of duties must see both spellings.** Funnel publish and creative review freeze their requester through `canonicalReviewerUserId`. With the resolver change, that freezes an unbound OIDC person as their `user:` id, while the same person decides as `oidc:<sub>` (`routes/approvals.ts`, `req.userId ?? principalId`). The first fix mapped both sides in `selfApprovalBlockedCore`. Before merge, `main` landed ADR 1355, which refuses by every id a decider is known by, including the durable `user:` id derived from their `oidc:` id (`host/approvalIdentity.ts`). That covers this case, so the merge takes ADR 1355's comparison, and `approval-self-check.test.ts` pins this exact case against it. The other comparisons that use `canonicalReviewerUserId` already map both sides (`autonomyPolicy/selfApproval.ts`, `agent-deployments/service.ts` and `v2Routes.ts`, the campaign-orchestration veto reader).
- **The run is marked whenever the turn is.** A provider web search that returned sources marks the run too (`onOutsideContent`), as an outside tool already did. So the P1 refusals (a token or any non-session lane on a marked run) cover every held call, and the profile check above is a second, independent wall. MEASURED 2026-12-21: removing the profile check alone left every P2b case green, because P1 refused the same calls first. The auth witness therefore sabotages the approver binding (`approverRefs`), not the profile check.
- **Kill switch:** `OPENWOP_UNTRUSTED_WRITE_HOLD=off`. It turns off only the hold; the run is still marked.
- **Replay and fork:** the continuation seeds the node's effect-ordinal cursor from the checkpoint, so a replay fork is served the recorded results (the ADR 1001 D3.3 mechanism).

**P2b — residuals.**
- **Crash window:** between the approved call running and the turn's next pause or end, a crash re-runs the node from the hold checkpoint, and the approved call can run a second time. This is the ADR 1011 P2 recovery class (`crashAfterDispatch`), not yet closed.
- **Across chat turns:** the chat lane's state is per turn. Outside content an earlier turn read is in the history but does not make the next turn untrusted.
- **Memory:** a memory entry written after an outside read is workspace data to the next turn.
- **Lanes the loop does not run:** the realtime voice bridge (`features/voice/realtime/toolBridge.ts`) and the workflow-as-tool sub-run lane (`bootstrap/nodes.ts`) execute tools without `runChatToolLoop`, so they are not held.

**P2b — open (needs a product call).** The anonymous widget and collaborator lanes (`host/scopedToolTurn.ts`) run with the hold OFF. Every write there already rides the operator's ADR 0469 control: `hitl` (held for a member) or `rate-limit-session-cap` (a capped auto-run with no person). The caller is never a member who could approve, so under the 2026-12-21 rules the hold would refuse every such write before its own control saw it, ending the widget's held and auto-run writes. Whether the hold overrides an operator's auto-run grant is the user's decision.

> **DECIDED 2026-12-21 (user):** these lanes keep the OPERATOR's ADR 0469 setting. The hold stays off there, as built. Nothing is open here any more.

## Implementation record

| Phase | Result | Witness |
| --- | --- | --- |
| P1 | `host/approvalTrust.ts`, `routes/interrupts.ts`, `executor/executor.ts`, `host/agentRunnerNode.ts`, `host/agentDispatch.ts` | `test/adr1009-approval-trust.test.ts`, sabotage-witnessed |
| P1 correction | `host/mcpSemantics.ts`, `host/hostCapabilityGates.ts` | `test/adr0962-p0-campaign-gates.test.ts`, `test/executor-capability-gate-ratchet.test.ts`, sabotage-witnessed |
| P1 correction 2026-12-20 | `routes/interrupts.ts` (`deriveReviewer` → `sessionLane`; `resolveAndResume`) | `test/adr1009-approval-trust.test.ts` (owk_ key cases), sabotage-witnessed |
| P1 correction 2026-12-20, D4 | `routes/interrupts.ts` (D4 clause in `resolveAndResume`) | `test/adr1001-p1-clarification-run.test.ts` (no-acting-person case), sabotage-witnessed |
| P1 production smoke | Passed on 2026-10-31, run by the user in the browser on `app.openwop.dev`: control token 200; token on a trigger-started run 403 `approval_requires_session`; in-app decision 200; trigger deleted 204 | The live responses |
| P2a 2026-12-21 | `host/agentToolProvider.ts` (`BuiltinTool.contentOrigin`, required) and every registration | `test/safe-mode-baseline-census.test.ts` (exact outside set) |
| P2b 2026-12-21 | `host/untrustedWriteHold.ts`, `host/agentDispatch.ts` (the hold), `host/agentClarificationTurn.ts` + `host/clarificationCheckpoint.ts` (pause and resume), `host/agentRunnerNode.ts`, `host/conversationToolLoop.ts`, `routes/interrupts.ts`, `routes/runs.ts` (`keyIssuer`) | `test/adr1009-approval-trust.test.ts` (the P2b block), `test/adr1011-tool-admission-order.test.ts`, `test/capability-firewall-loop.test.ts`, sabotage-witnessed |

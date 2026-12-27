# ADR 1264 — Tool-enabled visitor replies on the public chat widget, scoped to the served agent's allowlist

Status: Accepted (decided 2026-12-19). Not yet built. The `/architect` security pass
(2026-12-19, below) found 2 Blockers, 4 Majors and 3 Minors; all are folded into the
Decision and the phases. · **Addition 2026-12-22: accepted, phases open** (approved answers and handover)

Date: 2026-12-19

Follows: ADR 0127 (public embeddable chat widget). Builds on and narrows: ADR 0468
(anonymous-actor authorization host, RFC 0132 §C) and ADR 0469 (its production
write/egress activation), ADR 1018 (visitor threads), ADR 0517 / the outsider-turn
credential, ADR 0834 (capability firewall, held calls), ADR 0954 P4 (`anonHitlOnly`),
RFC 0002 §A14 (the agent tool allowlist).

> **DECIDED 2026-12-19 (user, release manager session 76):** ADR 0127 is implemented as
> shipped. Follow-up: a NEW ADR, **with an `/architect` security pass**, for
> **tool-enabled visitor replies, scoped to one agent allowlist**. This is that ADR.

## Context

Measured on `origin/main` @ `6fd507557c`. ADR 0127's own text is stale here: it still
calls the visitor dispatch "STATELESS" and tool dispatch "deferred" (`0127:139`).

**The visitor path today** (`features/chat-widget/publicGateway.ts`):

- `POST /host/openwop-app/public/widget/message` (`:118`) is gated by `gateWidget()`
  (`:62-97`): a `wgt_` capability token (uniform 404), owner-runtime lapse (404), an
  Origin/Referer allowlist (`originAllowed`, eTLD+1-safe; 403), the `chat-widget`
  toggle (404). Then a honeypot, a 4,000-character cap, credential resolution before
  any cap is claimed, per-session and per-day caps (`checkWidgetTurn`, 429), metering,
  and `resolveServedAgent` (cross-tenant agent → 404).
- **Credential:** `resolveWidgetCredential` → `resolveOutsiderCredential`: the
  workspace's own active BYOK chat binding, managed only for a superadmin tenant,
  otherwise refused (503). No managed fallback.
- **Default reply, no tools** (`:268-280`): one runless completion,
  `[system: agent.systemPrompt, ...history, user: fenced]`, 512 output tokens. The
  visitor's text is fenced with `fenceUntrustedBlock(…, 'an anonymous website
  visitor')` (`:181`). Tools are absent, not explicitly disabled.
- **A tool lane already exists, off by default** (`:192-193`):
  `if (anonymousActorEnabled() && anonGrantHasTools(anonGrant))` →
  `runAnonReadTurn` (`host/anonymousActor.ts:382-464`), a real durable run
  (`workflowId: 'openwop-app.public-anon-surface'`, `principalKind: 'anonymous'`,
  no `actingUserId`) over `runScopedToolTurn`. Two switches:
  - the env master switch `OPENWOP_ANON_ACTOR_ENABLED` (`anonymousActor.ts:81-82`),
    default off and confirmed unset in production (`docs/steward/TODO.md:1836`);
  - a per-widget `anonToolGrant { read?, write?, writeControl?, egressAudiences? }`
    (`widgetService.ts:35-40`, validated by `cleanAnonGrant` `:180-203`).
- **The grant is not tied to the agent.** The operator picks tools from the whole
  catalog (`chat-widget/routes.ts:44`, `buildToolCatalog()`), and the run compiles
  exactly the grant (`anonymousActor.ts:389-393`), never the ADR 0315 baseline, and
  **never the served agent's own `toolAllowlist`**. So a widget serving a "support
  FAQ" agent can be granted tools that agent was never built or prompted for.
- **Per-call authorization** (`authorizeAnonTool`, `:219-233`): a read tool executes;
  a write needs a `writeControl` (`hitl` → held as an operator approval via
  `createAnonSurfaceWriteApproval`; `rate-limit-session-cap` → auto-runs under caps,
  only with no `egressAudiences`); `anonHitlOnly` tools are always held; the ADR 0834
  firewall applies (`:460`).
- **"Fail EMPTY without an acting user" is a per-tool convention, not a loop gate**
  (e.g. `runDiagnoseTool.ts:64`, `interactive-artifacts/agentTools.ts:79-81`). A
  read tool that forgets it, or that reads with system authority by design, returns
  tenant data to an anonymous visitor. Nothing at grant time checks which kind a tool
  is.
- **`guardAnonEgress`** (`anonymousActor.ts:252-275`) is called only from the
  conformance seam, not from the production path; there, declaring
  `egressAudiences` forces writes onto the HITL hold path instead (`:413`).

**The agent allowlist** is the manifest field `toolAllowlist`
(`schemas/v2/agent-manifest.schema.json:50-56`, "Hosts MUST enforce this allowlist",
RFC 0002 §A14). Member chat compiles `effectiveToolAllowlist` = override ?? (manifest ∪
ADR 0315 baseline) (`host/agentToolAllowlistService.ts:139-147`).

## Decision

### D1. The visitor's tools are the served agent's allowlist, narrowed — never widened

For a widget turn the compiled tool set is:

```
visitorTools = agentManifest.toolAllowlist          // RFC 0002 §A14, the pack's own list
             ∩ widget.anonToolGrant (read ∪ write)  // what the operator enabled
             ∩ anonEligible                         // D2: tools that declare an anonymous scope
```

- **The manifest list only.** Not the ADR 0315 default-on baseline, and not an ADR 0104
  tenant override (an override is a member-chat admin setting; letting it widen a
  public surface would make one admin action change what strangers can call). An
  override that *narrows* the manifest still narrows here (`∩ override` when set).
- **"One agent":** a widget serves exactly one agent (`WidgetConfig.agentId`), and the
  allowlist is that agent's. A handoff to another agent inside a visitor turn is not
  allowed (any agent-call tool is not anon-eligible, D2).
- **Canonical ids, every servable version (architect M5).** The intersection compares
  canonical tool ids through the normaliser `compileAgentTools` uses (manifest ids are
  `openwop:`-prefixed). `resolveServedAgent(agentId, tenant, drawKey)`
  (`host/agentServing.ts:64`) can serve different agent versions to different visitors
  (variants, canary), so the save-time check intersects against **every** servable
  version and the per-turn check against the **drawn** one.
- **Checked twice.** At grant save, a tool outside the agent's allowlist or not
  anon-eligible is a 400 naming it, and the grant editor's catalog lists only
  `agentManifest.toolAllowlist ∩ anonEligible` for the widget's agent (replacing the
  whole-catalog list at `routes.ts:44`). At each turn the intersection is recomputed,
  because the agent's pack can be upgraded under a saved grant; a dropped tool is
  recorded as an `authorization.decided` denial with reason
  `anon-not-in-agent-allowlist`, and the turn continues without it.

### D2. Anon eligibility is declared by the tool, and a missing declaration means "no"

**Prerequisite (architect Blocker 1): the anonymous tool scope must carry the org.**
Today `runScopedToolTurn` builds tools with `createScopedAgentToolProvider({ tenantId,
runId })` and passes no org, no principal kind and no public-only marker
(`host/scopedToolTurn.ts`; `agentToolProvider.ts:856-868`). A tool on the anonymous lane
therefore sees the whole tenant. The anonymous lane passes an
`anonymousScope: { orgId: widget.orgId, widgetId, publicOnly: true }` into the tool
scope, and an anon-eligible tool **must** read it and return its typed empty result when
it is absent. Without this, nothing below is enforceable.

`BuiltinTool` (`host/agentToolProvider.ts`) gains an optional
`anonymous?: { reads: 'public' ; scope: string }` declaration. A tool is anon-eligible
only if it declares it, and the declaration names **what public data** it reads with no
acting user (for example "published knowledge-base collections marked public for this
widget's org", "published CMS pages", "the public product catalog", "booking
availability for public booking pages"). Each declaring tool must:

- read only data that is already public on another surface of the same tenant (a
  published page, a public booking link, a public catalog), so the widget exposes
  nothing new;
- resolve its scope from the widget's tenant and org, never from model-supplied ids
  alone (a `collectionId` argument is checked against the widget's public set);
- return the same typed empty result as without an acting user for anything else.

Write tools are eligible only with `anonymous.writes` declaring the operator-reviewed
effect (lead capture, a booking request, a support ticket). They keep the ADR 0469
controls; `anonHitlOnly` stays honoured.

A ratchet test lists every anon-eligible tool. Adding one requires a test that the tool
returns nothing outside its declared public scope when called with no acting user and an
adversarial argument (another org's id, another tenant's id), and that it returns nothing
when `anonymousScope` is absent. The same ratchet asserts that every eligible read tool
has `effect: 'read'`, fetches no URL (so the production path's non-use of
`guardAnonEgress` stays safe; architect m7), and declares `contentTrust: 'untrusted'` if
it returns third-party or user-authored text (architect M6).

### D3. Defaults: read-only, small, off

- A new widget's grant is empty (today's no-tool reply).
- The grant editor defaults to read tools; enabling any write tool requires choosing a
  `writeControl` (unchanged, `cleanAnonGrant`).
- **Rounds are capped and metered (architect M3).** The gateway passes no `maxRounds`
  today, so the loop default of 5 applies (`agentDispatch.ts:73`), and metering is one
  `widgetConversation` unit per *new session* (`publicGateway.ts:166`). One visitor could
  drive 5 model calls per turn on the workspace's key. The widget passes
  `maxRounds: 3` explicitly; every model round counts against new per-session and
  per-day **round** caps beside the turn caps; and round spend is stamped through the
  existing terminal cost fold.
- **Two switches stay off:** the env master switch `OPENWOP_ANON_ACTOR_ENABLED` and a new
  per-tenant toggle `chat-widget-tools`, default **OFF**, `bucketUnit: tenant`, effective
  only with `chat-widget`. Turning either on in production is a user decision (an env
  change is made only by the user or with their explicit yes).

### D4. What reaches the visitor, and what reaches the model

- The visitor receives assistant text only (today's projection); never raw tool results,
  ids, or the approval-hold metadata.
- Tool results reach the model with the tool's declared `contentTrust`; results that
  carry third-party or user-authored text (KB documents, CMS copy) are fenced as
  untrusted before they enter the model context, so a poisoned document cannot
  instruct the visitor-facing agent.
- No tool may egress on a visitor turn without an operator hold: `egressAudiences` keeps
  forcing HITL, and no anon-eligible read tool fetches a URL.

### D5. Anonymous runs cannot be forked (architect Blocker 2)

`:fork` refuses management, eval and collaborator-turn runs (`routes/runs.ts:1965-1975`)
but not `openwop-app.public-anon-surface` runs. A member's replay of one would
re-dispatch a stranger's message, and any granted tool, under the member's authority:
the ADR 1099 D5 reason, unapplied. Add `anon_run_not_forkable` (409) beside the
collaborator refusal. A held write is executed on approval against the same run with
its deterministic hold key (`toolCallIdx`), never by a fork.

> **BUILT AHEAD OF P1 (2026-12-20, `fix/adr1264-anon-run-not-forkable`):** the
> refusal shipped on its own, as defense in depth, before the rest of P1. Today the
> fork already fails, but by accident: the widget creates no runs, the visitor tool
> lane is off in production, and `openwop-app.public-anon-surface` resolves to no
> definition, so `:fork` answers 404. The refusal now runs BEFORE
> `resolveRunDefinition`, so it no longer depends on that.
> - `isAnonSurfaceRun` (`host/anonymousActor.ts`) is true when EITHER marker is
>   present: the synthetic workflowId, or `metadata.anonPrincipal` (the `anon:sess-…`
>   principal that `runAnonReadTurn` and the sample seam mint). That mirrors
>   `isCollaboratorTurnRun`. Requiring both would let a run carrying only one through.
>   Bare `principalKind:'anonymous'` is NOT a marker: an `anon:` app user's own runs
>   carry neither marker and stay forkable by their owner
>   (`adr0760-anon-tenant-bound-http` stays green).
> - `:pause` and `:resume` refuse the same runs with the same reason, following the
>   eval-run precedent: a visitor's run is a tool-turn anchor, not a graph a member
>   may drive.
> - Test: `adr1099-p2-collab-turn.test.ts`, beside the collaborator case. It covers
>   replay, branch, pause and resume, for each marker alone and both together.

The lane firewall is forced safe with no approvals (`scopedToolTurn.ts`), so a tool that
declares `safeModeApproval` is **refused** on this lane, not held as a member-style card
(architect m8). Visitor writes are held only through the ADR 0469 `hitl` control.

### D6. Records

The anonymous run (`openwop-app.public-anon-surface`) already records the turn, each
tool call and each `authorization.decided` decision. The operator's widget console
gains a per-thread view of tool calls and denials (reusing ADR 1018 thread views), so
an operator can see what a visitor's agent did. The new `anon-not-in-agent-allowlist`
denial goes through the existing `decideOn` audit path, not a second one (architect m9).

## Erasure, export, BYOK and egress

- **No new store.** The grant lives on `chatwidget:config` (eraser and exporter exist,
  ADR 0464). Visitor threads keep `chatwidget:thread` / `threadsum` (`tenant-only`,
  7-day age-out). The anonymous runs are ordinary runs in the run store.
- **Held-write inputs carry visitor personal data (architect M4).** An
  `anon-surface-write` approval stores the tool input (an email for lead capture, say)
  with no subject key. Never-decided holds auto-expire (`approvalService.ts:1236`), but a
  decided hold's input has no declared classification or erasure path. Before P4: declare
  the input `pii`, give decided holds the thread TTL, and make a DSAR by email find them.
  P4 is blocked until then.
- **Open (OQ-1):** the anonymous runs' event logs hold visitor messages and tool results.
  Their retention is the run store's default, not the 7-day thread age-out; the security
  pass must say whether that is acceptable or whether anon runs need the thread TTL.
- **BYOK:** every model round runs on the widget's resolved credential (the workspace's
  BYOK binding, or managed for a superadmin tenant only); never a managed fallback.
- **Egress:** model calls go to the workspace's own provider via `dispatchChat`; tool
  egress is held (D4).

## Phased plan

| Phase | Scope | Tests and witnesses |
|---|---|---|
| **P1 — scope the lane** | D1 intersection at save (all servable versions) and per turn (drawn version); the grant editor catalog narrowed to the agent; `anonymousScope` in the tool scope; the `anonymous` tool declaration and its ratchet; `anon_run_not_forkable`; explicit `maxRounds: 3` with round caps and metering; the `chat-widget-tools` toggle (OFF). No tool declared eligible yet. | Save refuses a tool outside the agent's allowlist (400 naming it). A pack upgrade that drops a tool removes it from the next turn with an `anon-not-in-agent-allowlist` denial. The ADR 0315 baseline and a widening override never appear. A fork of an anon run is a 409 (route test). The 4th round in a turn is refused, and a round over the daily cap is refused. **Sabotage:** compile the grant without the agent intersection and the out-of-allowlist test goes red; drop the fork refusal and the 409 test goes red. |
| **P2 — first eligible tools** | Declare and harden a small read set, one at a time (candidates: public KB search for collections the widget's org marks public; published CMS page lookup; booking availability). | Per tool: adversarial-argument tests (another org's id, another tenant's id, no acting user) return the typed empty result. Fenced tool output in the model context. |
| **P3 — operator console** | D6 tool-call and denial view per thread; widget settings copy explaining what visitors can trigger. | Component tests; i18n ×4; frontend build; `/ux-review`. |
| **P4 — writes** | Lead capture or booking request as `anonymous.writes` tools behind `hitl`. Blocked until the held-input classification, TTL and DSAR lookup (M4) land. | Held, never executed in-turn; daily write cap; `anonHitlOnly` honoured; an erased email's decided holds are cleared. |
| **P5 — rollout** | Demo widget first; production needs the env switch and the toggle, both user decisions. | — |

## Alternatives weighed

1. **Keep the per-widget grant over the whole catalog (today's ADR 0469 shape).**
   Rejected by the user's decision ("scoped to one agent allowlist") and on security
   grounds: the grant is unrelated to what the agent was built and prompted for.
2. **Use the agent's member-chat effective allowlist (manifest ∪ baseline).** Rejected:
   the ADR 0315 baseline is a member convenience (kanban, documents, email drafts) and
   none of it is meant for strangers.
3. **A separate "public agent" kind.** Rejected: a second agent system. The manifest
   already declares tools; D2's per-tool declaration is the missing piece.
4. **Trust each tool's "fail empty without an acting user".** Rejected: it is a
   convention, not a check, and a tool built to read with system authority would leak.

## Open questions

1. **OQ-1. Retention of anonymous runs** (see above).
2. **OQ-2. Which tools first?** P2's candidates are a guess at what support widgets need;
   the user picks the first one.
3. **OQ-3. Should `rate-limit-session-cap` auto-writes be allowed at all on this lane**,
   or should every visitor write be held (simpler, slower)?
4. **OQ-4. Overrides.** D1 lets a tenant override narrow but not widen. Is a deliberate
   widening ever wanted (an operator who wants one extra public tool without editing the
   pack)? This ADR says no.

## RFC gate

**No new RFC.** RFC 0132 (anonymous actor) is Accepted and the `anonymousActor`
capability is already advertised for both tiers (ADR 0469); RFC 0002 §A14 already makes
the agent allowlist binding. D1 narrows what the host allows inside those contracts, and
D2's declaration is a host-internal field on host tool registrations. No run-event,
capability or endpoint change.

## Architect security pass (2026-12-19, `/architect`, Track A + Track B check)

Run on this draft against `origin/main` @ `6fd507557c` before the PR. Track B: no wire
change (RFC 0132 and RFC 0002 §A14 already Accepted). Every finding is folded above.

| Id | Severity | Finding | Folded into |
|---|---|---|---|
| B1 | Blocker | The anonymous tool scope has no org or public-only marker, so D2's "resolve from the widget's org" is unenforceable; tools see the whole tenant. | D2 prerequisite `anonymousScope`; P1 |
| B2 | Blocker | `:fork` does not refuse anonymous-surface runs; a member replay would re-run a stranger's message under member authority. | D5; P1 |
| M3 | Major | No explicit `maxRounds` on the widget path (default 5); metering is per new session, not per model round. | D3; P1 |
| M4 | Major | Held-write inputs carry visitor PII with no classification or erasure path for decided holds. | Erasure section; P4 blocked on it |
| M5 | Major | Agent variants/canary: one save-time version is not enough; canonical id normalisation needed. | D1 |
| M6 | Major | Eligible tools returning third-party text must declare `contentTrust: 'untrusted'`. | D2 ratchet |
| m7 | Minor | `guardAnonEgress` is unused on the production path; safe only while no eligible tool egresses. | D2 ratchet |
| m8 | Minor | The lane firewall refuses `safeModeApproval` tools rather than holding them. | D5 |
| m9 | Minor | The new denial reason must use the existing `decideOn` audit path. | D6 |

Strengths noted: the change narrows an existing, already-reviewed lane (ADR 0468/0469)
instead of adding a second public-agent system; the credential stays the workspace's own
binding with no managed fallback; visitor input is already fenced.

---

## Addition 2026-12-22 — approved answers, qualifying questions and handover

Status: Accepted (2026-12-22, user direction: build all planned work)
Requirement: ENG-10 (R2)

> Append this file to `1264-widget-visitor-tools-scoped-to-agent-allowlist.md`. ADR 1264
> owns visitor tools and its phases stand. This text adds D7 to D10 and phases P6 to P8.
> They need no visitor tool, so they work while `OPENWOP_ANON_ACTOR_ENABLED` is off.
> Paths are under `backend/typescript/src/` unless they start with another top folder.

### Context

The default visitor reply is one model completion with the agent's prompt
(`features/chat-widget/publicGateway.ts:118`). It searches nothing, so it can invent an
answer. There is no way to reach a person. Two pieces already exist and are not joined:

- Knowledge search with passages: `searchDetailed` (`features/kb/kbService.ts:3081`).
- Tickets a visitor can write to and read back: `features/service-desk/widgetRoutes.ts`,
  `createTicket` and `ticketIdFor` (`tickets.ts`), and replies through `deliverOutbound`
  (`delivery.ts:108`), whose `widget` channel makes a reply visible on the visitor's thread.

### Decision

#### D7. Answers come from chosen knowledge, or not at all

`WidgetConfig.answers?: { mode: 'open' | 'approved-only'; collectionIds: string[] }`.
Existing widgets keep `open`. New widgets start at `approved-only`.

- The operator chooses collections of the widget's own client. Choosing one is an explicit
  statement that its text may be shown to the public. The save needs `workspace:write` in
  that client and read access to the collection. The screen lists how many
  documents become public.
- The gateway, not the model, runs the search before the reply, with the operator's chosen
  collections only and the public caller lane that shared collections use
  (`features/kb/shareResolver.ts`). A document with access rules of its own is left out.
- **The rule is enforced by the host.** With no passage above the collection's score floor,
  the model is not called. The visitor gets a fixed sentence in their language: "I do not
  have an approved answer to that", with the handover offer. With passages, the model must
  return a structured result `{ answer, passageIds }` through `responseSchema`. An empty or
  unknown `passageIds` gives the same fixed sentence. One repair attempt is allowed.
- Passages are fenced as untrusted text. The reply shows the document title as its source,
  and a link only when the document has a public address.
- Results per thread are recorded as `answered`, `no_answer` or `handed_over`. The widget
  page shows these three counts and lists unanswered questions, so staff can add documents.

#### D8. Qualifying questions

`WidgetConfig.qualify?: { questions: Array<{ id; text; kind: 'text' | 'choice'; choices? }> }`,
at most three. The gateway asks them in order, after the first answer and before handover.
The host asks and stores them; the model does not decide what is asked. Answers live on the
visitor thread and expire with it. They move to the ticket when the visitor hands over.
They never grade a lead by themselves. Lead qualification stays with ADR 0954.

#### D9. Handover to a person

- The visitor can press "Talk to a person" at any time. It is also offered after a missing
  answer. The model cannot refuse it.
- `POST /host/openwop-app/public/widget/handover` takes the session id, an optional email
  and an optional name, each with a sentence saying why it is asked for. It creates one
  ticket through `createTicket` with `channel: 'widget'`, the widget's client,
  `replyChannel: { kind: 'widget' }` and external key `chat:<thread id>`, so pressing twice
  makes one ticket. The first message holds the conversation so far and the answers from D8.
- `Ticket.handling` is defined by ADR 1335 D4 as `'ai-drafts' |
  'human'`, default `human`. A handover ticket is `human`. This text adds a third value,
  `'ai-replies'`, allowed only on a `chat:` ticket and set only by staff ("Let the assistant
  answer again"). Unless it is `ai-replies`, the gateway does not call the model once a ticket
  exists: a new visitor message is appended with `appendMessageResult`. A person's reply sets
  `human` again, as that ADR says. SMS and social tickets
  refuse `ai-replies`.
- Replies are read by the embedded chat on its next poll, through a widget route that
  returns only public messages. Internal notes never leave the server. Polling runs every
  five seconds while the chat is open and stops when it is closed.
- If the visitor left an email and the chat is closed, one notice says a reply is waiting.
  It uses `sendTransactional` and contains no message text.
- **Hours.** `WidgetConfig.hours?` uses the same weekly shape as booking pages. Outside
  them the visitor is told when people are back. The host never says that someone is there
  when nobody is.
- With the service desk off, the button is not shown and the missing answer sentence offers
  the client's contact page. The widget settings say what must be turned on.

#### D10. Stated limits

The disclosure line that the visitor is talking to an AI stays, and changes to the person's
display name when a person answers. Turn and session limits still apply before handover.
After handover, visitor messages count against a separate limit of 30 an hour per session.

### Matrix (what changes)

| Row | Answer |
|---|---|
| Feature-package | `features/chat-widget`, with one field in `features/service-desk` |
| Toggle + admin UI | Existing `chat-widget`, and `service-desk` with `service-desk.widget` for handover |
| Workflow surface, node pack, agent pack | None |
| AI-chat / envelopes | No tool. Structured output through `responseSchema` |
| Public surface | Two routes beside the existing ones, behind the same domain, token, honeypot and rate checks |
| RBAC + isolation | Collections must belong to the widget's client. The ticket takes its client from the widget, never from the request |
| Replay / fork | The default lane has no run. Tool turns keep ADR 1264 D5: they cannot be forked |
| Frontend | `WidgetsPage`, `WidgetConversations`, the embed script |

**RFC verdict:** host-only. No wire change. **Alternatives rejected:** telling the model in
its prompt to answer only from documents, which cannot be enforced; a second live-chat
inbox; making knowledge a visitor tool only, which would keep ENG-10 behind a server switch.

**Privacy.** Threads keep their seven-day life. Ticket erasure and export already cover the
requester and message text. The email is used for this conversation only and gives no
marketing consent. A ticket made from a chat copies text into a longer-lived record, and the
handover screen says so.

### Phases

| Phase | One PR | Files | Done when | Extend | Sabotage |
|---|---|---|---|---|---|
| P6 | D7: approved answers | `widgetService.ts`, `publicGateway.ts`, `approvedAnswer.ts`, `WidgetsPage.tsx` | No passage means no model call. An invented passage id gives the fixed sentence. Another client's collection is refused | `chat-widget-public-gateway.test.ts` | Call the model with no passages |
| P7 | D9, D10: handover | `publicGateway.ts`, `service-desk/{ticketTypes,tickets}.ts`, embed script | While a person handles the ticket the model is never called. Two presses make one ticket. An internal note is never returned | `adr1018-widget-conversations.test.ts`, `service-desk.test.ts` | Skip the `handling` check |
| P8 | D8: questions, and the unanswered list | `widgetService.ts`, `visitorThreads.ts`, `WidgetConversations.tsx` | At most three questions. Answers reach the ticket | `chat-widget-service.test.ts` | Let the model pick the questions |

**Dependencies and overlaps.** KNO-13 (ADR 1285) decides who may read a document at search
time; P6 uses it. P7 follows P2 of ADR 1335, which adds
`handling`. If P7 lands first, it adds the field with that contract.

### Open questions, with the default taken

1. Should existing widgets move to approved-only? Default: no, only new ones; the page advises it.
2. Must a visitor leave an email? Default: no.

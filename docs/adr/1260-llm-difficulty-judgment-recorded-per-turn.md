# ADR 1260 — LLM difficulty judgment for the model router, recorded once per turn

Status: Accepted (decided 2026-12-19). Not yet built.

Date: 2026-12-19

Revives: ADR 0130 Phase 4 (LLM classification, never built). Builds on: ADR 1016
(one workspace config, a per-turn decision, only targets the turn can call; its
OQ-4 "routed by rule N" chip), ADR 0130 Phase 5 (`difficultyAtLeast` and the pure
`classifyDifficulty` heuristic), ADR 1019 D3 (a side-call on the conversation's own
credential), ADR 0768 (the per-turn receipt).

> **DECIDED 2026-12-19 (user, release manager session 76):** a NEW ADR revives LLM
> difficulty classification. The new ADR keeps the LLM's judgment, which is not
> deterministic, and records it once per turn for replay. Build a "routed to model X"
> chip in chat. The user's goal, in their words: **"an AI solution that forces
> deterministic outcomes is useless"**. AI-proposed rule tuning is **NOT decided**.

## Context

Measured on `origin/main` @ `6fd507557c`:

- The route is decided per exchange in `host/conversationExchange.ts:395`
  (`resolveConversationTurnRoute`, the seam in `host/conversationModelRouteSeam.ts:70`),
  which the feature fills with `resolveTurnModelRoute`
  (`features/model-router/resolveRoute.ts:83`) → `routeTurn`
  (`features/model-router/routeTurn.ts:165`).
- `routeTurn` reads four features (`routeTurn.ts:90-107`): `hasAttachment`,
  `tokenEstimate` (characters ÷ 4, `resolveRoute.ts:87-92`), `conversationKind` and
  `dispatchProvider`. "Difficulty" is `classifyDifficulty` (`routeTurn.ts:64-69`):
  under 500 estimated tokens is low, under 4000 medium, else high, and an attachment
  bumps it one level. Its own comment says "NO LLM judge → deterministic +
  replay-safe". So a short, hard question ("prove this lemma") routes as **low**, and
  a long, trivial paste routes as **high**. Length is a poor proxy for difficulty,
  which is the gap this ADR closes.
- The ADR 0130 `intentIs` classifier was retired with zero callers
  (`routeTurn.ts:20-25`, `configService.ts:35` `RETIRED_RULE_KINDS`).
- **The route itself is not recorded.** ADR 1016 stopped writing
  `run.metadata.modelRoute`. What is recorded is the model that answered: the
  RFC 0109 `agent.model` provenance on the turn (`conversationExchange.ts:842-863`)
  and the create-only attribution row `chat:turn-model`
  (`host/turnAttribution.ts:51,61`, fields `provider, model, managed, runId,
  messageId, wireMessageId, chatSessionId, at`; declared `pii: []`,
  `erasure: 'not-subject-keyed'`, 180-day age-out). ADR 1016 OQ-4 filed the missing
  reason field.
- **Replay and fork never re-dispatch a chat exchange** (ADR 1016 § replay): replay
  reads the recorded turn, `:fork` copies the transcript, and a committed
  `exchangeKey` returns the stored turns. A new exchange on a fork is a fresh
  decision.
- The chat shows which model answered in the turn receipt
  (`frontend/react/src/chat/TurnReceipt.tsx:67,109,171`, mounted at
  `MessageBubble.tsx:561`). Nothing in `chat/` shows that a turn was *routed*.
- A side-call on the conversation's own credential already exists:
  `resolveHeadlessAiForConversation` (`host/headlessAi.ts:422`, ADR 1019 D3), used by
  chat auto-title (`features/chat-autotitle/titleGenerator.ts`) with a feature-owned
  timeout and a tiny output cap. Its header (`headlessAi.ts:12-19`) says it must not
  be used inside a recorded workflow run, because a replay would call it again.
- The router is ON by default (`features/model-router/feature.ts:43-52`) but routes
  only BYOK conversations; a managed, subscription or compat conversation resolves
  `null` with no I/O (`conversationExchange.ts:388-394`).

## Decision

### D1. A new rule condition: `llmDifficultyAtLeast`

`RuleCondition` gains `{ kind: 'llmDifficultyAtLeast'; level: 'low'|'medium'|'high' }`.
The existing `difficultyAtLeast` (the heuristic) is unchanged and stays the
deterministic choice for operators who want it. An operator opts a rule into the
LLM's judgment; nothing switches silently.

### D2. The judgment: one small model call per turn, only when a rule needs it

- The classifier runs **at most once per exchange**, inside `resolveTurnModelRoute`,
  and only when the workspace's rule list contains an `llmDifficultyAtLeast` rule
  that could be reached (rules before it that already match short-circuit it, so a
  turn decided by an `attachment` rule makes no call).
- It calls `resolveHeadlessAiForConversation` with the conversation's own credential
  and `modelClass: 'quick'`. So the user's text goes to the **same vendor, under the
  same key**, as the reply that follows. There is no new egress destination, no new
  key, and the ADR 1019 wrong-vendor guard and `checkByokChatBudget` apply as they do
  for auto-title.
- Input: the user's message (fenced as untrusted with `fenceUntrustedBlock`), the
  conversation kind, and whether there is an attachment. Not the history, so the
  cost is bounded.
- Output: a **structured response** (the second AI-exchange lane), schema
  `{ level: 'low'|'medium'|'high' }`, validated closed-world. Invalid output, a
  timeout (a feature-owned bound, 2 s to start, an open question below) or a provider
  error falls back to `classifyDifficulty` and is recorded as a fallback (D3). It
  never fails the turn and never returns a made-up level.
- **The judgment is not made deterministic.** No temperature-0 requirement, no
  seed, no caching across turns as a substitute for judging. Two identical messages
  may get different levels, as two human reviewers might. Determinism is a property
  of **replay**, provided by D3, not of the judgment.

### D3. Recorded once per turn, read by everything after

The route and the judgment that produced it are written to the turn's attribution
row, `chat:turn-model`, as a new optional field:

```ts
route?: {
  ruleIndex: number;                 // which rule matched, or -1 for the fallback
  condition: 'always' | 'attachment' | 'tokensOver' | 'difficultyAtLeast'
           | 'llmDifficultyAtLeast' | 'conversationKind' | 'fallback';
  difficulty?: {
    level: 'low' | 'medium' | 'high';
    source: 'llm' | 'heuristic' | 'heuristic-fallback';
    judgeModel?: string;             // the quick model that judged, when source is 'llm'
    fallbackReason?: 'timeout' | 'invalid' | 'provider_error' | 'budget';
  };
}
```

- Closed enums only. **No free-text rationale** from the model is stored, so the row
  keeps `pii: []` and its `not-subject-keyed` erasure classification honestly. (A
  rationale could quote the user's words.)
- The row is already create-only (compare-and-swap on `tenantId:messageId`), so a
  retry with the same `exchangeKey` cannot overwrite the first judgment, and a fork's
  copied turns keep the source's record.
- **Replay and fork read; they never re-ask.** Because a chat exchange is never
  re-dispatched on replay, the recorded route is the only route a replayed turn ever
  has. A test pins that a replay and a fork of a routed conversation make zero
  classifier calls.
- `headlessAi.ts`'s header gains one line naming this caller: the call is made in the
  live exchange, before dispatch, and its output is recorded with the turn, so no
  replay can reach it. That is the same posture as the reply dispatch itself.

### D4. The "routed to model X" chip

The turn receipt (`TurnReceipt.tsx`) shows a chip on a routed assistant turn:
**"Routed to {model}"**, with a popover giving the reason in plain words ("Judged
hard by {judgeModel} · rule 2: hard turns go to {model}", or "Long message · rule 1",
or "Couldn't judge in time, used message length"). It renders only when a `route`
record exists, so unrouted turns are unchanged. Copy goes through `t()` in four
locales. The reply's own model display is unchanged.

The server sends `route` with the turn's existing provenance, from the attribution
row, never from client state. P2 measures which projection the receipt reads
(`meta.provider/model` today) and adds `route` beside it.

### D5. Off by default where users see it

- The `llmDifficultyAtLeast` condition is only active if an operator writes it. The
  router console offers it behind a new toggle, **`model-router-llm-judge`**, default
  **OFF**, `bucketUnit: tenant`, Governance bundle, effective only with `model-router`.
  OFF ⇒ the condition is refused on save (400 naming the field) and a stored one is
  skipped as inert (the `RETIRED_RULE_KINDS` pattern), so no call is ever made.
- The chip renders for any routed turn, including heuristic routes, once
  `model-router-llm-judge` is on. Turning it on in production is a separate user
  decision.

## Phased plan

| Phase | Scope | Tests and witnesses |
|---|---|---|
| **P1 — judge and record** | D1 condition, D2 classifier call through `resolveHeadlessAiForConversation`, structured output with the heuristic fallback, D3 `route` field on `chat:turn-model`, the D5 toggle, the `headlessAi.ts` header note. | Unit: the condition matches on each level; unreachable rules make no call; invalid output, a timeout and a budget refusal each fall back with the right `fallbackReason`. Exchange: the attribution row carries `route`, create-only on retry. **Replay witness:** a replayed and a forked routed conversation make zero classifier calls (a spy on the dispatch). **Sabotage:** make the classifier run on replay and the witness goes red. `promptCatalogParity`-style pin: the classifier's schema text is generated from the `level` enum. |
| **P2 — chip** | D4 chip and popover, the projection change, router-console copy for the new condition (ADR 1016 D6 console). | Component tests: routed vs unrouted turn, each `source`, keyboard-reachable popover, four locales; frontend `npm run build`; `/ux-review`. |
| **P3 — evidence** | A tenant-scoped report in the router console: per level, how many turns, which model, and the user's thumbs (ADR 0124 feedback joins on `messageId`). It informs humans; it changes no rule. | Report test over seeded rows; the report reads only the caller's tenant. |
| **P4 — rollout** | Demo workspace first; production is a user decision. | — |

## Alternatives weighed

1. **Keep the heuristic only.** Rejected by the user's decision: length is not
   difficulty, and a router that cannot tell a hard short question from a long easy
   one routes cost the wrong way.
2. **Make the LLM judgment deterministic** (temperature 0, a seed, a content-hash
   cache that returns the first verdict for every later identical message).
   Rejected. Providers do not guarantee determinism at temperature 0, and a cache
   that replays the first verdict for new turns freezes the judgment instead of
   recording it, which is what the user ruled out. Determinism belongs to replay.
3. **Stamp the verdict in `run.metadata`.** Rejected. ADR 1016 removed that stamp
   because it froze the first turn's route for the whole conversation. The per-turn
   attribution row is the record with the right lifetime.
4. **Record the verdict as a new run event.** Rejected: it would be a wire-visible
   addition (an event type or payload field) for information only this host uses.
   See the RFC gate.
5. **Let the classifier see the history.** Deferred. It costs more per turn and
   raises the context-leak surface. Open question OQ-3.

## Open questions

1. **OQ-1. AI-proposed rule tuning — NOT DECIDED by the user.** Should the router
   (or an admin agent) propose rule changes from the P3 evidence, for an operator to
   accept? This ADR builds nothing toward it beyond the read-only report. If it is
   taken up, it needs its own decision: a proposal is model output that would reach
   durable config, so it needs closed-world validation and a human gate.
2. **OQ-2. The timeout.** 2 s is a starting bound. P1 measures the quick-class
   latency per vendor and records the number here before rollout.
3. **OQ-3. History in the judgment.** Should the classifier see the last N turns
   (a follow-up "why?" is hard only in context)?
4. **OQ-4. Managed conversations.** The router does not route managed conversations
   today, so neither does the judge. Widening that is ADR 1016's question, not this
   one's.
5. **OQ-5. Cost display.** Should the popover show the judge call's cost? The ADR
   0821 meter already counts it.

## Erasure, export, BYOK and egress

- **New store: none.** One optional field on `chat:turn-model`, closed enums plus a
  model id. Its classification stays `pii: []`, `erasure: 'not-subject-keyed'`,
  operational retention 180 days, tenant teardown by id prefix. P1 asserts the field
  holds no free text (a type test plus a row-shape test).
- **Export:** none needed; the row holds no subject data.
- **BYOK:** the conversation's own credential through `resolveHeadlessAiForConversation`
  (SR-1: the key stays inside the closure). No managed fallback is added.
- **Egress:** the call goes to the provider the conversation already uses through
  `dispatchChat`, which applies the SSRF guard to `compat` endpoints. No new
  destination.

## RFC gate

**No RFC.** The judgment and its record are host-internal: a host-ext rule condition,
a field on a host collection, and a host UI chip. No run-event type, payload field,
capability flag or normative MUST changes. The RFC 0109 `agent.model` stamp keeps its
shape and still names the model that answered. If a peer host ever needs to see
*why* a turn was routed, that is a provenance-shape change and needs an `openwop` RFC.

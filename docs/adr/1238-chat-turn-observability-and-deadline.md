# ADR 1238 — chat turn observability and deadline

Status: implemented

Amends ADR 0079 §Phase 3 (the async exchange) and ADR 0067 (Stop during a chat
turn). Host-only: no wire field, event type, capability or endpoint changes.

## Context

Prod, 2026-12-09 10:48Z: a Google BYOK chat turn on the native Google tool lane
(#6535) stayed on "Thinking" and the backend logged nothing about it. A
read-only investigation found:

- The async reply runs as a detached in-process promise
  (`void finishExchange()` in `host/conversationExchange.ts`). It had no lease
  and no overall deadline. Its error handler wrote one
  `openwop-app.ai.message-error` event and swallowed a failure of that write.
  Neither path logged.
- `dispatchGoogleToolsRound` logged nothing per round, where the
  OpenAI-compatible round logs `tools_round_outcome`.
- The chat tool loop's round catch (`host/agentDispatch.ts`) returned the error
  without logging it.
- The retry wrapper (`withRateLimitRetry`) logged only the 429/5xx it retries,
  so `provider_timed_out` and every other code ended a turn silently.
- Stop did nothing during a chat turn (`cancel` returned early: no workflow run
  id), so "Thinking" could only be waited out.
- `getInstanceId()` was `hostname()-pid`, which is `localhost-1` on every Cloud
  Run instance, so lease owners on different instances were indistinguishable.

One correction to the brief: the SPA already had a 180 s settle wait
(`ASYNC_SETTLE_TIMEOUT_MS`) with a poll fallback when the stream errors or
idles out. What it lacked was a read of the event log when the stream stayed
open but delivered nothing, and a typed error at the end of the wait (it threw
an untyped `replyTimedOut`, which rendered as "Something went wrong").

## Decision

**D1 — one supervisor for the background turn** (`host/exchange/backgroundTurn.ts`,
`runBackgroundTurn`). It logs `chat_turn_started`, `chat_turn_settled` and
`chat_turn_failed` with run id, conversation id, turn index, provider, model,
whether the turn is a tool turn, error code and `durationMs`. It never logs the
prompt, the reply, the provider's message or a key; the message still rides the
secret-stripped event. A failed write of the error event logs
`chat_turn_error_event_write_failed`.

**D2 — provider-side lines, counts and codes only.** The native Google round
logs `tools_round_outcome` (provider `google`, finish reason, token count, tool
calls, visible chars, citations, refusal). `withRateLimitRetry` logs
`provider_call_failed` for every failure it does not retry, including with the
retry disabled. The tool loop logs `tool_loop_round_failed` (agent, provider,
model, round, code). The live native Google round (`viaNativeToolsLane`) logs
`native_round_started`, `native_round_dispatched`, `native_round_recorded` /
`native_round_record_failed` and `native_round_failed` (error name and code).
About a dozen invocation-log reads and writes surround the native call, each
pg-bounded but none under the provider timeout, so under pool pressure a round
can take minutes. These lines name the step a stalled round is in.

**D3 — one overall deadline.** `OPENWOP_CONVERSATION_TURN_DEADLINE_MS`, default
**170 000 ms**: above the 120 s provider cap, below the idempotency claim's
180 s `STALE_MS` (so a retry cannot reclaim the key while the first attempt is
still live) and below the SPA's 180 s settle wait (so the typed failure lands
while the client is listening). On expiry the supervisor writes
`openwop-app.ai.message-error` with `code: internal_error` and
`reason: turn_deadline_exceeded`, releases the claim, and logs
`chat_turn_deadline_exceeded` with `reasonCode` (the PII mask hashes a field
named `reason`, ADR 0900 D2, so the code joins `LOG_REASON_CODES`).

The deadline is a real race (a timer beside the work), not an abort. The
provider's 120 s `runWithTimeout` only aborts the fetch, so a stalled
non-abortable await (an invocation-log read) never trips it; the deadline does.

The deadline's failure is never an invocation record: it is the
`message-error` event only, so a replay of that run refuses (ADR 1002) rather
than replaying a timeout.

**No late invocation record (review blocker on #6711, myndhyve-c7).** Once
the deadline fires, the turn's outcome IS the typed failure. If the late round
then recorded its provider result and locator, a replay would serve it with no
fetch and succeed where the original turn failed, which breaks ADR 1002/1151
reproduction. So the guard's `abandoned()` is threaded into the adapter scope
(`AdapterScope.turnAbandoned`, set by the chat tool loop). Every live
invocation-record write checks it and skips: the native round's `record()`
(`native_round_record_skipped_abandoned`) and `viaReplayLane`'s result and
failure writes (`invocation_record_skipped_abandoned`). The native `record()` checks
again before its locator write, so a deadline that fires during the canonical
write leaves a record without a locator, which native replay never serves (a
review follow-up from myndhyve-c7). A replay of an abandoned turn therefore
finds nothing it can serve and refuses. The single-completion
path (`dispatchReply`) calls `dispatchChat` directly and writes no invocation
record at all (read at `host/exchange/dispatchTurn.ts`), so it needs no guard. Fork copies are not guarded: they copy an existing record.

The native replay branch logs one line per outcome:
`native_replay_served {source, format}` and `native_replay_refused {refusal}`.
The field is `refusal`, not `reason`, because the PII mask hashes `reason`.

The in-flight provider call keeps running (nothing can abort it from here
without plumbing a signal through every dispatcher), but it starts nothing new:
the chat tool loop also reads `turnAbandoned` before each round and stops with
`turn_abandoned`, logging `tool_loop_stopped_abandoned`, so no further round
starts (2026-12-20: a Gemini agent turn started 2 of its 5 calls after the
deadline). It checks between rounds only: the rest of the current round's tool
calls, and its one 429 retry, can still run. Calls held for approval are returned,
as every other early stop returns them, so the person is still asked. The
approved-calls round is exempt: it calls no model, and its approvals are already
spent, so skipping it would settle their cards "refused". And the late work cannot land:
`finishExchange` calls `guard.beginCommit()` before its first durable write,
which throws once the deadline has fired. A deadline that fires after the
commit began does nothing, so a reply that is being written always wins. After
the deadline, a late failure releases nothing, because a retry may hold the key
by then. `code` stays `internal_error` so the failed-attempt capture
(`failedConversationAttempt.ts`, which accepts only that code) still works.

**D4 — the SPA safety net.** At the 180 s settle timeout the hook reads the
run's events once from the turn's cursor and shows a typed failure if one is
there (the stream may have missed it). The event's `reason` now reaches the
card. With nothing on the log it throws a typed `reply_timed_out`. Both
`turn_deadline_exceeded` and `reply_timed_out` classify as "The reply took too
long" with Retry, in all four locales.

**D5 — Stop during a chat turn ends the client's wait.** The bubble is marked
stopped (`cancelled`), the composer frees, and the long-lived conversation run
is not cancelled. The server turn is NOT aborted: it stays bounded by D3, and a
reply it commits before the deadline appears on the next fetch.

A real server abort does not need an RFC. A host-extension route
(`/host/openwop-app/…`, non-normative) could mark the exchange abandoned in the
claim store, and `beginCommit` could read that mark across instances. It is
left out of this change because it adds an authenticated, tenant-scoped write
route, which deserves its own review. No protocol change is needed either way.

**D6 — instance id.** With `K_REVISION` set (Cloud Run), the id is
`<revision>-<12 hex random>`, fixed for the process. Elsewhere it is still
`hostname-pid`. Side effect: the schedule daemon's fleet rows, keyed by instance
id, stop collapsing every instance into one `localhost-1` row; stale rows age
out on the existing `FLEET_STALE_MS`.

Two bounds, recorded from review:
- After `beginCommit` the deadline is a no-op. A stalled `finishExchange` write
  is pg-bounded (30 s per query) and then throws into `chat_turn_failed`.
- A work promise that never settles is never collected, but in prod every await
  in it is pg- or provider-bounded.

**D7 — a 429 wait is logged and bounded (2026-12-16).** `providers/dispatch.ts`
`fetchWith429Retry` slept on `Retry-After` without a log line and clamped each
wait to 60 s on its own, so two waits filled the 120 s floor and the turn read as
a timeout. Every 429 now logs `provider_rate_limited` (provider, model, attempt,
the provider's unclamped wait, wait or give up, and the give-up cause as
`reasonCode`). The call gives up at once, with
the provider's 429, when its waits would sum past 60 s or run past the default
floor's deadline. A caller's own signal does not expose its deadline, so there
the 60 s budget alone applies. `provider_dispatch_timed_out` also reports how many
waits it contained, so `awaiting_response` can be read correctly.

The budget is per request, not per turn. Chat retries a 429 once after 4 s, so a
rate-limited turn can take about 124 s to fail, plus the provider's own response
time, and a fallback model starts again. D3's 170 s deadline still ends a
supervised turn, so the person never waits longer than that; they then see the
deadline message instead of the rate limit. Left as is: a turn-wide budget has to
pass through the retry, the tool loop and every adapter, the same plumbing as
aborting the provider call (below). The case that prompted D7, a provider asking
for an hour, fails in about 4 s.

A 429 that reaches the person carries no duration. The error classifier used to
say "a few seconds" with `retryAfterMs: 2000`, whatever the provider asked for.

## Alternatives

- **A durable outbox row with a lease for each turn.** This would survive an
  instance dying mid-turn, but it is much larger. The claim's 180 s `STALE_MS`
  already bounds that case. Deferred.
- **Abort the provider call at the deadline.** Needs an `AbortSignal` through
  `dispatchReply`, the tool loop and every provider adapter. The commit guard
  gives the same visible outcome. Deferred.
- **Raise the SPA wait instead.** That does not help a turn that never
  settles, and users already wait 180 s.

## Implementation record

| Part | Where | Test |
|---|---|---|
| D1, D3 | `host/exchange/backgroundTurn.ts`, `host/conversationExchange.ts` | `test/adr1238-background-chat-turn.test.ts`, `test/adr1238-async-turn-deadline.test.ts` |
| D2 | `providers/dispatchProviderTools.ts`, `host/conversationToolLoop.ts`, `host/agentDispatch.ts` | `test/adr1238-provider-failure-logging.test.ts` |
| D2, D3 on the native lane | `aiProviders/aiProvidersHost.ts` `viaNativeToolsLane` | `test/adr1238-native-round-deadline.test.ts` (a never-settling invocation-log read: the deadline fires, no failure record lands, a replay refuses) |
| D3 no late record | `AdapterScope.turnAbandoned`, `host/conversationToolLoop.ts`, `host/conversationExchange.ts` | same file: a provider answer after the deadline writes no result or locator, and the replay refuses (sabotage: drop the check, two records appear) |
| D3 test seam | `providers/dispatchMock.ts` `delayMs` | (used by the e2e deadline test) |
| D4, D5 | `chat/hooks/chatSession/useTurnTransport.ts`, `chat/conversationTransport.ts`, `chat/lib/errorClassify.ts`, `chat/i18n/*` | `useChatSession.integration.test.tsx` (`ADR 1238` cases), `errorClassifyReplyTimeout.test.ts` |
| D6 | `host/instanceId.ts` | `test/adr1238-instance-id.test.ts` |
| D7 | `providers/dispatch.ts` `fetchWith429Retry` | `test/adr1238-rate-limit-wait.test.ts` |

> **ADDED 2026-12-23 (campaign-brief "Read and propose", run eeeb88f1):** a call that brings
> its own signal is recorded the same way as the floor-guarded one. `provider_call_timed_out`
> now names the provider and model, and for a chat call the structured mode, the phase, the
> chunk count and the time since the last chunk. Headers and chunks are counted for every
> chat provider; only Google was counted before, so another provider's stall always read
> `awaiting_response`. A stream that has sent its finish reason is read for at most 5 s
> after its last event, then its connection is released (`provider_stream_left_open`); before, a
> provider that did not close it turned a complete reply into a timeout. Tests:
> `adr1238-provider-timeout-logging.test.ts`, `adr1026-stream-incomplete.test.ts`.
>
> Each refused request made by `ctx.callAI` is now logged too (`provider_call_failed`: code,
> status, the provider's own code words). The structured loop retried a 5xx with only a run
> event to show for it, so the server log had the timeouts and not the 5xx between them. Two
> ways a 5xx was reported as a timeout are closed: an error body that never ends (read for 2 s
> at most), and an `error` sent inside a 200 stream that stays open (every chat provider).
> Tests: `adr0911-provider-refusal-retry.test.ts`.

## Open questions

- [ ] Server-side abort through a host-extension route (D5).
- [ ] Should the deadline also bound the synchronous path? Today the
  synchronous path is bounded by the HTTP request and the CDN ceiling.

> **Added 2026-12-28 (issue 7729): the chat says it is waiting.** A wait of 2 s or more
> before a provider call is sent again is told to the live turn: the 429 wait in
> `providers/dispatch.ts`, and the one retry in `conversationToolLoop.ts` and
> `exchange/dispatchTurn.ts`. The exchange appends
> `openwop-app.conversation.provider-wait` `{conversationId, waitMs, speakerId?}`, a host
> event with a number only. The waiting bubble shows "The AI provider is busy. Trying again
> in N seconds." until the wait is over. It is a side channel (`providers/providerWaits.ts`,
> like `servedModelReports`), so a recorded result is unchanged and a replayed call reports
> nothing. Workflow runs do not show it. The chat loop runs every tool outside the scope,
> so a workflow or an agent evaluation a tool starts cannot report its waits to that chat,
> and the scope ends with the turn.

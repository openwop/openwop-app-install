# ADR 1341 — AI phone answering and booking

Status: Accepted (2026-12-22, user direction: build all planned work). **Going live waits for the outside steps below.**
Requirement: ENG-11 (R4)
Extends: ADR 0109 and 0324 (realtime voice), ADR 0878 (service desk), ADR 1264 (visitor tools)
Paths are under `backend/typescript/src/` unless they start with another top folder.

## Context

The app has realtime voice for signed-in people. It has no phone number that a customer can
call. This ADR makes the host side buildable and testable without a live number, and keeps
every call path closed until the user opens it.

| Need | Existing owner | Use |
|---|---|---|
| Spoken conversation | `features/voice/realtime` (`openSideband`, `resolveAgentToolDecls`, `executeRealtimeToolCall`) | Reuse |
| Agent and prompt | Served agent and `composeRealtimeInstructions` (`features/voice/realtime/routes.ts`) | Reuse |
| Twilio connection and signature check | `verifyTwilioSignature` (`features/connections/inboundWebhooks.ts:513`) | Reuse |
| Number belonging to a client | SMS sender numbers in `features/crm/smsSenderRoutes.ts` | Same number row gains voice |
| Approved answers | D7 in the ADR 1264 addition (approved answers and handover) | Same rule |
| Free times and claiming one | `availableSlots`, `claimSlot` (`features/crm/bookingService.ts`) | Same lock |
| Record of the call, and people | Service-desk ticket | New channel `phone` |

## Decision

1. **D1. A phone line is a setting, not a new feature.** `features/voice/phone/` holds
   `voice:phone-line`: client, number id, agent id, greeting, hours, transfer number, daily
   minutes, status. The voice package owns it because it owns sessions and audio. A chat
   widget row cannot hold it: it is bound to web domains and a page token.
2. **D2. The call.** Twilio posts to one signed inbound route. An unknown number, a bad
   signature, a line that is off or a client over its limit gets a short spoken message and,
   if set, a transfer. The audio stream connects to the existing realtime session through a
   phone transport. Caller audio is never stored.
3. **D3. Disclosure first.** The first sentence, spoken by the host and not by the model,
   says that the caller is talking to an AI assistant for the named business and how to
   reach a person. It cannot be edited away or interrupted into silence: no model audio is
   sent until it has finished. **Recording is not built.** A text transcript is kept only
   when the caller agrees by voice or key press after being asked; otherwise only the
   outcome is kept.
4. **D4. Four tools and no others:** search approved answers, read free times, claim a time,
   and transfer. They are an allowlist on the line, checked by the host. A claim repeats the
   date and time and needs a spoken yes. It then uses `claimSlot`, so it obeys the same
   buffers, holds and calendar checks. Taking card details by voice is refused.
5. **D5. A person is always reachable.** "Person", "agent" or key 0 transfers at once in
   opening hours. Outside them it takes a message as a ticket. Words that signal an
   emergency get a fixed sentence telling the caller to contact the emergency services, then
   a transfer. The assistant gives no medical, legal or safety advice.
6. **D6. Limits.** Ten minutes per call, two calls at once per line and 60 minutes a day by
   default. Limits are claimed before the call connects. The provider's cost is recorded to
   the client's usage.
7. **D7. No outgoing calls.** This ADR adds no way to dial anyone except a transfer to the
   number the client set. Calling leads belongs to LIF requirements and their consent rules.

**Closed by default.** A call is answered only when all of these hold: toggle `voice.phone`
on (default off), `OPENWOP_PHONE_ANSWERING_VERIFIED=true` set by the operator, the line
switched on by a person who confirmed the disclosure text, and the country on the
operator's allowed list (empty by default).

## Matrix

| Row | Answer |
|---|---|
| Feature-package | `features/voice/phone`, inside the voice feature |
| Toggle + admin UI | Sub-toggle `voice.phone`, off, tenant. Settings on the voice page |
| Workflow surface | Event `host.voice.call.ended` with outcome, no transcript |
| Node pack, agent pack | None. It uses the client's chosen agent |
| AI-chat / envelopes | The realtime session is the one voice chat. No second conversation engine |
| Public surface | One signed webhook and one audio socket with a single-use key |
| RBAC + isolation | Settings need `workspace:write`. The client comes from the number, never the call |
| Replay / fork | Calls are not runs. Tool effects are keyed by call id and tool call id |
| Frontend | Line settings, a test call from the browser, calls shown as tickets |

**RFC verdict:** host-only. No wire change.

**Privacy.** The caller's number is personal data on the ticket (`requester.phone`), already
covered by erasure and export. A transcript follows the ticket's life. Caller speech is
untrusted outside text.

## Phases

| Phase | One PR | Done when | Extend | Sabotage |
|---|---|---|---|---|
| P1 | Line settings, signed inbound route, disclosure, limits, hours, transfer, simulated phone transport | A forged signature is refused. No model audio before the disclosure ends. With any switch off, no session opens | `voice-realtime.test.ts` | Start the session before the disclosure |
| P2 | Approved answers, booking and transfer tools; ticket per call | A tool outside the list is refused. No booking without a spoken yes | `voice-realtime.test.ts`, `crm-booking-overlap.test.ts` | Pass the agent's full tool list |
| P3 | Live transport to Twilio, verified on a test number | Runs on the operator's test number and is recorded in the ADR | `voice-realtime.test.ts` | — |

P1 and P2 need no account. P3 needs the steps below. Dependencies: the booking ADR P3,
the ADR 1264 addition P6 and P7, and the number screens in area crm-lifecycle (LIF-09).

## Outside steps, and the user's decision

A phone provider account and number; the provider's voice and streaming terms; advice from
counsel on AI disclosure, call recording and consent for each country. The user decides
whether to offer this at all. Until then nothing here can answer a call.

## Alternatives rejected

- **A complete outside phone-agent service.** It would hold the client's knowledge and
  bookings and bypass our approvals.
- **Recording with a notice.** Rules differ by place. Not recording is the safe default.

## Open questions, with the default taken

1. Keep transcripts? Default: only when the caller agrees.
2. Which countries? Default: none until the user lists them.

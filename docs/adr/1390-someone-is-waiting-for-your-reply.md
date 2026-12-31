# ADR 1390 — "Margaret is waiting for your reply"

**Status:** Accepted, 2026-12-29 · implemented with this ADR
**Issue:** openwop-app#5922 (CasaVoga), the chat-thread notice ADR 1125 left to its own decision
**Surfaces:** `host/replyWaitingNotify.ts`, `host/chatMessageBus.ts`, `routes/chatSessions.ts` (mark read); the inbox's label, icon and preference row
**Depends on:** 0192 D6 (read markers, `@channel`) · 0214 (channel-activity notices, mute) · 1125 (the inbox)
**Wire:** none. One more open notification type, `chat.reply_waiting`.

## Context

ADR 1125 stopped an idle chat from filing itself as a request. Nothing replaced it for the
real case: a person in a shared chat who needs an answer from another person. A human post
tells nobody (ADR 0214 covers agent posts only), and `@channel` moves a badge that is seen
only with the chat list open.

## Decision

**D1. It is sent on the message, never on a step that waits.** Two cases, both in a channel or
group:
- the message addresses `@channel`: everyone else in it;
- the chat is between exactly two people, with no agent in it: the other person.

With an agent in the chat, a plain message may be for the agent, so nothing is sent.

**D2. One notice per person per chat until they open it.** The notice's id is derived from the
person's read marker, so ten messages make one notice. Opening the chat marks it read.

**D3. It is news, in Updates, with a Reply link.** It is not an open request: the host cannot
tell whether an answer was needed or given, and an item in "Needs you" that never closes is
what #5922 reported.

**D4. Mutes apply** before anything is stored: everything, this chat, this type, quiet hours
(ADR 0214 D2). The type has its own row in the preferences.

## Not covered

- **Naming one person** in a larger chat. There is no per-person mention (ADR 0192 OQ-2).
- **Someone reading the chat right now** can still get the notice, and a push, before their
  read marker moves. It is marked read as soon as it does. Agent posts behave the same way.
- **Messages from outside** (a connected channel, a client portal) keep their own paths.
- The stored words are English, as for every notice (ADR 1125, accepted known limit).

## Alternatives weighed

- **Notify on every human message in a shared chat.** Rejected: that is the flood #5922 reported.
- **Put it in "Needs you" and close it when the person replies.** Rejected: "ok, thanks" is a
  reply, and "no answer needed" is not. See D3.

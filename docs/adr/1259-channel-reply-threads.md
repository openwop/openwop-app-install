# ADR 1259 — In-channel reply threads

Status: Accepted (decided 2026-12-19). Not yet built.

Date: 2026-12-19

Amends: ADR 0195 D4 ("threads are Comments in channels"), for channel conversations
only. Builds on: ADR 0126 (team channels), ADR 0154 (channels inside the one chat),
ADR 0192 (identity, mention slugs, read state), ADR 0202 (agent-native channels),
ADR 0214 (channel activity notifications), ADR 0879 (channel integrity and exits),
ADR 0102 (server-stamped `authorSubject`).

> **DECIDED 2026-12-19 (user, release manager session 76):** ADR 0126 is implemented
> as shipped (channel model and membership, gated post and read, the frontend, and
> RFC 0110 presence). In-channel reply threads get a NEW ADR, to be built now. This
> is that ADR.

## Context

Channels today are a single flat feed. The only per-message "thread" is the
**Comments** panel: ADR 0195 D4 mounted `chat/MessageComments.tsx` (ADR 0021,
resource type `chat_message`, resource id `${sessionId}#${messageId}`) under each
channel message. Measured on `origin/main` @ `6fd507557c`:

- `chat/MessageFeed.tsx:586` renders `MessageComments` when the surface passes a
  `commentsContext` (`ChatSidebar.tsx:166,854`).
- A comment is a row in the Comments store, which is org-scoped
  (`features/comments/commentsService.ts:52,307`). It is NOT a chat message.
- So a comment on a channel message gets none of the channel machinery:
  - no live delivery on `GET …/channels/:id/stream` (the chat message bus,
    `host/chatMessageBus.ts:105` `appendChatMessageLive`, never sees it);
  - no `@agent` dispatch (`features/channels/channelAgentDispatch.ts` runs off
    `postChannelMessage`'s result, `routes.ts:280`), so an agent member cannot
    answer in a thread;
  - no mention stamping, unread or mention counts (ADR 0192 D6), mute, edit,
    reactions or tombstones (ADR 0195 D1–D3);
  - no conversation search (`features/conversation-search/searchEngine.ts` reads
    `chat_messages`);
  - it inherits the `comments` toggle and org-scope authz, not channel membership
    (ADR 0195 D4's own "accepted coupling").
- The message row has no parent pointer. `ChatMessageRecord`
  (`backend/typescript/src/types.ts:377`) is `messageId, sessionId, role, content,
  meta, authorSubject, createdAt`; the `chat_messages` table
  (`storage/postgres/schema.ts:236`, `storage/sqlite/schema.ts:237`) matches.
- Every channel post goes through one service function,
  `postChannelMessage` (`features/channels/channelService.ts:450`), which appends
  through the bus and then notifies (ADR 0853 D3).

Slack, Teams, Google Chat and Discord all model a reply thread as **messages in the
same space that point at a root message**, with a reply count and last-reply time on
the root, a side pane for the thread, and an "also send to channel" option. That is
what users of a "team channel" expect, and the Comments panel is not it.

## Decision

### D1. A reply is a chat message with a `threadRootId`

Add one nullable column, `thread_root_id TEXT`, to `chat_messages` (both the
Postgres and SQLite schemas, forward-only migration), and an optional
`threadRootId?: string` to `ChatMessageRecord`. A reply is an ordinary message on
the channel's `sessionId`, appended through the same bus, with `threadRootId` set to
the root's `messageId`.

Rules, enforced in `postChannelMessage` (the one choke-point), never by the client:

- the root must be a message of **the same session** (else 404, uniform with a
  missing message);
- the root must itself be a root: `threadRootId` on a reply is refused (400). Threads
  are one level deep, like Slack and Teams;
- a tombstoned root (ADR 0195) accepts no new replies (409), and its existing
  replies stay readable under the tombstone;
- the posting gates are unchanged: membership, `requireChannelWrite`, the
  announcement policy (ADR 0879 D8), archived channels refuse.
- a new index `(session_id, thread_root_id, created_at)` serves the thread read.

Only `type:'channel'` conversations accept `threadRootId` in this ADR. Group chats
and 1:1 chats refuse it (400). Widening that is open question OQ-4.

### D2. The channel feed shows roots; the thread pane shows replies

- `listChannelMessages` gains a `view` option: `roots` (the default for the channel
  feed: rows with `thread_root_id IS NULL`, plus replies posted with "also send to
  channel", D4) or `thread:<rootId>` (the root plus its replies, ascending,
  paginated with the existing `(created_at, message_id)` cursor).
- Each root row carries a derived summary: `replyCount`, `lastReplyAt` and up to
  three distinct reply authors (for avatars). It is computed in the same query
  (`GROUP BY thread_root_id`), not stored, so there is no counter to drift. The
  `message_count` lesson in `resolveChannelCatchup` (CS-CH-3: a caller-maintained
  counter went stale) is the reason.
- The live stream frame (`GET …/channels/:id/stream`) gains `threadRootId` so an open
  feed bumps the root's summary and an open thread pane appends the reply.

### D3. Agents answer in the thread they were asked in

`dispatchChannelAgentTurns` (`channelAgentDispatch.ts`) passes the post's
`threadRootId` (or, for a root post, nothing) into the `openwop-app.channel.turn`
run inputs. The agent-runner's reply append carries it, so an agent asked in a
thread replies in that thread. The reply still passes
`authorizeRunConversationWrite` (`host/runConversationWrite.ts:85`) unchanged.

For a reply-in-thread turn, the agent's context is **the root plus the thread's
replies** (bounded by the same 50-message cap catch-up uses), not the channel tail.
The agent reads before it writes, using the existing message read; no new tool.

A root post keeps today's behaviour: the agent replies at channel level. Whether an
agent should instead reply to a root post *in a new thread* (Slack's bot default) is
open question OQ-2.

### D4. "Also send to channel"

The composer in the thread pane offers "Also send to #channel". Such a reply keeps
its `threadRootId` and also sets `meta.alsoInChannel = true`; the `roots` view
includes it, rendered with a "replied to a thread" link. This is the Slack and
Teams behaviour and it avoids a second copy of the message.

### D5. Unread, mentions and notifications

- A thread reply does **not** bump the channel's unread count unless it is "also
  sent to channel". Channel unread derives from `messageCount − readMessageCount`
  (`host/conversationReadState.ts:15`), so the derivation counts root-view rows
  only. The read marker shape is unchanged.
- Thread participants (the root's author, anyone who replied, anyone mentioned in
  the thread) get an addressed notification on a new reply through the existing
  ADR 0214 / ADR 0050 emitter. No new fan-out path, and the leak-safe recipient
  filter applies. Per-thread "follow / unfollow" is a phase-3 option.
- `@mention` stamping in a thread works as it does at channel level (ADR 0192 D6),
  because replies go through the same bus.

### D6. The Comments affordance on channel messages

Once threads are on for a workspace, the channel hover bar shows **Reply in thread**
and hides the **Comment** action for channel messages. Comments keep owning
annotation of content (documents, CMS pages, canvases) and keep the `chat_message`
resource for 1:1 and group chats. Existing comments on channel messages stay stored
and readable. Whether to migrate them into threads is open question OQ-1.

### D7. Toggle

A new toggle, **`channel-threads`**, default **OFF**, `bucketUnit: tenant`, a member
of the `team-collaboration` bundle beside `channels`, and only effective when
`channels` is on. OFF ⇒ the composer and hover bar offer no thread action,
`threadRootId` on a post is refused (400 `feature_disabled`), and the feed shows
every message flat (replies already stored appear in place, in time order, with a
"reply to …" quote), so turning it off never hides a message. Turning it on for
production is a separate user decision.

## Replay, fork, erasure and export

- **Replay and fork.** A thread is product state, not run config. The only run-side
  change is that `openwop-app.channel.turn` takes `threadRootId` as a run input. A
  replay reads the recorded input and the reply append stays idempotent on the run
  id, so a replay never posts a second reply or posts to a different place.
- **Erasure.** No new store. `eraseSubjectChatPosts`
  (`host/subjectEraserManifest.ts`, ADR 0879 D6) already tombstones an erased
  person's `chat_messages` rows and redacts `author_subject`; replies are those rows.
  `thread_root_id` is a message id, not a subject key, so it is kept: the thread's
  shape for other people survives, exactly as ADR 0879 keeps thread order.
  `deleteConversationCompletely` (`host/conversationCascade.ts:46`) deletes the rows
  with the session (FK cascade). The derived thread summary is computed, never
  stored, so nothing can outlive an erasure. The manifest needs no new row; P1 adds a
  test that an erased replier's thread replies are tombstoned and the thread summary
  stops naming them.
- **Export.** Chat export includes `threadRootId` on each message so an exported
  channel keeps its threads.
- **No provider call** is added, so no BYOK or egress-guard change. An agent's
  thread reply is an ordinary channel turn on the channel's managed credential.

## Phased plan

| Phase | Scope | Tests and witnesses |
|---|---|---|
| **P1 — storage and service** | The `thread_root_id` column (Postgres + SQLite, forward-only), `ChatMessageRecord.threadRootId`, the D1 rules in `postChannelMessage`, the `roots` / `thread:` views with the derived summary, the stream frame field, the `channel-threads` toggle (OFF). | Route tests: reply appends with the root; cross-session root 404; reply-to-a-reply 400; tombstoned root 409; non-channel conversation 400; toggle off 400; `roots` excludes replies but includes "also in channel"; summary counts and authors; cursor paging in a thread. Erasure test (above). **Sabotage witness:** drop the same-session check and the cross-session test goes red. Run `ci:pg-live` for the migration (ADR 1200). |
| **P2 — thread pane** | `MessageFeed` root summary row ("3 replies · last 2m ago", avatars), a thread side pane reusing `ConversationView`'s feed and composer (no second chat), "Also send to channel", D6 hover-bar swap, deck parity in `TabSession`. i18n ×4. | Component tests per state (empty, loading, error, paged), keyboard and focus (the pane is a labelled region; Escape returns focus to the root), the frontend `npm run build`, `/code-review` and `/ux-review`. |
| **P3 — agents and notifications** | D3 agent-in-thread dispatch and thread context, D5 thread-participant notifications, unread derivation over roots. | Dispatch test: an `@agent` reply in a thread starts a run whose input carries the root and whose reply lands in the thread. Notification test: a participant is notified, a non-member never is. Unread test: a thread-only reply leaves channel unread unchanged. **Sabotage:** drop the run-input pass-through and the agent reply lands at channel level, red. |
| **P4 — rollout** | Turn `channel-threads` on for the demo workspace, then decide production. | A user decision; this ADR enables nothing. |

## Alternatives weighed

1. **Make Comments the thread (keep ADR 0195 D4 and extend it).** Rejected. A comment
   is not a message, so live delivery, agent replies, mentions, read state, search,
   edit and reactions would each need a second implementation over the Comments
   store. That is the parallel-system failure ADR 0126 was written to avoid.
2. **A thread as a child conversation** (a new `type:'thread'` session, linked like
   `branchedFrom`). Rejected. It duplicates membership (a thread must inherit the
   channel's members, private-channel 404s and announcement policy) and splits one
   channel's history across sessions, which breaks search, catch-up and export.
3. **Store the root id inside the message `content` or `meta` JSON.** Rejected. The
   feed must filter replies out and the thread read must select by root, and both
   would need JSON parsing in SQL on every page load. One indexed column is cheaper
   and honest.
4. **Nested threads (reply to a reply).** Rejected, as Slack and Teams reject it:
   one level keeps the pane readable and the summary query simple.

## Open questions

1. **OQ-1. Existing comments on channel messages.** Leave them in the Comments store,
   readable from a "Comments (legacy)" link, or migrate them into thread replies?
   Migration changes their authorship model (org-scoped comment authors to channel
   members) and needs a data decision from the user.
2. **OQ-2. Agent reply placement for a root post.** Keep channel-level replies (today),
   or answer every root post in a new thread (Slack's bot convention)? A
   per-agent setting beside the ADR 0202 response policy is the likely shape.
3. **OQ-3. Follow / unfollow a thread.** Ship in P3, or wait for evidence that
   participant notifications are too noisy?
4. **OQ-4. Group chats.** Threads are channel-only here. Widen to `type:'group'` later?
5. **OQ-5. Thread replies in catch-up.** Should the AI catch-up (ADR 0202 D2) include
   unread thread replies the caller participates in, or only the root view?

## RFC gate

**No RFC.** Every change is host extension: the `/host/openwop-app/channels/*` routes,
the host `chat_messages` store, and a workflow input on the host-owned
`openwop-app.channel.turn`. No run-event type, capability flag, endpoint contract or
normative MUST changes. RFC 0110 presence is untouched. If threads ever have to cross
hosts (a member on another host), that is the same multi-party wire question ADR 0126
already routes to an `openwop` RFC.

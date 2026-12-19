# ADR 1214 — OAuth refresh: a transient failure is retried, not a reconnect

**Status:** Accepted (2026-12-03). David chose D1–D4 in openwop-app-88's session; see
"Decisions record". P1 live (#6624). P3 merged (#6720). P2 in review (#6716).
**Feature:** `connections` (always-on, ADR 0024). Builds on ADR 0024 §4 (refresh) and
ADR 0780 D3.4 (guarded write-back).
**Asked by:** CasaVoga (`casavoga/TODO.md`, QuickBooks): "Ask openwop-app-88 for a retry on
transient refresh failures." Intuit's production review asks whether the app retries failed
auth requests, and CasaVoga answered "No".

## Problem

Today any failed refresh, however brief, tells the person to reconnect.

- `postTokenRequest` (`features/connections/oauthFlow.ts`) throws the same
  `code: 'token_exchange_failed'` for every failure:
  - a network error;
  - a timeout (`TOKEN_REQUEST_TIMEOUT_MS`);
  - a 5xx or 429;
  - a non-JSON body;
  - a real OAuth refusal such as `invalid_grant`.
- `refreshAndWriteBack` (`features/connections/connectionsService.ts`) catches any throw and
  patches the row to `status: 'needs-reconsent'`. It does this even when the current access
  token is still valid: the refresh daemon (`refreshDaemon.ts`, every 60 s) refreshes ahead
  of expiry.
- `needs-reconsent` is sticky, and it fans out:
  - Access Hub counts the connection as broken (`access-hub/summary.ts` `needsReconnect`);
  - the status-changed lifecycle handlers react, for example by marking CRM Gmail syncs
    `needs-reconsent` (`crm/feature.ts`);
  - runs fail with the "reconnect it in Connections" message.

  The only way back is a person reconnecting, for a failure that would have cleared on its own.
- Reconnecting during a provider outage does not help either: the authorization code
  exchange calls the same token endpoint.

## Decision

### D1 — Classify each refresh failure, at the one place that sees the response

`postTokenRequest` adds a classification to its error. The thrown code stays
`token_exchange_failed`, so nothing that reads the code changes. The new field is
`refreshFailure: 'transient' | 'permanent'`.

| Outcome | Class |
|---|---|
| `fetch` threw (DNS, connection reset, TLS) or timed out | transient |
| HTTP 5xx, HTTP 429 | transient |
| OAuth `error` = `temporarily_unavailable` or `server_error`. RFC 6749 defines these only for the authorization endpoint (§4.1.2.1), but Microsoft returns `temporarily_unavailable` from its token endpoint with the action "Retry the request" | transient |
| Non-JSON body on a 5xx | transient |
| OAuth `error` = `invalid_grant`, `invalid_client`, `unauthorized_client`, `unsupported_grant_type`, `invalid_scope`, `invalid_request` (RFC 6749 §5.2) | permanent |
| Any other 4xx, or a 2xx with `ok:false` (Slack) | permanent |
| Non-JSON body on a 2xx or 4xx | permanent |

When in doubt it is **permanent**, which is today's behaviour. The change only stops treating
failures that are known to clear on their own as a revoked grant. That matches the general rule
"client errors should not be retried with the same request; server errors may succeed on
subsequent tries" (AWS Builders' Library).

**Follow-up, not in this ADR:** `invalid_client` and `unauthorized_client` mean this host's
client credentials are wrong. Microsoft's action for `invalid_client` is that "the Application
Administrator updates the credentials". Asking every user to reconnect does not fix that; it
should alert an operator. They stay permanent here, unchanged from today.

> **ADDED in P1 (2026-12-03):** "`fetch` threw" is narrower than the table says. The
> egress guard (`guardedEgressFetch`) throws its own refusals: an invalid or non-https
> URL, a private address (`WebhookEgressDeniedError`, which undici delivers as the
> `cause` of `TypeError: fetch failed`), and a refused redirect. Those are
> configuration, so they stay **permanent**. Only a timeout, or an undici
> `TypeError` whose cause chain holds no denial and no redirect, is transient.

`refreshAccessToken`'s own pre-flight throws stay permanent: `unknown_provider`,
`oauth_not_configured` and `no_token_endpoint`. They are configuration errors, and no retry
fixes them.

### D2 — A transient failure leaves the row `active`

In `refreshAndWriteBack`:

- **Permanent:** unchanged. Patch to `needs-reconsent` and return `null`.
- **Transient:** do not touch `status`. Record the failure on the row, under the same
  generation guard as every other patch (ADR 0780 D3.4):
  `lastRefreshFailure: { at, attempts, reason }`. `reason` is a short closed set:
  `network`, `timeout`, `http_5xx`, `http_429`, `provider_unavailable`. It is never the
  provider's body, and never a token.
  - If the stored access token is **still valid**, return it. The caller loses nothing: the
    daemon refreshes ahead of expiry, so most transient failures happen while the old token
    still works.
  - If it has **expired**, return a typed transient result instead of `null`. The resolver
    then raises the existing `upstream_unavailable` (category `network`) rather than
    `connection_reauth_required`. That tells the run, and the person, that the provider is
    unreachable and the step can be retried, not that the account needs to sign in again.
- A successful refresh clears `lastRefreshFailure`.

> **CORRECTED in P1 (2026-12-03): there is no single resolver that raises
> `upstream_unavailable`.** The broker returns `null` for an unusable credential, and
> each of its ~12 callers (`brokeredEgress.ts`, `connectionInjection.ts`,
> `emailAdapter.ts`, `smtpSend.ts`, `mcpClient.ts`, …) maps `null` to its own
> "no connection" result. `connection_reauth_required` is not raised by the broker at
> all: node packs emit it after a provider 401. So the sentence above described code
> that does not exist. P1 keeps the `null` for an expired token and records the
> difference where callers already ask for it:
> - `credentialStatusFor` returns a new `unavailable` (the row is `active` and has a
>   `lastRefreshFailure`), before the `expired` it used to fall through to;
> - `credentialFixSteps(…, 'unavailable')` tells the person their connection is fine
>   and to try again in a few minutes, instead of the reconnect steps.
>
> Mapping `null` to a typed `upstream_unavailable` in each egress caller is left to a
> later phase. It touches every caller, and the row no longer says "reconnect", which
> was the harm this ADR set out to stop.
>
> `warmRefreshConnection` also reported `needs-reconsent` for any `null`. It now
> returns the row's status after the attempt, so the daemon stops miscounting.

### D3 — One retry layer: the refresher, with capped, jittered backoff

AWS's guidance is to retry at a single point in the stack, because "the retries at each layer
multiply". It also says to cap the backoff, add jitter, and limit the number of attempts
(Builders' Library; Well-Architected REL05-BP03).

- **No retry in the request.** A run step that hits a transient failure gets
  `upstream_unavailable` at once, and the run's own retry policy handles it. That is the one
  retry layer on the run side. Node execution never blocks on a provider's outage.
- **The refresher retries.** For a connection with `lastRefreshFailure`, the daemon waits a
  random time in `[base/2, base]`, where `base = min(60 s × 2^(attempts−1), 30 min)`: about
  1, 2, 4 and 8 minutes, then at most 30 minutes apart. It skips the connection on ticks
  before that.
- **Single-flight stays.** Concurrent resolves still coalesce on one refresh, so a burst of
  run steps cannot multiply the refreshes.
- **Implemented (P1) at two points.** `liveSecretFor` returns the still-valid token (or
  `null`) without calling the provider while `nextAttemptAt` is in the future, and
  `listExpiringOAuthConnections` leaves such a row out of the daemon's due-list.
- **No attempt cap while the failures are transient.** The connection's grant is still
  valid, and backoff bounds the egress to at most four requests an hour per connection. A permanent
  answer ends the retries (D2).

### D4 — When retries do not recover, say so without lying

A transient failure never becomes `needs-reconsent` on its own. The grant was not revoked,
and asking the person to reconnect would send them into the same outage. Instead:

- When work is affected, Access Hub shows the connection as "Can't reach <provider>": the
  stored access token has **expired** and the last **3** attempts were transient failures
  (about 7 minutes on D3's schedule). It names the last failure time and gives a retry action
  that runs a refresh now. It clears on the next successful refresh.
  - Requiring 3 attempts stops one-off blips from flashing the notice.
  - Waiting longer would hide the cause of failing runs: an Intuit access token lasts an hour,
    so QuickBooks runs start failing about an hour after refreshes do.
- This is a derived read of `lastRefreshFailure`, not a new `ConnectionStatus`. The status
  enum and every handler of status changes stay as they are.
- If a later attempt comes back **permanent**, D2's permanent branch runs as usual.

### D5 — Refresh-token rotation: a lost response is not recoverable, and retries do not make it worse

**Intuit's policy:** "if a new Refresh Token is returned, the previous one expires", and using
the old one fails with `invalid_grant` (Intuit, *Refresh Token Expiration and Validity
Policy*). Intuit returns a new refresh token about every 24 hours, so most refreshes return the
same one. A Developer Forum staff reply describes a 24-hour grace period for the old token;
this ADR follows the official policy page, not the forum. RFC 9700 §4.14.2 adds that reuse
of a rotated token can make the server revoke the active one.

**The worst case:** the request reached Intuit, Intuit rotated the token, and the response was
lost to a timeout. No retry can recover that token. The next attempt uses the old refresh token
and gets `invalid_grant`, which is permanent, so the connection goes to `needs-reconsent`. That
is exactly today's outcome, one attempt later. Retrying never makes it worse.

**Mitigations (P1):**
- Write the rotated token back before anything else, as today (RFC 6749 §6: "the client MUST
  discard the old refresh token and replace it with the new refresh token").
- Log `oauth_refresh_invalid_grant_after_transient` when an `invalid_grant` follows a
  transient failure on the same connection. That separates "lost a rotated token" from "the
  user revoked access" in the logs.

**Related, not this ADR:** Intuit announced a 5-year hard limit on refresh tokens
(2025-11-12). The first expiries are in October 2028 for accounting-scope apps, and the
response carries `x_refresh_token_hard_expires_in`. That is a CasaVoga TODO.

### D6 — Rollout: on by default, with an environment off-switch

`OPENWOP_OAUTH_REFRESH_RETRY=off` restores today's behaviour: every failure means
`needs-reconsent`, and the daemon does no backoff. It is set through `scripts/update-env.sh`,
with no redeploy. Default: on. Remove the switch after a clean month in production. A feature
toggle was rejected: ADR 0024 makes connections always-on with no toggle.

### D7 — The RFC 0199 credential gate does not ask the user to authorize during an outage

*Added after the review lane blocked P1 at `d1ce7d95d6` (2026-12-04).* P1 added
`unavailable` to `credentialStatusFor`, and `host/credentialGate.ts` mapped every status
other than `insufficient_scope` and `expired` to `missing`. On a transient failure,
then, a node declaring `auth: oauth2` suspended on a `credential` interrupt with
`reason: "missing"` and a `connectUrl`, which is the "reconnect" prompt D2 exists to
stop. Before P1 it was `expired` plus `connector.auth_expired`, which was wrong in the same way.

**Decision.** An `unavailable` credential fails the step with the retryable
`upstream_unavailable` and raises no interrupt:
- **At the gate:** no `interrupt.requested`, no `connector.auth_expired`, and the
  node fails with `upstream_unavailable`. The run's own retry policy, or the next
  scheduled run, takes it from there. ADR 0862's loop auto-pause already treats
  `upstream_unavailable` as not reconnect-class.
- **On a caller's `authorized` resolve:** still `400 validation_error`
  (`details.field: "resumeValue"`), because RFC 0199 §C.4 pins the code. The message
  now says the provider could not be reached and that re-authorizing is not needed.

**Reading of RFC 0199 §C.2.** It says an advertising host MUST suspend when "(a) no
credential resolves for the run's Subject, provider and scopes" or "(b) the §C.3
refresh has failed terminally". A transient failure is not (b), because it is not
terminal. This ADR reads (a) as "no usable grant exists": a connection whose grant is
valid but whose provider is unreachable has a credential, and none of the closed
`reason` values (`missing`, `expired`, `insufficient_scope`) would be true of it. A
stricter reading of (a) would require an interrupt that can only state a false reason.
The conformance row for §C.2 uses a Subject with **no** credential, so that row is
unaffected. Proposed RFC 0199 clarification, to raise in `../openwop`: "a transient
inability to refresh an existing grant is neither (a) nor (b); the host fails the
node with a retryable error."

Tests: `test/credential-interrupt.test.ts`, the two ADR 1214 D7 cases.

## Alternatives considered

- **An in-call retry loop (2–3 attempts with sleeps).** Rejected. It blocks node execution
  and the browser callback for seconds, and it multiplies load on a struggling endpoint. D3's
  daemon backoff covers the same failures without blocking anyone.
- **A new `ConnectionStatus` (`'degraded'`).** Rejected for now. Every status consumer
  (Access Hub, lifecycle handlers, Gmail sync, connection readiness, notifications) would
  need a decision for it, and the person does nothing different about it. A derived read
  (D4) gives the same information without that blast radius.
- **Retrying only for QuickBooks.** Rejected. The failure is generic (Google, Slack and
  Microsoft time out too), and `oauthFlow.ts` is the one refresh path. A provider-specific
  branch would be the "parallel architecture" this repo forbids.

## Wire / RFC

None. Connections are host internals: `ConnectionStatus` is unchanged, and
`upstream_unavailable` already exists in `observability/errorRecovery.ts`. Nothing is
advertised. No RFC is needed.

> **CORRECTED 2026-12-04 (D7): one wire-visible behaviour changes.** On a node
> declaring `auth: oauth2`, during a provider outage, a host advertising
> `oauth.credentialInterrupt` now emits `node.failed` with `upstream_unavailable`
> where it used to emit `connector.auth_expired` and a `credential` interrupt. No
> shape changes: `upstream_unavailable` is already in the v2 error vocabulary, and
> packs already fail nodes with it. The behaviour rests on the reading of RFC 0199
> §C.2 recorded in D7, and an RFC clarification is proposed there. Nothing is newly
> advertised.

## Security and privacy

- `lastRefreshFailure` holds a time, a count and a closed `reason` enum. It never holds the
  provider's response body (which can echo a token), a token, or an `intuit_tid`.
- Tenant scoping is unchanged. The patch goes through `patchConnection` with the generation
  guard, so a revoke or re-consent during a retry still wins (ADR 0780 D3.4).
- Backoff bounds the egress per connection. The daemon's existing batch cap
  (`REFRESH_BATCH`) still bounds it per tick.

## Implementation plan

| Phase | What | Tests (all in `backend/typescript/test/`) |
|---|---|---|
| P1 | D1 classification in `postTokenRequest`; D2's transient branch in `refreshAndWriteBack`: keep `active`, return the still-valid token, otherwise raise `upstream_unavailable`. `lastRefreshFailure` is written and cleared. D5's log line. D6's switch | A table test over every D1 row, with a stub token endpoint. Each transient outcome leaves the row `active`; each permanent one flips it. An expired token plus a transient failure gives `upstream_unavailable`, not `connection_reauth_required`. With the switch `off`, a transient failure flips the row as today. Sabotages: classify everything permanent (the transient cases go red); classify everything transient (the `invalid_grant` case goes red) |
| P2 | D3 daemon backoff from `lastRefreshFailure`; single-flight unchanged | Fake clock with a seeded random: each attempt lands inside its `[base/2, base]` window, capped at 30 min. A successful refresh clears the record. Sabotage: drop the backoff check (the tick-count assertion goes red) |
| P3 | D4 Access Hub "Can't reach <provider>" derived read (expired + 3 transient attempts), plus a "retry now" action that shares the refresh route's access predicate. Copy in all 4 locales | Summary-derivation test; route authz test (a non-owner can't trigger a refresh); i18n parity |
| P4 | CasaVoga: test against the Intuit sandbox (a forced timeout, a 5xx through a proxy, a revoked grant), then change the Intuit form answer to "Yes" | CasaVoga's own T-checks |

> **CORRECTED 2026-12-09 (P2): the phases above no longer match what shipped.** P1 (#6624)
> also built this table's P2: the D3 backoff gates both `liveSecretFor` and the daemon's
> due-list, with the fake-clock and sabotage tests listed. What P1 left out is the D2
> correction's last step: callers still turned an expired-and-unreachable credential into
> "not connected". David approved that work as P2 on 2026-12-09, and the Access Hub notice
> (this table's P3) as P3, in openwop-app-82's session.

### P2 — callers say "provider unavailable", not "not connected"

- `resolveConnectionCredential` returns `{ unavailable: { connectionId, provider,
  nextAttemptAt? } }` instead of `null` when the chosen row is `active` and carries a
  `lastRefreshFailure`. A refused refresh, a missing secret and every other `null` are
  unchanged. Because it is a new member of the return type, the compiler makes every
  caller handle it.
- `brokeredPost`, `brokeredDerivedPost` and `brokeredFetch` answer a new outcome,
  `provider_unavailable`, without dialling.
- The callers:

  | Caller | Before | Now |
  |---|---|---|
  | `connectionInjection` (injected token) | sent the request without a token | refuses with `upstream_unavailable` (502, `details.service: 'httpClient'`); the tool return is recorded as an error; nothing is sent |
  | `mcpClient` | `mcp_not_connected` | `upstream_unavailable` with `details.service: 'mcp'` (not a gate code, so a retry is allowed); UCP checkout treats it as "definitely not placed" |
  | email (HTTP and SMTP), notification, SMS, Slack | `*_not_connected` | `*_provider_unavailable`; email still releases its idempotency key |
  | WhatsApp (Twilio and Cloud API) | `wa_not_connected` | `wa_request_failed`, with a message that says the connection is valid and nothing was sent; the send key is released |
  | connector invoker | `connector_no_connection` | `connector_provider_unavailable` |
  | ads, warehouse load | `no_connection` | a failure with `provider_unavailable` |
  | Box and other knowledge-source imports | `credential_required` (409, "connect your account") | `upstream_unavailable` (502, `details.service: 'httpClient'`, "still connected; try again") |
  | `credentialStatusFor` | `unavailable` only for the acting user's own row | `unavailable` for whichever row the resolver chose (a workspace or org row too) |
  | image provider key, tax and shipping quotes | fell back | unchanged: they fall back (env key, flat rate) |
  | GitHub PR drift, app-builder publish | `egress_blocked` 502 naming the outcome | unchanged: the outcome name is now `provider_unavailable` |

- `upstream_unavailable` joins the host's `OpenwopErrorCode` union. It is already in the v2
  error registry, which fixes it at HTTP 502 with a required `details.service` (the
  host-service family key), so this is not a wire change.
  > **CORRECTED in review (2026-12-09):** the first P2 head sent it as 503 with only
  > `{ provider }`, which breaks the registered contract (`spec/v2/core/errors.md`: a host
  > MUST answer with the registered status). The review lane caught it. Every raise now
  > uses 502 and `details.service` (`httpClient` or `mcp`), with `provider` alongside,
  > and the P2 test pins both.
- Tests: `test/adr1214-p2-provider-unavailable.test.ts`; P1's
  `test/adr1214-oauth-refresh-transient.test.ts` now expects `{ unavailable }` where it
  expected `null` for the expired case.

### P3 — Access Hub: "Can't reach <provider>" and "Retry now"

Approved by David on 2026-12-09. P2's record, a separate PR, also corrects the phase
table above.

- `unreachableOf(c)` is the D4 derived read. It applies to an `active` `oauth2` row whose
  `expiresAt` has passed and whose `lastRefreshFailure.attempts` is at least 3
  (`UNREACHABLE_AFTER_ATTEMPTS`). `GET /connections` adds `unreachable: { lastFailureAt,
  attempts, nextAttemptAt? }` to such a row, beside ADR 1204's `reconnectBy`. It is not a
  status, so no status handler changes.
- **Retry now is the existing Test action.** `POST /connections/:id/test` already checks
  `authorizeManage` and runs the refresh. A separate route would have needed its own copy
  of that check. The probe now passes `manualRetry`, so it makes a real attempt even while
  D3's backoff runs, but at most once per `MANUAL_RETRY_FLOOR_MS` (15 s), so a click loop
  cannot hammer the provider. A failed attempt still advances the backoff.
- The probe reports `providerUnavailable: true` when no credential came back but the row
  is still `active` with a failure record. The page used to show "needs to reconnect" for
  every failed test. It now says the provider could not be reached and the connection is
  still valid. The row shows a warning chip, "Can't reach <provider> (last tried <time>)",
  and the Test button reads "Retry now". Reconnect is not offered. Copy is in en, es, fr
  and pt-BR.
- Tests: `test/adr1214-p3-unreachable.test.ts` covers the derivation table, three retries
  making three real calls through the backoff, the list field and its clearing, the
  floor, and another member being refused. The frontend case is in
  `ConnectionsManager.test.tsx`.

## Decisions record

David chose each option in openwop-app-88's session on 2026-12-03, from researched options
with a recommendation each. He took the recommended option every time.

| # | Question | Chosen | Rejected |
|---|---|---|---|
| D1 | Which refresh failures are temporary | An explicit list: network, timeout, 5xx, 429, `temporarily_unavailable`/`server_error`; everything else stays a refusal | Everything but `invalid_grant` (retries `invalid_client` forever); no change |
| D3 | Where retries happen | The refresher only, capped and jittered backoff | One extra immediate retry inside the run step (a second retry layer); a sleep-and-retry loop in the request |
| D4 | When the person is told | When work is affected: access token expired and 3 transient attempts | After 24 hours (a day of unexplained failed runs); never (log only) |
| D6 | Rollout | On, with an environment off-switch | Ungated (a misclassification needs a redeploy); an admin feature toggle (against ADR 0024) |

## Sources

- RFC 6749 §5.2, §4.1.2.1, §6 and §10.4: https://www.rfc-editor.org/rfc/rfc6749
- RFC 9700 (OAuth 2.0 Security BCP) §4.14: https://www.rfc-editor.org/rfc/rfc9700.html
- Microsoft Entra, error codes ("Handling error codes in your application"):
  https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes
- AWS Builders' Library, *Timeouts, retries and backoff with jitter*:
  https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter
- AWS Well-Architected REL05-BP03:
  https://docs.aws.amazon.com/wellarchitected/latest/framework/rel_mitigate_interaction_failure_limit_retries.html
- Intuit, *Refresh Token Expiration and Validity Policy*:
  https://help.developer.intuit.com/s/article/Validity-of-Refresh-Token
- Intuit, Authorization FAQ:
  https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/faq
- Intuit, *Important changes to refresh token policy* (2025-11-12):
  https://blogs.intuit.com/2025/11/12/important-changes-to-refresh-token-policy

The Intuit pages render with JavaScript, so their wording above comes from search snippets of
those pages. P4 re-reads them in a browser before CasaVoga changes its answer on the Intuit
form.

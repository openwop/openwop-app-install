# ADR 1204 — Meta sign-in: long-lived tokens, granted permissions, Login for Business

Status: Accepted (P1 and P2 implemented and live; P3 waits on Meta Business Verification, Tech Provider status and App Review)

| | |
|---|---|
| **Feature** | `connections` (ADR 0024). No new feature, toggle or store. |
| **Consumers** | ADR 0953 social publishing (Facebook Page posts), ADR 0952 and 0907 Meta ads, which ride the same `meta-ads` connection. |
| **RFC verdict** | **Host work, no RFC.** The connection-pack shape (RFC 0095) is unchanged: `authFlow: "pkce"` is an existing value. The Login for Business configuration id is host-side operator config, not a pack field. |

## Context

The `meta-ads` connection pack was `authFlow: "manual"`. `oauthFlow.ts` runs consent only for `pkce` providers, so a Meta connection could only be a pasted token. The operator OAuth client panel did nothing for it. Campaign Studio's Page posting (ADR 0953 P1) needs a client to connect their own Pages.

Three Meta facts make the generic OAuth path wrong for Meta (read 2026-11-28 from developers.facebook.com: Facebook Login for Business, long-lived tokens, auth vs data access, Pages API overview):

1. The code exchange returns a **short-lived user token (about 1–2 hours) and no refresh token**. Stored as-is, a scheduled post finds it dead.
2. The token response **does not say which permissions were granted**, and a person can decline each one. `shapeTokenMaterial` then records the *requested* scopes, so the connection could claim `pages_manage_posts` it does not have.
3. A **Business** app signs in with Facebook Login for Business. A login **configuration** (`config_id`) names the permissions in place of `scope`. Data access also lapses 90 days after the person was last active (`data_access_expires_at`).

## Decision

- **D1.** `meta-ads` becomes `authFlow: "pkce"` (pack 1.4.0). The Connect button works once an operator configures the client.
- **D2. A Meta finishing step runs after the code exchange** (`features/connections/metaLogin.ts`, called only for `META_LOGIN_PROVIDERS`). It stays inside the one OAuth owner, so there is no second token path.
  - It exchanges the short-lived token for a **long-lived** one (`grant_type=fb_exchange_token`). The request is POSTed as a form, so the app secret never sits in a URL.
  - It records only the permissions `GET /me/permissions` reports as `granted`.
  - It reads `debug_token` with the app token, and keeps the **earlier** of `expires_at` and `data_access_expires_at` as the connection's `expiresAt`.
  - **What fails the sign-in:** a failed exchange, an unreadable permissions list, or a token `debug_token` calls invalid. The sign-in fails and nothing is stored.
  - **What doesn't:** an unreachable `debug_token` keeps the long-lived token's own expiry.
- **D3. No refresh for Meta.** There is no refresh token, so the authorize request sends no `access_type`/`prompt`. At expiry, the existing refresh sweep (`refreshDaemon.ts`) leaves the connection needing reconnect, the honest state. Page tokens derived from it then fail typed (`no_connection` / `token_invalid`), never silently.
- **D4. Login for Business configuration ids are operator config.** They are stored on the host OAuth client row (`loginConfig: { read?, write? }`, numeric, not secret), set from the admin panel's two optional Meta fields. When one is set, the authorize request sends `config_id` (the read id for a read connect, the write id for the write re-consent) and no `scope`. Without one, it sends the classic `scope` list.

## Alternatives weighed

| Option | Verdict |
|---|---|
| **A.** Keep pasted tokens, with an operator running the long-lived exchange by hand. | Kept for the ADR 0953 sandbox check only (the token lives in that script's environment). Not a client path. |
| **B.** This ADR. | Chosen: one owner, uses the existing expiry and reconnect path. |
| **C.** System-user tokens through Login for Business as a Tech Provider. | The long-term fit for unattended agency posting: client-owned, no 60-day or 90-day lapse. Gated on Meta Business Verification, Tech Provider status and App Review. It lands later as another way to connect beside B (P3), not a replacement. |
| A second Meta app for posting. | Not now. One Business app with a separate posting configuration keeps consent separate. Revisit only if the ads app is ever restricted. |

## Phased plan

| Phase | Scope | Exit |
|---|---|---|
| P1 | D1–D4: pack 1.4.0, finishing step, login config store, route and panel fields | `adr1204-meta-login.test.ts` green and sabotage-witnessed; a real sign-in on the user's Business app records granted scopes and a ≤ 60-day expiry |
| P2 | Warn before the lapse: a connection notice 7 days before `expiresAt` for connections that cannot refresh (Meta), with a Reconnect link | notice fires once per window |
| P3 | Option C: system-user tokens (after Tech Provider approval) | a client-owned token posts with no user-token lapse |

## Implementation record

| Phase | PR | Commit | What landed |
|---|---|---|---|
| P1 | #6394 | e430cdf2d2 (head ffa9def9cb); live at 06bd483863 | `metaLogin.ts` (`finishMetaLogin`, `graphBaseOf`); `oauthFlow.ts` calls it after the Meta code exchange, sends `config_id` when configured and skips `access_type`/`prompt` for Meta; `oauthClientStore.ts` `loginConfig` + `getHostOAuthLoginConfig` + `validLoginConfigId`; PUT `…/connections-oauth-clients/:provider` takes optional numeric `loginConfigRead`/`loginConfigWrite`; admin panel shows those fields for `meta-ads` only (4 locales); pack `meta-ads` 1.4.0 `authFlow: "pkce"`. Tests: `adr1204-meta-login.test.ts` (5) and a panel case. Sabotages (8/8 red): skip the finishing step, record requested scopes, ignore the data-access window, put the secret in the URL, store on a failed exchange, store on an unreadable grants list, drop `config_id`, accept an invalid token. |
| P2 | #6555 | ca833b5468 (head 861a1dfae3); live at 1076c02f57 (v0.24.0) | `expiryNotice.ts`: `processExpiryNotices` runs on the existing refresh daemon tick; candidates are active `oauth2` rows of a provider in `META_LOGIN_PROVIDERS` whose `expiresAt` is in the future and within `EXPIRY_NOTICE_LEAD_MS` (7 days); a `claimOnce` on `(connectionId, expiresAt)` sends it once across the fleet and a reconnect (new `expiresAt`) opens a new window; claims are pruned a day after their window. The notice (`openwop-app.connection.expiring`, priority high, `actionUrl: /connections`) goes to a personal connection's owner, or to `recipientRole: admin` for an org or workspace connection, never a broadcast; its text carries the display name and the date only. The list route adds `reconnectBy` (`reconnectByOf`), and the Connections page shows "Ends <date>" and offers Reconnect on that row (4 locales). Not in the notification-preferences `KNOWN_TYPES` list: unknown types take the defaults (not muted). Tests: `adr1204-p2-expiry-notice.test.ts` (6) and a manager case. |

## Open questions

1. **Does Meta's code exchange accept the PKCE `code_verifier`?** It is sent, as for every `pkce` provider. If the first real sign-in refuses it, set the pack's `pkce: "unsupported"` (the existing RFC 0199 knob), which also stops sending `code_challenge`.
2. **Space- or comma-separated `scope`?** Meta documents both. Moot once a login configuration is set.

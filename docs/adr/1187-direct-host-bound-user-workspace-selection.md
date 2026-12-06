# ADR 1187 — A bound user's request to the direct backend host keeps its shared workspace

Status: Accepted (2026-11-29, user decision: option B; D2 narrowed during P1, see Implementation notes). P1 in review (#6407); P2 in review. Corrects a gap in ADR 1158; extends ADR 0621 D1 rev. 2.

## Context

ADR 1158 lets a request sent straight to the backend host (the streamed
example-data writes, which bypass the `/api` CDN rewrite) carry the active
workspace: `/me/workspaces` on the `/api` origin mints a selection token, and the
direct request presents it in `x-openwop-workspace-selection`. The host takes the
token's workspace in place of the cookie's and re-checks membership. #6405
(ISS-029) extended the same reading to the cookie-only lane.

CasaVoga's acceptance run (ISS-029, R-0277, 2026-11-12, still on v0.22.0) shows
the case neither covers: a Firebase/OIDC user **bound to a durable user**, calling
the direct host with `Authorization: Bearer <ID token>` and no `__session` cookie
there yet. Every shared-workspace example-data clear returns
`409 example_data_workspace_mismatch`.

Measured in `backend/typescript/src/middleware/auth.ts` on `origin/main`:

- The bearer lane learns the durable `userId` **only from a cookie**
  (`boundUserId`, ~1404: `cookieSession?.tier === 'user' && … cookieSession.userId`).
  On a host with no cookie, `effectiveSubject = boundUserId ?? subject` is
  `oidc:<sub>` (~1410).
- After an OIDC bind, membership rows are keyed on `user:<userId>` (comment at
  ~1468). So `isWorkspaceMember(oidc:<sub>, ws)` is false and the selection falls
  back to the personal workspace (~1471). The 1ac455de2 guard then refuses,
  correctly.
- The cookie this request mints carries `userId` only when a cookie already
  existed (~1531: `boundUserId && cookieSession`). So the direct host's cookie
  never learns it either, and the next request repeats the miss.
- Yet the same unbound branch **already reads the durable row**: ADR 0621 D1
  rev. 2 calls `assertPersonalSubjectLive(personalTenant, subject)` (~1432), whose
  authority read returns `PersonalSubjectState`, which includes `userId`
  (`host/sessionAuthority.ts`). The function checks status and epoch and returns
  only `{ epoch }`; the `userId` is discarded.

The failure is closed (no workspace or data leak): the caller is put back in
their own personal workspace and the write is refused. But it makes every
shared-workspace example-data action unusable for bound users on split-origin
deployments. How many users that is on a given deployment is not measured here;
CasaVoga's acceptance account is one.

## Decision

**Use the durable row the bearer lane already reads.** When the bearer lane has no
cookie-borne `userId`, and the read-only personal-tenant read
(`assertPersonalSubjectLive`) returns an **active** row with a `userId`, the
request's canonical subject is `user:<userId>`, exactly as if a bound cookie had
named it:

1. `assertPersonalSubjectLive` returns `{ epoch, userId? }` (the row's id when the
   row is active). No new read, no new store touch: the read already runs on
   this branch on every request.
2. In the bearer lane, `boundUserId` becomes `cookieUserId ?? liveRowUserId`, so
   `effectiveSubject`, `req.userId` and `req.principal` are the canonical ones.
   Membership (`isWorkspaceMember`) and RBAC (`requireTenantWrite`) then see the
   rows the bind re-keyed.
3. The promotion mint may then carry that `userId` on the direct host's cookie,
   with the epoch just validated (ADR 0621 D1 (c) already restricts the mint to
   a `userId` validated on the same request, and this one was).
4. The cookie lane gets the same treatment for an unbound user-tier cookie
   (`assertSessionSubjectLive` → `assertPersonalSubjectLive`), so a cookie-only
   direct request resolves the canonical subject too.
5. Nothing changes when the read returns `null` (never bound: the ADR 0003
   Phase 4 residual stays `oidc:<sub>`), `erased` / `disabled` (still refused,
   401), or the authority is unavailable (still 503, D6).

The selection token is unchanged. It still carries only the workspace, bound to
the personal tenant, and still grants nothing.

## Alternatives weighed

- **A. Put the verified `userId` in the selection token.** The `/api` lane knows
  the `userId` from its cookie and could sign it into the token. Rejected: it
  turns a "which workspace" assertion into an identity carrier, so the token
  would need its own liveness and epoch rules (a token minted before "sign out
  everywhere" would still name the user for up to 10 minutes). It also duplicates
  a fact the direct host can already read, authoritatively, from the durable row.
- **B. Use the durable row already read (chosen).** No new trust surface: the
  identity comes from the verified IdP token plus the users feature's canonical
  row, the same authority the cookie bind used. One existing read, liveness
  checked first.
- **C. Route example-data writes through same-origin `/api`.** Avoids the
  direct host, but the full reseed outruns the ~60 s proxy budget (ADR 0292).
  Chunking by step is possible but makes a client-side fix for a server-side
  identity gap, and other direct-host callers (notifications streams, ADR 1158's
  other consumer) would keep the same gap.
- **D. Leave it.** Ship #6405 alone and document the gap. Rejected by the user
  (2026-11-28) in favour of this design.

## Risks and how they are held

- **Binding on the fly widens `req.userId` for unbound-cookie callers.** It does
  so only when the canonical row for this verified human is active, which is the
  same condition under which a cookie bind would already have named them. A
  row that is erased or disabled refuses the request, as today.
- **Hot-path cost.** None added: the read exists (ADR 0621 rev. 2). The decision
  is to stop discarding a field of its result.
- **A human with two durable rows.** The read is the users feature's canonical
  fold (`resolveSessionSubjectByPersonalTenant`), the same one the bind uses, so
  it cannot pick a different row than the bind would.
- **Epoch.** The mint stamps the epoch returned by the same read, so "sign out
  everywhere" invalidates a cookie minted this way, as it does today for the
  unbound lane.

## Phased plan

| Phase | Change | Tests (red first) |
|---|---|---|
| P1 | `assertPersonalSubjectLive` returns the active row's `userId`; the bearer lane uses it as `boundUserId` when no cookie names one; the promotion mint carries it. | A bound OIDC user, bearer only, no cookie, on a fresh host: `/me/workspaces` with the selection token resolves the shared workspace; a direct `example-data/clear` lands there (today: 409). Sabotage: discarding the returned `userId` reds it. |
| P2 | The cookie lane: an unbound user-tier cookie resolves the same canonical subject. | A cookie minted before P1 (`oidc:<sub>`, no `userId`) with the token resolves the shared workspace. |
| P3 | Regression set. | An erased / disabled canonical row is still 401 on the bearer-only request; an unbound human (no row) stays `oidc:<sub>`; another person's token is still refused; the authority throwing is still 503 and grants nothing. |

Bar per phase: the PR's own tests plus every `auth`, `session`, `workspace` and
`example-data` test file, all ratchets and census tests, backend tsc and
`ci:quick`. Security-shaped: the release manager reads the diff and it ships in
its own train with a Cloud Run deploy.

## Open questions

1. Is there a caller that relies on a bearer-only request staying `oidc:<sub>`
   for a bound human (an audit field, a principal comparison)? To answer in P1
   by grepping `principalId` / `req.userId` comparisons against `oidc:`.
2. Should the direct host's first cookie be minted at all for a bearer-only
   request (today it is)? Out of scope; unchanged.

## Implementation notes (P1, 2026-11-29)

> **CORRECTION to D2 (measured during P1): an active durable row is NOT proof of
> a bind.** The users feature also creates rows lazily, and an unbound human's
> membership rows stay keyed `oidc:<sub>`. The first P1 cut made every active
> row's `userId` the canonical subject, and the full bar went red in 5 files
> (17 tests): a member added as `oidc:<sub>` lost the workspace
> (`adr0979-oidc-spelling`, 403), and a new workspace's owner row was recorded
> as `user:` instead of the `oidc:` spelling the ADR 0774 union expects
> (`adr0778-decide-authority`, `agents-write-authority`). Shipped, that would
> have locked real members out.
>
> **As built:** the row's `userId` becomes the canonical subject ONLY when the
> requested shared workspace does not admit `oidc:<sub>` and does admit
> `user:<userId>`. Those are exactly the rows a bind re-keyed, which is the
> CasaVoga case. In every other case (personal workspace, an `oidc:`-keyed
> member, no selection) the lane is unchanged: `oidc:<sub>`, no `userId` on
> the cookie. D3 holds for that case only: the mint carries the `userId` with
> the epoch the same read returned. This is strictly narrower than D2 as
> written.

- **Open question 1, answered by grep and by the bar.** The principal
  comparisons against `oidc:` (`personalTenantForSubject`, `runOwner.ts`,
  `apiKeyService.ts`, `usersGuards.ts`, the OIDC bind route) are reached
  unchanged, because the lane keeps `oidc:<sub>` everywhere except the case above.
- A first-cut change to the bind route (re-keying on its already-bound branch)
  was dropped. The narrowed lane never names a `userId` on a bind request,
  which carries no selection token.
- P2 (a cookie-only request with an unbound cookie) is unchanged and still open.

## Implementation notes (P2, 2026-11-30)

Built under the same narrowed rule as P1 (user decision, 2026-11-30: build P2).
`assertSessionSubjectLive` on an unbound user-tier cookie already returns the
canonical row's `userId` (P1 changed `assertPersonalSubjectLive`). The cookie lane
now keeps it, and uses it as the canonical subject (`req.userId`, principal) only
when the requested shared workspace (the selection token's, or the cookie's own
`tenantId`) does not admit `oidc:<sub>` and does admit `user:<userId>`. The cookie
is never changed by it: no re-pin to personal in that case, and no mint.

| Test | Red without P2 |
|---|---|
| An unbound cookie (minted with no selection) plus the token runs and clears in the shared workspace; without the token it stays personal; another person's unbound cookie cannot borrow the token | yes (409), sabotage-witnessed |
| A disabled canonical row refuses the unbound cookie (401) and grants nothing | no (regression guard, P3) |

## Not changed

The selection token format; the example-data guard (`requireExpectedSeedTenant`);
membership semantics; the wire (host-internal, no RFC).

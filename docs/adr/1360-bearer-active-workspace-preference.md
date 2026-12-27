# ADR 1360 — A cookieless OIDC bearer resolves its persisted active workspace

Status: Accepted (2026-12-23; the user answered open questions 1–5, relayed by the coordinator; see "Decided" below). Proposed earlier the same day (user decision: option (a)). Extends ADR 0434 Phase 4 and ADR 1158; leaves ADR 1187 unchanged.

Host-internal auth plumbing. It changes how this host resolves the active workspace of a request. It adds no field, header, route or event to the OpenWOP wire, so it needs no RFC.

## Context

The bearer lane in `middleware/auth.ts` (the OIDC branch, around `:1466-1500`) picks the request's active workspace from two sources only:

1. the ADR 1158 selection token in `x-openwop-workspace-selection`;
2. the `tenantId` on a same-identity user-tier cookie.

Otherwise the request lands in the caller's personal tenant, `user:<sha256(iss:sub)[0:32]>`.

The switch route (`POST /host/openwop-app/workspaces/:id/switch`) records the choice server-side (`setActiveWorkspace`, ADR 0434 P4). It also issues a cookie. The recorded preference is read in one place only: when a cookie session is minted at sign-in (`features/users/authRoutes.ts:136`).

So a bearer with no cookie cannot reach a shared workspace through any route:

- `GET /me/workspaces` mints a selection token only when the request is already active in a shared workspace (`routes/workspaces.ts:122`).
- The switch route's only output that a later request can carry is the cookie.
- A deployment or client without cookies never has a cookie to carry.

The case that forced this: the colocated certification companion boots with `OPENWOP_AUTH_DISABLE_COOKIES=true`, because the suite asserts 401 on missing credentials. The RFC 0256 trust-approver legs need one person to:

1. create a run in `default` with their own key;
2. decide its held write while signed in.

The in-process lane does this with an in-process mint (`conformance/run.ts:968`). An external container cannot do it through any route. So all four legs record `blocked` (`NO_PERSON`), and one blocked row denies a bundle under RFC 0168 §E.1.

Other clients hit the same wall:

- a browser that blocks the direct host's third-party cookie (the ISS-029 class);
- any API client that holds an OIDC ID token and no cookie.

The workspace a user switched to is not the one their requests land in.

## Decision

**D1 — Precedence.** In the OIDC bearer lane, the requested workspace is the first of these that is present:

1. the selection token;
2. the same-identity user-tier cookie's `tenantId`;
3. the caller's persisted active-workspace preference;
4. the personal tenant.

The preference is read only when neither a valid token nor a same-identity cookie is present.

It feeds the lane's existing `requested` value: `tokenRequested ?? cookieRequested ?? prefRequested`. The membership block that already decides a token or cookie selection then decides the preference too. There is one membership decision, not a second one beside it (review finding R1). A request that carries a cookie behaves exactly as today. That covers the SPA on `/api`, where the cookie always rides, and a direct-host request whose stale cookie says personal, whose behaviour ADR 1158 already defines.

**D2 — Membership on every request, fail-closed.** A preferred shared workspace is honoured only after the same check the token and cookie get: `isWorkspaceMember(boundUserId ?? subject, ws)`, or the ADR 1187 canonical-row rule. That check runs on every request, not at write time.

- A removed member falls back to their personal tenant on their next request.
- So does a non-member, and so does any error while reading the preference.
- The pref row is never trusted on its own.

When membership fails under every spelling the block tries (D4), the preference is cleared if it still points at that workspace (`clearActiveWorkspaceIfPointingAt`, the ADR 0434 IDN-9 rule), so the next request does not pay for the read again. It is never cleared on a read or membership-check ERROR, only on a definite non-member (R4).

**D3 — Who it applies to.** It applies to the OIDC bearer lane only. There is no separate "session bearer" lane on this host; a session is the cookie lane (R7). The lane is the JWT branch verified by `getOidcVerifier()`, Firebase or a generic issuer. It does not apply to:

- `owk_` developer keys or env API keys. A key belongs to the tenant it was issued in, and it never moves.
- Workload identity (RFC 0154). It binds to its trust root's tenant.
- The anonymous lane, the chat-widget lane, the cookie lane, and the system-site lane.

The cookie lane already reads the same preference at sign-in. It is not changed.

**D4 — Which subject's preference.** The switch route writes the preference under `requireSubject(req)`, the request's RBAC subject. On a cookieless bearer that is `oidc:<sub>`, unless ADR 1187 made the canonical row's `user:<userId>` the subject. The read tries the same spellings in the same order:

1. `boundUserId`, when a cookie names it (D1 makes this case unreachable, but it is kept for symmetry);
2. `oidc:<sub>`;
3. `liveRowUserId`.

The first spelling with a row wins. Membership is then checked under the spelling the ADR 1187 rule would use.

**D5 — Cost.**

- One `workspaces:active-pref` point read (`DurableCollection.get`, a single `kvGet`), plus one `isWorkspaceMember` point read when the row names a shared workspace.
- Only on cookieless OIDC requests with no token. Same-origin SPA traffic pays nothing.
- The read goes through a per-process cache keyed by subject, holding the row or its absence for 30 s and capped at 10,000 entries.
- Every writer of the preference invalidates this process's entry: the switch route, `setActiveWorkspace` from auto-join (`workspaceJoinLedger.ts:189`), `clearActiveWorkspace*`, and the CAT-10 eraser. The invalidation lives inside `activeWorkspacePref.ts`, so no caller can forget it (R5). Another instance may serve the old preference for up to 30 s after a switch, which affects only which workspace a request lands in. Membership is never cached by this ADR (D2), so a revocation takes effect on the next request whatever the cache holds.

**D6 — Audit.**

- One structured log line, `active_workspace_from_pref`, the first time a cache entry is filled with a shared workspace. It carries the subject's hash (PII-hashed by the logger), `workspaceId` and `lane: 'oidc-bearer'`.
- `active_workspace_pref_dropped` when membership fails, with a `reasonCode` from the closed vocabulary in `observability/logReasonCodes.ts` (`not_member`), not free text, which the logger would hash (R8).
- Neither is per request.
- The switch itself keeps the audit it has.

**D7 — Kill switch.** `OPENWOP_BEARER_ACTIVE_WORKSPACE_PREF=off` restores today's behaviour. The default is on, by the user's decision. The switch is read per request, so an env update takes effect without a rebuild.

**D8 — The selection token is unchanged.** It keeps its 10-minute TTL and its rule that it is minted only for an active shared workspace. After this ADR, a cookieless bearer that has switched is active in that workspace, so `/me/workspaces` mints it a token as it does for anyone else.

**D9 — Only a deliberate switch moves a bearer (DECIDED 2026-12-23, open question 1).** The preference row gains `via: 'switch' | 'auto-join'`. The switch route writes `switch`; auto-join (`workspaceJoinLedger.ts:189`) writes `auto-join`. `setActiveWorkspace` takes `via` as a required argument, so a new writer has to say which it is. The bearer lane honours a row only when `via === 'switch'`. A row written before the field existed has no `via` and is not honoured. The first spelling with a row wins (D4) whatever its `via`: an auto-join row under `oidc:<sub>` is not skipped to hunt for a switch row under another spelling. That keeps the read to the same order as D4 and stops two rows from being combined into a choice the person never made. The cookie sign-in lane (`resolveActiveWorkspace`) is unchanged and still honours every row.

**D10 — The operator ensures its own tenant's workspace root (DECIDED 2026-12-23, open question 5).** `POST /host/openwop-app/workspaces/:id/ensure-root`. A host-extension route, non-normative, so no RFC.
- It admits only an env-key principal (`auth.kind === 'env-key'`) that is scoped to exactly one tenant, and only when `:id` is that tenant. Everything else is 403: a signed-in person, an `owk_` key, a wildcard (`*`) key, which has no tenant of its own, and any other tenant id. The refusal carries `reason` `operator_only` or `not_own_tenant` and is logged (`workspace_root_ensure_refused`).
- It is idempotent. It creates the root org (`orgId === tenantId`) and answers 201 `created: true`. A second call answers 200 `created: false` and changes nothing, not even the name.
- It never repairs. An org row under that id that is not a workspace root answers 409 `non_root_org` and is left alone. `ensureWorkspaceRootOrg`'s boot-time repair is not reused, because deleting or rebinding a row from an HTTP route is not this route's call.
- It seeds no member. The operator's authority comes from its lane, not from a row.
  > **CORRECTED 2026-12-23 (P1 tests):** that was wrong, and the route-level case showed it. An env key holds no `host:members:manage` in a workspace-root org it has no row in (`resolveEffectiveAccessDirect` finds no member and answers zero scopes outside demo mode), so the member route answered 403 `forbidden_scope` to the operator right after ensure-root created the root. On CREATE only, the route now seeds the env key's principal (`bearer:<id>`) as the root's owner, exactly as `POST /orgs` already does for an env key (`createOrg` `ownerSubject`). An existing root is never given a row by this route, so a call to `ensure-root` gives the caller no access to a workspace someone else made. That is a statement about this route only.
- A create appends `security.workspace.root-ensured` to the tenant's audit chain, with `actor` and `lane: 'env-key'`.
- There is no check against personal, anon or system-site tenants: a configured key tenant cannot contain `:`, so it can never be one, and a guard against it could not fire.

## Interactions

- **ADR 0434 P4.** This extends that ADR's "follow the subject to other devices" from cookie sign-in to the cookieless bearer. It reuses that ADR's store and its fail-closed resolver. `resolveActiveWorkspace` is extended with the subject spellings of D4 rather than copied.
- **ADR 1158.** Unchanged for a request that carries a token or a cookie. A direct-host request with neither now lands in the user's chosen workspace instead of personal. That is the outcome ADR 1158 wanted for the cookieless case.
- **ADR 1187.** Its canonical-row rule applies to the preferred workspace exactly as it does to a token's.
- **ADR 0621 / 0833 (session liveness).** The `assertPersonalSubjectLive` read runs before this, as today. A disabled or erased account is refused before any preference is read.
- **MFA (ADR 0389).** `refuseIfMfaRequired` runs on the resolved active workspace, as today, so a workspace that requires MFA refuses a non-MFA bearer whether it was reached by token, cookie or preference. The refusal must stay recoverable: the switch route and `/me/workspaces` are MFA-exempt (`auth.ts:171-178`), so the person can still switch back to personal. P1 pins that with a case (R6).
- **Auto-join (`workspaceJoinLedger.ts:189`).** Auto-join writes the preference too, not only a deliberate switch. So on a host with an auto-join workspace, a cookieless bearer of an auto-joined user lands in that workspace from the first request after this ships. A cookie sign-in already lands there today, so the two lanes now agree. Whether that is wanted is open question 1 (R2).
  > **DECIDED 2026-12-23:** it is not. Only a `switch` row moves a bearer (D9), so the two lanes deliberately differ for an auto-joined user who never switched.
- **Erasure (CAT-10).** No change. The row and its eraser exist already.

## Consequences

- A user who switched workspaces lands there on every cookieless client, until they switch back, leave, or are removed.
- For an API script on an OIDC ID token, that is a change: it used to land in personal. The largest population is a bearer-only deployment (`OPENWOP_AUTH_DISABLE_COOKIES`, the hardened posture `authBreakGlass.ts:26` names): there, no route could ever switch, so every existing preference row was written by auto-join or by a cookie-era switch, and those users move on deploy. The CHANGELOG's operator notes say so (R3). The switch back is the same route, and the kill switch restores the old behaviour host-wide.
- **Found in P1 (2026-12-23): on a host with cookies ON, the first bearer request a host sees with no cookie and no token also MINTS a cookie in the chosen workspace.** The lane's existing promotion writes `active` into the cookie it mints, and `active` is now the preference. So a fresh direct host (ADR 1158's split-origin case) starts in the workspace the person switched to, not personal, and keeps it until a token or a switch says otherwise. This follows D1 as written and agrees with the cookie sign-in lane, which already mints into the preference. An explicit same-identity cookie naming personal still wins (R10). `example-data-workspace-scope.test.ts` pins both. Its ADR 1158 / ADR 1187 token-lane cases assumed a fresh direct host resolves personal, so their setup now switches back to personal before using the token.
  > **DECIDED 2026-12-23 (user):** keep it. A cookieless bearer's first request on a cookie-on host mints its cookie in the workspace the person deliberately switched to.
- The certification companion can set up its bound person through real routes:
  1. the operator key adds `oidc:<sub>` to `default`;
  2. the person, as an OIDC bearer, switches to `default`;
  3. the person issues their own key, which lands in `default` with `createdBy` = that person;
  4. the trust-approver legs present that key and the person's bearer, with no selection header and no TTL.

## Prototype (2026-12-23, before any code)

Run with real routes only: `createApp` on `memory://`, cookies off, and the suite's own synthetic issuer serving the bearer's keys. The script is not committed.

| Step | Result |
|---|---|
| `GET /users/me` as the bearer | 200, user `user:6210…`, home tenant `user:3821…` |
| `GET /me/workspaces` as the bearer | 200, only the personal workspace, `active` = personal, no `selectionToken` |
| `POST /orgs/default/members`, operator key, subject `oidc:<sub>` | **404 "Organization not found"** |
| `POST /workspaces/default/switch` as the bearer | 403, not a member |
| `POST /developer-keys` as the bearer | 201, the key's `tenantId` is the **personal** tenant, `createdBy: oidc:<sub>` |

This confirms the Context section: a cookieless bearer stays in its personal tenant, and so does its key.

It also found a second blocker that D1–D8 do not remove. On a fresh boot the `default` tenant has **no workspace-root org**:
- `loadOrgOwned` 404s the member route (`routes/accessControl.ts:326`);
- the switch route 404s on `getWorkspace` (`routes/workspaces.ts:168`);
- no feature declares `default` as a default org (`featureDefaultOrgs.ts`), so nothing provisions it at boot.

The in-process lane never hit this because it writes the member row directly. So P2 needs a way for `default`'s root to exist on the companion boot. See open question 5.

## Alternatives

- **(b) The switch route returns a selection token in its body.** Smaller. But the token's 10-minute TTL ends well before a full certify run reaches the trust-approver file, and the suite reads the header once, from env. That would need a suite change.
- **A conformance-only seam that mints a selection.** A new seam would need an RFC, and it would witness a path production never takes.
- **Cookies on in the companion boot.** The suite's 401 assertions need them off (`conformance/run.ts:508`).

## Phases

> **CORRECTED 2026-12-23 (on acceptance):** the phases below fold in R1–R10 and the five decisions. P1's tests moved to ONE existing file: `test/auth-oidc.test.ts` mounts the bare middleware with no persistence and no routes, so it cannot observe a switch, a member or a key. The original text is kept under it.

- **P1 — the lane and the route** (one PR).
  - `activeWorkspacePref.ts`: `via` on the row (D9), required on `setActiveWorkspace`; `readDeliberateActiveWorkspace(spellings)` with the 30 s / 10k cache (D5), invalidated inside the module by every writer: set, both clears and the CAT-10 eraser (R5); the kill switch reader (D7).
  - `middleware/auth.ts`: the preference feeds the existing `requested`, so the one membership block decides it (R1). It is read only with no token and no same-identity cookie, so an explicit personal cookie wins (R10). A definite non-member under every spelling clears the row; an error never does and lands personal (R4). The two log lines, with `reasonCode: 'not_member'` (R8, D6).
  - `routes/workspaces.ts`: the switch writes `via: 'switch'`; the ensure-root route (D10). `workspaceJoinLedger.ts`: auto-join writes `via: 'auto-join'` (R2, D9).
  - Tests: route-level, `createApp` with cookies off and a real OIDC issuer, in the existing `test/active-workspace-pref.test.ts` (R9; the test-file cap is full). Cases: a deliberate switch moves the bearer and its self-issued key lands in the workspace; the key lane never moves; a removed member falls back and the row is dropped; an auto-join row never moves a bearer; a selection token outranks the preference; the kill switch; an MFA workspace refuses and the way back stays open (R6); ensure-root's refusals, idempotence, single audit entry and 409.
  - Witnesses (sabotage): skip the membership check for a preference (a removed member still resolves in); honour an auto-join row; read the preference before the token; ignore the kill switch; admit a non-operator to ensure-root.
- **P2 — the companion driver** (one PR). In `scripts/release-conformance.sh`'s certify path, through real routes only: the operator ensures `default`'s root (D10); adds `oidc:<sub>` as a member; the person, as a bearer on the suite's harness issuer, switches to `default`; the person issues their own key; then the second principal. The companion's `oidc` lane lists `OPENWOP_TEST_OIDC_ISSUER_URL`. The existing boot guard, which makes a production service exit when any `OPENWOP_TEST_OIDC_*` variable is set, keeps that impossible in production, and P2 pins it with a case. It also fixes the stale `deploy.sh` claim in that script's header (`:16-18`).
- **P3 — the colocated cut.** Zero blocked rows bundle-wide, and executed-pass on all six `openwop.requirement.0256.*` ids, before anything is signed. Nothing is uploaded or published.

Original text (2026-12-23, Proposed):

- **P1.** The lane change, the cache, the kill switch and the log lines. `activeWorkspacePref.ts` gains a raw, cached `readActiveWorkspacePref(spellings)`; `resolveActiveWorkspace` (cookie sign-in) is not duplicated. Tests are route-level (`createApp` + `listen`, a bearer with no cookie) in the existing `test/auth-oidc.test.ts` and `test/active-workspace-pref.test.ts`, no new file (R9). Witnesses:
  - a removed member still resolving into the workspace (sabotage: skip the membership check);
  - a key-lane request moving tenant (sabotage: read the preference on the key lane);
  - precedence (sabotage: the preference read before the cookie).
- **P2.** The companion-lane driver in `scripts/release-conformance.sh`'s certify path, through real routes only. It also fixes the stale `deploy.sh` claim in that script's header (`:16-18`). The companion's `oidc` lane lists `OPENWOP_TEST_OIDC_ISSUER_URL`, as the suite's harness claim requires. The existing boot guard, which makes a Cloud Run service exit when any `OPENWOP_TEST_OIDC_*` variable is set, keeps that impossible in production, and P2 pins it with a case.
- **P3.** The colocated cut. Zero blocked rows bundle-wide, and executed-pass on all six `openwop.requirement.0256.*` ids, before anything is signed.

## Open questions

All five were answered by the user on 2026-12-23 (relayed by the coordinator). The original questions stay, each followed by its decision, so the reasoning trail survives.

- [x] 1. Honour a preference that auto-join wrote, or only one written by a deliberate switch? Honouring all keeps the bearer and cookie lanes consistent. Honouring only switch-written ones needs a `via` field on the row; rows written before that field exist would read as auto-join. (R2; user's call.)
  > **DECIDED 2026-12-23 (user):** only a DELIBERATE switch counts. A preference written by auto-join is not honoured, and a case pins that. Implemented as D9 (`via` on the row).
- [x] 2. Default on (the user's decision) vs off for one release on bearer-only adopters. (R3)
  > **DECIDED 2026-12-23 (user):** default ON everywhere. The kill switch (D7) stays. D9 narrows R3's population: only users who deliberately switched move on deploy, and on a bearer-only deployment no one could switch before this, so no existing row there is a `switch` row.
- [x] 3. A direct-host request whose stale cookie names the personal tenant still wins over the preference (D1). That keeps ADR 1158's defined behaviour; ranking the preference above an explicit personal cookie would fix more ISS-029 cases but changes a lane this ADR otherwise leaves alone. (R10)
  > **DECIDED 2026-12-23 (user):** an explicit personal cookie still beats the preference, as D1 is written.
- [x] 4. Cache TTL 30 s: confirm against the switch UX across devices.
  > **DECIDED 2026-12-23 (user):** 30 s is fine. Membership is never cached.
- [x] 5. How does `default` get a workspace-root org on the companion boot, through something production also runs? Candidates:
  - (i) an operator route that ensures the root org of the operator key's own tenant;
  - (ii) a boot-time ensure for the env-key tenant;
  - (iii) a declared default org for the companion distribution only.

  Each is host-only and needs no RFC. Each changes what exists on a fresh boot. This is the user's call, from the prototype.
  > **DECIDED 2026-12-23 (user):** (i), a NEW operator-only route that ensures the root org of the operator key's OWN tenant: idempotent, audit-logged, refusing non-operator callers and any other tenant, with route-level cases including the refusals. Implemented as D10.

## Review (architect, software + security tracks, 2026-12-23)

Folded in above; listed here so the reasoning trail survives.

| # | Sev | Dimension | Finding | Fold-in |
|---|---|---|---|---|
| R1 | HIGH | Boundaries | A separate preference branch would be a second membership decision beside the token/cookie block (`auth.ts:1488-1499`), and two copies of an authorization rule drift. | D1: the preference feeds the existing `requested`; one block decides. |
| R2 | HIGH | Security / behaviour | The preference is not only a deliberate choice: auto-join writes it (`workspaceJoinLedger.ts:189`). | Interactions + open question 1. |
| R3 | HIGH | Compatibility | Bearer-only deployments could never switch, so all their rows are auto-join or cookie-era; those users move on deploy. | Consequences + CHANGELOG note + open question 2. Kill switch D7. |
| R4 | MEDIUM | Failure modes | Clearing on a failed check must not happen on an error, or a storage blip deletes a real member's preference; and must try every spelling first, or a bound user's row is cleared by the `oidc:` miss. | D2 wording. |
| R5 | MEDIUM | Data integrity | A cache invalidated only by the switch route serves a cleared or erased preference for 30 s on that process. | D5: invalidation inside the module, on every writer. |
| R6 | MEDIUM | Security / UX | A preference into an MFA workspace refuses a non-MFA bearer on every non-exempt route. | Interactions: switch and `/me/workspaces` stay exempt; P1 case. |
| R7 | LOW | Clarity | "Session bearers" names no lane on this host. | D3 wording. |
| R8 | LOW | Observability | A free-text drop reason is PII-hashed by the logger and unreadable. | D6: `reasonCode`. |
| R9 | MEDIUM | Testability | Workspace resolution is only observable at the HTTP boundary; the test-file cap is full. | P1: route-level cases in two existing files. |
| R10 | LOW | Behaviour | An explicit personal cookie outranks the preference. | Open question 3. |

Passes: no route or namespace added (the switch route and the store exist); membership stays owned by `accessControlService`; the store stays owned by `activeWorkspacePref.ts`; API keys, workload identity, anon, widget and system-site lanes are untouched; no wire change (no RFC); replay/fork unaffected (a run's tenant is fixed at creation).

# ADR 0517 — The BYOK active-config binding is durable, server-owned, and honest about why it is missing

Status: implemented

## Context

A user reported that their Google API key "won't stay saved" — they had entered it
several times, and periodically the chat asked again. The Secrets Vault told the
real story: **seven** `byok:google:<epoch-ms>` rows for one workspace, minted
2026-06-21, 06-22, 06-30, 07-08 (twice), 07-15 and 07-29. Gaps of 1, 8, 8, 0, 7 and
14 days — re-prompts on *return after a break*, not random churn.

The keys were never lost. Every one of them was still on the server, encrypted, in
the right tenant. What was lost was the **pointer** to which key to use — and the
app could not tell the difference between "lost the pointer" and "never had a key".

Three independent defects composed into the symptom.

**1. The pointer was browser-local.** `useBYOKConfig.ts` kept the active
`{provider, model, credentialRef}` in a bare `localStorage` key,
`openwop-app.byok.activeConfig`. It did not go through `platform/storage.ts`'s
subject-scoping and it never reached the backend. The file's own header admitted
the gap — *"Persisted to localStorage (Phase 1; Phase 2 moves to BE-backed user
prefs)"* — and Phase 2 was never built. A second browser, a second profile, a
private window, cleared site data, or Safari ITP's 7-day eviction of `localStorage`
for a site not recently visited all drop the pointer while the key sits untouched
server-side.

**2. Validity was inferred client-side, and failed closed onto the wizard.**
`ChatTab` gated on `!config || !isValid`, where `isValid` was
`storedRefs.includes(config.credentialRef)` and `storedRefs` came from
`GET /byok/secrets` — scoped to `req.tenantId`, the **active** tenant. The session
cookie lives 24h with a 6h sliding refresh (`cookieSession.ts`); past that,
`middleware/auth.ts` mints a fresh `anon:<sid>`. That request **succeeds** and
returns `[]`, so the `isLoading || error` gate never fires and the surface falls
straight through to the wizard. A workspace switch does the same. The user is shown
"Add your Google API key" — with the anonymous *"Try it free by creating an
account"* upsell above it, which is itself the tell that they had been logged out.

**3. The wizard could only mint, never adopt.** `KeyEntry.tsx` computed
``byok:${provider.id}:${Date.now()}`` unconditionally. `BYOKWizard` could see
`storedRefs` and never consulted them. So every false prompt created a *new* secret
instead of re-binding one that was right there — which is how seven accumulated.

Each defect alone is survivable. Together they form a loop: lose the pointer →
be told you have no key → store a duplicate → lose the pointer again.

`OPENWOP_BYOK_EPHEMERAL` was **not** involved; ephemeral mode would have persisted
nothing at all, and seven durable rows disprove it.

## Decision

**The pointer lives where the key lives, the server owns the verdict, and every
reason the chat might lack a binding gets its own honest surface.**

Four changes, one per defect plus the honesty fix:

- **A. Adopt before asking.** When the picked provider already has a stored key,
  the key step offers *"Use my saved key"* as the primary action. Re-asking for a
  credential the workspace already holds is the failure, not the fallback.
- **B. Deterministic refs.** Keys are stored under `byok:<provider>` — or, when the
  workspace already has a ref for that provider, under *that* ref. A deliberate
  replacement **overwrites** the row the chat is bound to instead of orphaning it.
- **C. Server-owned pointer.** A new per-tenant durable row
  (`host:chatByokConfig`) behind `GET/PUT/DELETE /v1/host/openwop-app/byok/active-config`.
  `localStorage` is demoted to a first-paint cache and a one-way migration source.
- **D. Name the actual cause.** The hook returns a `BYOKStatus`
  (`loading | ready | needs-key | session-expired | error`) instead of a boolean.
  A lapsed session renders a *"Your session ended — your API key is still saved"*
  card with a sign-in action; an outage renders the backend status card. Neither
  can reach the wizard.

The governing invariant: **`needs-key` is reserved for a workspace that genuinely
has nothing to bind.** Never a failed request, never a lapsed session, never while
a usable key sits in the store.

### Why the server owns `valid`

The SPA re-deriving validity from a ref list is defect 2 restated. Any transient or
scope-related absence of the ref reads as "no key". `GET /byok/active-config`
therefore returns a server-computed `valid` (does the bound secret still resolve?)
and `anonymous` (is this an `anon:` tenant?). The client renders that verdict; it
does not compute one.

### Why not just extend the session cookie

Tempting, and wrong. A longer TTL reduces the *frequency* of defect 2 without
touching defects 1 or 3, weakens a security control to paper over a UI bug, and
still leaves a logged-out user staring at a key prompt. The 24h/6h posture stays.

## Alternatives weighed

| Option | Why not |
| --- | --- |
| Subject-scope the `localStorage` key via `platform/storage.ts` | Fixes cross-user bleed on a shared browser, not cross-*device* loss. The pointer is still one browser away from gone. |
| Derive the binding implicitly (newest key wins, no pointer) | Silently changes provider/model under the user when they hold several keys. A binding is a user choice and must be recorded. |
| Reuse `host:headlessAiDefault` for the chat binding | Different lifecycle and different meaning — the headless default is an operator-set fallback for non-conversational ops (ADR 0110). Overloading it couples two unrelated policies. |
| Extend the session cookie TTL | See above — treats the symptom, weakens a control. |
| Auto-delete the duplicate rows on migration | Deleting user credentials without asking is not a migration. The duplicates are inert; ADR 0499's guard now protects the *bound* one. Cleanup stays a deliberate operator action in the vault. |

## Trade-offs accepted

- **One extra round trip** on chat mount (`GET /byok/active-config` alongside the
  existing `GET /byok/secrets`, issued in parallel). Weighed against the
  rate-limit fan-out concern in `middleware/rateLimit.ts`: it is two parallel reads
  on a surface that previously did one, on mount only, and the wizard adds none
  (it is handed `storedRefs` by its caller).
- **The client still keeps a cache.** Removing it entirely would flash a wizard
  before the round-trip lands — reintroducing the exact scare this ADR exists to
  stop. The cache is seed-and-migrate only; it is never an authority, and a
  disagreement always resolves to the server.
- **Two copies of the ref-matching rule** (`host/chatByokConfig.ts#refsForProvider`
  and `useBYOKConfig.ts#refsForProvider`). Deliberate: the server *enforces* the
  binding, the client only *proposes* one. Both are test-pinned to the same cases,
  including the `byok:google` vs `byok:google-vertex` boundary.

## Implementation record

| Phase | What | Where | Test |
| --- | --- | --- | --- |
| A | Wizard offers an existing key | `byok/KeyEntry.tsx`, `byok/BYOKWizard.tsx` | `byok/__tests__/KeyEntry.reuse.test.tsx` |
| B | Deterministic / overwriting refs | `byok/KeyEntry.tsx` | same |
| C | Server-owned pointer + migration | `host/chatByokConfig.ts`, `routes/byok.ts`, `byok/lib/byokClient.ts`, `byok/lib/useBYOKConfig.ts` | `test/byok-active-config-route.test.ts`, `byok/lib/__tests__/byokConfigResilience.test.ts` |
| D | Per-cause surfaces | `chat/SessionExpiredCard.tsx`, `chat/ChatTab.tsx` | `chat/__tests__/ChatTab.byokStates.test.tsx` |
| E | Wait for auth; heal on re-auth (added 2026-08-03) | `byok/lib/useBYOKConfig.ts` | `byok/lib/__tests__/byokConfigResilience.test.ts` |

**Phase E — why fix D was not yet enough.** Shipping D revealed that the
`session-expired` card, while far more honest than the wizard, still fired more
often than the facts warranted. Two causes, both timing:

- The hook read the binding during the boot window, racing
  `reconcileRestoredSession` (ADR 0434 Phase 2), which silently re-promotes the
  backend session from Firebase's restored ID token. The backend answered for
  whichever session existed at that instant, so a returning user could be told
  their session had ended a beat before it was restored.
- Nothing re-read on an identity change, so when the restoration did land it
  changed nothing on screen. Clicking sign-in was the only way out of a card the
  user no longer needed.

So the hook now gates on `useStorageSubject()` (the app's canonical settled
signal, with its own 5s watchdog), re-reads whenever the identity changes, and —
when the backend says `anonymous` while the auth layer says `user` — waits once
for the handshake instead of believing the earlier answer. The grace is a single
bounded retry: if re-auth genuinely failed, the sign-in card is the honest answer,
not an indefinite spinner.

**This is why the 24h session TTL was left alone.** The instinct was to lengthen
it, or build a refresh-token path. Neither was needed: the refresh path already
existed and worked; the BYOK surface simply was not wired to wait for it or react
to it. Lengthening the cookie would have weakened a security control to paper over
a missing subscription.

Cross-cutting registrations, each required by an existing tripwire:

- `registerCredentialRefConsumer('host:chatByokConfig')` — ADR 0499. Deleting the
  key the chat is bound to now 409s with *"active chat binding"* instead of
  silently orphaning it. Pinned in `test/adr0499-credential-ref-integrity.test.ts`.
- `host:chatByokConfig` recorded `REVIEWED_EXEMPT` in
  `test/subject-erasure-coverage.test.ts` — ADR 0464. The row is workspace config;
  it deliberately carries **no** actor field (unlike its `headlessAiDefault`
  sibling), so "no-subject" is literally true rather than an approximation.

Migration is automatic and needs no operator step: on first load after deploy the
hook finds a `localStorage` binding, confirms the ref against the workspace's
stored secrets, and PUTs it. Users whose pointer names a historical
`byok:<provider>:<epoch-ms>` ref keep that exact key — adoption matches both ref
shapes precisely so no one is stranded.

## Eligibility reporting follow-up (2026-10-08)

The server-owned verdict also carries `signInRequired` for a managed binding on a
host that requires anonymous callers to sign in (ADR 0711 reporting seam). GET
and successful PUT report the same effective-binding verdict. A successful
own-key save updates the hook immediately from PUT; a failed save retains the
prior state. Clearing a chosen binding re-reads the effective default rather
than assuming `needs-key`. The browser does not infer the host's sign-in posture.

Regression evidence: `active-config-sign-in-required.test.ts` covers stored
managed and own-key bindings; `byokConfigResilience.test.ts` covers own-key save,
clear-to-default, failed save, and older servers omitting the new field.

## Open questions

1. ~~**The existing duplicates.** … Should the Keys page surface a "you have N
   unused keys for this provider" affordance so cleanup is discoverable without
   being automatic?~~ **CLOSED (2026-08-03).** Shipped with ADR 0518: a provider
   section holding more than one key now names the ref the chat is actually bound
   to and states that the rest are inactive and safe to remove. When the binding
   cannot be read it says so rather than guessing — naming the wrong key as "in
   use" would invite deleting the live one. Auto-deletion remains rejected for the
   reason in the alternatives table.
2. ~~**Refs remain per-tenant, so a workspace switch still shows a different
   binding.** That is correct behaviour (keys are workspace property), but the
   `session-expired` card does not currently distinguish "you switched workspace"
   from "you were logged out".~~

   **CORRECTION (2026-08-03, while implementing ADR 0518).** This question was
   based on a misreading of the code I had just written, and there is nothing to
   fix. `session-expired` is gated on `envelope.anonymous`, and a workspace switch
   is *not* anonymous — it resolves to a different signed-in tenant. So a switch
   falls to `needs-key` (the honest wizard for a workspace that genuinely has no
   key), and the expired card is unreachable from that path by construction. The
   open question was never real; it is recorded rather than deleted because the
   reasoning trail is the point.


## BYOK-1 correction — Keys-page labels in chat adoption (2026-11-05)

The existing-key adoption policy above was incompletely implemented: both chat
helpers matched only wizard-owned `byok:<provider>[:<suffix>]` refs. The Keys page
stores labeled refs as `<provider>:<slug>`, so a valid workspace key appeared in
Keys while Chat asked for it again. Adoption now also accepts an exact provider
name and its colon-labeled refs. The canonical `byok:<provider>` preference and
existing ordering remain unchanged; an existing binding is never overwritten just
because another candidate is present.

Both namespaces retain exact-or-colon boundaries. Hyphen names remain outside
automatic chat adoption because they can identify another provider (for example
`google-vertex`); the broader dispatch naming helper must not be reused here in a
way that silently captures those names. This correction does not change the
dispatch ladder, tenant scope, membership/write authority, stored-secret
existence/resolution checks, managed/subscription handling, wire contracts or
replay behavior. It extends the existing BYOK owner and host-local adoption seam;
no new RFC or credential storage path is needed.

Focused regressions exercise the actual Wizard and KeyEntry saved-key action,
helper candidate selection, member refusal, and real local HTTP binding/readback
with a same-ref foreign-tenant refusal. Build/full integration gate and deployed
acceptance remain required through the normal release train.

### Correction — 2026-11-10, landed 2026-12-01: an unsupported saved binding is not a missing key

*Codex's correction (4acb6138e4, with tests 610986676d, a42ba142cf, 54842941d5 and fixtures
d6a0ef5e79), rescued and re-implemented on main.* A saved binding whose provider this build's
catalog does not know (a newer server, or a removed provider) used to be either rendered as
ready, or, with no server vouch, dropped to `needs-key`, where the first-run wizard's save
replaced the user's newer choice. It is now a distinct status, `unsupported-config`:

- the hook never heals it (no PUT), never caches it, and remembers it across a later
  background refresh that has no server pointer;
- the full chat shows an explanation instead of the wizard; choosing a different provider is
  an explicit action, and that `setConfig` replaces the binding;
- the embedded chat shows the same explanation and routes to the chat to manage it.

Only `ChatTab` and `EmbeddedChatPanel` consume the hook, and neither renders a conversation in
this state, so no chat dispatch path (voice, boardroom, convene, clarifications) can receive the
unsupported binding. Codex's per-dispatch gating was built on the "auth scope snapshot" API,
which was dropped in the rescue, and is not carried. Witnesses: `byokUnsupportedConfig.test.ts`
(4 cases; all red without the guard) and `ChatTab.byokStates.test.tsx`.

### Correction — 2026-12-16: choosing among several saved keys

*Reported on a white-label build.* A workspace held two Anthropic keys,
`anthropic:casavoga` (no credit) and `anthropic:casa-voga-api-key` (funded, added
from the Keys page). The wizard's key step offered one "Use my saved key" button
bound to `preferredRefForProvider(...)`, which is `refsForProvider(...)[0]`. That
was the unfunded key by reverse lexical order. Nothing else in the app bound the
chat to another stored ref, so every chat turn was refused by the provider. Fix A
above ("adopt an existing key") was right for one key. With several keys it
silently chose for the member.

- **Wizard key step.** When the picked provider has two or more saved refs
  (`savedRefChoices`: `refsForProvider`, plus the bound ref when it names the
  provider), the step shows a select of ref names, never values. It is pre-set to
  the bound ref when that ref belongs to the provider, and otherwise to the
  preference above (`initialSavedRef`). "Use my saved key" binds the chosen ref.
  "Replace key" stores into the chosen ref, so fix B's rule against duplicate rows
  holds. With one ref the step is unchanged. One deliberate widening: a bound
  hyphen-labelled ref (`anthropic-old`, named by the same whole-catalog rule the
  Keys page groups by) is offered even though automatic adoption above never
  picks one, because the member chose it. If it is the only match, the step now
  offers it, and "Replace key" overwrites it rather than minting `byok:<provider>`.
  If the saved list refreshes while the step is open and drops the chosen ref,
  the step falls back to the current preference and never acts on the stale ref.
- **Keys page.** Each provider row gets a "Use for chat" action and a "Chat key"
  indicator. The action PUTs the same server-owned binding
  (`/host/openwop-app/byok/active-config`), keeps the bound model when the
  provider is unchanged, and otherwise uses the provider's recommended model. It
  is offered only with `useByokWriteAccess()`; members see the indicator only.
  While the binding cannot be read, neither the action nor the indicator is
  shown. "Unknown" is not "none", and binding then could reset the live key's
  model. The action's accessible name begins with its visible text
  ("Use for chat: <ref>", WCAG 2.5.3).
- **Scope, stated honestly.** The binding is per workspace (`host:chatByokConfig`
  is keyed by `tenantId`; route writes are `requireByokManage`). There is no
  per-member chat key, so the UI says "this workspace's chat".
  `setChatByokConfig` already accepts any stored ref that resolves in the
  caller's scope, so no backend, wire or replay change was made.

Witnesses: `frontend/react/src/byok/__tests__/BYOKPickSavedKey.test.tsx` covers
the picker shown for two refs, the bound ref pre-selected, the second ref
binding, a replacement stored under the chosen ref, one ref unchanged, and the
Keys-page action binding and moving the indicator with members refused. It also
covers the stale-choice fallback, the recommended model sent when the chat uses
another provider, and no action while the binding is unread (the last four were
added after the independent review). The
existing `KeyEntry.reuse` and `BYOKWizard.savedLabels` cases are unchanged.

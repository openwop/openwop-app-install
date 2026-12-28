# ADR 1171 — Browser storage: declared prefixes and the sign-out sweep

Status: Accepted (2026-11-27). Phase P1 implemented in the PR that carries this
ADR. Data A+ plan Wave 2, WS7.

Signing out removes server-backed caches and references from the browser;
browser-only data (prompts, drafts, open tabs) stays, scoped to its owner. Keys built at
runtime from a prefix are declared in the existing storage registry with a data
class, a ratchet holds the number of modules that touch browser storage
directly, and the sweep runs on sign-out and on a server refusal other than an
expired session. Host-only, frontend-only:
no wire change, no RFC.

## Context

`platform/storage.ts` (`STORAGE_KEYS`) already classifies the static keys
(`ref`, `pref`, `content`, `diag`), forbids secrets, and since ADR 0434 scopes
`content` keys to the signed-in subject (`<key>:<uid>`) with a stamped envelope,
so another person on the same browser never sees them through the UI.

The plan proposed a new registry. The pre-implementation review found this one
and ruled to extend it. Three gaps were left:

1. **Nothing removed personal data on sign-out.** Scoped copies stayed at rest on
   a shared device, readable from developer tools, and an erased or disabled
   account's data stayed after the server refused the session.
2. **Dynamic keys were undeclared.** Unsent composer drafts, unsaved agent
   prompts and terminal tab ids are built from a prefix and appeared in no
   registry.
3. **53 modules call `localStorage` or `sessionStorage` directly.** Nothing
   stopped that number from growing.

## Decision

### D1 — Prefixes are declared beside the static keys

`STORAGE_PREFIXES` records each prefix with its area, class, owning module and a
note. Where two declarations match a key, the longer prefix wins, so
`openwop-app.chat.draft:` (content) beats `openwop-app.chat.` (panel prefs).

### D2 — What a sign-out removes

`sweepPersonalStorage()` removes every `content` and `ref` key from both areas:
the static keys, their subject-scoped copies, and every key under a `content` or
`ref` prefix. `pref` and `diag` stay, because a theme or a density belongs to
the device, not the person. Keys the registry does not know (third-party
scripts) are never touched.

### D3 — Browser-only data is kept, with a reason

User prompts have no server copy, and builder drafts have none on an in-memory
host. Sweeping them would destroy them. They carry `keepOnSignOut` with the
reason. They are already subject-scoped and stamped (ADR 0434), so the privacy
property holds through the UI. Everything swept is a cache of server data
(chat threads, the session index, provider choice) or a reference (terminal and
reel ids). Unsent drafts and open chat tabs have no server copy, so they are kept
too (see the correction below).

### D4 — Every sign-out path sweeps

- the account menu's **Sign out**;
- `hardSignOut`, which runs when the server refuses a session (account
  disabled, account erased, session revoked) and on "sign out everywhere".

The sweep is synchronous and never throws.

### D5 — Ratchet

`platform/__tests__/signOutSweep.test.ts` caps the modules that call browser
storage directly at the measured **53**. The cap may only go down. The test also
checks that every declared prefix's owner still exists.

## What P1 does not do yet

- Move the 53 modules behind the registry helpers (P2, lowering the cap).
- Move the chat thread cache out of `localStorage` into IndexedDB with a size
  cap (P3). The plan proposed this; with the thread now swept on sign-out and
  subject-scoped, it becomes a quota question, not a privacy one.
- An ESLint rule against new direct calls, once the count is small enough to
  list the exceptions (P4).

> **CORRECTED 2026-11-27 (end-of-wave code review, same PR).** The first version
> also swept the three draft prefixes (`openwop-app.chat.draft:`, `owp.draft.`,
> `owp-form-draft:`), and `hardSignOut` swept on every refusal, including an
> ordinary **expired session**. So a person who spent twenty minutes writing an
> agent prompt lost it to an idle timeout. That contradicted D3's own rule.
> Now:
>
> - the draft prefixes carry `keepOnSignOut` (no server copy; scoped by tenant,
>   conversation or agent), and so does the open-tabs deck (`chat.tabdeck:`, UX
>   review: browser-only, subject-stamped);
> - `session_expired` does not sweep, because the same person signs straight
>   back in;
> - the sweep removes server-backed caches and refs only: chat threads, the
>   session index, the provider choice, terminal and reel ids.
>
> The test pins both changes.

> **CORRECTED 2026-12-23.** `owp.draft.` keys were kept but named only the agent, not
> their owner, so the next person on a shared browser could be offered the text. They now
> name the person (`auth/useDraftOwner.ts`), a draft that names nobody is removed on
> sight, and none is kept while no storage subject is known.

## Alternatives weighed

- **A second registry** (the plan's proposal): rejected. One already exists and
  is documented in `STORAGE.md`.
- **`localStorage.clear()` on sign-out**: it would remove device preferences,
  browser-only prompts, and other origins' libraries' state.
- **Sweep undeclared keys under our namespaces too**: it would make an undeclared
  key's fate depend on its spelling. The ratchet makes keys get declared instead.

## White-label and existing installs

No server change and no migration. On the first sign-out after upgrading, the
cached chat thread is removed from that browser and reloads from the server on
the next sign-in. Drafts, prompts and open tabs are kept.

## Tests

`frontend/react/src/platform/__tests__/signOutSweep.test.ts` (5 cases): caches
and drafts removed in bare and scoped form (1); browser-only content,
preferences and unknown keys kept (2); specificity (3); a forced sign-out sweeps
(4); the ratchet and the owner check (5).

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | Prefix registry, sweep on every sign-out, ratchet | this PR |
| P2 | Move direct callers behind the registry; lower the cap | Wave 2 |
| P3 | Chat thread cache to IndexedDB with a cap | Wave 2 |
| P4 | ESLint rule | Wave 2 |

> **UPDATED 2026-12-03 (ADR 1227 D6):** row P4: the ESLint rule is not built and is no
> longer an exit condition. The tripwire is the ratchet in `signOutSweep.test.ts` plus the
> Playwright spec `e2e/sign-out-sweep.spec.ts`, which fails on an undeclared key written
> at runtime.

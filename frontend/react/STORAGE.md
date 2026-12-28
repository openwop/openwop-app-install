# Browser storage policy

This app caches a small amount of state in the browser for UX preferences,
cold-start resilience, and developer diagnostics. This document is the
authoritative classification of **what is stored, where, and why**. The
registry in [`src/platform/storage.ts`](src/platform/storage.ts) (`STORAGE_KEYS`) is the
machine-readable mirror of this table; keep them in sync.

## Hard invariant

**No secret or credential material is ever written to browser storage.** The
BYOK credential *value* lives only in the backend secret resolver. The browser
keeps the credential *ref name* (class `ref`). Two guards enforce this:

- `src/byok/lib/useBYOKConfig.ts` whitelists the persisted fields and is tested
  by `src/byok/lib/__tests__/byokPersist.test.ts`.
- The in-app network recorder redacts request bodies on secret-bearing routes
  before buffering/mirroring — `src/devtools/networkRecorder.ts`
  (`redactRequestBody`), tested by
  `src/devtools/__tests__/networkRecorder.test.ts`. It is also **default-off in
  production** (opt in with `VITE_ENABLE_NETWORK_RECORDER=1`).

## Classification

| Class | Meaning | Area | Retention |
|---|---|---|---|
| `ref` | Opaque server-side reference names (never the secret itself) | localStorage | indefinite |
| `pref` | UI preferences | localStorage | indefinite |
| `content` | User-authored content cached for offline/cold-start | localStorage | until user clears |
| `diag` | Developer diagnostics | sessionStorage / localStorage | tab lifetime / timestamp |
| `secret` | **Prohibited in the browser** | — | — |

## Key registry

| Key | Area | Class | Purpose |
|---|---|---|---|
| `openwop.theme` | local | pref | forced light/dark/system override |
| `openwop.sidebar.collapsed` | local | pref | nav rail collapsed |
| `openwop.admin.railCollapsed` | local | pref | admin rail collapsed |
| `openwop.runs.density` | local | pref | runs table density |
| `openwop:demo-banner:dismissed` | local | pref | in-memory host banner dismissed |
| `openwop:notification-prefs:v1` | local | pref | notification preferences |
| `openwop.appGate.unlocked` | local | pref | demo gate unlocked |
| `openwop-thoughts-anim` | local | pref | reasoning animation pref |
| `openwop-app.byok.activeConfig` | local | ref | provider/model/credentialRef **name** only |
| `openwop-app.byok.pendingManaged` | local | ref | pending managed-provider id |
| `openwop-app.chat.session` | local | content | current chat thread (cold-start cache) |
| `openwop-app.chat.sessions-index` | local | content | session header index for History drawer |
| `openwop-app.prompts.user` | local | content | user-authored prompts |
| `openwop-app.builder.workflows*` | local | content | draft workflows + migration flags |
| `openwop.networkRecorder.v1` | session | diag | credential-redacted traffic mirror; prod-default-off |
| `openwop-app.lastSuccessAt` | local | diag | cold-start warm-window timestamp hint |

### Dynamic (per-tenant) keys

Some chat keys are suffixed with the tenant id and built from a static prefix
by their owning module (all class `pref`/`content`):

- `openwop-app.chat.leftRail.activeTab.<tenant>`
- **Subject-scoped `content` keys (ADR 0434 Phase 3)** — the four `content`
  rows above are suffixed with the signed-in subject: `<key>:<uid>`. An
  ANONYMOUS visitor uses the bare key, which is also where all pre-Phase-3 data
  already sits, so nothing needed migrating. Signing in ADOPTS the anonymous
  payload into the user scope (union, never destroy, signed-in copy wins a
  collision) — the client-side mirror of the backend's anon-sandbox adoption.
  Owner: `platform/storage.ts` (`scopedKey` / `readScoped` / `writeScoped` /
  `adoptAnonScoped` / `setStorageSubject`); the single writer of the subject is
  `auth/useAuth.ts` via `auth/localContentAdoption.ts`. Without this, a shared
  browser showed the previous user's chat threads, prompts, and drafts.
- `openwop-app.chat.progressPanel.{open,focusedRunMsgId}.<tenant>`
- `openwop-app.chat.activeAgentsPanel.open.<tenant>`
- `MarkdownEditor` autosave keys (caller-supplied prefix; draft text only)

## Sign-out sweep (ADR 1171)

Every sign-out (the account menu, and `hardSignOut` when the server refuses a
session, except an expired session) calls `sweepPersonalStorage()`. It removes every `content` and `ref`
key, its subject-scoped copies, and every key under a `content`/`ref` prefix in
`STORAGE_PREFIXES`. `pref` and `diag` keys stay. Keys marked `keepOnSignOut`
stay too, because they have no server copy:

| Key | Why it is kept |
|---|---|
| `openwop-app.prompts.user` | browser-only; subject-scoped and stamped |
| `openwop-app.builder.workflows` | browser-only on an in-memory host; subject-scoped and stamped |
| `openwop-app.chat.draft:`, `owp.draft.`, `owp-form-draft:` | unsent drafts; browser-only (`owp.draft.` keys name the person) |
| `openwop-app.chat.tabdeck:` | open chat tabs; browser-only, subject-stamped |
| `cms-unsaved:` | unsaved changes to a page; browser-only, keyed by and stamped with the person, offered to nobody else, seven days |

### Declared prefixes

| Prefix | Area | Class | Owner |
|---|---|---|---|
| `openwop-app.chat.draft:` | local | content | `chat/ChatSidebar.tsx` |
| `openwop-app.chat.tabdeck:` | local | content | `chat/tabDeck` |
| `owp.draft.` | local | content | `agents/AgentInstructionsPanel.tsx` |
| `owp-form-draft:` | local | content | `features/forms/render/PublicFormRenderer.tsx` |
| `cms-unsaved:` | local | content | `features/cms/unsavedCopy.ts` |
| `claude-code:tab:` | local | ref | `features/claude-code/terminalTabStore.ts` |
| `openwop:creative-briefs:pending-reel:` | session | ref | `features/creative-briefs/pendingReel.ts` |
| `openwop-app.builder.workflows.migration.` | local | pref | `builder/persistence/localStore.ts` |
| `openwop-app.chat.` | local | pref | `chat/` (longer prefixes above win) |
| `openwop.media.savedFilters.v1:` | local | pref | `features/media/mediaFilters.ts` |
| `team-ledger:seen:` | local | pref | `features/team-intent-ledger/teamLedgerClient.ts` |
| `openwop.media.savedFilters.v1:` | local | pref | `features/media/mediaFilters.ts` (named media-library filters per organization; no server copy, kept on sign-out) |
| `openwop-app.shell.org:` | local | ref | `ui/shellOrg.ts` (the shell's selected org per `${tenantId}:${userId}`, ADR 1107 D1) |

A public visitor's own keys are not in the registry, because they belong to the
visitor's consent, not to a sign-in: `owp:consent`, `owp:vk:<orgId>` (local,
`features/site/visitorConsent.ts`) and `owp:src:<orgId>` (session, campaign tags and
referrer of this visit, `features/site/visitorSignal.ts`). All but the choice itself
are written only while the visitor allows analytics, and removed when they refuse.
`owp:displays:<orgId>` (`features/site/displayMemory.ts`) holds which overlays this
visitor has already seen: local while they allow analytics, otherwise session.

## Adding a key

1. Add an entry to `STORAGE_KEYS` (a static key) or `STORAGE_PREFIXES` (a key
   built from a prefix) in `src/platform/storage.ts` with its class.
2. Add a row here.
3. Read and write it through the registry helpers. The number of modules that
   call storage directly is capped (`signOutSweep.test.ts`) and may only go down.
4. If the value could ever contain user input that may include a secret, it is
   class `secret` → it does not go in the browser. Store a server-side ref
   instead.

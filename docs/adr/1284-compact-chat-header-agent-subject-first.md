# ADR 1284 — Compact chat header: the agent and the subject first, the model in ⋮

Status: Accepted (P1 implemented; P2 implemented, amended 2026-12-21)

Date: 2026-12-21. Approved by the owner on 2026-12-21 for every adopter app.

## Context

On a phone the shared AI chat's header is built around the model. The
single-session shell (`chat/ChatHeader.tsx`) shows a rail toggle, the BYOK
provider card and the per-exchange model switcher, a cost figure, the feature
buttons (`chatHeaderActions`, ADR 1241), a filled **New chat** button and ⋯
More. The multi-tab deck (`chat/tabDeck/`, the default chat since 2026-10-25,
`multi-tab-chat` ON) has no header: the tab strip is on top, a phone-only
subline under it states "agent · model · cost" (ADR 0768 follow-up C6), and the
model zone and ⋯ More sit in the composer toolbar.

A person on a phone asks *who am I talking to, and about what*. An adopter's
board (CasaVoga's "Ask Voga on a phone") puts that first: the agent's display
name ("Voga") with the conversation's subject under it ("Bellhaven Cottage"),
then "change subject" and "new conversation" icon buttons.

Material 3 calls this a small top app bar: a title (and an optional subtitle),
then up to a few icon actions, the rest in an overflow menu. The compact window
class is a width under 600px (ADR 1267 adopted the M3 vocabulary; 599px is the
governed `600 - 1` breakpoint in `scripts/check-breakpoints.mjs`).

## Decision

### D1 — Compact only; wider windows are unchanged

The compact header renders only when `(max-width: 599px)` matches
(`chat/lib/useCompactWindow.ts`, on `ui/useMediaQuery`, the canvas top bar's
CV-15 precedent: a breakpoint, never a measurement loop). Medium and expanded
windows render the existing header byte for byte. The menu's items depend on
the window class, so a CSS-only hide would not do: the model controls must be
in ⋮ on a phone and not in ⋮ on a desktop.

### D2 — One shared compact bar for both chat shells

`chat/CompactChatBar.tsx` is the one compact header. Both shells use it, so the
two cannot drift:

- **Single-session shell.** `ChatHeader` renders it in place of the wide row,
  carrying `.chathdr` so it keeps the 64px top-app-bar block size.
- **Multi-tab deck.** Each `TabSession` renders it at the top of the tab panel,
  in place of the phone subline. The deck's model zone and ⋯ More leave the
  composer toolbar on compact and move into this bar's ⋮. On compact the tab
  strip is hidden and its controls move into this bar (P2, amended below).

The bar is: an optional leading control, a title block, **New chat** as an icon
button, and ⋮ More.

### D3 — The title block: the agent, then the subject

- **Title:** the answering agent's display name, an `<h2>`. It is the persona
  of `activeAgents.currentAgentId` in the lineup, the value the deck subline
  already showed. With no agent picked it is the default assistant's persona,
  which an adopter names through branding (`brand.assistantName`, "Voga"),
  read by `defaultAssistantPersona()`. In a channel the title is `#name`.
- **Subtitle:** the conversation's subject. A `project` owner subject
  (`ownerSubject`, ADR 0054 D6) is named from the reader's own project read
  (`getProject`), the rule the inbox SubjectChip follows (ADR 1109 D4): a
  project the reader cannot read shows no name, never its id. Otherwise it is
  the conversation's client display snapshot (`client.name`, ADR 0944 D2).
  Otherwise there is no subtitle. The read happens only while the compact bar
  is showing, and names are cached per project id for the page's life.

### D4 — What moves into ⋮ More on compact

The ⋮ is the existing `ui/Menu` (roving focus, Escape, focus return; items are
`role="menuitem"`). In order:

1. **Model and cost**: opens a `ui/Modal` with the same `ConfiguredProviderCard`
   and per-exchange `ModelSwitcher` the wide header shows, and the session's
   cost. "Change" on the card closes the dialog and opens the BYOK wizard as
   before.
2. The workbench, members and channel-settings toggles, when the wide header
   would show them.
3. The feature actions, in their menu form (`useChatHeaderMenuActions`, ADR
   1241 U13, the form the deck already lists). An action with no `menu` form
   has no compact entry, the same as in the deck today.
4. The existing More items (Branch, Compare, Export, Import, Share).

Two controls stay in the bar: the **rail toggle**, because in the
single-session shell it is the only way to the conversation list on a phone,
and **New chat** as an icon button (labelled "New chat", shown once the
conversation has a turn, as before). In the deck on compact the rail toggle and
the new-tab entry come from the hidden tab strip (P2, amended below).

### D5 — No "change subject" button

The board's "change subject" (swap) button is left out. Nothing in the chat can
change a conversation's subject today. A project chat is created bound to its
project (`ensureProjectChat`), the server-side `chatSubjectContextProviders`
only read the subject, and the one subject picker in the chat
(`ChannelManageDialog`'s project binding, ADR 0852) applies to channels only.
Inventing that flow is a separate decision (see Open questions).

### D6 — Host UI only

There is no wire change: no schema, envelope, route or event changes, and no
RFC is needed. There is no backend change and no new feature toggle. Branding
goes through the existing seams (`brand.assistantName`, agent personas), so
adopters get the change with no configuration.

## Boundaries audit (reuse, not duplication)

| Need | Reused | New |
|---|---|---|
| Agent display name | `activeAgents` lineup persona; `defaultAssistantPersona()` (brand seam) | none |
| Subject name | `getProject` (core `projects` feature; `chat/` already imports `projectsClient` in `ChannelManageDialog`) and the SubjectChip no-id rule | `useConversationSubjectName`. The app had no shared subject-name resolver; each page builds its own id→name map from `listProjects()`. This hook reads one project by id, not the whole list. |
| ⋮ menu | `ui/Menu`, the existing `moreItems`, `useChatHeaderMenuActions` | none |
| Icon buttons | `ui/IconButton` (required accessible name) | none |
| Model controls | `ConfiguredProviderCard`, `ModelSwitcher`, `ui/Modal` | the dialog wrapper `useCompactModelMenu` |
| Window class | `ui/useMediaQuery`, the governed 599px breakpoint | `useCompactWindow` (a named query) |
| Styling | M3 tokens (`--app-*`), the `:where(body:has(.app-shell, .app-gate))` scope | `styles/primitives/material3-chat-header.css`, in the M3 run after `material3-nav.css`; no `global.css` edit, so no conflict with #7237 and #7238 |
| Copy | `chat:newChat`, `chat:moreActions`, the workbench, members and channel keys | `chat:compactModelItem`, `chat:compactModelDialogTitle` in en, es, fr and pt-BR |

The feature-import boundary gate passes: `projects` is core, so the import is
counted, not flagged.

## Evaluation matrix

| Dimension | Assessment |
|---|---|
| Feature-package architecture | Chat-shell change in core `chat/`, no new package. Feature actions still arrive only through the registry (`chatHeaderActions`). |
| Toggle / admin UI | None. It is a layout rule, not a capability; `multi-tab-chat` still picks the shell, and both shells get the bar. |
| Workflow and node packs | Not affected. |
| AI chat, envelopes, agent packs | Same chat, same agents. Only where their name is shown changes. No envelope change. |
| RBAC and tenancy | The subject name is read as the caller (`getProject`); a project they cannot read yields no name. No new route. |
| Replay and fork | Not affected (presentation only). |
| RFC gate | Not triggered: no wire-facing change. |
| Accessibility | The title is a heading. Icon buttons have i18n names. ⋮ items are real menu items with keyboard support (`ui/Menu`). The dialog traps and restores focus (`ui/Modal`). |
| i18n | Two new keys, four locales; `check-i18n` passes. |
| Performance | One cached `getProject` per project, only on compact. The wide layout makes no new request. |
| Adopters | Every adopter gets it. The agent's name comes from their branding or agent packs. |

## Phased plan

- **P1 (this change).** `CompactChatBar` in both shells; ⋮ carries model and
  cost, the toggles and the feature actions; the subject name; tests for the
  compact title, ⋮ reachability, labels and the unchanged wide header (both
  shells).
- **P2 (implemented, approved 2026-12-21).** The deck's tab strip collapses into
  the compact bar on a phone: the title opens a tab switcher. See the amendment
  below.
- **P3 (owner's call, needs its own ADR).** A "change subject" flow: what a
  subject may be (project only, or client too), whether the server allows
  rebinding a conversation's owner subject, and how the agent's context
  follows. Only then does the swap button get added to the bar.

## Open questions for the owner

1. ~~The deck tab strip on a phone (P2 above).~~ Decided 2026-12-21: collapse
   it into the bar (amendment below).
2. Whether "change subject" should exist (P3 above).
3. Feature actions with no `menu` form have no compact entry (already true in
   the deck). Should every `chatHeaderActions` entry be required to declare one?

## Verification

Vitest (serial): `chat/__tests__/chatHeaderCompact.test.tsx`,
`chat/tabDeck/__tests__/TabSession.compactHeader.test.tsx`, and the existing
header, deck and M3 stylesheet suites. ESLint on the changed files, the
frontend static gates, the feature-import boundary gate and the frontend type
check are green. The full build and a visual check on a phone viewport are
left to the merge gate.

## Amendment 2026-12-21 — P2: the tab switcher on a phone

Approved by the owner on 2026-12-21. Before this, a phone showed two rows in the
multi-tab deck: the tab strip, then the compact bar.

### P2-D1 — On compact the strip is hidden and the title is the tab switcher

Under 600px (`useCompactWindow`, the same query as D1) `TabChatDeck` does not
render `TabStrip`. It builds the strip's controls once
(`chat/tabDeck/compactTabSwitcher.tsx`, `useCompactDeckControls`) and hands them
to the active tab's `CompactChatBar` through a new `TabSession` prop,
`compactDeck`. The bar's title block becomes a menu button: the `<h2>` holds a
`ui/Menu` trigger showing the agent over the subject, with a trailing
chevron. Its accessible name is "<agent · subject> — switch tab, N open".

Medium and expanded windows render the strip and the bar exactly as in P1; the
controls are not built there.

### P2-D2 — What the switcher lists

`ui/Menu` gives the menu-button contract: `aria-haspopup="menu"`,
`aria-expanded`, focus moves into the menu on open, ↑/↓ rove and wrap,
Home/End, Escape closes and returns focus to the title, Tab closes. In order:

1. **The open tabs**, in strip order. Each is a `menuitemradio`, and the
   current tab has `aria-checked="true"`. This is the one change to the shared
   primitive: a `MenuAction` may carry `checked`, which makes it a
   `menuitemradio`. Without `checked` an item stays a `menuitem`. Each row
   shows the tab's status dot (running, new reply, waiting for input; the same
   labelled graphic as the strip), the tab title, and the conversation's subject
   under it when one is known (the D3 rule: the reader's own project read,
   cached per id, else the client snapshot), plus a pin mark. Selecting a row
   switches tabs.
2. **New chat**, then any registered tab kinds (the strip's New tab menu).
3. **The current tab's actions**: Rename, Pin or Unpin, Move this tab up, Move
   this tab down (disabled at either end), Open in a new window (disabled until
   the conversation is saved, as in the strip), Close.

### P2-D3 — Where the rest of the strip goes

| Strip control | On a phone |
|---|---|
| Rail toggle (with the reviews badge) | The bar's leading control (`leading`), the same pressed state and badge |
| Switch tab (click, ←/→ in the tablist) | Switcher rows |
| New chat / New tab of a kind | Switcher items |
| Close (×, Delete) | Switcher: "Close <title>", for the **current** tab |
| Rename (double-click, F2) | Switcher: "Rename <title>" opens a `ui/CreateDialog` with one field. It saves through the same `handleRename`, so a chat's new title is stored and a kind tab's name stays local, as before |
| Pin (hover pin, Alt+P) | Switcher: Pin / Unpin, for the current tab |
| Drag to reorder (Alt+Shift+Arrow) | Switcher: Move this tab up / Move this tab down |
| Open in a new window | Switcher item, for the current tab |
| Status dots | Switcher rows |
| Off-screen "waiting for input" cue | Not needed: every tab is a row, with its own status dot |
| Workbench toggle (with the runs badge) | **⋮ More**: "Show the workbench" / "Hide the workbench", plus the running count. It concerns the conversation's runs, not the tabs |

A menu item cannot hold a second control, so close, rename, pin, move and
pop-out act on the current tab only. To close another tab, switch to it first.
The deck's Alt shortcuts still work. On a phone, Alt+1..9 and Alt+W have no tab
button to focus, so focus stays where it was.

A tab with no `TabSession` of its own (a registered kind tab, or a draft waiting
on the workspace read) gets the same bar from the deck. Its title is the tab
title, with no subject.

### P2-D4 — Panels without a tablist

Without the strip there is no `role="tablist"`, so on compact the panels drop
`role="tabpanel"` and `aria-labelledby` (a tab panel with no tab is an ARIA
error). Only the active panel is displayed, as before.

### P2 boundaries audit

| Need | Reused | New |
|---|---|---|
| Menu button, keyboard, focus return | `ui/Menu` | `checked` on `MenuAction` (`menuitemradio` + `aria-checked`), additive |
| Rename dialog | `ui/CreateDialog`, `ui/Field` `TextField` | none |
| Rail toggle | `ui/Button` (quiet), `MenuIcon` | none |
| Tab state and actions | The deck's existing `focusTab`, `handleClose`, `handleRename`, `reorderTab`, `setPinned`, `newTab`, `newTabOfKind`, `popOutTab`, `renderStatus` | `useCompactDeckControls`, which only maps them to menu entries |
| Subject names | `projectNameOf` (P1's cache) | none |
| Styling | M3 tokens (`--app-state-*`, `--app-container`, `--app-shape-*`, `--app-list-item-height`) in `material3-chat-header.css` | the `chat-compact-bar__switch*`, `__rail`, `__badge` and `chat-tab-switch__*` rules |
| Copy | `multiTab*` (close, rename, pin, pop-out), `newChat`, `workbenchShow`/`Hide`, `openChatTools`/`closeChatTools` | `compactTabSwitcher` (plural), `compactTabMoveUp`, `compactTabMoveDown`, `compactTabRenameLabel`, `compactTabRenameSubmit`, `compactTabRenameFailed`, `compactWorkbenchItem` in en, es, fr and pt-BR |

There is still no wire, backend, toggle or branding change (D6).

### P2 verification

Vitest (serial): `chat/tabDeck/__tests__/TabChatDeck.compactTabs.test.tsx`
covers the hidden strip, the leading rail toggle, the checked current tab,
switching, ↑/↓ and Escape with focus back on the title, New chat, Move up/down,
Close, and the unchanged wide deck. A new case in `TabSession.compactHeader.test.tsx`
covers the title as the switcher and the deck's ⋮ entries, and a new case in
`ui/__tests__/Menu.test.tsx` covers `menuitemradio`. The P1 suites and every
existing `tabDeck` test pass. The full build and a visual check on a phone
viewport are left to the merge gate.

### P2 open questions for the owner

1. Closing a tab other than the current one takes two steps on a phone
   (switch, then close). A per-row close would need a different widget (a
   listbox with row actions) than the shared menu. Keep it as is?
2. Other tabs' rows show the tab title and subject, not their agent: the deck
   does not know another tab's current agent without mounting it. Is the title
   enough?


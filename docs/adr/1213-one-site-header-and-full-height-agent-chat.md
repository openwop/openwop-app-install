# ADR 1213 — One site header for both public shells; a full-height agent chat page

Status: Accepted (kicktodo-16, with the user's go of 2026-12-03, for the KickTodo request of 2026-12-03). P1 and P2 are
upstream; P3 is each adopter's adoption.

Relates to: ADR 0027 (public shell), ADR 0641 (site tier), ADR 1049 (grouped public
navigation), ADR 1062 (featured card and CTA split), ADR 1040 D5 (the agent-scoped
full-page chat, accepted and not built), ADR 0073 (`EmbeddedChatPanel`).

## Context

### Two headers for one site

A white-label site renders its public pages through two shells, and each draws its
own header:

| | `PublicShell` (ADR 0027): `/`, `/p/*`, blog, legal | `SiteShell` (ADR 0641): `/today`, `/plan`, `/guide` … |
|---|---|---|
| Header nav | the CMS `siteNav.primary` links | the `site`-tier strip from `FEATURES` |
| Grouped mega menu | yes | only with `VITE_BRAND_SITE_PUBLIC_MENU`, and then without its utilities row |
| Theme and language | inside the menu's closing row (ADR 1062 D1) | loose in the header bar |
| Site CTA | yes | no |
| Footer | the grouped footer (ADR 1049) | none |

Measured on kicktodo.com on 2026-12-03 (`/` vs `/today`, `.public-shell-header`): the
home header shows "Menu" with theme and language inside it; `/today` shows the theme
toggle and the language select in the bar, no menu, and no `<footer>`.

The split is structural. `SiteShell` was added as "deliberately NOT `PublicShell`"
because `PublicShell` carried no product nav and renders above `<AppGate>`. It
reused the header's CSS classes but re-implemented the header's contents. The
stylesheet then forked: 30-odd rules in `global.css` carry
`.public-shell:not(.site-shell)` or `.site-shell` to give the two headers different
phone layouts. The 2026-11-24 opt-in (`VITE_BRAND_SITE_PUBLIC_MENU`) added the menu to
the site header as a third variant (menu with no utilities), instead of one header.

A visitor moving from the home page to Today sees the header change shape, theme and
language move, and the footer disappear. Every header change has to be made twice,
and the copies already disagree.

### No full-height chat for a site page

KickTodo's `/guide` (and Book AI's `/books/guide`) mount `EmbeddedChatPanel` in a long
scrolling page: the panel is a box under a brief, and the page scrolls past it. ADR
1040 D5 designed `AgentChatPage`, a composition of `ConversationsRail` (agent-filtered),
the persisted `EmbeddedChatPanel` (D1) and a right-rail slot, and recorded it as never
started. It also needs something D5 did not cover: a site page whose body is exactly
the viewport under the header, so only the message feed scrolls.

## Decision

### D1 — One `SiteHeader`, rendered by both shells

`SiteHeader`, exported from `chrome/PublicShell.tsx` beside the nav model it reads
(`usePublicNav`) and the menu it mounts (`PublicMenu`), owns the header contents.
Both shells render it:

- brand lockup (home link);
- the **primary nav slot**: `PublicShell` passes the CMS primary links; `SiteShell`
  passes its `site`-tier strip (current page marked, `aria-current="page"`);
- the grouped **menu** (`PublicMenu`), always with its closing utilities row: theme,
  language, the phone sign-in, and the page-actions target;
- the site CTA (ADR 1062 D1) when the CMS defines one;
- sign-in / account.

`SiteShell` stops rendering `ThemeToggle` and `LanguageSwitcher` in the bar. Theme and
language have one home on every public page: the menu's closing row.

`VITE_BRAND_SITE_PUBLIC_MENU` is retired: the menu is not an option of one shell. The
key stays a known brand variable with no effect, because `vite.config.ts` refuses a
build that sets an unknown `VITE_BRAND_*` name and the example env file lists it. The
menu panel reads the same `usePublicNav` (public reads, no session) on both shells.
Ungrouped sites keep the plain (non-mega) menu, as `PublicShell` already does.

A feature-declared header (issue 6288, `PublicChrome.Header`) still replaces the stock
header on `PublicShell` paths; that seam is unchanged.

### D2 — One phone layout

The `.public-shell:not(.site-shell)` / `.site-shell` header forks collapse into one set
of header rules. The site tier keeps the one thing only it has: the bottom tab bar
(`site-mobile-nav`) for its five primary destinations, plus "More". The "More" panel
drops its own `LanguageSwitcher`, because the header menu now carries it.

### D3 — One footer

The grouped footer moves out of `PublicShell`'s body into `SiteFooter` (exported
from the same file), and `SiteShell` renders it too. A route that fills the viewport (D4) renders none.

### D4 — A full-height site route

A `site`-tier route declares `chrome: 'chat'`, the existing `FeatureChrome` value the
workspace chat already uses for "no standard chrome, the page is the chat"; no new
manifest field. `App.tsx` passes `fill` to `SiteShell`, which then sizes the shell to
the viewport (`100dvh`; the phone tab bar's clearance stays inside it), gives main the
height under the header, clips overflow at the shell, and renders no footer. The page
owns its own internal scroller. Every other route is unchanged.

### D5 — `AgentChatPage` (ADR 1040 D5, built here)

`chat/AgentChatPage.tsx`, exported lazily through `chat/public.ts` as ADR 1040 D5
specifies, with D5's props (`agentId`, `title`, `leftFooter`, `rightRail`,
`renderEmptyState`, `onManageProvider`, `byokFallback`, `composerPlaceholder`,
`toolLabels`) plus `eyebrow`, `headerActions`, `notice` (an always-visible line under
the heading, such as an AI disclosure), `rightRailLabel` and `onTurnSettled`. `title`
is required: the adopter knows the user's label for its agent. It composes, and adds no chat logic:

- `ConversationsRail` fed by `useChatSessions({ agentId })` (ADR 1040 D2, merged),
  with the D5 rules: no local-index fallback when `agentId` is set, a refresh after a
  first send creates the row, `onOpenWorkspace` hidden;
- `EmbeddedChatPanel` with `persist`, `conversationId`, `hideContinueInFullChat`
  (D1 and D3, merged);
- the `rightRail` slot.

Layout: three columns at 1024px and up (272px / fluid / 336px); at 860–1023px the right
rail becomes a drawer; below 860px both rails are drawers opened from the
conversation header (the governed breakpoint vocabulary, ADR 0510 Phase 3). The composer stays pinned at the frame's foot and only the message
feed scrolls. Signed out or with no provider, the panel's own gate fills the frame and
the rail is not shown (D5).

Single-agent scope, as D5 states: the submit path is the embed's core subset, so no
`@@` board cadence and no project convene.

## Alternatives

- **Turn `VITE_BRAND_SITE_PUBLIC_MENU` on for KickTodo.** Adds the menu, but the site
  header keeps theme and language in the bar, still has no footer, still differs in
  layout, and lists the app destinations twice. A patch on the split, not a fix.
- **Make `SiteShell` render `PublicShell`.** `PublicShell` renders above `<AppGate>`
  and carries ADR 0027's posture; nesting would put session-bearing routes inside the
  anonymous shell. Sharing the header and footer components gets the visual unity
  without merging the shells' postures.
- **Deep-link the console chat (`/?agent=`) for a full page.** Rejected by ADR 1040 D5:
  it moves the user out of the product's chrome and lists every conversation.

## Consequences

- One header and one footer to change. Adopters inherit both at their next sync.
- The site-tier entry path loads `usePublicNav`'s read on every site page (it already
  did with the opt-in key). The bundle budget is re-measured in P1; the menu stays a
  lazy chunk.
- No wire, capability or replay change. No RFC.

## Phases

| Phase | Scope | Repo |
|---|---|---|
| P1 | D1, D2, D3: `SiteHeader`, `SiteFooter`, both shells on them, CSS forks removed, opt-in key retired | openwop-app |
| P2 | D4, D5: `chrome: 'chat'` fill on the site tier, `AgentChatPage`, `useChatSessions({ agentId })`, `chat/public.ts` | openwop-app |
| P3 | Adopters adopt: KickTodo `/guide` on `AgentChatPage` (`host:kickbot`, the Guide brief in `rightRail`) | each adopter |

## Open questions

- Should the site-tier strip also appear inside the menu panel on desktop? P1 says no:
  the strip is visible in the bar, and the menu carries the CMS groups.
- Does any adopter rely on the site header showing theme and language in the bar?
  None found in the bundled adopters on 2026-12-03.

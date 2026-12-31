# ADR 0139 — Configurable Navigation Menu (tenant + per-user nav layout overlay)

**Status:** implemented — all 5 phases (2026-06-24)
**Date:** 2026-06-24

## Decision

Today the navigation is computed **once at module load** from the static
`FEATURES` array (`WORKSPACE_NAV` / `ADMIN_NAV_GROUPS` in `chrome/features.tsx`),
grouped by each route's declared `nav.group` and split by `nav.tier`
(workspace = the main rail, admin = the `AdminLayout` rail). We **keep those
declarations as the *suggested defaults*** and add a sparse **override overlay**
resolved at render time. There is **no second nav registry** — that would shadow
`FEATURES` ([[no-parallel-architecture]]); the overlay only re-tiers / re-groups
/ re-orders / hides items that `FEATURES` already declares.

Configurable per item: which **menu** it lives in (main ↔ admin), which **header**
(group) it falls under, its **order**, and **visibility** (show/hide). Headers
themselves are configurable: create / rename / reorder / delete.

Two override layers (in precedence order):

```
declared default  ←  tenant default (admin-edited)  ←  per-user personalization
```

The feature-toggle system stays the **hard gate**: a toggled-off feature never
appears regardless of overlay; a newly toggled-on feature appears under its
**declared (suggested) location** automatically until someone overrides it.

**Always-on items** — nav items with no `featureId` (`Chat`, `Agents`, `Inbox`,
`Workflows`, …) — are **movable/regroupable but never hideable** (the hide
control is disabled with a lock affordance).

Section headers become **collapsible**, remembered per-browser in a **cookie**
(`openwop.nav.collapsed`), distinct from the existing localStorage icon-rail
collapse (`openwop.sidebar.collapsed`).

## Context — boundaries audit (MANDATORY)

The naïve build is "a second nav source / analytics store." That shadows
`FEATURES` + `navGroups()` ([[no-parallel-architecture]]). Instead the overlay is
a *projection re-sort* over the existing declared nav.

| Concern | Existing owner (file) | How this feature reuses it |
|---|---|---|
| Declared nav (the suggested defaults) | `chrome/features.tsx` `FEATURES[].nav` + `navGroups()` | stays the single source of *declared* nav; the overlay only re-tiers/re-groups/re-orders/hides. No nav item is defined anywhere new. |
| Feature gating | `useFeatureAccess(featureId)` + `nav.featureId` | unchanged hard gate; the overlay never reveals a disabled feature. |
| Workspace rail | `chrome/Sidebar.tsx` (consumes `WORKSPACE_NAV`) | switches from the static constant to the resolved hook. |
| Admin rail | `chrome/AdminLayout.tsx` (`ADMIN_NAV_GROUPS`) | same. |
| ⌘K palette | `ui/CommandPalette.tsx` (`NAV`) | same resolved source so search matches the live menu. |
| Drag-and-drop | `@dnd-kit/core` (already vendored — `kanban/`) | reused for the editor (NO new dependency). |
| Per-tenant / per-user config store | host-extension `DurableCollection` (ADR 0132/0133/0137 pattern) | a small new store, same shape + RBAC discipline. |
| Superadmin write gate | `OPENWOP_SUPERADMIN_TENANTS` ([[prod-superadmin-mechanism]]) | tenant-layer writes are superadmin-only; per-user writes are caller-scoped. |

## Decision detail

### Identity
- A nav item's stable key = its route **`path`** (already unique across `FEATURES`).
- A header = `{ id, label, order }`. Built-in headers keep their current label as
  their id (`Workspace`, `Platform`, `Operations`, …) so existing items map with
  **no migration**; custom headers get generated ids (`hdr_<n>`-style, allocated
  client-side and persisted).

> **Architecture-review correction (2026-06-24, pre-impl).** Two refinements from
> the `/architect` Phase-1 review are folded in:
> 1. **Header id ≠ display label.** Today item→group is keyed by the group *label*
>    string (`features.tsx:302`). An item's `group` override therefore stores a
>    header **id** (built-in id = the current label; custom id = `hdr_*`), and the
>    resolved `NavGroup` gains `{ id, label, items }` (it had only `label`). This
>    lets a built-in header be **renamed** without stranding the items declared
>    under its old label, and lets the collapse cookie + DnD key on the stable id.
> 2. **No parallel orderer.** `resolveNav` does **not** re-implement
>    `navGroups()`; the group/sort core is extracted into a shared primitive and
>    the static `WORKSPACE_NAV` / `ADMIN_NAV_GROUPS` are **redefined as
>    `resolveNav` with empty overrides + allow-all access** — one implementation,
>    pinned by an "empty == today" regression test ([[no-parallel-architecture]]).

### Resolution (pure, unit-tested) — `chrome/navConfig/resolveNav.ts`
`resolveNav({ features, tenantOverride, userOverride, access })`:
1. Project declared items: `path → { tier, group, order, label, labelKey, icon,
   hint, hintKey, featureId, end, notUnder, alwaysOn }` where `alwaysOn = !featureId`.
2. Hard-drop items whose `featureId` is present and **not** enabled in `access`
   (always-on items always pass).
3. Apply `tenantOverride` then `userOverride` (sparse, keyed by path):
   `{ tier?, group?, order?, hidden? }`. `hidden` is **ignored** for `alwaysOn`.
4. Assemble headers per tier: built-ins ordered by `GROUP_ORDER` merged with
   custom headers, re-ordered by the override's header order; **empty headers drop out**.
5. Group + order → `{ workspace: NavGroup[], admin: NavGroup[] }`.

**Invariant:** with both overrides empty, `resolveNav` reproduces today's
`WORKSPACE_NAV` / `ADMIN_NAV_GROUPS` exactly (zero behavior change until configured).
A regression test pins this.

> **CORRECTED 2026-09-20 — route tier is immutable.** ADR 0203 later made the
> `admin` tier a role-gated route shell, but this ADR's overlay continued to let
> an operator move a link between `workspace` and `admin`. That changed only
> where the link was advertised; `App.tsx` still mounted the route under its
> declared shell. The result was a visible destination that could not render in
> the advertised authority context. `FeatureRoute.tier` is now immutable in menu
> resolution. The editor can regroup, order, and hide items inside their declared
> tier; legacy persisted `items[*].tier` values remain schema-compatible but are
> ignored. This is a compatibility correction to the projection, not a new menu
> store or migration.

> **Architecture review, Phase 0 (2026-09-20).** The existing seams remain the
> correct owners: `FEATURES` declares routes, `resolveNav` produces one effective
> projection, `/access/effective` supplies presentation authority, and backend
> route handlers enforce it. The review rejected a second permission registry in
> the overview/palette and a second canonical-route registry for hubs. Instead,
> `FeatureNav` carries optional `superadminOnly`, `requiredScope`, and
> `activeFor` projection metadata; the rail, overview, and command palette all
> consume the same resolved result.

> **Phase 3 UX correction (2026-09-20).** The editor's draft is now guarded
> before browser exits, same-origin application-link exits, and scope changes;
> a rejected scope change preserves both the active scope and draft. Its live
> preview calls the same pure `resolveNav` projection as the rails. “My layout”
> previews tenant + draft user layers; “Workspace default” previews the draft
> tenant layer with an empty user layer, so the editor does not mistake the
> current operator's personal overrides for the default everyone will inherit.
> This adds no router, permission registry, persistence owner, or menu model.

### Persistence (host-extension — no RFC)
- `GET /v1/host/openwop-app/menu-config` → `{ tenant, user }` in **one** read (the
  rate-limit fan-out gotcha — never N requests on load).
- `PUT /v1/host/openwop-app/menu-config/tenant` — **superadmin-gated**.
- `PUT /v1/host/openwop-app/menu-config/me` — caller-scoped (subject), any user.

> **Post-merge architecture-review fix (2026-06-25).** The tenant-layer key MUST
> be derived from the SAME source the `GET` reads — the resolved user's
> `tenantId` (`resolveCallerUser`), not `tenantOf(req)`. The two coincide for a
> shared/workspace tenant but can diverge under personal-tenant canonicalization,
> which would make a superadmin's workspace-default save invisible to their own
> `GET`. `PUT /tenant` now keys by the resolved user's tenant, falling back to
> `tenantOf(req)` only for the user-less superadmin bearer (which reads via
> `getTenantBundle`). The `/me` layer was already consistent.
>
> > **CORRECTED 2026-12-28.** This fix made the two agree on the wrong key. For a person who signs
> > in for real, the resolved user's `tenantId` is their own home (`user:…`), so a default saved in
> > a shared workspace stood under the operator's home: they saw it, and no colleague did. Shown
> > with two people in one `ws:` workspace. `GET` and `PUT /tenant` now both use `tenantOf(req)`,
> > the workspace the caller is in; the `/me` layer stays under the person's home. Rows already
> > stored are not moved, because a row does not say which workspace it was meant for. Such a row
> > is the default of that personal workspace. A deleted workspace takes its default with it.
- Backed by `DurableCollection`(s); per-user layer stored server-side for
  cross-device parity. Config payload schema-validated; unknown item paths /
  header ids are tolerated on read (a feature can be removed between writes) and
  ignored by the resolver.
- Section-collapse state: a per-browser **cookie** `openwop.nav.collapsed` =
  comma-joined collapsed header ids (per the explicit request).

### Frontend
- `chrome/navConfig/NavConfigProvider.tsx` — context that fetches the combined
  config once and exposes `useResolvedNav()` → `{ workspace, admin }` groups +
  editor mutators (`setTenant`, `setUser`, `reset`). Initial value = the declared
  static nav (no first-paint flash); reconciled after fetch.
- `Sidebar`, `AdminLayout`, `CommandPalette` consume the hook instead of the
  static constants. The static `WORKSPACE_NAV` / `ADMIN_NAV` / `NAV` exports
  remain as the declared-default inputs to the resolver (and the SSR/first-paint
  fallback).
- Collapsible group headers in both rails (a header button, `aria-expanded`,
  roving focus preserved); collapsed set in the cookie.

### Editor — `features/navigation-settings/` admin page
- Route `/menu-settings`, `tier: 'admin'`, `Platform` group, lazy route-split.
  Nav label "Menu settings".
- **Scope switch:** "Workspace default" (superadmin only) vs "My layout"
  (everyone). Non-admins see only "My layout".
- Two drop-zones (Main menu / Admin menu) → headers → items. `@dnd-kit` drag to
  reorder items, move between headers, move between menus (keyboard sensor for
  a11y; an equivalent move-menu for non-DnD users).
- Per item: visibility toggle (disabled + lock badge for always-on); shows its
  source feature + suggested (declared) location.
- Header CRUD: add / rename / reorder / delete. Deleting a non-empty header
  reassigns its items to the tier's default header (+ toast). Built-in headers are
  renamable; their id stays stable.
- Reset-to-default per layer. Save → PUT the active layer.

> **Phase-4 scope correction (2026-06-24).** The implemented editor is
> **control-based** — per-item **menu** + **header** dropdowns and a **visibility**
> toggle, plus add/rename/remove of custom headers. **Drag-and-drop (`@dnd-kit`)
> and per-item ordering within a header are DEFERRED**: the original request asked
> only *which* menu/header an item belongs to and what shows, not item ordering, so
> the control-based form fully meets it and is inherently keyboard-accessible.
> Items keep their declared order within a header. DnD/order remains a clean
> future enhancement (the data model already carries `order`).

### Feature toggle
The editor page + overlay ship **always-on** (no toggle): with empty overrides
the menu is byte-identical to today, so there is no risk surface to gate. (An id
is reserved should we later want to gate the editor.)

## Phased plan

| Phase | What |
|---|---|
| 1 | Resolver + types + cookie helpers (pure) — `chrome/navConfig/` + unit tests (defaults == today; overrides; always-on lock; toggle hard-gate). No UI wiring. |
| 2 | Backend host-extension — `features/navigation-settings/` service + routes (GET combined; PUT tenant [superadmin]; PUT me) + schema validation + vitest. |
| 3 | FE provider + rail refactor — `NavConfigProvider`/`useResolvedNav`; switch `Sidebar`/`AdminLayout`/`CommandPalette`; collapsible headers + cookie. |
| 4 | Editor page — `/menu-settings` (both layers, DnD, header CRUD, show/hide, reset) + i18n (en/es/fr/pt-BR) + nav registration + tests. |
| 5 | Docs — this ADR → implemented (phase→commit table); `FEATURES.md` entry. (A manual-test page is a clean follow-up.) |

## Alternatives weighed
- **Per-user only / tenant only** — rejected per the "both layers" decision (a
  shared default *and* personal arrangement).
- **A second nav registry** — rejected (shadows `FEATURES`; [[no-parallel-architecture]]).
- **New DnD library** — rejected; `@dnd-kit/core` is already vendored (Kanban).
- **localStorage for the layout** — rejected for the shared/tenant layer (must be
  server-side); localStorage/cookie retained only for the per-browser collapse state.

## RFC verdict
**Host-only IA + a host-extension config store under `/v1/host/openwop-app/*`.**
No run-event field, capability flag, event type, endpoint contract, auth/scale
profile, or normative `MUST`. Host-extension routes are non-normative → **no RFC**.

## Open questions / decisions
- [x] Per-user layer server-side (cross-device), not localStorage.
- [x] Delete non-empty header → reassign items to the tier default (+ toast), not block.
- [x] Editor ships always-on (defaults == current menu, no risk surface).
- [ ] Built-in header rename: free-text label wins over the i18n key once renamed
  (custom labels are not translated). Confirm during P4.

## Implementation record
| Phase | What | Commit |
|---|---|---|
| 1 | Pure resolver + types + cookie (`chrome/navConfig/`); `NavGroup` gains stable `id`; `navGroups` exported as the one grouping primitive; "empty == today" invariant test. | `c43bd7e9` |
| 2 | `features/navigation-settings/` host-extension — `DurableCollection` store (2 keyed layers), `GET /menu-config` + `PUT /tenant` (superadmin) + `PUT /me`, fail-closed validation; route-level vitest. | `351d19f0` |
| 3 | `NavConfigProvider` + `useResolvedNav`; `Sidebar`/`AdminLayout`/`CommandPalette` consume the resolved nav; collapsible sections + cookie; entry budget 165→167 kB. | `3c65bb4b` |
| 4 | `/menu-settings` admin editor (scope layers, menu+header assignment, visibility, header CRUD, reset) + i18n en/es/fr/pt-BR. DnD/per-item-order deferred. | `eaa1b8b9` |
| 5 | ADR → implemented; FEATURES.md entry; this record. | _this commit_ |

Each phase ran `/architect` before and `/code-review` + `/ux-review` after, applying
fixes (header id≠label split; subsume `navGroups`; reduced-motion chevron fallback;
`aria-pressed` toggle over a misused `role="tablist"`). Backend tsc + the menu-config
route test green; the FE build gate (tsc + token/CSS integrity + bundle budget) green;
resolver + cookie unit tests green.

> **Adaptive-navigation correction (2026-09-20).** On viewports at or below
> 860px, the effective headerless **Pinned** group now projects its first four
> destinations into a persistent bottom quick-access bar. This is not a second
> registry: tenant/user ordering, feature gates, labels, and visibility still
> come from `resolveNav`. A stable **More** action opens the existing complete,
> focus-trapped drawer. Desktop keeps the rail, and the route/wire contract is
> unchanged.


### Correction — 2026-11-07: closed mobile drawer leaves keyboard navigation

The mobile drawer's `translateX(-100%)` removed it visually but left its links
and buttons in sequential keyboard navigation. A real mobile QA observation
focused the off-screen brand link immediately after the closed More button.
The existing ≤860px CSS owner now also sets `visibility: hidden` on the closed
rail and restores `visible` only while open. Desktop visibility and the existing
More/Escape/focus-trap behavior are unchanged; no JavaScript breakpoint state
or additional authentication/navigation policy is introduced.

Visibility becomes hidden immediately on close. Opening retains the existing
transform animation; closing paint disappears immediately rather than waiting
for the slide-out transition. A delayed visibility transition would retain an
interval of off-screen keyboard focus, so keyboard correctness takes precedence
over that exit animation. Existing reduced-motion behavior still applies.

The browser regression in `e2e/viewport.spec.ts` exercises actual Tab from closed
More, Enter-open focus and reverse/forward wrapping, Escape/focus restoration
with immediate closed Tab exclusion, and desktop visibility/keyboard controls.
This is a real rendered browser oracle, not jsdom or a CSS string pin. Authored
**NOT RUN** at source preparation; runtime qualification remains separate.


### Correction — 2026-11-08: Menu read ownership and explicit recovery

The existing NavConfigProvider clears old preference layers on reload/auth invalidation and admits only the latest live current-epoch read. An obsolete failure cannot overwrite a newer success, nor can a prior identity restore its preferences. Current failures retain safe declared navigation and an explicit Retry. Save aftermath only updates the still-current live owner. This is frontend lifecycle/presentation work; there is no new menu registry, route, API, role, rate-limit setting or wire contract.

Actual deployed Media initially rendered, then access/menu reads produced six HTTP429s in a bounded server status window and the UI showed persistent admin denial/menu fallback. Correlation does not establish a sole trigger or rate-limit owner; it exposed the failed-read/stale-settle behavior addressed here. Deferred real-hook/provider and actual AdminLayout tests are authored; all checks remain NOT RUN during source preparation. Source-focused qualification, full canonical merge and deployed retry/negative/readback evidence are still owed. No backend auth change or RFC is required.


Source-review correction (R1): the owning epoch/liveness is checked after the lazy client import **before** tenant or personal PUT dispatch, as well as after the response. A pending old action must not acquire the current auth context merely because its module finished loading later. Deferred-import auth-change/unmount negatives and a current-owner positive save control are authored; all remain NOT RUN at source freeze. Already-dispatched server writes are not canceled or claimed rolled back.

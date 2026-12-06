# ADR 1193 — A workspace's own logo (workspace identity)

Status: Accepted (2026-11-29, the owner: "implement in upstream now to prepare for the next white-label release")

## Context

A white-label deployment has **one** visual identity: the reserved app brand
(`host/systemBrand.ts`, ADR 0170), edited only by a super admin and served to
everyone by `GET /host/openwop-app/public-brand`. The signed-in shell
(`chrome/Sidebar.tsx` → `brand/BrandLockup.tsx`) and server exports
(`features/slides/export/slidesExport.ts`) read it.

An adopter that hosts many firms in one deployment needs each firm's own logo on
its own screens and printouts. CasaVoga is the first: its printable mood boards,
estimates and furniture schedules (CasaVoga CV-0258) must carry the design firm's
logo, not CasaVoga's. Today the only per-firm branding is the firm's name.

What already exists and is reused:

- **Brand records are per tenant and per org** (`features/brand/brandService.ts`,
  `brand:brand` keyed `<tenant>::<id>`), each with an `identity` facet that already
  holds validated logo assets: `logo.{markSrc, lockupSrc, markSrcDark, lockupSrcDark}`
  (`safeBrandAsset`, ADR 0510 §6 dark variants), uploaded through the host brand
  media lane (ADR 0511).
- **Workspace admin authority** is `requireTenantScope(req, 'host:members:manage')`.
- **The compliance `defaultBrandId`** (governance, ADR 0354) names a brand to score
  content against. It is a compliance posture, not an identity, and is not reused:
  turning compliance off must not change the logo.

## Decision

**D1. A workspace names one of its brands as its identity.** A new per-tenant
pointer, `brand:workspace-identity` keyed `<tenantId>`, holds
`{ tenantId, brandId, setBy, setAt }`. No logo is copied: the pointer resolves to
the brand's current `identity` on every read, so editing the brand's logo updates
the workspace at once. One pointer per tenant (a workspace), not per org: the shell
has no global "current org", and a firm is a workspace.

**D2. Read: a narrow projection, any member.** `GET /host/openwop-app/brand/workspace-identity`
(authenticated, any member of the tenant) returns
`{ identity: { productName?, logo?: { markSrc?, lockupSrc?, markSrcDark?, lockupSrcDark? } } | null, brandId | null }`.
Only the name and the logo cross: no colors, typography, voice or governance. A
pointer whose brand was deleted reads `null` (fail-closed to the app brand), and a
brand in a foreign tenant can never resolve (tenant-keyed read).

**D3. Write: a workspace admin.** `PUT /host/openwop-app/brand/workspace-identity`
`{ brandId: string | null }` requires `host:members:manage` on the tenant. The brand
must exist in this tenant (404 otherwise). `null` clears the pointer. The change is
written to the brand audit trail (`recordBrandAudit`, actor named; ADR 0891 D9) and
the pointer is covered by the brand eraser (it holds a user id in `setBy`).

**D4. The signed-in shell prefers the workspace logo.** `useWorkspaceIdentity()`
(frontend `brand/`) reads D2 once per session after sign-in. `BrandLockup` and
`BrandMark` in the signed-in chrome show the workspace's lockup or mark (with its
dark variant) when set, and the app brand otherwise. Pre-login and public pages,
the favicon, the document title and the theme tokens stay the app brand's: the
deployment's identity is what an anonymous visitor sees.

**D5. A seam for printouts and exports.** The brand feature surface gains
`getWorkspaceIdentity(tenantId)` for server-rendered output, and the frontend
exports `useWorkspaceIdentity` and `<WorkspaceLogo>` for adopter print views
(CasaVoga CV-0258). An adopter uses the workspace logo when set and its own
fallback otherwise.

**D6. Set it in Appearance.** The Appearance panel gains a "Workspace logo"
section for workspace admins: choose one of the workspace's brands (with a preview
of its mark), or "Use the app's logo". A brand with no logo is listed but marked
"no logo".

**Alternatives weighed.**
- *Reuse the compliance `defaultBrandId`.* Couples two choices: switching
  compliance off would change the logo. Rejected.
- *A logo field on the workspace settings.* Duplicates the brand's validated asset
  lane, dark variants and audit. Rejected: a pointer reuses all of it.
- *Per-org identity.* The shell has no active org; orgs are chosen per feature.
  Per-workspace is what adopters (one firm, one workspace) need. A per-org override
  can be added later without changing D1's read.

## Phases

| Phase | Scope | Status |
|---|---|---|
| P1 | D1–D3 backend (store, routes, audit, eraser coverage), D5 surface method; tests incl. foreign-tenant, deleted-brand and non-admin cases | built; `adr1193-workspace-identity.test.ts` 9/9, sabotage-witnessed (tenant check and eraser removed → 2 red); erasure census, surface-parity and brand-probe tests green |
| P2 | D4 shell preference + D5 frontend hook/component + D6 Appearance section; i18n en/es/fr/pt-BR | built; `Sidebar.workspaceLogo.test.tsx` 4/4, sabotage-witnessed (preference removed → 2 red); `AppearancePanel.test.tsx` green; frontend `npm run build` gate green |

### Implementation notes (2026-11-29, P1 + P2 as built)

- `productName` in the D2 projection is the brand's `identity.productName`, else the
  brand's `name`, so a firm's sidebar shows the firm's name beside its mark.
- The audit row is the brand trail's own shape with one change,
  `{ field: 'workspaceIdentity', from, to }`: `false → true` on the chosen brand and
  `true → false` on the brand it replaced (`recordWorkspaceIdentityAudit`).
- Deleting a brand also clears a pointer that names it (best effort); the read stays
  fail-closed on its own.
- `setBy` matches no erasure-census field signal, so the store declares it with
  `declarePiiFields('brand:workspace-identity', ['setBy'])`, which the ADR 0464 gate
  reads; the brand eraser tombstones it.
- The Appearance nav entry moved from `superadminOnly` to
  `requiredScope: 'host:members:manage'` so a workspace admin can reach D6. The app
  identity editor stays super-admin-only on the server; a workspace admin sees its
  read-only notice and the Workspace logo section.

## RFC verdict

Host-extension routes under `/host/openwop-app/*`; no wire change. No RFC needed.

## Open questions

- Should a workspace's logo also replace the favicon inside the signed-in app? Not
  in this ADR: the favicon is cached per origin and would flicker between
  workspaces for a user in several.

# ADR 1380 — Share links for any canvas type

**Status:** Accepted, 2026-12-26 · implemented with this ADR
**Issue:** openwop-app#5924, ask 1 (CasaVoga)
**Surfaces:** `features/sharing` (backend and frontend), `features/featureExtensions.ts`
**Depends on:** 0122 (share links) · 0887 (publisher re-check) · 1122 (public assets) · 1160 (a canvas belongs to an org) · 1241 S2 (share-resolver seam)
**Wire:** none. Host-extension routes only.

## Context

App designs and slide decks can be shared by a public link. No other canvas type can, and an
adopter's type had no way in: the list of shareable types is closed. CasaVoga's mood board
needs one, and must leave prices and some images out of what a client sees.

## Decision

**D1. A canvas type shares under its own type id.** The owning feature calls
`registerCanvasShare({ canvasTypeId, featureId, audience })` from its `registerRoutes`. Links
then carry `resourceType: 'canvas.<name>'`. The host's own list stays closed. A canvas type
that nobody registered is refused like any unknown type, and a link to a type that has left
the build answers the uniform 404.

**D2. `audience` is required, and it is the only thing served.** It returns
`{ title, description?, state }` for an outsider. The stored state is never served as it is,
so a type cannot publish everything by forgetting to filter. The link preview card uses the
same answer. Files named in it become publicly readable while the link is live (ADR 1122);
files it leaves out do not.

**D3. The host decides who may publish.** Every canvas type uses the same rule
(`canvasEntitlement`): write access to the canvas and its owner, in the canvas's own org, asked
again for the publisher on every public read. A type cannot loosen it. The feature's toggle is
checked on every read, and the toggle and the plan on every mint.

**D4. The feature supplies the viewer.** `lazyExtensions.sharedCanvasViewers` pairs a type id
with a component that gets `title` and `state`. It runs for an anonymous visitor. With no
viewer in the build the page says so and shows nothing of the canvas.

**D5. Deleting a canvas deletes its links**, for every canvas type, registered or not.

A type offers the button in its editor with the existing `CanvasTypeDefinition.share`, minting
through `createLink(orgId, { resourceType: '<its type id>', … })`. Expiry, view caps, revoking
and recipient codes work as they do for every link.

## Alternatives

- **One `canvas` type for all, chosen by the stored canvas.** A link row would not say which
  feature owns it, so its toggle check would need the canvas first.
- **Serve the stored state unless a type filters it.** Rejected: the failure is silent and public.
- **Move app designs and slides onto this.** Their links are live under their own names. Not
  worth a migration.

## Not done

- No host canvas type (drawing, CAD, document) registers yet.
- One frame at a time, per-frame view counts and PDF. The viewer may page through frames itself.

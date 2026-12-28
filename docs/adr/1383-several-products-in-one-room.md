# ADR 1383 — Several products in one room picture

**Status:** Accepted, 2026-12-27 · implemented with this ADR
**Issue:** openwop-app#5888 (CasaVoga, for its board's Imagine action)
**Surfaces:** `features/scene-composer`, `features/media/imageGenRoutes.ts`
**Toggle:** `scene-composer`, off by default
**Depends on:** 0401 (image dispatch) · 0945 (grounded product pictures) · 1211 (who may read a file)
**Wire:** none. Host-extension route only.

## Context

A designer wants to see a set of products together in a room before presenting it. ADR 0945
does this for one product, inside a campaign brief. Nothing did it for several, or outside one.

## Decision

**D1. Two steps, and only one costs money.** Making an empty room is the existing image dispatch
on the workspace's own key. Placing the cut-outs is drawing: the same input gives the same
picture, free. `scene` is `{ brief }` (new room) or `{ assetId }` (a room already in the library),
so trying another arrangement does not buy another room. The answer names the room it used.

**D2. A product's pixels are only scaled.** Nothing asks a model to draw a product. The one thing
added is a soft shadow on the floor under each floor piece.

**D3. Input is 1 to 8 cut-outs.** An image that still has its background is refused with
`background_not_removed` and their positions in the list, before anything is paid for. The existing
`…/assets/:assetId/ai-edit` removes it. This route does not do so itself, because that is a
separate paid call per image and the person should see each result.

**D4. The layout is a hint, not a drawing tool.** Each piece has a `place` (`floor`, `wall`, or
`tabletop`: on the floor piece listed just before it), and may give a width (`scale`) and a centre
(`x`), as shares of the picture. The answer returns where each piece landed.

**D5. Provenance and access are media's.** The result carries `mode: 'composite'` with the room and
every cut-out by id and hash, and is marked as AI when any of them is. It has no fidelity
verdict, so a check says `needs_review`, never `pass`. A picture with a private project's image
in it belongs to that project.

**D6. Workflows get the free step only.** `ctx.features['scene-composer'].compose` takes a room
already in the library. The paid call stays the image-generate node, which a replay does not
repeat. No node pack ships here.

## Alternatives

- **Widen creative-briefs.** Its renderer is built around one product, ad copy and a client brief,
  and some distributions leave that feature out.
- **Send the products to a model as reference images.** It redraws them. That is ask 4 of the
  issue and needs an RFC.

## Limits

- Flat placement: no perspective, no matched light, no overlap handling. A rug photographed from
  above looks upright. It is a concept picture, not a rendering.
- Sizes are guesses unless given; real dimensions are not read.

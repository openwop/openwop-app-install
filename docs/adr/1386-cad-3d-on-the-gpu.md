# ADR 1386 — CAD 3D on the GPU: not openflow3d; a sandboxed three.js viewer when the trigger fires

**Status:** Proposed, 2026-12-28 · not yet accepted by David. No code changes with this ADR.
**Surfaces (when triggered):** `features/cad/Cad3dView.tsx`, `cad3d.ts`, `meshStore.ts`; `chat/artifacts/CadPreview.tsx`, `features/cad/InteractiveCad.tsx`; `features/ui-plugins` (`approvedArtifactViewers.ts` from #7954, `PluginFrame.tsx`); `host/uiPluginRpc.ts`
**Depends on:** 0388 (CAD program, Ruling B, P5 correction (c)) · 0333 (lazy-chunk rule) · 1021 (plugin frame egress) · 1251 (#7954, draft PR: openflow3d twin-viewer packs) · 1373 (#7678, proposed: main-frame 3D seams)
**Wire:** none now. Open question 1 may need a `ui-plugin/1` RFC in `openwop`.

## Context

- **What the CAD canvas holds.** Four primitive solids (`box`, `cylinder`, `sphere`, `cone`)
  plus a reference-only `mesh` kind (`backend/typescript/src/features/cad/artifactTypes.ts`;
  ADR 0388 Ruling B: an imported mesh is a host-served asset, never inlined). Imports are
  STL, OBJ and glTF, capped at 4 MB and 50,000 triangles (`meshCodec.ts` `MAX_MESH_TRIANGLES`,
  `meshAssets.ts`).
- **What the view draws.** The SVG view (`features/cad/Cad3dView.tsx`, `cad3d.ts`) draws at most
  8,000 triangles (`meshStore.ts:20`, `VIEW_TRIANGLE_BUDGET`). Above that it samples and shows a
  badge. It has no picking, no sections and no 3D measuring.
- **WebGL was deferred on purpose.** ADR 0388 P5 correction (c) deferred the optional Three.js
  viewer until a proven GPU need (large meshes or true PBR) arrives; the SVG projection stays
  the default, the fallback and the export tessellator.
- **Bundle room.** The ADR 0333 rule keeps 3D out of the entry bundle; every lazy chunk is held
  to 151 kB gzip (`frontend/react/scripts/check-bundle-budget.mjs` `CHUNK_GZIP_BUDGET`). 1373
  measured the Studio 3D chunk at 263.6 kB, about 115 KB over that ceiling.
- **Scope is endorsed.** The UX review places CAD at the Tinkercad precision tier, by design
  (`docs/steward/UX_UPGRADE-cad.md`, round-2 verdict).
- **The openflow3d route.** 1251 (#7954, draft) puts openflow3d's viewer in a sandboxed
  artifact-viewer plugin frame, and its Phase 4 left "the CAD 3D view on the openflow3d
  renderer" to a separate ADR. openflow3d needs a warehouse scenario to render anything and
  has no STL import, sections or measuring.
- **Demand.** No open issue asks for GPU CAD.

## Decision (proposed)

**D1. openflow3d is not used for CAD.** It is a warehouse-scenario renderer, not a mesh viewer;
adapting CAD documents to scenarios buys nothing CAD needs. Accepting this ADR records 1251
Phase 4 as closed.

**D2. The SVG view stays the default.** It is what loads first, the fallback when WebGL is
unavailable, and the only source for exports and PNGs. A GPU view is opt-in per session and
never what loads first.

**D3. The trigger is measured demand.** Nothing is built until a measure crosses a threshold
David sets. Proposed measures:

- the share of opened CAD artifacts whose meshes exceed 8,000 triangles and are sampled;
- the share of sessions that open an artifact with an imported mesh at all;
- explicit requests (issues, adopter asks) for realistic shading or large-mesh viewing.

**D4. When triggered: a first-party three.js viewer pack.** It goes on the approved-viewer list
(`approvedArtifactViewers.ts`, from #7954) and is mounted from `CadPreview` and `InteractiveCad`.

- The host answers `artifact.read` with the document plus resolved mesh bytes; the frame never
  fetches.
- No network access: the existing `pluginFrameCsp` and `sandbox="allow-scripts"`, unchanged.
- **Option C instead**, if 1373's host-owned `three` chunk lands first: a lazy in-app chunk
  loaded only after the opt-in.

| | Frame pack (B′) | Lazy chunk (C) |
|---|---|---|
| Isolation | Opaque origin, no network | Runs in the app origin |
| Bundle | Outside the app's chunk budget; own 1 MiB cap (D5) | Needs 1373's `three` chunk; counts against 151 kB |
| Mesh access | Host must push resolved bytes (open question 1) | Reads `meshStore` directly |
| Live edits | Needs `host.documentChanged` handling | Same React state as the SVG view |
| Picking/selection back to the editor | Over postMessage | Direct |

The frame is the default shape because it needs no bundle exception and isolates a large
third-party renderer; C wins if 1373 already pays for `three`.

**D5. Budgets.** The frame entry stays under 1 MiB. A first-load check on a low-end profile
(throttled CPU and network) is part of the gate before the opt-in is offered.

**D6. Accessibility.** Keyboard orbit, pan and zoom, and a text alternative (solids, sizes,
mesh names) inside the frame. Under forced colors the SVG view is used.

## Alternatives considered

- **A. Improve the SVG view** (picking, sections, 3D measuring). About 1–2 weeks (estimate).
  Allowed independently of this ADR and of the trigger.
- **B. openflow3d in the frame.** Rejected (D1).
- **B′. A plain three.js frame.** The chosen eventual shape (D4).
- **C. A lazy in-app chunk.** Needs 1373's host-owned `three` chunk; kept as the alternative in D4.
- **D. Wait.** Effectively the state until D3's trigger fires.

## Consequences

- No code changes now. The SVG view, its 8,000-triangle sampling and its exports are unchanged.
- 1251 no longer carries a CAD phase; the openflow3d pack stays a twin viewer.
- When triggered, CAD gains a second renderer to keep in step with the SVG one (materials,
  `resolveMaterial`, mesh posing). The SVG view stays the reference for exports.

## Preconditions (before anything ships)

- #7954 merged, and its feature flag on wherever this ships.
- The ADR 1021 exfiltration residual accepted for proprietary geometry: a plugin can navigate
  its own frame, which reaches anywhere where the SPA is served without the production
  `frame-src` (local dev, adopters not on Firebase Hosting), and WebRTC still leaks.
- The host pushes document changes for live edits. The openflow3d viewer in #7954 ignores
  `host.documentChanged`.

## Open questions

1. Can `artifact.read` return a host-built payload (the document plus a GLB), or does that need
   a `ui-plugin/1` RFC in `openwop`?
2. Should this wait for 1373's `three` chunk and take C instead?
3. Which usage measure in D3 is the trigger, and at what threshold?

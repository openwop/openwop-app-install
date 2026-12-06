# ADR 1196 — Canvas editor layout slots: a rail section and `selectFrame`

Status: Accepted (2026-11-29, the user: "ADR and build"). Implemented in the PR
that carries this ADR.

A canvas type can put its own section at the top of the editor's left rail
(`RailSection`). It can select a frame by id (`selectFrame`). Both replace
reaching into the chassis's DOM. Frontend only: no route, wire or RFC.

## Context

ADR 1160 D5 deferred this. CasaVoga's mood-board studio
(`casavoga-boards`) needs two things the chassis (`canvas/CanvasEditorPage.tsx`)
did not offer:

1. **A place in the left rail for its "Bring in" panel.** It finds the rail by
   class name (`closest('.cv-editor').querySelector('.cv-editor__palette')`) and
   portals into it (`InteractiveBoard.tsx`). It orders itself there with CSS
   against chassis children (`styles.css`).
2. **A way to open a remembered frame.** On a reload it re-opens the frame the
   page remembered (`assist.resumeFrame`) by clicking the tab's element id
   (`document.getElementById('cv-tab-<frameId>').click()`, `definition.tsx`).
   The chassis already honours `?frame=<id>` on load (ADR 0886 SL2UX-4), but a
   type had no way to select a frame itself.

Both target chassis internals. A rename of a class or an id would move or break
the studio silently, with no type error and no failing chassis test.

## Decision

### D1 — `RailSection` on the type definition

`CanvasTypeDefinition.RailSection?: ComponentType<RailSectionProps>`:
- **Placement:** the chassis renders it FIRST in the left rail, inside
  `.cv-editor__rail-section`, in every mode (frames, tree, elements, graph).
- **Context:** it receives the same editor context as `ToolbarExtras`
  (`RailSectionProps = ToolbarExtrasProps`): `orgId`, `canvasId`, `docName`,
  `dirty`, `activeFrame` and `selectFrame`.
- **Collapsing:** it collapses with the rail.
- **Ownership:** the section owns its own UI and state, exactly as the toolbar
  slot does.

### D2 — `selectFrame(frameId): boolean`

It is passed to both slots. It selects the frame with that id exactly as a tab
click does: it sets the active frame and clears the selection. It returns
`false`, changing nothing, when no frame has that id. It is stable across
renders, so an effect can depend on it.

### D3 — what is not API

`.cv-editor__palette`, `cv-tab-<id>` and the rail's children's order remain
chassis internals. A type that needs more uses a slot. If a slot is missing, the
type asks for one here rather than reaching into the DOM.

## Alternatives weighed

1. **Declare the class name and tab id stable.** This freezes markup, and the
   chassis can then never restructure the rail or the strip.
2. **A generic portal target.** It is the same coupling with a nicer name, with
   no ordering and no editor context.
3. **Route `?frame=` through a `navigate()` call.** The chassis reads `?frame=`
   only on load. Re-reading it on every change would fight the user's own tab
   clicks.

## Tests

`canvas/__tests__/CanvasEditorPage.test.tsx`, "ADR 1196", over the real slides
definition:
- the section renders inside the left rail's slot;
- `selectFrame` with a real id selects that tab, and the slot sees the new
  `activeFrame`;
- an unknown id returns `false` and changes nothing.

Sabotage: dropping the `RailSection` render, or a `selectFrame` that does not
move the strip, reds it.

## Adoption

CasaVoga replaces its portal with `RailSection`, and its `cv-tab-` click with
`selectFrame(wanted)`, at the sync that brings this in.

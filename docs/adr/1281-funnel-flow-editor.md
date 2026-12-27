# ADR 1281 — A flow view of the funnel (Campaign Studio FUN-01)

Status: implemented

Date: 2026-12-21

## Context

Campaign Studio FUN-01 asks for a "visual flow editor with pages, decisions and
connections". The gap: "a canvas showing steps and branches, with drag, connect,
keyboard use and undo".

Mapped on `origin/main` (2026-12-21):

- **The funnel editor is a list.** `FunnelDetailPage` shows one card per step and one
  row per routing rule (condition → target step). Steps are reordered with up and down
  buttons. There is no undo.
- **"Add rule" is disabled until a step has an id**, and ids were minted by the server
  on save. A new step therefore could not be linked to before the first save.
- **Funnels store no layout.** The order of `steps` is the default route. Rules
  (`StepRule {when?: {outcome | utm}, goto}`) override it, first match wins.
- **The builder's xyflow canvas cannot be lifted out.** `BuilderCanvas` is tied to the
  builder's store, catalog and ports.
- **The app has a domain-neutral canvas:** `canvas/graph/GraphSurface` (ADR 0323). It
  provides pan and zoom, drag, keyboard nudges, connect by pointer or keyboard, edge
  cycling (`e`), Delete on an edge, a minimap, and an "add connected" affordance. It
  reports every change through callbacks. `ui/useHistoryState` is the generic undo
  stack. `features/app-builder/DataWorkspace` is the precedent for using both.

## Decision

### D1 — a step may carry a position, and a writer that omits it keeps it

- `FunnelStep.position?: { x, y }` is canvas units. It is layout only, and routing
  never reads it.
- **Validation:** exactly two finite numbers within ±100 000, rounded to whole units.
  Anything else is a 400 on `steps`. `null` clears a stored position.
- **Carried by step id when a writer leaves the key out:** the funnel agent's tools, a
  chain node, and an older tab do not know positions, and must not wipe the layout.
  Unlike offers and bindings, a position is kept across a kind change, because where a
  step sits has nothing to do with its kind.
- **Clones copy positions.**
- **Step ids sent by the client are capped at 100 characters.** They were unbounded,
  and D2 now mints them on the client.
- The public funnel views map specific step fields, so a position never reaches a
  visitor.

### D2 — the flow view, on `GraphSurface`

`FunnelFlowCanvas` is its own lazy chunk, so the list editor stays light.

- **Drawing:**
  - One node per step, at its saved position, or else in a left-to-right row by order.
    The node shows the step's kind and its page; the entry step is badged.
  - **Order links:** from each step to the next, labelled "next". They are derived from
    the order and cannot be deleted. Delete on one says how to change the order (move
    the step in the list).
  - **Rule links:** one per rule, labelled with its condition ("If accepted", "If
    declined", "tag = value", "Always").
- **Editing:**
  - **Connect** two steps (pointer, or `c` on a focused step) to add an "Always" rule.
    Its condition is changed in the panel under the canvas, which offers the same
    choices as the list.
  - **Delete** a selected rule link.
  - **Add a step after** a selected step. It is inserted right after that step, so it
    is that step's next. It has an id at once and needs a page before the funnel can
    be saved.
  - **Enter** on a step opens it in the list view, scrolled into view and focused.
- **Gestures are refused** for a viewer and for a funnel locked for editing, through
  the surface's `readOnly`.

### D3 — one undo history for both views

The steps under edit live in `useHistoryState` (depth 30):

- **One entry each:** a structural change (connect, delete, add, condition change,
  kind or page change, reorder, list edits).
- **One entry per gesture:** a drag or a burst of keyboard nudges. `start` opens the
  entry, and later moves replace it.
- **No entry per keystroke:** typing (a step name, a link tag) replaces in place.
- **The history resets** on every load, including the reload after a save.
- **Controls:** Undo and Redo buttons on the flow view, plus Ctrl/⌘+Z, Ctrl/⌘+Shift+Z
  and Ctrl/⌘+Y on the canvas (not inside a text field).

New steps get an id on the client (`crypto.randomUUID()`) in both views, so a rule can
point at a step before the first save. The server keeps a client id (`coerceSteps`).

Saving is unchanged: one `PATCH` of the whole steps array with `expectedUpdatedAt`. The
server's existing checks (pages in the org, `goto` targets, the 20-step and 10-rule
caps, the structure check before publish) are the real gate.

## Alternatives weighed

- **Reuse the builder's xyflow canvas.** Rejected: it is bound to the builder's store
  and catalog. It also brings the xyflow theming traps (`--xy-*`) this canvas does not
  have.
- **Lay out automatically and never store positions.** Rejected: a drag that is lost
  on reload is not an editor. The row layout is still the default for steps nobody
  placed.
- **Make order links editable (drag to reorder).** Deferred: the order is the
  fallback route, and changing it from a link drag is easy to do by accident. The list
  keeps the explicit up and down buttons.
- **Store the layout per funnel instead of per step.** Rejected: it would need its own
  carry, clone and cleanup rules. Per step, it rides the ones that already exist.

## Limits

- Edge labels sit in the surface's `aria-hidden` SVG. A screen-reader user hears a link
  as it is selected (`e` cycles a step's links, and the surface announces each). The
  list view stays the complete accessible form of the same rules.
- New steps added on the canvas start as a landing step with no page. The page is chosen
  in the list (Enter on the step opens it there).
- The flow editor does not lay out steps for the user beyond the first row. Many
  unplaced steps form one long row until arranged.

## Implementation record

| Decision | Where | Witness |
|---|---|---|
| D1 | `backend/typescript/src/features/funnels/funnelsService.ts` (`coercePosition`, `carryPositions`, clone, `MAX.stepId`) | `funnel-clone.test.ts` "step positions": 8 breaks, all red |
| D2 | `frontend/react/src/features/funnels/FunnelFlowCanvas.tsx`, `FunnelDetailPage.tsx`, four locales, `global.css` | `stepRename.test.tsx` "the funnel flow editor": 14 breaks, all red |
| D3 | `FunnelDetailPage.tsx` (`useHistoryState`, `typeSteps`, `newStepId`) | the same cases (undo/redo, keyboard undo, one entry per nudge, reload resets) |

Wider runs:

- **Backend:** all 30 funnel test files (216 tests) pass.
- **Frontend:** 18 files (funnels, `GraphSurface`, `useHistoryState` users; 312 tests)
  pass.

## Open questions

None for the user.

# ADR 1209 — Films: detail branches and camera paths

Status: Accepted (2026-12-02, the user, in the release manager's session). Proposed earlier the same day. Code phases may start; 1207 and 1208 are built in parallel. Builds on ADR 1075, ADR 1207
(position seam, reversal) and ADR 1208 (transition seam); places obligations on
ADR 1127 (render). Requested by the DeckTalk adopter for DT-G25 nonlinear spatial
storytelling (DeckTalk ADR 0076; `docs/upstream/film-branches-and-camera.md`, identical
in every DeckTalk worktree checked, last changed in DeckTalk commit `126899fcf`,
2026-11-17). User decision 2026-12-02: ADR and design review before code.

## Context

A presenter wants to step out of the main story into a detail scene ("Pricing"),
then return to the exact cue they left. Later, scenes should sit on a shared board so
moving between them is a camera move rather than a cut.

What exists today (`origin/main` `991fa2cf30`):

- **Linear only.** `filmSteps` flattens every scene in order (`contracts/films.ts:116-118`);
  `FilmScene` has no position, branch or camera field and the schema is closed
  (`:23`, `:31`, `:34-45`).
- **Position is internal and index-based.** `FilmPosition` is `{step, progress, blank}`
  over `filmSteps(film)` (`playback.ts:3`); `FilmPresenter` starts at step 0 and
  remounts on `source` (`FilmPresenter.tsx:26`); the transport starts from
  `firstFilmPosition` (`useFilmTransport.ts:11`).
- **Audience.** The audience window receives `audienceFilm(film)` (notes stripped,
  `contracts/films.ts:113-115`) and a validated position (`FilmPresenter.tsx:150`,
  `playback.ts:12-16`).
- **Takes.** Rehearsal events name `sceneId`/`cueId` and are looked up in `filmSteps`
  (`contracts/filmPerformance.ts:31`).
- **Exports.** No render or public film projection exists yet; ADR 1127 (Proposed)
  plans the MP4 path over the film contract.
- ADR 1207 adds the outward `onPosition` report and a `next/back` handle; ADR 1208
  adds a compositing transition seam (`FilmScene.enter`).

## Decision

### D1 — Detail scenes are marked in the film, outside the main path

`FilmScene` gains `branch?: { from: string; label: string }`:

- `from` names a **main-path cue id** (cue ids are already unique across the film,
  `contracts/films.ts:100`), or a main-path scene id meaning that scene's held start
  step. The detail is offered **only when the presenter is settled at exactly that
  step** (review C2: this makes the return point film data, see D2).
- `label` (≤ 120) is the presenter's button text ("Pricing").
- Validation: `from` exists and is on the main path (so there is exactly one level of
  branching — a detail scene cannot be the parent of another); at least one main-path
  scene exists and `scenes[0]` is a main-path scene, because `evaluateFilm` falls back
  to `film.scenes[0]` (`contracts/films.ts:122`; review M1); at most 12 detail scenes
  (`FILM_LIMITS.detailScenes`); detail scenes count toward the existing scene and cue
  limits.

`filmSteps(film)` keeps its name and meaning: **the main path**. Detail scenes are
excluded from it. A film without `branch` produces byte-identical steps. A new
`detailSteps(film, sceneId)` returns one detail scene's steps.

### D2 — Position gains an optional detail scene; the return point stays private

`FilmPosition` gains `detail?: string` (a detail scene id). With it set, `step`
indexes `detailSteps(film, detail)`; without it, `filmSteps(film)` as today.
`evaluateFilm` takes the same optional argument. `validPosition` checks that
`detail` names a detail scene and `step` is in range.

**The return point is film data, not a stack (review C2).** Because a detail opens
only from its `from` step, settled (D1), the place to return to is always that step
at `progress: 1`, derivable from the film. The first draft kept the return point as a
private transport stack; that made the detail's entry transition (ADR 1208 D6) depend
on state the evaluator and the audience window cannot see. Now `evaluateFilm` at a
detail scene's first step uses the `from` state as `previous`, purely, and the
audience window draws the same transition from the snapshot alone. There is no stack
to leak, and `FilmPosition` carries only `detail`.

### D3 — Presenter: open and return

- **Open detail.** When the current main-path position is settled at a branch's
  `from`, the presenter shows a "Detail: Pricing" button beside Next and an entry in
  the timeline. Activating it moves to the detail scene's first step. If the scene has `enter` (ADR 1208), the transition
  plays; otherwise a cut.
- **Inside a detail.** Next/Back move within the detail scene (ADR 1207 rules apply).
  Next at the detail's last settled step does nothing (it does not fall through into
  the main story). A banner reads "In detail: Pricing — Return to story".
- **Return.** Restores the `from` step at `progress: 1`, the settled state of the cue
  the presenter left. A cut in P2. An animated return (the camera move of D6) needs a
  pure position for "between the detail's current state and `from`"; P4 defines it
  (a `returning` progress on the detail position, evaluated with the detail's current
  step as outgoing and `from` as incoming) or keeps the cut.
- **Keyboard.** `Escape` returns when not in fullscreen. Browsers reserve `Escape` in
  fullscreen to exit it, so `U` also returns; the Return button is always present.
  `D` opens the detail offered at the current position (if there are several, it
  focuses the first detail button). The keys go into ADR 1207's shared key map.
- **Rehearsal capture** records detail positions: events already carry `sceneId`/`cueId`,
  so the take validator looks a step up in main **and** detail steps. Replay
  reconstructs the path as presented.
- **`onPosition`** (ADR 1207) gains `detail: string | null` in its report. No new
  callback.

### D4 — Controlled start position

`FilmPresenter` gains `initialPosition?: FilmPosition` (read once at mount; validated
with `validPosition`, ignored if invalid). With ADR 1207's `onPosition` as the output,
an adopter can persist the position across reloads and restore it. A changed
`source` still remounts (a different film or revision must not inherit a position by
accident); an adopter that wants continuity across a revision passes the saved
position as `initialPosition` to the new mount. This replaces the request's
`onPositionChange`: one output seam, not two.

### D5 — Two projections: live audience keeps details, exports drop them

- `audienceFilm(film)` stays the **live** projection. It strips notes, as today, and
  now also strips `branch.label` (presenter-only button text; review H5), keeping
  `branch.from` so the audience can tell detail scenes from main scenes and compute
  the same step indices and entry transitions. The audience schema therefore allows
  `branch` without `label`; the editor schema requires it. Detail scenes themselves
  stay in the projection because the audience must draw one when it is opened. That
  means an unopened detail scene reaches the audience window's memory, exactly as an
  unrevealed later main scene does today; the acceptance "no branch or presenter-only
  data" is met in the sense that no presenter control text or navigation state is
  sent. If an adopter needs unopened details withheld, that is a per-snapshot
  projection and a separate decision.
- A new pure `linearFilm(film)` in `contracts/films.ts` is the **one export projection**:
  it drops detail scenes and every `branch` field. ADR 1127's `RenderRequest`, and any
  future public or handout projection, must take its input through `linearFilm`. By
  default exports are linear.

> The request asked that detail scenes be excluded "from `audienceFilm` exports by
> default". We split the two meanings: the live audience projection needs them, the
> export projection must not have them. One function per meaning, each with one
> owner.

### D6 — Camera paths, later, as a transition

`FilmScene` gains `camera?: { x: number; y: number; scale: number }`, the scene's
place on a shared board (`x`, `y` in board units −10…10, `scale` 0.1–4).

A camera move is **not a second animation system.** It is the host built-in
transition `openwop.camera@1` on ADR 1208's seam: its `composite(progress)` translates
and scales the outgoing and incoming layers by the delta between the two scenes'
`camera` values, so both scenes are seen moving across one board. A scene whose
`enter` names `openwop.camera@1` but that lacks `camera` on either side is a
validation error. Entering and returning from a detail scene use the same transition
when both scenes have `camera`.

- **Duration** comes from `enter.durationMs` (≤ 10 000), as for any transition.
- **Reduced motion** cuts, as every transition does (ADR 1208 D6).
- **Exports render camera moves as authored.** The request asked that exports use cuts
  unless camera motion is enabled in the render plan. We decline a per-export switch:
  it would let the approved film and the delivered file differ, which is the
  divergence ADR 1208 exists to remove. An author who wants a cut in exports does not
  set a camera transition on that scene.

## Alternatives weighed

- **Detail scenes in the main step list, skipped by default.** Every reader of
  `filmSteps` (transport, timeline, takes, render) would need a skip rule, and step
  indices would shift for any film that gains a detail. Rejected for a separate list.
- **Arbitrary graph (multi-level branches, links between details).** Not requested;
  unbounded navigation state; one level covers DT-G25. A deeper graph would need its
  own ADR.
- **Send the return stack to the audience.** Leaks presenter navigation; the audience
  needs only what to draw. Rejected.
- **A separate camera tween engine.** Duplicates the transition seam; two ways to
  move between scenes would drift. Rejected.
- **Controlled `position` prop.** Splits the single-clock transport (ADR 1076).
  Rejected in ADR 1207; `initialPosition` is enough.

## Trade-offs

- `FilmPosition` gains a field, so every snapshot consumer must accept it; old
  audience windows of an older bundle would refuse a detail position (`validPosition`
  is strict). Presenter and audience always come from the same build, so this is a
  deploy-boundary blip, not a compatibility break.
- The board coordinate space is abstract; a camera move between scenes with very
  different scales can look like a zoom through empty space. Authoring guidance, not
  enforcement.

## Phased plan

| Phase | Scope | Acceptance |
|---|---|---|
| P0 | Depends on ADR 1207 P1–P3 (`onPosition`, step totals, reversal); adopter order puts branches last | — |
| P1 | Contract: `branch`, `detailSteps`, `FilmPosition.detail`, `evaluateFilm`/`validPosition` detail argument, `linearFilm`, limits | **Every existing fixture film produces byte-identical `filmSteps`, `evaluateFilm`, `audienceFilm` and validation results**, and `linearFilm(film)` deep-equals `film` minus notes for films without details; a two-level branch, a missing parent, a parent inside a detail, and a 13th detail scene are each refused |
| P2 | Presenter: open/return, banner, keys, `initialPosition`, `onPosition.detail`, takes over detail steps | Open from cue A, step inside, return → position equals A at `progress: 1` (the DT-G25 acceptance); the detail button is absent unless settled at `from`; `Escape`/`U`/button all return; no posted audience message contains notes or `branch.label` (test inspects every message); a take recorded through a detail replays the same path |
| P3 | ADR 1127 obligation: `RenderRequest` takes `linearFilm` | A render of a film with details contains no detail-scene frames |
| P4 | Camera: `FilmScene.camera`, `openwop.camera@1` on the ADR 1208 seam | Requires ADR 1208 T1 (transition seam and built-ins). Reduced motion never animates the camera; camera composites are identical in DOM and canvas rasterisers at sampled progress; a camera transition without `camera` on both scenes is refused |

## Replay, determinism and headless render

- A detail position is `(detail, step, progress)`, evaluated by the same pure
  function; seek and replay need no history beyond what a take records.
- The return point is film data (`branch.from`), so a replay needs nothing beyond the
  take's events.
- Exports are linear through `linearFilm` (P3). Camera moves are ordinary transitions
  and render through ADR 1208's P4 path.
- No OpenWOP run events, workflows or replay/fork paths are involved.

## Security

- No presenter-only data reaches the audience: there is no return stack, `branch.label`
  and notes are stripped from the live projection (P2 test), and `onPosition` carries
  ids only. Unopened detail scenes do reach the audience window (D5).
- New fields are bounded strings and numbers in the closed schema; unknown fields stay
  refused.
- Detail scenes are under the same canvas authority as the rest of the film: no new
  route, permission or storage.

## Accessibility

- Open, inside and return are reachable by keyboard (D3), with a visible Return
  button and a banner that names the detail. The banner is a status region announced
  once on entry and once on return.
- Reduced motion never animates the camera.
- Focus does not move on open or return (as today, keys never move focus); the Return
  button is reachable by Tab.

## RFC gate

**Host-local; no RFC.** All fields are additions to the host-native `canvas.film`
schema (RFC 0071 lets a host define its own type; the served schema must still compile
under Ajv). The camera is a host built-in on the ADR 1208 host seam. Nothing changes a
run event, capability, endpoint contract or workflow shape.

## Decisions on the adopter's input

The request document has no open-questions section. DeckTalk's relayed answers
(2026-12-02) touch this ADR once: **"branches (DT-G25) last"**. **Adopted:** P0 depends
on ADR 1207 P1–P3, and the camera (P4) on ADR 1208 T1, so branches land after the
seam, reversal and transitions. Branch P1–P3 does not need scene renderers and may
proceed in parallel with ADR 1208 P1–P3.

## Architecture review

/architect (Track A; RFC gate checked, no wire) reviewed ADRs 1207–1209 together on
2026-12-02. Findings for this ADR and what changed:

- **CRITICAL C2 — the private return stack made detail entry impure.** ADR 1208's
  transitions need a `previous` state; a stack held only in the presenter's transport
  could not supply one to the evaluator or the audience window. A detail now opens
  only from its `from` step, settled, so the return point is film data and the stack
  is gone (D1, D2, D3). An animated return is deferred to P4 with a defined pure
  position, or stays a cut.
- **HIGH H5 — the projection contradicted its own acceptance.** The first draft kept
  `branch.label` in the audience projection while the acceptance said no presenter
  data reaches the audience. `audienceFilm` now strips `label` and keeps `from`; D5
  states plainly that unopened detail scenes reach the audience window.
- MEDIUM M1 — `scenes[0]` must be a main-path scene (`evaluateFilm`'s fallback).

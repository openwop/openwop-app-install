# ADR 1207 — Films presenter position seam, reversible cues, cue delay and hold

Status: Accepted (2026-12-02, the user, in the release manager's session). Proposed earlier the same day. Code phases may start; 1207 and 1208 are built in parallel. Follows ADR 1075 (shared film
timeline and presenter) and ADR 1076 (rehearsal timing and replay). Requested by the
DeckTalk adopter (DeckTalk ADR-0095, CL-02/03/05/06/07; DT-G33 measurement). User
decision 2026-12-02: these films-player changes go in as ADRs with a design review
before any code, including this small one.

## Context

The adopter's request (DeckTalk `docs/upstream/film-player-controls.md`, "Addendum
(2026-12-02)", branch `claude/decktalk-presenter-runtime`) asks for four things:

1. an `onPosition({cueId, positionMs, playing, mode})` callback on `FilmPresenter`;
2. an imperative `next()` / `back()` handle on `FilmPresenter`;
3. Back that animates the evaluator from the current t down to the cue's start
   (reduced motion: a cut);
4. optional cue fields `holdMs` (0–60 000) and `delayMs` (0–10 000), absent by default
   so every existing film evaluates identically.

What exists today (measured on `origin/main` `991fa2cf30`):

- **Contract.** `contracts/films.ts` is the one pure owner of the film data model,
  shared by backend and browser (ADR 1075). `FilmCue` is `{id, label, durationMs,
  changes}` (`:17-22`); `FilmStep` is `{sceneId, cueId, label, durationMs}` (`:25`);
  `FILM_SCHEMA` is closed, `additionalProperties: false` (`:31`, `:41-44`) and is
  interpreted by a bounded in-file checker so browser and server validate
  identically without a schema compiler (`:48-78`). `filmSteps` emits one held
  scene-start step per scene plus one step per cue (`:116-118`). `evaluateFilm(film,
  index, progress)` is a pure function of `(index, progress)` (`:119-139`).
- **Transport.** `useFilmTransport` owns one monotonic clock (`useFilmTransport.ts:8`).
  Manual progress advances at `1/durationMs` per ms (`:18-22`); every command goes
  through `change()` (`:30-40`), which also appends a rehearsal event when capturing.
  `moveFilm` (`playback.ts:6-11`) implements the ADR 1075 rule "Next during a
  transition completes it" and makes Back a **cut** to the previous step at
  `progress: 1`.
- **Presenter.** `FilmPresenter` takes `{film, source, assetUrls, performanceEndpoint,
  onUnsavedChange}` (`FilmPresenter.tsx:22`) and remounts on `source` (`:26`). It
  reports nothing outward except `onUnsavedChange`. Position is internal. Keys are
  handled at `:61-74`. The audience window receives a sanitized snapshot on every
  position change (`:75`) and re-validates it (`:150`).
- **Rehearsal takes.** `FilmPerformanceEvent` is `{atMs, sceneId, cueId, progress,
  animate, blank}` with an exact key set (`contracts/filmPerformance.ts:4-9`, `:28`);
  `compileFilmPerformance` reconstructs a position at any time and assumes forward
  motion (`:44-56`). The take is bound to `filmTimingHash(audienceFilm(film))`
  (`:13-18`).
- **Render.** No MP4 render exists. ADR 1127 (Proposed) plans a pure `renderCore`
  over `contracts/films.ts` with two rasterisers. There is no host autoplay mode: the
  host plays a film either manually or from a saved rehearsal take.
- **Toggle.** `films`, OFF by default, category Documents (`backend/.../films/feature.ts:15`,
  FEATURES.md "Animated films").

## Decision

### D1 — One outward position seam: `onPosition`

`FilmPresenter` gains an optional `onPosition?: (p: FilmPositionReport) => void`:

```ts
interface FilmPositionReport {
  sceneId: string;
  cueId: string | null;          // null = the scene's held start step
  stepIndex: number;             // index into filmSteps(film)
  stepCount: number;
  positionMs: number;            // motion-timeline time, see D4; holds excluded
  playing: boolean;              // a forward/reverse animation or a replay is running
  direction: 'forward' | 'reverse' | null;
  mode: 'live' | 'rehearsal' | 'replay';   // rehearsal = capturing a take
  blank: boolean;
}
```

- **Derived, never stored.** The report is computed from the transport's position and
  `filmSteps`/`filmTimeline` in one pure helper in `features/films/playback.ts`. It
  carries no notes, labels, titles, element text or rehearsal events.
- **Cadence.** Called synchronously after every discrete change (step, settle,
  direction, blank, mode), and at most every 250 ms while motion runs. No call while
  idle. A throwing callback is caught and logged once; it never breaks playback.
- **No second callback family.** The adopter also asked for `onCueChange` and
  `onEnded`. Both are derivable from this report (`cueId` changed; last step settled),
  so the host ships one callback. ADR 1209's controlled-position need (`initialPosition`)
  reuses this same report as its output; it does not add `onPositionChange`.

### D2 — An imperative handle, routed through the existing transport

`FilmPresenter` forwards a ref (`forwardRef` + `useImperativeHandle`, React 18):

```ts
interface FilmPresenterHandle { next(): void; back(): void; }
```

Both call the transport's existing `move('next' | 'back')` — the same function the
buttons and keys call — so rehearsal capture, the audience snapshot and the
completion-first rule apply identically. They are no-ops while a replay take is
loaded (as the buttons are, `FilmPresenter.tsx:109-110`). The handle exposes no
position setter, no seek and no film data. `jump` is not exposed in this ADR.

The ref forwards through the `source`-keyed wrapper (`:26`); a remount replaces the
handle, which is the React contract for keyed children. When the film is invalid the wrapper renders an
alert instead of a presenter (`:25`), so the ref is `null`; callers must treat a null
handle as "no presenter" (review M2).

### D3 — Reversible cues: Back plays backwards from the current t

`moveFilm` keeps its signature and gains a reverse branch; the transport gains a
direction:

| Situation | Next | Back |
|---|---|---|
| Held (`progress = 1`) on step k with `durationMs > 0` | as today (start step k+1 at 0) | **reverse step k from 1 to 0**, then rest on step k-1 at `progress: 1` |
| Held on a step with `durationMs = 0` (scene start) | as today | cut to step k-1 at 1 (as today) |
| Moving forward | complete (ADR 1075 rule) | **reverse from the current t** |
| Moving in reverse | **resume forward from the current t** | complete the reversal (cut to step k-1 at 1) |
| Reduced motion | cut | cut |

> **CORRECTED 2026-12-12 (row "Held on a step with `durationMs = 0` (scene start)"):** that
> row equated "scene start" with a 0 ms step, which was true when this ADR was written.
> Since ADR 1208 D6, a scene with an `enter` transition has a scene-start step whose
> `durationMs` is the transition's duration. Such a step is reversible like any animated
> step: Back held on it plays the enter transition backwards from 1 to 0 at
> `FILM_REVERSE_RATE`, then rests on the previous step (the previous scene's last step)
> at `progress: 1`. Reduced motion still cuts. A scene start with no `enter` is still a
> 0 ms step and still cuts. The decision rule below is unchanged; only the row's
> "scene start" label was too broad. The first scene can never carry `enter`
> (`validateFilm` refuses it), so step 0 is unaffected. Pinned by "scene starts after
> ADR 1208" in `frontend/react/src/features/films/filmReversal.test.tsx`.

The rule in one line: *a press in the direction of motion completes it; a press
against it reverses from where it is.* That keeps ADR 1075's completion-first rule
and is symmetric. It answers the adopter's "pressed again it carries on from the
current t" for direction changes, and differs from it for a repeated Back during a
reversal (we complete rather than speed up), for symmetry with Next.

- **Rate.** Reverse runs at 2.4× the step's forward rate (`progress` falls by
  `2.4/totalMs` per ms). The constant is exported from `playback.ts` so the adopter's
  runtime and the host use one number.
- **Purity.** `evaluateFilm(film, k, 0)` equals `evaluateFilm(film, k-1, 1)` within a
  scene (all earlier cues applied, the active one at its start), so landing on step
  k-1 at 1 is visually continuous. A test pins this equality for every step of the
  fixture films.
- **No new state.** Direction lives in the transport's `manual` ref beside
  `position` and `at` (`useFilmTransport.ts:12`). `FilmPosition` (`playback.ts:3`)
  is unchanged, so the audience snapshot shape is unchanged.
- **Audience.** The audience window draws whatever positions arrive. Because
  snapshots are posted on every position change (`FilmPresenter.tsx:75`), it mirrors
  the reversal frame by frame with no new message type.

### D4 — `delayMs` and `holdMs` on the cue, and one timeline function

`FilmCue` gains two optional integer fields in `FILM_SCHEMA`:

- `delayMs` (0–10 000): the cue's motion starts this long after the cue is
  triggered. It is part of the cue's motion and applies everywhere: manual
  presenting, replay, autoplay and render.
- `holdMs` (0–60 000): after the cue settles, **unattended** playback waits this
  long before the next cue. It applies only where nobody is pressing Next: an
  autoplay schedule and a render's default timing. It never applies to manual
  presenting, a rehearsal capture, or the audience mirror.

Model, chosen so the evaluator stays a pure function of `(index, progress)`:

- `filmSteps` adds `delayMs` and `holdMs` to a step **only when the cue has them**,
  and sets that step's `durationMs` to `delayMs + durationMs` (the step's total
  motion time, which the transport already uses for its rate). A film without these
  fields gets byte-identical steps.
- `evaluateFilm` maps step progress `p` to cue progress
  `clamp((p * total - delayMs) / durationMs, 0, 1)` (with `durationMs = 0`, any
  `p * total ≥ delayMs` is 1). With no `delayMs` this is the identity, so existing
  films evaluate byte-identically.
- A new pure `filmTimeline(film, { holds })` in `contracts/films.ts` returns each
  step's `startMs` and `endMs`. With `holds: false` it is the **motion timeline**
  (`positionMs` in D1 uses it). With `holds: true` it is the **unattended schedule**,
  the one function any autoplay — a future host autoplay, the adopter's release
  runtime, ADR 1127's `renderCore` when no take or narration supplies timing — must
  use. It is the single owner of "when does each step happen unattended"; nobody
  re-derives it.

### D5 — Rehearsal takes record reversal

`FilmPerformanceEvent` gains an optional `reverse: true`, present only on events
captured during a reversal. `validateFilmPerformance`'s key check (`filmPerformance.ts:28`)
admits it as optional; `compileFilmPerformance` (`:53`) subtracts at the reverse
rate when it is set. The take format stays `version: 1`: every existing take still
validates, and a take with `reverse` is refused by an older reader, which is the
safe direction (takes are host-private). `filmTimingHash` is unchanged and still
binds a take to the visual model, now including `delayMs`/`holdMs`, so a stale take
cannot be rebound to a re-timed film (ADR 1076).

### D6 — Shared key map (accepted in principle, last phase)

The adopter asks for one exported key map and gesture thresholds. The map becomes
pure data in `contracts/filmControls.ts` (`FILM_KEY_MAP`, `FILM_GESTURES`) and
`FilmPresenter`'s handler (`:61-74`) reads it, so the host player and the adopter's
release runtime cannot drift. The DOM ignore-list stays in the presenter (it needs
`Element`). This is P4 and may be dropped without affecting D1–D5.

### Not decided here: a host-built notes window

The host does **not** build the notes window. The adopter prefers the minimal seam,
and D1 + D2 are enough for it to build the window in its own `LiveFilmPage`. One
constraint: an adopter `BroadcastChannel` must not use the host's `owp-film:` name
prefix (`FilmPresenter.tsx:13`), which belongs to the notes-free audience channel.

## Alternatives weighed

- **Host-built notes window.** Rejected for now: window management, popup fallback
  and same-origin sync for one adopter, when the seam lets the adopter own it. Can be
  revisited if a second adopter needs the same window.
- **Controlled `position` prop instead of a callback + handle.** Makes the adopter the
  owner of the clock and splits the ADR 1076 single-clock invariant across two
  components. Rejected; ADR 1209 adds only `initialPosition`.
- **Store reversal history.** Unneeded: the evaluator is pure in t.
- **Delay as a separate step.** Would change step indices for every delayed film and
  break existing take addressing (events name `sceneId`/`cueId`, but positions and
  the presenter's timeline are index-based). Rejected in favour of folding the delay
  into the step's total.
- **Holds in manual presenting.** A hold that ignores Next surprises a live speaker.
  Rejected.
- **`holdMs` as a release option (the adopter's current shape).** Leaves unattended
  timing outside the shared contract, so the render and the release could disagree.
  Rejected; that disagreement is what the adopter wants removed.

## Trade-offs

`FilmStep.durationMs` now means "total motion time" for delayed steps. Its readers
on `origin/main` are the transport rate (`useFilmTransport.ts:20`), `moveFilm`
(`playback.ts:10`), `performanceEvent` and the take validator
(`contracts/filmPerformance.ts:32`, `:41`, `:53`); each wants total time, which is why
delay is folded into the existing field. The editor edits the cue's own `durationMs`
(`FilmEditorPage.tsx:46`), not the step's, and is unaffected. The adopter's runtime
copy of these readers must make the same change (review H6). A 60 s hold cap and a 10 s delay cap are the adopter's existing values, so stored
DeckTalk releases migrate without clamping.

## Phased plan

| Phase | Scope | Acceptance |
|---|---|---|
| P1 | `onPosition` + `FilmPresenterHandle`, with `filmTimeline` introduced for `positionMs` (no new film fields yet, so it is the running sum of today's step durations) | Report contains no notes or text (a test passes a film with notes and greps the reports); cadence ≤ 4 Hz under motion; handle no-ops during replay; ref is `null` on an invalid film |
| P2 | Contract: `delayMs`/`holdMs` in `FILM_SCHEMA` and `FilmCue`; `filmSteps`, `evaluateFilm`, `filmTimeline` with delays and holds | **Every existing fixture film (unit fixtures, `blankFilm`, the e2e `localFilm`) produces byte-identical `filmSteps` and `evaluateFilm` output at sampled `(index, progress)`** (snapshot taken before the change); out-of-range values refused by `validateFilm` on both sides; `filmTimeline(holds:false)` sums to the sum of step totals |
| P3 | Transport + `moveFilm`: reverse direction, rate constant, completion/reversal table; take `reverse` field | Every row of the D3 table as a `playback.test.ts`/`useFilmTransport.test.tsx` case; `evaluate(k,0) === evaluate(k-1,1)` for every step; reduced motion never animates in either direction; existing v1 takes still validate and replay identically; a reversal round-trips through capture → replay |
| P4 | `contracts/filmControls.ts` key map | Presenter's key handling unchanged for existing keys (existing tests green) |

> **CORRECTED 2026-12-02 (P2 implementation):** two precisions, no change of decision.
> (1) "the e2e `localFilm`" does not exist as a film: `e2e/support/localFilm.ts` serves the
> front-page intro poster. The e2e acceptance film is `blankFilm('A live visual story')` with
> notes (`e2e/films.acceptance.ts:16`), and that is the fixture the byte-identity golden uses,
> beside `blankFilm` and a multi-scene unit fixture (`frontend/react/src/features/films/testFilms.ts`).
> The golden was committed in P1, before any contract change, and is never regenerated.
> (2) `filmTimeline` entries keep `endMs` as the step's motion end in both modes; with
> `holds: true` a step's `holdMs` moves the NEXT step's `startMs`. A trailing hold on the
> last step is therefore read from `filmSteps(film).at(-1).holdMs`, not from the timeline.

> **CORRECTED 2026-12-02 (P3 implementation):** four deviations from the text above.
> (1) **`moveFilm`'s signature is extended, not kept.** The table's "moving in reverse" rows
> need the current direction, which a `FilmPosition` cannot carry, and the result must say
> which way the transport now moves. So `moveFilm(film, position, command, reducedMotion,
> motion?)` takes an optional fifth argument (default: forward while `progress < 1`, else
> held) and returns `FilmMove = { position, direction }`. The four leading parameters are
> unchanged; the transport is the only in-repo caller. The adopter's runtime copy must follow
> (same obligation as H6). `FilmPosition` and the audience snapshot are unchanged.
> (2) **The rate constant lives in the contract.** `FILM_REVERSE_RATE` is defined in
> `contracts/filmPerformance.ts`, because `compileFilmPerformance` replays reversals and a
> contract cannot import from `frontend/`; `playback.ts` re-exports it, so the adopter
> still imports one number from one place.
> (3) **`evaluate(k, 0) = evaluate(k-1, 1)` holds to float rounding, not bit for bit.** An
> active cue at `p = 1` computes `from + (to - from) * 1` (e.g. `-0.5 + 0.6 =
> 0.09999999999999998`), while the next step assigns `to`. Making them bit-equal would change
> every existing film's evaluation at `progress = 1`, which the byte-identity golden
> forbids. The P3 witness asserts the same scene and every pose key within 1e-12, for every
> in-scene step of every fixture film. ADR 1208's continuity rule should cite it the same way.
> (4) `PerformancePosition` gains an optional `reverse: true` so a replay can report its
> direction; the transport turns it into `direction` and never puts it in a position.

Each phase is a separate PR with its own targeted tests; no full suite is claimed
from them. New backend tests go under `backend/typescript/test/` (ADR 1176), not
beside `src/features/films/`.

## Replay, determinism and headless render

- `evaluateFilm` stays a pure function of `(film, index, progress)`; delay is a
  remapping inside it, reversal is the transport choosing decreasing `progress`.
  Neither introduces a clock or randomness into the contract.
- Rehearsal replay reconstructs positions at any time, including mid-reversal (D5).
- ADR 1127's `renderCore`, when it lands, must take step times from
  `filmTimeline(film, { holds: true })` when the timing source is the film itself,
  and from the take or narration otherwise. That is recorded here as an obligation on
  ADR 1127 R0, not implemented by this ADR.
- No run events, workflows or OpenWOP replay/fork paths are involved.

## Security

- The report (D1) is a closed set of numbers, ids and enums. It cannot carry notes,
  because it is built from `filmSteps` (which has no notes) and the position.
- The handle (D2) can only do what a key press can.
- New schema fields are bounded integers in the closed schema; unknown fields remain
  refused (`contracts/films.ts:62-65`).

## Accessibility

- Reduced motion: every reversal and every delay is a cut (the transport already
  snaps progress under reduced motion, `useFilmTransport.ts:21`, `:86`).
- Keyboard: Back is reachable by ←, ↑ and PageUp, as today; the handle adds no new
  key. The step status (`FilmPresenter.tsx:113`) gains a "Reversing" state (new key
  `reversing` in all four locale tables; parity is a build gate). It stays a status
  region, updated per step, never per frame.
- `onPosition` is not an accessibility surface and adds no live region.

## RFC gate

**Host-local; no RFC.** `contracts/films.ts` is a host contract (ADR 1075). One
wire-adjacent fact must be stated: `FILM_SCHEMA` is registered as the
`canvas.film` artifact type (`backend/.../films/feature.ts:18`), and the artifact-type
registry advertises host types and serves their schemas
(`backend/.../host/artifactTypes.ts:1-13`, RFC 0071/0075). Adding optional fields to a
**host-native** type's schema is the host defining its own type, which RFC 0071
permits; it adds no protocol field, capability, event or endpoint. P1 must re-run the
artifact-type registry tests to confirm the served schema still compiles under Ajv
2020-12.

## Decisions on the adopter's open questions

From the 2026-12-02 addendum:

1. **Notes-window `BroadcastChannel` name and scope; two presenter windows.** The host
   does not build the window, so it does not choose the name. Constraint for the
   adopter: do not use the `owp-film:` prefix; scope the channel to the presenter
   session (the host's audience channel is already per opening, `FilmPresenter.tsx:87`).
   Two presenter windows of one film are two independent transports today; the host
   does not arbitrate between them.
2. **Should the audience window show the reversal or cut?** It shows the reversal. It
   draws the positions it receives and already receives one per position change, so a
   mirrored audience reverses exactly as the presenter does, with no new message.
3. **Holds in a live session's audience window, or only unattended autoplay?** Only
   unattended playback. The audience mirrors the presenter, and the presenter never
   waits on a hold.

### The adopter's own answers (DeckTalk, relayed 2026-12-02)

DeckTalk answered its questions after this ADR was drafted. They are requirements
input; each is recorded with whether this ADR adopts it.

| DeckTalk's answer | Adopted? | Why |
|---|---|---|
| Notes-window sync is a `BroadcastChannel` scoped to the presenter session id | **Yes** (as the adopter's own channel) | Matches answer 1. The host builds no window; the adopter's channel must avoid the `owp-film:` prefix and never carry notes to the audience window. |
| The audience window mirrors a reversal | **Yes** | Matches answer 2; no new message type is needed. |
| Holds apply only to unattended autoplay, never to a live audience window | **Yes** | Matches answer 3 and D4. |
| Hold cap 60 000 ms, so the release option migrates unchanged | **Yes** | D4 already caps `holdMs` at 60 000 and `delayMs` at 10 000. |
| Order: (1) `onPosition` + `next()`/`back()` ref; (2) reversible cues + `holdMs`/`delayMs` | **Yes, with the phases reordered** | The seam has no dependency on the timeline change, so it is now P1 (it introduces `filmTimeline` for `positionMs`, which on today's films is just the running sum of step durations). Delay/hold is P2 and reversal P3, because reversal's rate and landing rule use the step totals P2 defines. |

The earlier open questions in the same document (seek moving the audience window,
caption language, `Permissions-Policy`) belong to the DT-G24 controls request, which
is not part of this ADR. For the record: a presenter jump already moves the audience
at once through the snapshot path.

## Architecture review

/architect (Track A; RFC gate checked, no wire) reviewed ADRs 1207–1209 together on
2026-12-02. No CRITICAL finding applies to this ADR. It confirmed: one outward seam
(no `onCueChange`/`onEnded`/`onPositionChange` family), the handle routes through
the existing `move()` so capture and audience stay single-path, reversal adds no
state the snapshot must carry, and `canvas.film` is advertised at `/.well-known/openwop`
(`routes/discovery.ts:1034`) as a host-native type, so additive schema fields need no
RFC. Changes made:

- **HIGH H6 — the redefinition of `FilmStep.durationMs` needed its readers named.**
  Trade-offs now lists every reader with file:line and the adopter's obligation.
- **MEDIUM M2 — null handle on an invalid film** documented in D2.
- The ADR 1208 continuity rule (transition `composite(0)`/`(1)`) depends on this
  ADR's `evaluate(k,0) = evaluate(k-1,1)` invariant; P3's test is the shared witness.

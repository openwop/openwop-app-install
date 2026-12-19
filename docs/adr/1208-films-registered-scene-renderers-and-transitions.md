# ADR 1208 — Films: registered scene renderers and scene transitions

Status: Accepted (2026-12-02, the user, in the release manager's session). Proposed earlier the same day. Code phases may start; 1207 and 1208 are built in parallel. Builds on ADR 1075 (film
contract and player), ADR 1207 (step model, reversal) and ADR 1031 (adopter feature
seam); places obligations on ADR 1127 (render, Proposed). Requested by the DeckTalk
adopter (cinematic live deck PRD step 5; `docs/upstream/film-scene-renderers-and-transitions.md`
on branch `claude/cinematic-deck-prd`, davidscotttufts/decktalk PR #157). User
decision 2026-12-02: ADR and design review before code.

## Context

The adopter wants reviewed, data-driven picture scenes (a chart that breaks out of
its frame, a compounding ladder, countable shares) and 4–6 transitions in which both
scenes take part. They need GPU drawing and must look the same in the editor
preview, live presenting, the adopter's offline HTML release and the MP4 render. The
adopter cannot fork the player, so the extension point has to be in the host.

What exists today (`origin/main` `991fa2cf30`):

- **Closed element vocabulary.** `FilmElement.kind` is `'text' | 'image' | 'shape'`
  (`contracts/films.ts:7`, schema `:37`). Elements carry a box and a pose
  `{x, y, opacity, scale}` (`:4`); cues interpolate poses (`:119-139`).
- **Trusted DOM only.** `FilmStage` renders typed DOM and says "Film data cannot
  supply HTML, CSS, script, or a URL" (`FilmStage.tsx:5`). Its accessible name is the
  scene title plus visible text elements (`:8-10`). An image whose asset is missing
  shows its `alt` as text (`:16-17`).
- **Two validators, one function.** The backend validates every write and every
  presenter/audience read with `validateFilm` (`films/feature.ts:23`, `:40`, `:58`);
  the audience window re-validates every snapshot (`FilmPresenter.tsx:150`). The
  contract deliberately bundles no schema compiler (`contracts/films.ts:48-50`).
- **`canvas.film` is an advertised artifact type.** `FILM_SCHEMA` is registered with
  the RFC 0071/0075 artifact-type registry (`films/feature.ts:18`;
  `host/artifactTypes.ts:1-13`), which serves it at
  `/schemas/artifacts/canvas.film.schema.json` and validates with Ajv 2020-12
  (`artifactTypes.ts:15-21`, `:121`).
- **Adopter code has a seam.** ADR 1031: adopters add feature packages at
  `frontend/react/src/adopter/features/<id>/routes.tsx` and
  `backend/typescript/src/adopter/features/<id>/feature.ts`, discovered without
  editing upstream files (`frontend/react/src/features/adopterFeatures.ts:1-19`).
  ADR 0630's import gate forbids importing an excludable feature's
  `src/features/<id>/` modules from outside the registry
  (`scripts/check-feature-import-boundary.mjs:1-60`); `films` is excludable.
- **No render exists.** ADR 1127 (Proposed) plans a pure `renderCore` producing frame
  *states* with two rasterisers: real Chromium DOM (job) and a new canvas rasteriser
  (browser). It records that browsers cannot rasterise DOM into a frame
  (ADR 1127 D1).
- **Step model.** After ADR 1207: a step has a total motion time; Back reverses.

## Decision

### D1 — A new element kind `'scene'`, driven by a pose field

`FilmElement` gains `kind: 'scene'` with three fields:

- `renderer: string` — a registered renderer id (D3), e.g. `decktalk.compounding-ladder@1`;
- `params: object` — validated against that renderer's schema, at most 8 KB of
  canonical JSON;
- `alt: string` — required (≤ 1000, as for images).

**How a renderer knows where it is: a new optional pose field `phase` (0–1).** It is
allowed only on `'scene'` elements (semantic check) and is interpolated by the
existing cue machinery exactly like `opacity`. A ladder that climbs rung by rung over
three cues is three cues with `to: { phase: 0.33 }`, `0.66`, `1`. This decision is
the core of the ADR:

- the renderer's input is a pose the evaluator already produces, so seek, Back
  reversal (ADR 1207), delay, rehearsal replay and render all work with no new code
  path;
- a scene element can advance across several cues and hold between them, which a
  single per-step `progress` could not express;
- `phase` is absent from every existing element's `initial`, and the evaluator only
  writes keys a cue names, so existing films evaluate byte-identically (P1 test).

### D2 — Renderer module contract

```ts
interface FilmSceneRenderer {
  context: 'webgl2' | '2d';
  // The host owns the context (one shared WebGL 2 context per document, see D5).
  // `init` creates this element's GPU resources in it; false = cannot draw here.
  init(ctx: WebGL2RenderingContext | OffscreenCanvasRenderingContext2D,
       env: { pixelRatio: number; colorScheme: 'light' | 'dark' }): FilmSceneInstance | false;
  text(params: unknown, phase: number): string;   // ≤ 1000 chars; what is on screen
}
interface FilmSceneInstance {
  // Draws into the context's current viewport. May assume no GL state from any
  // earlier call: the context is shared with other elements and renderers.
  draw(frame: { phase: number; pose: FilmPose; params: unknown; width: number; height: number }): void;
  dispose(): void;   // releases this instance's GPU resources
}
```

- **Pure.** `draw` depends only on its arguments. No clock, no `Math.random` (any
  randomness is seeded from `params`), no network, no storage, no `eval`, no DOM
  outside the given canvas. The host cannot prove this of adopter code; it ships a
  conformance harness (P2) that every registered renderer's own tests run: seek
  equality (draw at `phase` after a jump equals draw after stepping to it, within a
  pixel tolerance), `OffscreenCanvas` support, idempotent `dispose`, bounded `text`.
- **`init` returns false** when the environment lacks what the renderer needs (e.g.
  WebGL 2). The renderer may implement a 2D path itself; the host does not require
  one.
- **Shared context, stateless draws.** Because the host shares one context across
  every element and renderer in a document (D5), a renderer must set all GL state it
  relies on inside each `draw` and must not touch resources it did not create. The
  harness checks this by interleaving two instances' draws and comparing each with a
  solo run.
- `reducedMotion` is **not** passed: a pure renderer has no motion of its own; motion
  comes only from `phase` changing, which the transport already snaps under reduced
  motion.

### D3 — One closed registry, populated only from adopter code

- **Descriptor vs module.** A *descriptor* is pure data:
  `{ id, paramsSchema, maxParamsBytes ≤ 8192 }`. A *module* is code:
  `load: () => import('./ladder.js')`. Film data supplies only an id and params; it can
  never supply code, a URL, shader text or a schema.
- **Where descriptors live.** Both the backend (authority) and the browser (player,
  audience window, offline release) must validate params identically, and the
  contract bundles no schema compiler. So descriptors are pure modules under a new
  ADR 1031 adopter path, **`contracts/adopter/film-scenes/<feature-id>/<name>.ts`**, which openwop-app
  never writes. Both registries import them through a generated index, exactly as
  ADR 1031 generates the backend adopter list.
- **The running app loads renderer code only from adopter source (review C1, as
  corrected by C3).** The one source of each renderer is a self-contained module in
  the adopter's ADR 1031 frontend tree,
  `frontend/react/src/adopter/features/<feature-id>/film-scenes/<name>.ts`, compiled
  into the app bundle. The app never fetches, mounts or evaluates renderer bytes that
  a pack delivers at runtime: that is what OpenWOP RFC 0117 §2 forbids for
  `kind: "frontend-plugin"` packs ("MUST NOT load plugin bytes into the host's own
  execution context"; `backend/.../host/uiPluginRpc.ts:22-28`), and a renderer that
  draws synchronously in the stage's frame cannot live behind its iframe RPC. A
  pack-delivered *runtime* renderer would need that iframe path or a new RFC in
  `../openwop`, and is out of scope. Self-contained artifacts built **from** this
  source (the offline HTML release, the MP4 render) are a different case, decided in
  D3a.
- **Where modules register.** An adopter frontend feature declares
  `filmScenes: [{ id, load }]` on its `FrontendFeature`. The shell composes all
  declarations into one registry at boot, in a shell module outside `src/features/`
  (so adopter code never imports `features/films/`, which ADR 0630 forbids), the way
  the chat card registry is a shell seam. The films feature reads that registry; it
  does not own a second one.
- **Closed and checked at boot.** Ids match `^[a-z0-9-]+\.[a-z0-9-]+@[1-9][0-9]*$`.
  A descriptor file lives at `contracts/adopter/film-scenes/<feature-id>/<name>.ts`,
  and the id's namespace must equal `<feature-id>`, which must be a registered
  ADR 1031 adopter feature (review H4: the descriptor, not a frontend declaration, is
  what binds an id to its owner). Duplicates throw at module load (as
  `composeBackendFeatures` does for features). **Both sides must agree (review H4):**
  the frontend's boot check refuses a descriptor with no module and a module with no
  descriptor, so the backend can never accept params for a renderer the player cannot
  load. A test over the generated index runs the same check in CI.
- **Params schemas use a normalised subset (review H1).** The current interpreter is
  film-specific, not general: it ignores a schema's `pattern` value and always applies
  the id regex (`contracts/films.ts:74`), iterates `required` without a guard (`:60`),
  defaults `maxLength` to 64 (`:73`), and words its `const`/`minProperties` errors for
  films (`:54`, `:63`). P1 therefore generalises it (the pattern comes from the schema,
  `required` defaults to `[]`, messages are parameterised) with a test that every
  existing `FILM_SCHEMA` error path and message is unchanged. A params schema may use
  only `type`, `properties`, `required`, `additionalProperties: false`, `items`,
  `minItems`, `maxItems`, `enum`, `minimum`, `maximum`, `maxLength` and `pattern`
  (bounded length, no backreferences). Any other keyword, or an object without
  `additionalProperties: false`, is a boot error, never a silent pass.
- **One registry for the install, global ids.** Ids are namespaced, so per-adopter
  registries would add nothing but a second lookup. A tenant toggle does not hide a
  renderer: a stored film must stay renderable; the declaring feature's toggle gates
  only its authoring UI.
- **The major version is in the id.** `@1` → `@2` is a new renderer with its own
  schema. A renderer may change pixels within a major only for bug fixes; ADR 1127's
  `RenderResult` must record the renderer module's build hash so an approved render
  names the code that drew it.

### D3a — Offline HTML release and MP4: the pack build inlines the pinned source

**The gap (review C3).** DeckTalk has two more render paths, and both live in a pack:
the offline HTML release (`packs/vendor.decktalk.nodes/film-release.mjs`, which
inlines a hash-locked engine into `film.html`) and the MP4 operator render (the same
pack, `hosted-render.mjs`, driving a headless-Chromium job). As first written, D3
("never a pack") meant `film.html` could not draw a scene element and exports would
fail by design, while D7 and P4 demand the same renderer on every path.

**Decision: option (a).** The pack's build step reads each renderer module (and the
shared-context driver, below) from adopter source, compiles it to a literal source
string, and writes it into a generated pack module. This is the mechanism DeckTalk
already uses for its timeline engine: `decktalk/scripts/generate-browser-runtime.mjs`
turns reviewed functions into literal sources in `browser-runtime.mjs` (`--write` to
regenerate, check mode otherwise), and `film-release.mjs` inlines them under a
script-hash CSP with an accepted-runtime-hash list
(`FILM_RELEASE_RUNTIME_SHA256`, `FILM_RELEASE_ACCEPTED_RUNTIME_SHA256`).

- **Generated module.** `packs/<pack>/film-scenes-runtime.mjs` exports only strings
  and hashes: `{ [rendererId]: { source, sourceSha256, literalSha256 } }` plus the
  driver. Loading the pack module on the backend executes none of it. The release
  generator concatenates the literals into `film.html`'s one inline script; the MP4
  path puts the same literals into its scene markup.
- **Compilation is pinned.** One esbuild version and option set (no minify, ES2022,
  no imports allowed except `import type` from `contracts/`), so a source compiles to
  the same literal on every machine.
- **The shared-context driver** (D5: one WebGL 2 context, viewport per element,
  `transferToImageBitmap`) is a small pure module, `contracts/filmSceneDriver.ts`.
  The app imports it; the pack build inlines it the same way. Otherwise the release
  and the stage could draw the same renderer through different drivers.

**Why this does not break RFC 0117.** §2 governs one thing: a host loading a
`kind: "frontend-plugin"` pack's bytes into the host's own execution context at
runtime. None of the three paths does that:

1. **The live app** runs renderer code compiled from adopter source into its own
   bundle (D3). It loads nothing from the pack.
2. **The offline release** is a self-contained document that runs in its own
   context, never the app's: opened from disk it is a `file:` document; served from
   Media it carries the host's `sandbox` CSP, so it has an opaque origin, no script
   access to the app, its storage or its cookies
   (`backend/.../host/assetServeHeaders.ts:11`, `:29`); and its own policy is
   `default-src 'none'` with a single hashed script, so it cannot fetch anything
   (`film-release.mjs:487`). The renderer copy inside it runs with no host
   credentials, which is the property RFC 0117 protects.
3. **The MP4 render** runs in a separate job process (ADR 1127 D2), not in the app.

The pack is `kind: "node"` and treats the renderer as opaque text it copies into an
artifact; it is not a frontend plugin and the host never evaluates that text.
**Condition that keeps this true:** any in-app preview of a release must load it from
the Media URL (sandbox CSP) or an `<iframe sandbox>` without `allow-same-origin`;
never `srcdoc` or a same-origin frame, which would run the inlined copy in the app's
origin. The P5 test asserts the preview's frame attributes.

**Drift between the app copy and the pack copy is prevented by one pin checked in
three places:**

- **The pin.** Each renderer descriptor (`contracts/adopter/film-scenes/...`) carries
  `sourceSha256`, the SHA-256 of the module's source bytes (LF-normalised). Changing a
  renderer means changing its pin in the same commit.
- **App build.** The frontend build hashes every registered renderer module and fails
  if any differs from its descriptor's pin. The app copy cannot ship unpinned.
- **Pack build.** The generator refuses to write a literal whose source hash differs
  from the pin, and its check mode (run in the adopter's CI) fails when the committed
  `film-scenes-runtime.mjs` is stale.
- **App startup.** The backend, at boot, imports the mounted pack's
  `film-scenes-runtime.mjs` and compares each `sourceSha256` with the descriptor
  pin. On mismatch it logs an error and marks that renderer **unavailable for
  export**: release generation and render requests that use it fail typed
  (`scene_renderer_drift`), while live presenting is unaffected. This catches a pack
  mounted from another checkout or version (the shared `~/.openwop-packs` hazard).
- **The test.** One adopter-side test asserts pin = app source hash = pack
  `sourceSha256` for every renderer, and recompiles each source to check
  `literalSha256`. Changing one byte of a renderer without re-pinning turns it red
  (sabotage witness).
- **Old releases still verify.** A release records the renderer `literalSha256`s it
  inlined, and the accepted-runtime list keeps earlier values, as ADR 0067 already
  does for the engine.

**Why not option (b)** (move the release runtime and operator render out of the pack
into adopter source). It changes where the generator lives, not what it produces:
`film.html` must still contain an inlined copy of the renderer, so the drift problem
and its pin are exactly the same. It would also move node logic that runs inside a
workflow (with durable suspend and replay) out of a node pack, against this repo's
"ship node packs" rule, and churn DeckTalk's ADR 0067 hash-locked release for no
gain.

### D4 — Validation: strict on write, tolerant on read, fail closed

`validateFilm(value, registry?)` gains an optional registry argument.

- **Write paths** (canvas save, seed, backend validate — `films/feature.ts:23-24`)
  pass the registry and are strict: an unknown renderer id, params over 8 KB, or
  params failing the schema are validation errors (`422`, `details.errors`).
- **Read paths** (presenter, audience, audience snapshot) are tolerant of one thing
  only: a renderer id the install no longer has. The element renders its `alt` (D5)
  with a visible "This scene can't be drawn here" note, and the film still plays.
  Params of a known renderer that fail its schema are still refused, as today's reads
  refuse any invalid film.
- **Without a registry**, `validateFilm` treats every `'scene'` element as unknown
  and strict paths refuse it. So a caller that forgets the registry fails closed, and
  every existing caller is unchanged for films without scene elements.
- **The advertised `canvas.film` schema** shows `params` as an object (≤ 8 KB is a
  semantic check). The registry's schemas are not merged into the advertised one:
  they are adopter code, and the semantic validator already goes beyond the
  advertised schema (duplicate ids, cue targets).

### D5 — What `FilmStage` does with a `'scene'` element

- Renders a `<canvas>` with an `ImageBitmapRenderingContext` (no GL context of its
  own), sized to the element's box × device pixel ratio and positioned by the pose
  like any element. The document's **one shared WebGL 2 context** lives on an
  `OffscreenCanvas` owned by the stage layer; each frame the stage sets the viewport
  to the element's size, calls the instance's `draw`, and moves the result into the
  element's canvas with `transferToImageBitmap()`. DOM z-order between scene elements
  and text, images and shapes is unchanged, and transitions still composite two DOM
  layers (D6). 2D renderers share one `OffscreenCanvas` 2D context the same way.
  Instances are created when the scene is current or next.
- Calls `draw` with the evaluated `phase` (default 0) and pose on every frame the
  stage renders. Under reduced motion the transport already settles `progress`, so
  the renderer receives the current step's **settled** phase — the final state of the
  current cue, not phase 1 of the whole element (a ladder on rung 2 shows rung 2).
- **Fallbacks, in order:** module not yet loaded → `alt` as text in the box, as for a
  missing image (`FilmStage.tsx:16-17`); `init` returns false or throws, or the load
  fails → `alt` as text, logged once; unknown id (read path) → `alt` + note.
- **Accessible name.** The stage label (`FilmStage.tsx:10`) appends each visible
  scene element's `text(params, phase)`, or its `alt` before the module loads.
- **Budget.** One WebGL 2 context per document whatever the number of elements, so
  the browser's live-context cap (about 16, fewer on Safari and iOS) is never
  approached; the presenter's two stages (`FilmPresenter.tsx:107`, `:117`) and the
  audience window each use at most one. At most 4 scene elements per scene (a new
  `FILM_LIMITS.sceneElements`) and at most 8 live instances per document (review M3),
  which bounds GPU memory instead of contexts. Instances more than one scene away are
  disposed. A lost context (`webglcontextlost`) disposes every instance and shows
  `alt` until it is restored.

### D6 — Scene transitions: compositing, not texture capture

`FilmScene` gains `enter?: { transition: string; durationMs: number }` (0–10 000),
naming a registered transition.

**Step model.** No new step is inserted. A scene with `enter` gives its existing
scene-start step (`contracts/films.ts:117`) `durationMs = enter.durationMs` and a
`transition` id. `evaluateFilm` at that step with `p < 1` returns, beside the scene,
`previous` (the previous scene at its last step, `progress: 1`) and
`transition: { id, progress: p }`. Step indices of every film are unchanged; a film
without `enter` gets byte-identical steps. Next completes a transition and Back
reverses it, by ADR 1207's table, with no transition-specific code.

**Why not texture transitions.** The adopter's sketch gave `draw` "both scenes'
rendered frames". The live stage and the job rasteriser draw scenes as DOM, and no
browser API turns a DOM subtree into a texture (ADR 1127 D1 records the same limit).
A texture contract would therefore work only in ADR 1127's browser rasteriser and
nowhere else — the approve-one-deliver-another split the adopter is trying to avoid.
So a transition is a **pure compositing function** over two layers:

```ts
interface FilmTransition {
  composite(progress: number, params: unknown): {
    outgoing: FilmLayerComposite; incoming: FilmLayerComposite; order: 'incoming-over' | 'outgoing-over';
  };
  overlay?: FilmSceneRenderer;   // optional canvas drawn over both layers
}
interface FilmLayerComposite {           // a closed vocabulary every rasteriser can apply
  opacity: number; x: number; y: number; scale: number; rotate?: number;
  clip?: { kind: 'inset'; top: number; right: number; bottom: number; left: number }
       | { kind: 'circle'; cx: number; cy: number; r: number };
}
```

DOM applies it as `opacity`, `transform` and `clip-path`; the canvas rasteriser
applies the same numbers. Both scenes take part, and the optional overlay canvas
gives the GPU effects (particles, light sweeps) a place that is identical everywhere.
Transition descriptors live beside renderer descriptors (D3) with the same rules;
`enter` may carry no params in v1 (the id names the whole effect).

**Continuity rule (review H3).** ADR 1207 relies on `evaluate(k, 0)` equalling
`evaluate(k-1, 1)`. For a transition step that holds only if `composite(0)` shows
the outgoing layer unchanged with the incoming layer invisible, and `composite(1)`
shows the incoming layer unchanged with the outgoing invisible (and any overlay
draws nothing at both ends). The P2 harness checks both ends for every registered
transition; one that fails is refused at boot in development and in CI.

**Which scene is `previous` (review C2).** For a main-path scene it is the previous
**main-path** scene (detail scenes, ADR 1209, are skipped). For a detail scene it is
the main-path state at its `branch.from` cue, settled (ADR 1209 D2), which is film
data, so the evaluator stays pure. `enter` on the first main-path scene is a
validation error: there is nothing to transition from.

**Host built-ins.** `openwop.fade@1` and `openwop.slide@1` ship with the host, so the
mechanism has first-party users and tests independent of any adopter. ADR 1209's
camera move is built on this same seam.

### D7 — Rules the host enforces and adopters prove

- **Exact seek.** The P2 harness: a renderer's `draw` after a jump equals `draw`
  after stepping, within tolerance; a transition's `composite` is a pure function
  (checked by repeated sampling).
- **No network, storage or eval — by review and harness, not by CSP (review H2).**
  The app's CSP allows `connect-src 'self'` and the API origins (`firebase.json:350`),
  so a renderer running in the app's origin *could* call the API with the viewer's
  session. Nothing in the browser stops it. The rule is enforced by code review of
  the adopter's renderer (it is adopter source, D3) and by the P2 harness, which runs
  each renderer with `fetch`, `XMLHttpRequest`, `WebSocket`, `localStorage`,
  `indexedDB` and `eval` stubbed to throw. `script-src` does block remote code and
  `eval`.
- **Shared render-scale ladder** (1, 0.84, 0.7, 0.58), chosen by the stage from
  measured frame time and passed through `pixelRatio`, so no renderer implements its
  own.

## Alternatives weighed

- **Arbitrary HTML/JS scenes in an iframe.** Rejected by ADR 1075 and again here: it
  is executable content from film data.
- **Renderer progress = the step's `progress`.** Simpler, but a scene element could
  animate only during one cue, and reversing or seeking across cues would need extra
  rules. Rejected for `phase` (D1).
- **Per-adopter registries.** No benefit over namespaced ids; doubles lookups.
- **Registry inside `features/films/`.** Adopter code would have to import an
  excludable feature's internals, which ADR 0630 forbids. Rejected for a shell seam.
- **Merging renderer schemas into the advertised `canvas.film` schema.** Would make
  the advertised schema depend on which adopter code is installed, and would publish
  adopter schemas on a protocol surface. Rejected.
- **Texture-based transitions.** Not drawable in the DOM paths (D6).
- **Insert a transition step between scenes.** Shifts every later step index for films
  that gain a transition. Using the existing scene-start step costs nothing.

## Trade-offs

- A compositing transition cannot do per-pixel effects between the two scenes
  (dissolve noise, displacement). The overlay canvas covers most of the adopter's
  examples; per-pixel transitions can be revisited if ADR 1127's canvas rasteriser
  becomes the only path for a film.
- Adopter renderer code runs in the host's origin with the user's session. That is
  true of every adopter feature (ADR 1031); the registry adds no new trust, but the
  review of an adopter renderer is a code review, not a data review.
- A renderer that changes pixels within a major changes how approved films look. The
  build hash in `RenderResult` makes that visible; it does not prevent it.

## Phased plan

| Phase | Scope | Acceptance |
|---|---|---|
| P0 | Depends on ADR 1207 P2–P3 (step totals, reversal) | — |
| T1 | **Transitions first** (adopter's order): `FilmScene.enter`, the transition descriptor registry (host built-ins only), `openwop.fade@1`, `openwop.slide@1`, `evaluateFilm` `previous`/`transition`, DOM compositing in stage, presenter and audience | Films without `enter` produce byte-identical `filmSteps`, `evaluateFilm`, `audienceFilm` and validation; `enter` on the first main scene refused; built-ins pass the continuity check (`composite(0)`/`(1)`); reduced motion cuts; Back reverses a transition by ADR 1207's table; audience draws transitions from snapshots alone |
| P1 | Contract: `'scene'` kind, `phase`, `FILM_LIMITS.sceneElements`, `validateFilm(value, registry?)`, generalised interpreter | Every existing `FILM_SCHEMA` error path and message unchanged; an HTTP test (the `films-access.test.ts` pattern) proves the save and seed routes pass the registry (strict) and the presenter and audience routes are tolerant only of an unknown id (review M5); **Every existing fixture film validates, produces byte-identical `filmSteps`, `evaluateFilm` and `audienceFilm` output** (snapshot before the change); unknown id, oversize or schema-failing params refused on write, both sides; no registry ⇒ every scene element refused on write; `phase` on a non-scene element refused; Ajv still compiles the served `canvas.film` schema |
| P2 | Adopter registry: descriptor path + generated index, `FrontendFeature.filmScenes`, shell composition, boot checks, adopter transitions; the conformance harness | Duplicate id, wrong namespace, unsupported schema keyword each throw at boot; the harness reds a deliberately impure test renderer (sabotage witness) |
| P3 | `FilmStage` scene canvases on the shared context, fallbacks, accessible name, budget, context loss | Test renderer: same pixels after seek and after stepping; at most one WebGL context per document with 4 scene elements across two stages; `alt` shown on load failure, `init() === false` and context loss; stage label includes `text()`; reduced motion never runs a transition (cut); audience window draws scene elements and transitions from snapshots alone |
| P5 | Pack-build inlining (D3a): pinned compiler, generated `film-scenes-runtime.mjs`, `contracts/filmSceneDriver.ts`, app-build and startup pin checks, `scene_renderer_drift`, preview frame rule | **Draws identically on every path:** a fixture film with the host test renderer, sampled at fixed `(step, progress)` points including mid-cue, mid-reversal and mid-transition, is drawn by the live `FilmStage`, by the offline `film.html` (opened from `file:` in the same Chromium) and by the MP4 path's frame for the same time; each scene element's pixel region matches the stage's within ADR 1127's SSIM tolerance, and the evaluator state (`phase`, pose) is equal. A drifted pack copy is refused at startup for export (`scene_renderer_drift`) and the live stage still draws; the in-app release preview frame has `sandbox` without `allow-same-origin` |
| P4 | ADR 1127 obligations: `renderCore` frame state carries `phase` and transition composites; job rasteriser runs the same modules in headless Chromium; `RenderResult` records renderer build hashes | Test renderer frames match between the live stage and the job within ADR 1127's SSIM tolerance; a render where a renderer cannot mount **fails typed** (`scene_renderer_unavailable`) instead of drawing the fallback |

> **CORRECTED 2026-12-02 (T1 implementation, branch `feat/films-1208-transitions`).**
> What T1 shipped differs from the table above in five places:
>
> 1. **The schema-checker generalisation moved from P1 into T1** (user direction when
>    the build started). `checkSchema` takes `pattern` from the schema, defaults
>    `required` to `[]`, checks `boolean`, and words its errors through
>    `SchemaCheckOptions`; `FILM_CHECK` keeps every film message.
>    `test/films-1208-identity.test.ts` pins every existing error path and message
>    against a snapshot taken before any change. **One message changes, and not
>    because of the generalisation:** adding `enter` to the scene object means a scene
>    with notes plus ONE unknown key no longer trips the "more keys than fields" bound,
>    so the next check names the key (`Unknown field: html.` instead of
>    `Unknown fields are not permitted.`), at the same path, still refused. The test
>    lists it by name; P1's `phase` will add the same kind of entry for poses.
> 2. **P0 is not met yet.** ADR 1207 is being built in parallel, so "Back reverses a
>    transition by ADR 1207's table" is witnessed against today's `moveFilm`: Back
>    mid-transition cuts to the settled previous step, which is exactly what
>    `composite(0)` shows. The transition is an ordinary timed step, so ADR 1207 P3's
>    reversal applies to it with no transition-specific code; re-run
>    `filmTransitions.test.tsx` when 1207 P3 lands.
> 3. **`FilmTransition.overlay` is deferred to P3**, which defines the renderer
>    contract it names. T1's interface is `{ id, composite }`.
> 4. **An unknown transition id is refused on every path in T1**, reads included,
>    because only host built-ins exist. Read tolerance for an adopter transition
>    the install no longer has is decided with the adopter registry (P2).
> 5. **The audience viewer's own reduced-motion preference also cuts a transition**
>    (`FilmStage`'s `reducedMotion`), not only the presenter's transport. A
>    transition mirrored from a presenter without reduced motion would otherwise
>    still animate on a reduced-motion audience screen. Cue animation in the audience
>    window is unchanged.
>
> No editor control for `enter` ships in T1 (it is not in T1's scope); film data
> sets it.

> **CORRECTED 2026-12-02 (P1 implementation, branch `feat/films-1208-p1-scene-contract`).**
>
> 1. **Where the registry comes from before P2.** `contracts/filmSceneRegistry.ts`
>    exports `installFilmRegistry()`, the ONE registry both the backend and the browser
>    pass to `validateFilm`. In P1 it is empty, so every `'scene'` element is refused
>    on write and drawn as `alt` on read. P2 fills it from the generated adopter index;
>    callers do not change.
> 2. **The signature is `validateFilm(value, registry?, mode = 'write')`.** D4 names
>    strict and tolerant paths; the mode argument is how a path says which it is. The
>    default is strict, so a caller that forgets both fails closed. Rehearsal-take
>    checks (`contracts/filmPerformance.ts`) and every browser load use `read`.
> 3. **The bounded checker treats an object WITHOUT `additionalProperties: false` as
>    open.** Only `FILM_SCHEMA`'s `params` is such an object (checked semantically);
>    every other film object is closed as before, and a params schema that leaves an
>    object open is refused (`filmParamsSchemaIssues`), so no params path can pass
>    unknown keys silently.
> 4. **The seed half of review M5 is pinned one level down.** The `from-artifact`
>    route needs a real readable run, so `test/films-1208-writers.test.ts` captures
>    the config the films feature hands the canvas-editor seam and checks that BOTH
>    the save and the seed validator are the strict registry check. The save,
>    presenter and audience routes are tested over HTTP
>    (`test/films-1208-routes.test.ts`).
> 5. **D5's first fallback ships now.** Until P3 draws anything, `FilmStage` shows a
>    scene element's `alt` in its box and appends it to the stage label (never the
>    params), exactly as for a missing image.
> 6. **One more intentional message change.** Adding `phase` to the pose schema
>    means `initial` with ONE unknown key now reports `Unknown field: <key>.` instead of
>    `Unknown fields are not permitted.`, at the same path, still refused. Listed by
>    name in `test/films-1208-identity.test.ts`.

> **CORRECTED 2026-12-02 (P2 implementation, branch `feat/films-1208-p2-adopter-registry`).**
>
> 1. **P1's correction note 1 is overtaken: the install registry is per side, and
>    callers changed.** The contract holds the pure `composeFilmRegistry` (and
>    `EMPTY_FILM_REGISTRY`); it cannot import a Vite glob or a backend-generated
>    module. The backend's copy is `backend/.../src/features/filmSceneRegistry.ts`
>    (`installFilmRegistry()`, from the generated
>    `src/features/adopterFilmScenes.generated.ts`). The browser's copy is
>    `frontend/react/src/filmScenes/registry.ts` (`FILM_REGISTRY`, from an eager glob).
>    Both call the same compose function, so both refuse the same things at boot.
>    `contracts/filmPerformance.ts` now validates with `read` and NO registry: its
>    callers already read the film through the install registry, and the contract
>    stays free of install state.
> 2. **Descriptor files export exactly one of `filmSceneDescriptor` or
>    `filmTransitionDescriptor`.** A transition descriptor is `{ id }`. Descriptors
>    are refused if they carry anything that is not JSON data (a function, for
>    example) or any field outside `id`, `paramsSchema`, `maxParamsBytes` and
>    `sourceSha256` (the D3a pin, format-checked now and enforced in P5).
> 3. **The owner is checked on each side against what that side knows:** the backend
>    against its ADR 1031 adopter feature directories, the browser against its adopter
>    frontend features' `id` (which names the backend feature, ADR 1031 P2). The
>    `openwop.` namespace is reserved for host built-ins.
> 4. **An adopter transition the install no longer has is tolerated on read** (a cut),
>    and refused on write, the same rule as an unknown renderer. This settles T1
>    note 4.
> 5. **"Refused at boot in development and in CI" for transitions is stricter.**
>    Adopter transition modules are lazy, so their composites are checked when each
>    module loads, in every environment: one that fails `filmTransitionIssues`, or
>    whose module names another id, is never used (the stage cuts) and logs an error.
> 6. **The harness lives in `contracts/filmSceneHarness.ts` and takes a surface
>    factory.** jsdom has no canvas, so the host's own tests use a small software 2D
>    surface. An adopter checks `OffscreenCanvas` support by passing an
>    `OffscreenCanvas`-backed surface in a real browser. Beyond D7's list, it also traps
>    `sessionStorage`, `Math.random`, `Date.now` and `performance.now`.
> 7. **`contracts/adopter/` is an adopter-owned path.** It is gitignored-by-convention
>    upstream, and the white-label zip build refuses to ship a tracked file there,
>    like the other ADR 1031 paths.
>
> **DeckTalk's upstream asks (ADR-0097, decktalk#158), recorded 2026-12-02.** Each
> has a DeckTalk stopgap. Decisions:
>
> - **U1, a backend registry seam outside `src/features/`: delivered in P2.** It is
>   `src/features/filmSceneRegistry.ts`, the same seam the films routes use, not an
>   adopter-only path. Adopter backend code calls
>   `validateFilm(value, installFilmRegistry(), mode)` without importing
>   `features/films`.
> - **U2, per-renderer export status (`ok | scene_renderer_drift`) from the startup
>   pin check, readable through U1: assigned to P5**, which builds that check.
> - **U3, a `FILM_SCENE_COMPILER` constant (esbuild version and options) in
>   `contracts/`: assigned to P5** (D3a).
> - **U4, a host generator library: NOT taken.** D3a puts the generator in the
>   adopter's pack build, not in host scope, so the adopter owns the whole script.
>   Recorded as a follow-up. Revisit it if a second adopter needs the same
>   generator.

> **CORRECTED 2026-12-02 (P3 implementation, branch `feat/films-1208-p3-stage-scenes`).**
>
> 1. **`contracts/filmSceneDriver.ts` ships in P3, not P5.** The stage needs the
>    shared-context driver to draw at all; P5 adds only the inlining and pin checks.
>    It is self-contained (type imports only) so P5 can inline it unchanged.
> 2. **Instance lifetime is the element's mount.** An instance exists while a scene
>    element is on a rendered stage: the current scene, the outgoing scene of a
>    running transition, and the presenter's "up next" preview. Leaving the stage
>    disposes it. That satisfies "created when current or next, disposed when more
>    than one scene away" without a separate scheduler. The document budget is 8
>    live instances; past it an element shows `alt`.
> 3. **`FilmTransition.overlay` lands here** (deferred from T1). It is typed loosely in
>    `contracts/filmTransitions.ts`, structurally the browser's `FilmSceneRenderer`,
>    because that module is shared with the backend, which has no DOM types. The stage
>    draws it in a third layer above both scenes with `phase` = transition progress,
>    only while the transition runs, and never under reduced motion.
>    `filmTransitionOverlayIssues` (harness) checks that it draws nothing at both ends.
>    The load-time check in the browser covers `composite` only, because it has no
>    pixel surface to spare.
> 4. **The registry, modules and driver reach the stage through a React context**
>    (`filmScenes/context.ts`), defaulting to the install registry and the document
>    driver. The presenter's two stages and the audience window therefore share one
>    driver, and tests supply their own.
> 5. **The render-scale ladder** (D7) steps on each element draw's measured time
>    (down above 12 ms, up below 4 ms) and scales the canvas's pixel size; the
>    renderer's `pixelRatio` is the device pixel ratio at `init`.

> **CORRECTED 2026-12-02 (P5 host side, branch `feat/films-1208-p5-pins`).**
> openwop-app builds only the host half of D3a; the pack generator and
> `film-scenes-runtime.mjs` are DeckTalk's.
>
> 1. **The driver pin is a constant, not a startup hash.** The runtime image has no
>    `contracts/` directory (only the builder stage does), so the backend cannot
>    hash `contracts/filmSceneDriver.ts` at boot. `FILM_SCENE_DRIVER_SHA256` in
>    `contracts/filmSceneCompiler.ts` is the pin; `test/films-1208-pins.test.ts` reds
>    when the driver changes without it.
> 2. **`sourceSha256` is now REQUIRED** in every adopter descriptor, transitions
>    included ("the same rules", D6): a transition's `composite` and overlay are code
>    the release inlines too. A transition descriptor is `{ id, sourceSha256 }`.
> 3. **Startup status has three values, not two (U2):** `ok`, `scene_renderer_drift`
>    (a mounted pack inlines a different source, a source that does not hash to its
>    own claimed pin, or a different driver), and `not_packaged` (no mounted pack
>    carries it). `filmExportIssues(film)` in `src/features/filmSceneRegistry.ts` (the U1
>    seam) turns them into typed codes, `scene_renderer_drift` and
>    `scene_renderer_unavailable`; the adopter's release and render code refuses on
>    them. No new `OpenwopErrorCode` was added: the callers are host-extension code.
>    The check imports a pack's runtime module only when the registry has adopter
>    entries, so upstream it imports nothing.
> 4. **`literalSha256` is not checked by the host.** Recomputing it needs the pinned
>    compiler, so it stays in the adopter's test, as the "The test" bullet says.
> 5. **The import rule lives in the app-build check**
>    (`scripts/check-film-scene-pins.mjs`, `filmSceneImportIssues`, in the frontend
>    `build` chain), which an adopter's generator may import. `FILM_SCENE_COMPILER`
>    (U3) is in `contracts/filmSceneCompiler.ts`, pinned to the esbuild both
>    lockfiles carry.
> 6. **The preview-frame condition is a host component:** `filmScenes/FilmReleaseFrame`
>    is the only in-app release preview. It sets `sandbox="allow-scripts"` (no
>    `allow-same-origin`), loads only http(s) URLs, never `srcdoc`, and a ratchet test
>    refuses `srcDoc` or `allow-same-origin` frames anywhere in the films code.
> 7. **Not built here:** P5's cross-path acceptance (the stage, `film.html` from
>    `file:` and the MP4 frame drawing a fixture identically). It needs DeckTalk's
>    generator and release runtime and belongs to DeckTalk's P5 test.
>
> **P4 is not started.** It is obligations on ADR 1127, which is Proposed with no
> `renderCore`, job rasteriser or `RenderResult`. It waits for ADR 1127's code.

## Replay, determinism and headless render

- Everything a renderer or transition draws is a function of evaluator output
  (`phase`, pose, transition progress) plus params. Rehearsal replay and seek therefore
  reproduce scene renderers and transitions with no new state.
- **Fallbacks are for viewing, never for export.** A live viewer without WebGL 2 sees
  `alt`; a render must not silently ship `alt` in place of an approved picture, so
  P4 makes it a typed failure.
- The same module runs headless in ADR 1127's job (headless Chromium with a pinned
  software GL) and, through `OffscreenCanvas`, in its browser rasteriser. There is one
  **source** of each renderer; the app bundle, the offline release and the adopter's
  MP4 path each carry a build of it, all held to the same pin (D3a).
- No OpenWOP run events, workflows or replay/fork paths are involved.

## Security

- **Closed registry.** Film data names an id; code comes only from the adopter's
  build. No URL, script, shader text or schema can enter through film data or
  params.
- **Params are data.** Size-capped (8 KB canonical JSON), validated against a schema
  in the closed interpreter vocabulary on every write and on every read of a known
  renderer, and passed to `draw` as a frozen deep copy.
- **Fail closed.** No registry, unknown id on write, or a schema with an unsupported
  keyword: refused. The only tolerated case (unknown id on read) draws `alt`, never
  the params.
- **Audience projection.** `audienceFilm` keeps scene elements and `enter` (they are
  visual) and still strips notes; `alt` and params reach the audience window, so the
  editor must say that params are visible to the audience like any element text.
- **Trust level, stated plainly.** A renderer has the same trust as any ADR 1031
  adopter feature: it runs in the app's origin with the viewer's session. The registry
  protects against film data choosing code; it does not sandbox the code. The CSP is
  unchanged; renderers load as same-origin chunks of the app's own bundle.

## Accessibility

- `alt` is required; `text()` feeds the stage's accessible name.
- Reduced motion: renderers receive settled phases; transitions cut.
- No interactive renderers in v1. An interactive renderer later needs its own ADR and
  keyboard operability.
- The "can't be drawn here" note is visible text, not colour alone, in all four
  locales.

## RFC gate

**Host-local and adopter-registry only; no RFC.** Renderer and transition registries
are host code seams. The film fields are additions to the host-native `canvas.film`
artifact type's schema, which RFC 0071 lets a host define; renderer schemas are
deliberately **not** published on the artifact-type surface (D4). No run-event field,
capability flag, event type or endpoint contract changes. If a future change wanted
other hosts to interpret `'scene'` elements (a portable film type), that would need an
RFC in `../openwop`, and so would advertising a renderer catalog.

## Decisions on the adopter's open questions

1. **Per-adopter registry, or global with adopter-prefixed ids?** Global, with ids
   namespaced to the declaring adopter feature and the major version in the id (D3).
2. **Which host process does the MP4 render?** ADR 1127's two backends, and nothing
   else: the Cloud Run job (headless Chromium over the built player, which includes
   the adopter's modules) and the browser export (`OffscreenCanvas`). Until ADR 1127
   ships, the adopter's operator render is the only MP4 path. It lives in the
   adopter's pack and inlines the pinned renderer literals (D3a), so it draws what the
   stage draws, and moving to the host job later changes no pixels.
3. **A `<canvas>` per scene element, or one shared WebGL context?** One shared WebGL 2
   context per document, decided now (D2, D5). The first draft chose a canvas per
   element and deferred sharing to a contract `@2`; the adopter's answer (below) is
   right that the context cap bites first on Safari and iOS, and deferring would have
   broken every renderer once. Each element keeps its own DOM canvas, fed by
   `transferToImageBitmap()`, so z-order and DOM-layer transitions are unaffected.
4. **Should transitions wait until reversible cues land?** Yes. ADR 1207's step-total
   and reversal changes land first (P0); transitions then reuse them and add no
   timeline code of their own.

### The adopter's own answers (DeckTalk, relayed 2026-12-02)

DeckTalk answered its questions after this ADR was drafted. They are requirements
input; each is recorded with whether this ADR adopts it.

| DeckTalk's answer | Adopted? | Why |
|---|---|---|
| One global registry with adopter-prefixed ids (`vendor.decktalk.*`), one validation path, no per-adopter forks | **Yes, with a different prefix form** | One global registry and one validation path, as D3 says. The namespace is the ADR 1031 adopter feature id (e.g. `decktalk.compounding-ladder@1`), not `vendor.<adopter>`, because the descriptor's directory names the owning feature and that is what the boot check verifies. A `vendor.` prefix would be a second naming scheme to keep in step. |
| One shared WebGL context per stage, not a canvas per element | **Yes, adopted, scoped per document** | Changed D2 and D5 (see answer 3). Scoped per document rather than per stage, because the presenter shows two stages and one context covers both. The renderer contract became stateless per draw to make sharing safe. |
| MP4: the adopter's operator render first, a host render worker later | **Yes** | Matches answer 2. The operator render must use the same modules and pass the P2 harness, so moving to ADR 1127's job later changes no pixels. |
| Order: transitions on the same timeline change, then scene renderers | **Yes, phases reordered** | Transitions (T1) come before scene renderers (P1–P3) and need only host built-ins, so they do not wait for the adopter registry. Adopter transitions arrive with the registry in P2. |

## Architecture review

/architect (Track A; RFC gate checked, no wire) reviewed ADRs 1207–1209 together on
2026-12-02. Findings for this ADR and what changed:

- **CRITICAL C1 — in-process renderers vs RFC 0117.** The adopter planned to ship
  renderers in a pack; RFC 0117 forbids in-process loading of pack-delivered
  front-end code. D3 now admits renderer and transition code only from ADR 1031
  adopter source, never a pack. *(Narrowed by C3 below: the rule covers what the
  running app loads, not a pack build that inlines the pinned source into a
  self-contained artifact.)*
- **CRITICAL C2 — `previous` for a detail scene was undefined** (array order is wrong,
  and ADR 1209's private return stack made it transport state). D6 now defines
  `previous` from film data: the previous main-path scene, or the detail's
  `branch.from` cue settled; `enter` on the first main scene is refused.
- **HIGH H1 — interpreter vocabulary overstated.** The checker ignores `pattern`
  values and assumes `required`. P1 generalises it with an unchanged-messages test;
  params schemas use a normalised subset.
- **HIGH H2 — "enforced by CSP" was false** (`connect-src 'self'`). Security now says
  the no-network rule is review + harness, and states the trust level.
- **HIGH H3 — transition continuity.** `composite(0)`/`composite(1)` end conditions
  added and checked by the harness.
- **HIGH H4 — descriptor/module drift and owner binding.** Descriptors sit under the
  owning adopter feature's directory; the frontend refuses unpaired descriptors or
  modules at boot.
- **CRITICAL C3 — follow-up from the adopter after the first review (2026-12-02).**
  C1's fix ("never a pack") broke the adopter's other two render paths, which live in
  its node pack: the offline HTML release (`film-release.mjs` → `film.html`) and the
  MP4 operator render. With D7/P4 requiring the same renderer everywhere, exports
  would have failed by design. C1 was also worded more broadly than RFC 0117: §2
  governs a host loading `frontend-plugin` pack bytes into its own execution context
  at runtime, not build-time bundling of adopter source into a self-contained
  artifact that runs in its own context. **Fix:** D3 now limits the rule to the
  running app; new D3a chooses option (a). The pack build inlines the renderer
  literal from adopter source, pinned by `sourceSha256` in the descriptor and
  checked at app build, pack build and backend startup, plus one adopter test.
  Option (b), moving the generator out of the pack, was rejected because the
  inlined copy and its drift problem stay the same. New P5 acceptance: the stage,
  the offline `film.html` and the MP4 frame draw a scene element identically at
  sampled positions. A drifted copy is refused for export with
  `scene_renderer_drift`.
- MEDIUM M3 (canvas cap per document) and M5 (route-level test of strict vs tolerant
  validation) folded into D5 and P1.

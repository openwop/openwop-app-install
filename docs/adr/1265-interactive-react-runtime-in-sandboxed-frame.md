# ADR 1265 — A React runtime for `interactive.react` artifacts, inside the sandboxed frame

Status: Accepted (decided 2026-12-19). Not yet built. The `/architect` security pass
(2026-12-19) found no Blockers, 4 Majors and 4 Minors, all folded in; the entry-budget
check is its own section at the end.

Date: 2026-12-19

Builds on: ADR 0128 (interactive artifacts; its OQ-1, "React execution model"),
ADR 1017 (script consent: the frame is static until the viewer runs it), ADR 0708
(the silent-downgrade fix), ADR 1021 (what a sandboxed frame can still do),
ADR 0055 (the artifact type registry).

> **DECIDED 2026-12-19 (user, release manager session 76):** ADR 0128 is implemented
> (Phases 1–6, with the ADR 1017 consent posture), and ADR 1017's header reads
> implemented. **Follow-up build: a React runtime, React plus Babel inside the
> sandboxed frame, so `interactive.react` renders.** It runs an `/architect` security
> pass before code and checks the entry budget. **React is in scope.** This is that
> ADR.

(The records half of the decision, ADR 0128 P2–P6 and the ADR 1017 header, landed in
#7022 and is not repeated here.)

## Context

Measured on `origin/main` @ `6fd507557c`:

- **Today `interactive.react` shows its source.** `chat/artifacts/defaultRenderers.tsx:65`
  maps it to `ReactInertRenderer` (`:43-51`): an info notice
  (`artifactReactUnsupported`, "Interactive React artifacts aren't rendered in this host —
  showing the source.", four locales) and a code block. The file header (`:11-12`) says
  "this host bundles no React/Babel runtime — IART-1".
- **The producers offer it anyway.** The type is registered with a raw-string schema
  (`backend/typescript/src/host/interactiveArtifactTypes.ts:43-44`); the
  `openwop:interactive-artifacts.render` tool takes `kind: 'react'` with JSX `source`
  (`features/interactive-artifacts/agentTools.ts:56-77`); the Visualizer prompt offers
  `react` with no caveat (`packs/vendor.openwop-app.interactive-artifacts.agents/prompts/visualizer.md:11-13`);
  and `FEATURES.md:318` advertises "live HTML/React/Mermaid/chart artifacts". So users
  are promised React and given source. This ADR closes that gap by building React, not
  by withdrawing the promise.
- **The frame** (`chat/artifacts/artifactSandbox.ts`, `SandboxedArtifactFrame.tsx`):
  - a `srcdoc` document whose meta CSP is
    `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;`
    (`artifactSandbox.ts:10-11`, built at `:23-25`);
  - static by default (`sandbox=""` plus `inert`), and `sandbox="allow-scripts"` only
    after the viewer presses Run (ADR 1017 D1), with no `allow-same-origin` (null
    origin), no top navigation, popups or forms; `referrerPolicy="no-referrer"`;
  - consent keyed by `artifactId:revisionId`, never persisted;
  - `MAX_BODY_CHARS = 512_000`.
  - ADR 1017 M1 records the residual: a running script can still navigate its own frame
    or use WebRTC. The real-browser egress witness is
    `frontend/react/e2e/artifact-sandbox-egress.spec.ts`.
- **No library is shipped into a frame today.** Mermaid renders in the parent and only
  sanitised SVG enters a `sandbox=""` frame (`MermaidDiagram.tsx`); charts are inline SVG.
  `frontend/react/public/` holds no vendored JS. There is no Babel or Sucrase dependency;
  the app's own React is 18.3 (`package.json:77-78`).
- **Budgets** (`frontend/react/scripts/check-bundle-budget.mjs`): entry gzip budget
  131 kB (`:300`; last measured 123.8 kB on `ea7da16598`, target 126 kB); every non-entry
  chunk 151 kB gzip (`:496`); one per-chunk override, `katex: 235 kB` (`:534-536`).

## Decision

### D1. React and Babel run inside the frame, inlined, so the CSP does not widen

When the viewer presses Run on an `interactive.react` artifact, the parent builds the
`srcdoc` from three inline scripts and the artifact:

1. the vendored **React and ReactDOM production UMD builds** (pinned to the app's
   React major, 18.3, so one React is audited);
2. the vendored **`@babel/standalone`** build, restricted at call time to the `react`
   preset (JSX) and TypeScript stripping, nothing else;
3. a small, host-owned **bootstrap** that transpiles the artifact source with
   `Babel.transform`, inserts the result as one more inline `<script>`, resolves the
   component's default export, and mounts it with `ReactDOM.createRoot`.

**The artifact source is data, never script text (architect M1).** It is carried in
`<script type="application/json" id="artifact-src">` with every `<` encoded as
`\u003c`, and the bootstrap reads it with `JSON.parse(textContent)`. Otherwise a
source containing `</script><meta http-equiv=refresh …>` would end the block and inject
markup into the frame document. That would stay inside the sandbox (the ADR 1017 M1
residual), but it would bypass the React-only mode. At build time, a check asserts that
no vendored bundle contains `</script` or `<!--` (case-insensitive), or rewrites them
to `<\/script`. `Babel.transform` runs with `sourceMaps: false`, `ast: false` and an
explicit preset and plugin allowlist; no plugin or config is resolved from the artifact
(architect m7).

All three are inline, so **the frame's CSP is unchanged**: `default-src 'none'` and
`script-src 'unsafe-inline'`, with no new script source, no `'unsafe-eval'`, and no
network. The bootstrap runs compiled code by inserting an inline script element, which
`'unsafe-inline'` already permits; it never calls `eval` or `new Function`.

### D2. Where the runtime bytes come from

The three scripts are a **lazy build artifact**, never part of the entry
(architect M2):

- `ReactSandboxRenderer` is itself a `lazy()` import, like `SandboxedArtifactFrame`
  (`defaultRenderers.tsx:30`), because `defaultRenderers.tsx` is imported at chat boot.
- It does `import('./reactRuntime.bundle.js?raw')` the first time a viewer presses Run
  on a React artifact, and caches the string for the page. Nothing pre-runs (architect
  m6).
- A `manualChunks` rule gives the runtime a stable chunk name, `artifact-react-runtime`,
  so it can carry its own `PER_CHUNK_GZIP_BUDGET` line (the `katex` precedent).

**Supply chain (architect M4):** a script builds the vendored files from `node_modules`,
under lockfile integrity, never by hand-copying. It pins **React 18.3 UMD** explicitly:
React 19 ships no UMD build, so a React upgrade must add a build step that produces an
IIFE. The SHA-256 of each vendored file is recorded in the repo, and a test fails if the
shipped bytes differ. The hash file names this ADR as the review reference.

### D3. What an artifact may import

- `react` (and `react/jsx-runtime`) resolve to the inlined React. Nothing else resolves.
- Any other `import` (e.g. `recharts`, `lucide-react`) fails inside the frame with a
  plain message rendered in the frame ("This component imports `recharts`, which this
  host does not provide"). Widening the set is open question OQ-2; each library added
  is another inlined, hash-pinned file and another budget line.
- The artifact cannot reach the parent: the frame posts nothing and the parent listens
  for nothing from it (the same as HTML artifacts today).

### D4. Consent, size and failure

- **Consent is unchanged** (ADR 1017): the frame shows the source, statically, until the
  viewer presses Run, per revision. In the static state the source is shown in the
  parent's code block and the runtime is **not** in any `srcdoc` (architect m8).
- **A running label the frame cannot cover (architect M3).** A React artifact can draw a
  convincing form, and text typed into it can leave through the ADR 1017 M1 residual
  channels (self-navigation, meta refresh, WebRTC; still passing at
  `e2e/artifact-sandbox-egress.spec.ts:155-157`). While the frame runs, the parent chrome,
  outside the frame, shows: "Running untrusted code. Don't type passwords or personal
  data." Copy goes through `t()` in four locales.
- **Stop always works (architect m5).** A render loop or Babel's parse time can stall the
  tab where the browser does not put sandboxed frames in their own process. The existing
  Stop control removes the frame.
- The artifact source keeps the 512,000-character cap. The runtime does not count against
  it.
- A transpile error or a render exception shows in the frame as text, and the parent shows
  "This component failed to render" with a "Show source" toggle. It never falls back to
  rendering anything outside the frame.

### D5. Rollout and toggle

A new toggle, **`interactive-artifacts-react`**, default **OFF**, `bucketUnit: tenant`,
effective only with `interactive-artifacts` (default ON). OFF ⇒ today's inert renderer.
Until it is on, the Visualizer prompt and the `render` tool description gain one sentence
saying React artifacts show their source on this workspace, so the producer stops
over-promising (the ADR 0596 honesty rule), generated from the toggle state rather than
hand-written. Turning it on in production is a user decision.

## Erasure, export, BYOK and egress

- **No new store**, no new route, no provider call. The artifact rows and their erasure
  are ADR 0055's.
- **Egress:** none added. The frame keeps `default-src 'none'`; the residual channels ADR
  1017 M1 records (self-navigation, WebRTC) are unchanged and are re-witnessed for React
  artifacts (P1).

## Phased plan

| Phase | Scope | Tests and witnesses |
|---|---|---|
| **P1 — runtime and renderer** | Vendored, hash-pinned React 18.3 UMD and `@babel/standalone` built by script; the `</script` build check; the JSON-carried source; the bootstrap; the lazy renderer and the named `?raw` runtime chunk; the running label; `ReactSandboxRenderer` replacing `ReactInertRenderer` behind `interactive-artifacts-react` (OFF); the budget line (below). | Unit: bootstrap transpiles and mounts a sample; a non-`react` import shows the in-frame message; a runtime error shows the failure state; **a source of `</script><meta http-equiv=refresh …>` renders as a transpile error and never navigates**; the runtime string is absent from `srcdoc` until Run; the running label renders outside the frame; Stop removes a frame in a busy loop. **Real-browser witness:** extend `e2e/artifact-sandbox-egress.spec.ts` with a React artifact that tries `fetch`, an `<img src=https://…>`, `document.cookie`, `parent.document` and `top.location`; each must fail exactly as for HTML. **Sabotage:** add `allow-same-origin` to the running sandbox and the witness goes red. Hash-pin test. Entry budget: `check-bundle-budget.mjs` shows the entry unchanged (± 1 kB for the renderer's lazy import site). |
| **P2 — producer honesty** | The toggle-derived sentence in the Visualizer prompt and tool description; `FEATURES.md:318` made accurate. | `promptCatalogParity` / `agent-prompt-tool-ids` stay green; a test that the sentence appears iff the toggle is off. |
| **P3 — rollout** | Demo workspace first; production is a user decision. | — |

## Alternatives weighed

1. **Load the runtime from an app-origin URL** (`script-src https://<host>/artifact-runtime/react-<hash>.js`,
   the ui-plugins precedent of a served frame document). Rejected: it adds the app origin
   to the frame's `script-src`. CSP path matching is dropped after a redirect, so any
   same-origin redirect could load other same-origin scripts into the frame, and the app
   origin also serves user-uploaded bytes (`/host/openwop-app/assets/:token`, hardened by
   ADR 0818 but still a script-gadget surface to reason about). Inline keeps the CSP
   exactly as reviewed in ADR 1017. The cost is parse time per run, measured in P1.
2. **Transpile in the parent and send only plain JS to the frame.** Rejected by the user's
   decision (Babel in the frame) and on boundary grounds: the parent would parse
   attacker-authored source in the app's own origin.
3. **Sucrase or esbuild-wasm instead of Babel.** Sucrase is far smaller but handles only
   syntax stripping; esbuild-wasm needs `'wasm-unsafe-eval'`. Kept as OQ-1 if P1's
   measured size or parse time is too high.
4. **Withdraw React from the producers.** Rejected: the user decided React is in scope.

## Open questions

1. **OQ-1. Babel's size.** `@babel/standalone` is large (P1 measures the exact gzip size;
   it is expected to exceed the 151 kB per-chunk ceiling). If the measured parse time on a
   mid-range laptop is above ~300 ms per Run, switch the in-frame transpiler to Sucrase
   (same D1 posture).
2. **OQ-2. Libraries beyond React.** ADR 0128's Phase 4 plan named recharts and lucide.
   Add them (each inlined, hash-pinned, budgeted), or keep React only?
3. **OQ-3. Default-on.** ADR 1017's open question (may an admin allow scripts by default)
   applies to React artifacts too; this ADR keeps the per-revision Run.

## RFC gate

**No RFC.** The runtime is frontend-only rendering of an already-registered host
artifact type (`interactive.react`, ADR 0055 registry, host-registered). No run event,
capability, endpoint or normative contract changes; the interactive-artifacts
capability advertisement (if any) is unchanged because the type already exists.

## Architect security pass (2026-12-19, `/architect`, Track A + Track B check)

Run on this draft against `origin/main` @ `6fd507557c` before the PR. Track B: no wire
change. No Blockers: the design keeps ADR 1017's CSP, consent gate, null origin, no
`'unsafe-eval'` and no parent listener, and inlining was preferred to an app-origin
`script-src`. All findings are folded in above.

| Id | Severity | Finding | Folded into |
|---|---|---|---|
| M1 | Major | Inlined bundles and artifact source can end the `<script>` block (`</script`, `<!--`) and inject markup into the frame document. | D1: source as escaped JSON; build check on bundles; P1 test |
| M2 | Major | `defaultRenderers.tsx` is imported at chat boot; a reachable `?raw` import could pull ~1 MB toward the entry, and hashed `?raw` chunk names cannot carry a budget line. | D2: lazy renderer, named chunk; budget section |
| M3 | Major | A running React UI can phish; typed input can leave through the M1 residual channels. | D4: running label in the parent chrome |
| M4 | Major | React 19 has no UMD build; vendoring must be scripted and hash-pinned. | D2 supply-chain paragraph |
| m5 | Minor | A render loop or parse time can stall the tab where sandboxed frames share a process. | D4 Stop; OQ-1 measurement |
| m6 | Minor | Several React artifacts each parse the runtime. | D2: per-page cache, never pre-run |
| m7 | Minor | Babel options must be explicit; no plugin resolution from the artifact. | D1 |
| m8 | Minor | The static state must not carry the runtime. | D4; P1 test |

## Entry-budget check (2026-12-19)

- **Entry:** `ENTRY_GZIP_BUDGET = 131 kB` (`check-bundle-budget.mjs:300`), last measured
  at 123.8 kB on `ea7da16598` (target 126 kB). This ADR adds **no entry bytes** beyond the
  lazy import site of `ReactSandboxRenderer` (expected < 1 kB). P1 records the measured
  entry before and after in this section, and the PR fails if the delta exceeds 1 kB.
- **Runtime chunk:** `artifact-react-runtime` (React 18.3 UMD + `@babel/standalone` +
  bootstrap, as raw text). It is expected to exceed the 151 kB per-chunk ceiling
  (`:496`), so it gets its own `PER_CHUNK_GZIP_BUDGET` line, set to P1's measured gzip
  size plus 5% and recorded here with the commit. If that number, or the measured parse
  time (OQ-1), is too high, the in-frame transpiler switches to Sucrase under the same
  posture.
- **Who pays:** only a viewer who presses Run on a React artifact, once per page.


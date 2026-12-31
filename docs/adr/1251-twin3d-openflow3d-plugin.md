# ADR 1251 — 3D material-flow twins (`community.openflow3d.canvas.twin3d`) through a sandboxed openflow3d plugin

Status: Accepted (Phase 3 host work implemented behind a switch, off by default; witnessed on a local dev host 2026-12-27)

Date: 2026-12-07. Drafted in a Claude Code session working through the openflow3d
roadmap (v0.7, "host integrations"); not yet reviewed or decided by the user.

> **CORRECTED 2026-12-27, later the same day (maintainer decisions on #7954).**
>
> 1. **The viewer pack is renamed `vendor.openwop.openflow3d-twin3d-viewer`** (was
>    `community.openflow3d.twin3d-viewer`). Why: no registry key may sign
>    `community.openflow3d.*`. In `openwop-registry`'s
>    `registry/.well-known/openwop-registry.json`, `openwop-team-1` (and the sealed
>    `openwop-registry-root`) have `permittedNamespaces` of `core.openwop.*`,
>    `community.openwop-team.*`, `vendor.openwop.*` and `vendor.openwop-app.*`. Under
>    `vendor.openwop.*` the existing team key can sign the pack, which settles this ADR's
>    first open question. The host's approved-viewer row moved with it. The two other
>    packs keep their names: they are `feature.*`, the app's own vendored packs, not
>    `community.*`, and renaming the node pack would rename its node type id. The
>    artifact type id stays `community.openflow3d.canvas.twin3d`: it is what openflow3d's
>    viewer and schema read, and a type id is not tied to a pack's name.
> 2. **The canvas type validates against openflow3d's own twin schema**, not this ADR's
>    closed schema (deleted). `scripts/vendor-openflow3d-twin.mjs` vendors
>    `schema/twin-artifact-v1.json`, with the `scenario-v1.json` and
>    `scenario-extra-v1.json` it `$ref`s, from the openflow3d v1.4.0 tag (commit
>    `74f0627af007`). The result is one document,
>    `packs/feature.twin3d.canvas-twin3d/schemas/openflow3d-twin-artifact-v1.json`: the
>    three published schemas sit verbatim under `$defs`, each with its own `$id`, under a
>    root that carries the pack's `$id` and `$ref`s the twin schema. The host compiles a
>    type's schema as one document, so the relative `$ref`s must resolve inside it. The
>    pin is `vendor.openwop.openflow3d-twin3d-viewer/openflow3d.json`, beside the viewer.
>    It holds the version, the commit and the sha256 of `entry.html`, the bundled schema,
>    each source schema and the node facts. The render node takes its kind list and view
>    keys from `feature.twin3d.nodes/twinSchemaFacts.mjs`, which the same script derives
>    from the schema. So the node now refuses an unknown kind with a path, where the host
>    would otherwise store the output untyped. This reverses the 2026-12-25 "the engine
>    owns the list" stance: a kind openflow3d adds later is invalid here until the schema
>    is re-vendored. `artifact-created-emission.test.ts` fails when the pin, the viewer,
>    the schema and the node drift apart. Two caps of the old schema are gone: 40 models
>    and files, and 8 MiB per file. The host's inline size cap still applies.
>
> Signing is still a separate step, after the gate.

> **CORRECTED 2026-12-27 (ported to `main` as a new PR, superseding #6767).** #6767 was
> 403 commits behind. Its change was applied to `aa94f8007f` as one diff (it applied
> cleanly); the side-effect floor and steward manifest were regenerated, and the
> changelog entry moved from the released 0.26.0 section to Unreleased.
>
> - **Viewer rebuilt.** `entry.html` is now built from openflow3d 1.4.0 (tag `v1.4.0`,
>   commit `74f0627af007`), by `openflow3d build --target openwop-plugin`: 1,066,389 bytes,
>   under the 2 MiB limit. It still bundles only three.js 0.187 and the meshoptimizer decoder,
>   so `THIRD_PARTY_LICENSES.txt` is unchanged. The pack stays at 0.1.0 because 0.1.0
>   has never shipped. D4's "bump the version" applies from the first release on.
> - **Phase 3 witness: done, on a local dev host.** The backend ran with a memory store,
>   test auth, `OPENWOP_ARTIFACT_VIEWER_PLUGINS=on` and a private `OPENWOP_PACK_DIR`. A
>   one-node workflow (`feature.twin3d.nodes.render`) completed, and its typed output was
>   stored as run artifact `run-event:<run>:twin` of type
>   `community.openflow3d.canvas.twin3d`. In `/library` the workbench's Preview tab
>   mounted the viewer (`sandbox="allow-scripts"`), which drew the scene and ran the
>   simulation. Chromium recorded one request from the frame, its own document, and no
>   `ui-plugin` RPC to the host: `artifact.read` was answered in the page. The run emits
>   no `artifact.created` event. That is how every typed-output pack node behaves on this
>   host (the documents template node is the only production emitter, per
>   `routes/artifactTypeSeam.ts`).
> - **Still open:** adopting openflow3d's own `schema/twin-artifact-v1.json` (the Studio seams decision, PR #7678, D2;
>   openflow3d 1.4.0 is now on npm), and signing.

> **CORRECTED 2026-12-25 (user decision, given in the OpenFlow3D Studio planning session):
> keep, narrow, sit beside.** This ADR lands for every adopter as: the artifact type
> `community.openflow3d.canvas.twin3d`, its schema and the `feature.twin3d.nodes` pack, with
> the sandboxed viewer kept behind `OPENWOP_ARTIFACT_VIEWER_PLUGINS`, off by default. That
> viewer is the fallback for a host without the OpenFlow3D Studio distribution. Studio's
> editor surface is main-frame, not an iframe: it registers its own renderer for the same
> type id with `registerArtifactRenderer({ artifactTypeId })`, and an exact registration
> wins over this ADR's `community.*` predicate (`chat/artifacts/rendererRegistry.ts`). The
> seams Studio needs are a separate ADR (PR #7678). Bringing #6767 up to `main` also moved
> its three new test files into existing ones, under the test-file cap:
> `ui-plugin-seam-route.test.ts`, `artifact-created-emission.test.ts` (the pack's own
> `test/` folder ran in no gate) and `PluginFrame.test.tsx`.

> **CORRECTED 2026-12-17 (bringing #6767 up to `main`).**
>
> - **Number.** This was drafted as ADR 1235, which `main` had already used.
> - **Type id.** It was `canvas.twin3d`. The v2 artifact-type schema requires a
>   reserved scope (`community.<author>.…`) and treats any other id as unregistered,
>   and an id recorded in a run can never be renamed. No run has recorded it, so it is
>   now `community.openflow3d.canvas.twin3d`.
> - **Licences.** `entry.html` bundles three.js and the meshoptimizer decoder (both
>   MIT) without their notices. `THIRD_PARTY_LICENSES.txt` in the viewer pack carries them.
> - **"No change to the app" does not give a working viewer.** Measured on
>   `dd861ce217`, three pieces are missing:
>   1. The host mounts an `artifact-viewer` plugin only on the UI Plugins demo page.
>      The chat workbench picks renderers from `registerArtifactRenderer` and never
>      from plugins, and the plugin manifest has no field that says which artifact
>      types a viewer is for (`canvasTypes` exists only for `canvas-preview`).
>   2. `artifact.read` reads only the `host.canvas` store. An artifact a workflow run
>      emits is not in that store, so the viewer would get `artifact_not_found`.
>   3. `community.*` packs are not in `DEFAULT_LOCAL_PACK_PREFIXES`, so the
>      artifact-type pack does not mount and its type is not registered.
>
>   Phase 3 therefore needs host work, and (1) needs an RFC for the manifest field or
>   a host-side allowlist. `canvas-preview` is not a way around it: pack editors need a
>   top-level element list, a twin keeps its nodes under `scenario.nodes`, and the
>   viewer ignores `host.documentChanged`.
> - **The viewer itself works.** In a frame sent with this host's own `pluginFrameCsp`
>   and `sandbox="allow-scripts"`, `entry.html` read a small scenario over
>   `artifact.read`, drew it and ran the simulation, with no network request. The host
>   side was a stand-in, so Phase 3 is still open.
> - **Signing** is a registry-publish step. Vendored packs load without a signature.

> **DECIDED 2026-12-18 (user: "fix all of the open issues, and keep going", taking the
> three recommendations put to them on #6767).**
>
> 1. **Where a twin opens:** in the chat workbench, beside the workflow result that made
>    it, not on the UI Plugins demo page and not on a canvas.
> 2. **Build the app support, starting with a host-side list of approved viewers**
>    instead of an RFC manifest field. `backend/typescript/src/features/ui-plugins/approvedArtifactViewers.ts`
>    maps `<pack>/<pluginId>` to the artifact types that plugin may show. A pack cannot
>    widen its own reach; a later RFC field would become the host's narrowing of it.
> 3. **Behind a switch, off by default:** `OPENWOP_ARTIFACT_VIEWER_PLUGINS=on`. Off, no
>    served plugin carries `artifactTypes`, and a twin reads as its JSON.
>
> **How the three missing pieces above were closed:**
>
> - **(1) Mounting.** Each served plugin carries `artifactTypes` (the approved list, only
>   for an `artifact-viewer` that holds `artifact.read`). The chat workbench routes every
>   `community.*` artifact type to `PluginArtifactRenderer`, which shows the approved
>   viewer for it or, with none, the artifact's text. Built-in renderers keep their types
>   (they are exact matches, which win).
> - **(2) Reading.** No host read path was added. In chat, `PluginFrame` takes the
>   artifact the workbench already holds (`localArtifact`) and answers the frame's
>   `artifact.read` for that one id in the page; any other id is `artifact_not_found`,
>   every other method is refused, and nothing is forwarded to the host. The plugin can
>   read exactly what the user is already looking at. The residual ADR 1021 records
>   still applies: a plugin can send what it reads by navigating its frame. The approved
>   list is where that trust is given.
> - **(3) Registration.** The artifact-type pack is renamed
>   `feature.twin3d.canvas-twin3d` so it mounts under the first-party `feature.` prefix.
>   The type id stays `community.openflow3d.canvas.twin3d`: the loader does not tie a
>   type id to its pack's name, and the id is what runs record.
>
> **Still open:** the Phase 3 witness in a running host (a workflow emits a twin, chat
> shows it, the frame makes no request). Tests cover the parts: the approved list and
> switch (`test/adr1251-approved-artifact-viewers.test.ts`) and the page-side read,
> index and renderer (`frontend/react/src/features/ui-plugins/__tests__/chatArtifactViewer.test.tsx`).

## What happened

openflow3d (Apache-2.0, github.com/davidscotttufts/openflow3d) is a deterministic
material-flow simulation with a three.js renderer: conveyors, stations, storage aisles
with shuttles and lifts, demand, failures, heat maps and KPIs. It has a JSON scenario
format with a validator that reports problems by path. Workflows that plan warehouses
or intralogistics want to show such a twin as an artifact, the way `canvas.cad`
shows a parametric model.

Two earlier decisions bear on this:

- ADR 0310 §Correction made the CAD viewer a hand-rolled, no-dependency SVG
  renderer instead of Three.js (no-new-dep discipline; ~150 kB avoided).
- ADR 0388 P5 planned an optional lazy WebGL viewer and deferred it "until a proven
  GPU need arrives". A twin with thousands of moving loads, racks and
  animated equipment is such a need, but only for this artifact type.

openflow3d already produces exactly what a frontend-plugin entry must be (RFC 0117,
`uiPluginRpc.ts`):
- one inline HTML file, about 830 KiB against the 2 MiB `UI_PLUGIN_MAX_ENTRY_BYTES`;
- no network requests;
- works under `sandbox="allow-scripts"` with an opaque origin;
- needs only `artifact.read`.

## Decision

### D1. Deliver the twin as packs, not as an app dependency

Three packs, no change to the app bundle, `package.json` or lockfiles:

| Pack | Kind | Role |
|---|---|---|
| `feature.twin3d.canvas-twin3d` (was `community.openflow3d.canvas-twin3d`) | artifact-type | Declares `community.openflow3d.canvas.twin3d` with a closed JSON Schema (scenario, view, optional embedded GLB models) |
| `community.openflow3d.twin3d-viewer` | frontend-plugin | `surface: "artifact-viewer"`, `hostApi: ["artifact.read"]`; `entry.html` generated by `openflow3d build --target openwop-plugin` |
| `feature.twin3d.nodes` | node | `render` node: structural checks with paths, emits the typed `{ artifact }` envelope |

three.js runs only inside the plugin frame. `index-*.js` and every app chunk are
unchanged, so ADR 0310's discipline and ADR 0388's "WebGL absent from the entry
bundle" acceptance test still hold, and no bundle-budget override is needed.

### D2. Validation in two layers

- The host registry checks the closed schema (structure, sizes, enums), and the node does structural checks: unique, slash-free ids and known references.
- The viewer runs openflow3d's full validator before rendering. Its errors carry a path and a "did you mean" hint, and it shows them in the frame instead of a broken scene.

### D3. Determinism and replay

A twin is a seeded, fixed-step simulation, so the same artifact payload shows the same run on every
replay. The node is a pure transform. No wall-clock time or randomness leaves the frame.

### D4. Generated entry, pinned source

`entry.html` is generated, never edited by hand. The pack README gives the command.
Each regeneration records the openflow3d commit, bumps the pack version and re-signs the pack.

## Alternatives weighed

- **Add three.js plus openflow3d to the app as a lazy chunk** (ADR 0388 P5). This gives native React integration and shared theming. It costs a new dependency, a named chunk with a `PER_CHUNK_GZIP_BUDGET` override (about 230 KiB gzipped against 151 KiB), lockfile churn, and a reversal of the 0310/0388 discipline for one artifact type. Rejected for now; it can be revisited if twins need app-level interaction (editing a layout on the canvas).
- **An `interactive.*` artifact holding generated HTML.** This works today through `SandboxedArtifactFrame`, but each artifact would carry about 900 KiB of runtime, the user has to press Run, and there is no typed schema. Rejected.
- **Extend the CAD SVG viewer.** It can't animate thousands of instanced loads or run a simulation. Rejected.

## Phases

1. **Packs land unsigned in a branch.** Run the node pack test (`node --test packs/feature.twin3d.nodes/test/render.test.mjs`). Check the entry size against `UI_PLUGIN_MAX_ENTRY_BYTES`.
2. **Sign and register** the two community packs through the normal pack signing flow. Pin `feature.twin3d.nodes` wherever node packs are pinned.
3. **Witness in a running host.** Run a workflow whose `render` node emits a twin, then open the artifact. The plugin should read it over `artifact.read`, render it, and make no network requests: the isolation probe sees a policy violation for any fetch. The openflow3d repo has a mock host (`examples/browser/openwop-host.ts`) that already shows this handshake working.
4. **Optional, separate ADR:** the CAD 3D view on the openflow3d renderer, only if GPU-class CAD demand appears (ADR 0388 P5).

## Open questions

- **Where artifact-type and frontend-plugin packs from outside the `community.openwop.*` namespace are signed and trusted.** This ADR proposes `community.openflow3d.*`; the user decides.
- **The size limit for embedded models in `files`.** The schema caps each file at 8 MiB of base64, and the artifact store's own limits may be lower.
- **The WebAssembly decoder for meshopt-compressed models.** Is it allowed by the host's plugin CSP? `script-src 'unsafe-inline' 'unsafe-eval'` permits WebAssembly compilation in Chromium. Uncompressed models need nothing extra.

# ADR 1211 — An asset's bytes carry their owning org and project, and the session arm checks both

Status: Accepted (user decision 2026-12-03, relayed by the release manager; issue
#6504, requested by DeckTalk). Not implemented. Code is built from this ADR by a
separate agent, phase by phase.

Each stored media byte row records the org that owns it, and optionally the
project that owns it, when the bytes are written. The `session` arm of the asset
serve route (ADR 1122) then admits a reader only if they can read that org and,
when a project is recorded, that project. The `operator`, `public` and `signed`
arms are unchanged. A new switch, `OPENWOP_ASSET_SCOPE=off|report|enforce`,
stages it separately from `OPENWOP_ASSET_ACCESS`. Rows written before this ADR
are filled in by a bounded backfill from the library, the run that generated
them, and the documents and canvases that show them. Host-extension only: no
RFC (see "The wire").

## Context

### What ADR 1122 already decides

`GET /host/openwop-app/assets/:token` (`routes/mediaAssets.ts:115-136`) resolves
the byte row (`resolveMediaAsset`, `host/inMemorySurfaces.ts:2236`) and asks
`decideAssetRead` (`host/assetAccess.ts:175-184`). The arms, in order:

1. `signed`: a valid `?asig=` for this token (`assetAccess.ts:178-179`).
2. `operator`: superadmin, wildcard bearer, or an env key bound to the tenant
   (`:110-113`).
3. `session`: the caller is present in the asset's tenant (`presentInTenant`,
   `:115-120`: a personal tenant admits only its owner; any other tenant admits
   whoever `resolveTenantLevelScopes` places there). It must also pass the
   **ADR 1122 P1c org floor** (`passesOrgFloor`, `:153-171`).
4. `public`: a public surface holds a grant on `(tenant, token)` (`:105-108`).

The P1c org floor is the part DeckTalk's request does not mention. When the
token is a **media-library** asset, the media feature's resolver
(`features/media/feature.ts:30`, `orgOfServeTokenIndexed`,
`features/media/mediaService.ts:1071-1077`) returns the library row's `orgId`,
and the reader then needs `workspace:read` in that org, or
`host:members:manage` on a membership-rooted root (`assetAccess.ts:166-170`). A
failed lookup fails closed (`:158-164`). So client A's member already cannot
read client B's **library** bytes under `OPENWOP_ASSET_ACCESS=enforce`.

### The gap that remains

1. **Bytes that are not library rows have no owner below the tenant.** The byte
   row, `MediaAssetEntry` (`inMemorySurfaces.ts:2010-2032`), records `tenantId`
   and nothing narrower. About twenty production writers call `storeMediaAsset`
   (`:2196`) with a tenant only:
   - chat attachments, `POST /host/openwop-app/media/upload` (`routes/mediaAssets.ts:142-179`);
   - AI image, video and speech outputs, eight sites in
     `aiProviders/aiProvidersHost.ts` (e.g. `:1697`, `:1753`, `:2071`), and the
     generic node at `bootstrap/nodes.ts:2523`;
   - exports and renders: slides (`features/slides/export/slidesExport.ts:372`),
     documents (`features/documents/documentsService.ts:1019`), CAD
     (`features/cad/cadExport.ts:142`, `features/cad/routes.ts:123`),
     app-builder (`features/app-builder/export/exportService.ts:147`), podcasts
     (`features/podcasts/surface.ts:238`);
   - host brand assets (`host/brandAssets.ts:90`) and two test-seam routes
     (`routes/mediaAssets.ts:199`, `:238`).

   For every one of these, `passesOrgFloor` gets `undefined` from the library
   index and returns true (`assetAccess.ts:166`). The session arm is then the
   tenant floor: in a membership-rooted workspace that holds several client
   orgs, any member reads any client's chat upload, generated image or exported
   deck whose URL they obtain (a replayed run event, an exported document, a
   forwarded link).

2. **No asset records a project.** Neither the byte row nor the library row
   (`MediaAsset`, `mediaService.ts:151-196`) has an `ownerSubject`. Documents
   (ADR 0838 D3), runs (ADR 1133) and canvases (ADR 1160) all enforce private
   projects. The bytes those records show do not.

### The threat

A member of a membership-rooted workspace, with a session, holding a URL for
bytes that belong to an org or a private project they cannot read. Sources of
URLs: run events and artifacts (replayed verbatim), exported documents and
decks, chat history, a link forwarded by someone who can read it. Not in scope:
an outsider with no session (ADR 1122's tenant floor already refuses them under
`enforce`), and a public or signed URL (those are grants, decided by the surface
that minted them).

### DeckTalk's production state

DeckTalk runs `OPENWOP_ASSET_ACCESS=report` since 2026-12-03 00:36Z with zero
`asset_access_would_deny` lines, and plans `enforce` for about 2026-12-10.
DeckTalk is an agency model: several client orgs in one membership-rooted
workspace.

## Premises in the request that did not hold

Each was checked against the code; the decisions below are built on the
corrected version.

| DeckTalk's premise | What the code says | Consequence here |
|---|---|---|
| "The session arm admits any member of the tenant." | True for non-library bytes. False for media-library assets: the P1c org floor (`assetAccess.ts:153-171`) already requires `workspace:read` in the library row's org, under `OPENWOP_ASSET_ACCESS`. | This ADR covers non-library bytes and projects. P1c stays as it is. |
| "Record orgId at write" (for the Media API). | The library Media API is already org-scoped: `POST /host/openwop-app/media/orgs/:orgId/assets` (`features/media/routes.ts:121`, `:158-209`) records `orgId` on the library row (`mediaService.ts:875`). What lacks it is the **byte row**, and the scratch upload route, which takes no org at all. | The stamp goes on the byte row (D1). The library API gains `ownerSubject` only. `/media/upload` gains `orgId` and `ownerSubject`. |
| "Mirror Documents' `ownerSubject`." | `canReadDocument` (`documentsService.ts:711-715`) is `resolveSubjectAccess` + `levelSatisfies`. Only `project` (`features/projects/feature.ts:58`) and `board` (`features/advisory-board/feature.ts:48`) register an access resolver. A document owned by a `user` or `agent` subject gets `null` and is readable by the whole org: it carries no read privacy. | An asset's `ownerSubject` accepts `kind: 'project'` only (D2). A `user` owner would promise privacy that nothing enforces, and would make `media:bytes` a subject-keyed store under ADR 0464. |
| "Zero would-deny lines so far" as a readiness signal. | Correct for the tenant-level gate. It says nothing about this ADR's checks, which `OPENWOP_ASSET_ACCESS` does not evaluate. | This ADR gets its own report line and its own seven-day window (D3, D7). |
| "The render worker keeps working" through the signed arm. | The signed arm exists (ADR 1122 P2), but its only adopter upstream is the Facebook photo post (`host/socialAdapter.ts:184`); P2 adopted no renderer. DeckTalk's renderer (`decktalk/render/render.mjs`) reads a local directory and fetches no URLs. The files in that directory are downloaded by a signed-in person through the session arm. | The renderer is unaffected. The person who downloads the delivery bundle must be able to read the project once `enforce` is on. The rollout checks that (D9 step 5). |

## Decision

### D1 — The owner is stamped on the byte row, at write

`MediaAssetEntry` (`host/inMemorySurfaces.ts:2010`) gains three optional fields:

```ts
/** ADR 1211 — the org that owns these bytes. Equals tenantId for bytes owned by
 *  the workspace root. Absent only on rows written before ADR 1211 that the
 *  backfill has not reached, and on `system:` rows. */
orgId?: string;
/** ADR 1211 — the project that owns these bytes. Only `kind: 'project'`. Its
 *  org always equals `orgId` (the ADR 0046 derived-org invariant). */
ownerSubject?: { kind: 'project'; id: string };
/** ADR 1211 — how the owner was set. Absent ⇔ an unscoped pre-ADR row. */
scopedBy?: 'write' | `backfill:${'library' | 'run' | 'refs'}` | `system:${string}`;
```

`storeMediaAsset(tenantId, input)` gains a **required** `owner` member in
`input`, with no default, in the ADR 1160 D1 shape:

```ts
type MediaOwner =
  | { orgId: string; ownerSubject?: { kind: 'project'; id: string } }
  | { orgId: null; why: `system:${string}` };
```

A required argument makes the type checker list every writer, so none is
missed. `{ orgId: null, why }` stores no `orgId` and `scopedBy: why`: the row is
read at the tenant floor, deliberately, and is not counted as unscoped. It is for
bytes no org owns (host brand assets, test seams). Every other writer passes the
org it already knows. P0 classifies every call site; a ratchet pins the
`system:` set.

The byte row is the place for the stamp because the serve route already reads
it (`routes/mediaAssets.ts:118`). The check costs no extra read to find the
owner, and covers every writer, library or not.

`storeMediaAsset` does not authorize. It trusts its caller, as it trusts
`tenantId` today. The doors that take an owner from a request (D5) authorize it
before they call it.

**The stamp is write-once, with one exception.** A new host function,
`setMediaAssetOwner(tenantId, token, owner, expect)`, re-stamps a row under
compare-and-swap. It is called only by the library when an asset's
`ownerSubject` changes (D5.1 PATCH), and by the backfill, which only writes rows
whose `scopedBy` is absent. The library also stamps the byte row when it promotes
a scratch token (D5.3).

### D2 — The session arm checks the stamped org and project

`decideAssetRead` (`host/assetAccess.ts:175`) gains a third session condition,
`passesOwnerScope(req, entry)`, after `presentInTenant` and `passesOrgFloor`.
The route passes the resolved entry in, so nothing is read twice. The rule:

1. A personal tenant (`user:`/`anon:`) passes: it has one principal.
2. A row with no `orgId` passes. That is an unscoped pre-ADR row, or a `system:`
   row. An unscoped row is counted (D7).
3. **Org.** When `orgId !== tenantId`, the caller needs `workspace:read` in
   `orgId`, or `host:members:manage` on the root of a membership-rooted
   workspace. This is **exactly the P1c rule** (`assetAccess.ts:167-170`). P0
   extracts it into one function, `callerReadsOrg(req, tenantId, orgId)`, and
   both `passesOrgFloor` and `passesOwnerScope` call it, so the two cannot
   drift.
4. **Project.** When `ownerSubject` is set, the caller needs
   `resolveSubjectAccess(tenantId, ownerSubject, callerSubject(req))` to satisfy
   `'read'` (`host/subjectAccess.ts:49`, `:85`). That is the same pair of calls
   `canReadDocument` makes (`documentsService.ts:711-715`). It is called
   directly because host code never imports a feature, and `canReadDocument`
   lives in the documents feature. No new predicate is written. The project's
   resolver admits the project's members and its org's admins (ADR 1118). There
   is no extra admin exit: two gates that disagree about one project would be
   worse than one.
   - **One difference from Documents, on purpose:** a stamped `project` owner
     for which `resolveSubjectAccess` returns `null` (no resolver registered)
     **fails closed**. `canReadDocument` treats `null` as "not
     membership-scoped" and admits. For an asset, `null` can only mean the
     resolver is missing, because the kind is always `project`. Admitting would
     reopen exactly what the stamp closes.
   - **Cost:** most projects are not private. The check first asks the ADR 1133
     private-project cache (`host/runProjectAccess.ts`,
     `privateProjectProbe`, 30 s TTL). When the project is not private, rule 3
     already decided the read, so the resolver is skipped. A probe that throws,
     or no probe, falls back to the resolver call.

     > **CORRECTED 2026-12-03 (P0 build): this rule and the "Stamped project
     > deleted" failure-mode row disagree, and P0 follows this rule.** A deleted
     > project is not in the private-project set, so the resolver is skipped and
     > rule 3 (the org) decides: the bytes stay readable by members who can read
     > the stamped org, not "unreadable by session". That is the same outcome ADR
     > 1133 gives a deleted project's runs, and it is the wider-but-same-org
     > direction OQ-2 already weighs. The failure-mode row is corrected below.
     > The cache is read through a new `privateProjectIds(tenantId)` export of
     > `runProjectAccess.ts` (the run gate's own cache, not a second one).
5. A store or resolver error is retried once, then **fails closed** and logs
   `asset_scope_lookup_failed {tenantId, step: 'org' | 'subject'}`. This is the
   P1c rule (`assetAccess.ts:158-164`).

`passesOwnerScope` runs only when `OPENWOP_ASSET_SCOPE` is `report` or `enforce`
(D3). Under `report` it decides but does not refuse.

**P1c stays as it is.** It keeps reading the library index under
`OPENWOP_ASSET_ACCESS`. P4 removes that read once every library byte row carries
a stamp. Until then a library asset is checked twice, against the same org,
which is the safe direction.

### D3 — A separate switch, `OPENWOP_ASSET_SCOPE=off|report|enforce`

Default `off`. Read by `assetScopeMode()` in `host/assetAccess.ts`, beside
`assetAccessMode()` (`:40-43`), with the same parsing.

**Why a separate switch, not a new value of `OPENWOP_ASSET_ACCESS`.** The two
gates have independent rollouts, and DeckTalk is part-way through the first.
`OPENWOP_ASSET_ACCESS` is in its `report` window now, with `enforce` planned
for 2026-12-10. A fourth value on the same switch (say `enforce-scoped`) would
make the two windows one: moving the tenant gate to `enforce` would either have
to turn this one on untested, or wait for its backfill and its own seven days.
Two switches also let an operator back either one out alone. That was rejected
with the shared switch, and the alternatives table records why.

**How the two switches combine.** `OPENWOP_ASSET_SCOPE` only narrows the session
arm. It never admits anything, and nothing is evaluated while
`OPENWOP_ASSET_ACCESS` is `off` (the route skips `decideAssetRead`,
`routes/mediaAssets.ts:119`).

| `ASSET_ACCESS` | `ASSET_SCOPE` | A read that passes the tenant floor and fails the owner scope |
|---|---|---|
| `off` | any | Served. Nothing is evaluated. Boot logs `asset_scope_inert` (warn) if `ASSET_SCOPE` is not `off`. |
| `report` | `off` | Served. Not evaluated. |
| `report` | `report` | Served. Logs `asset_access_scope_would_deny`. |
| `report` | `enforce` | The session arm fails, and the read falls through to `public`. If nothing admits it, the route logs the ordinary `asset_access_would_deny` and serves, because the outer switch is `report`. Boot logs `asset_scope_enforce_under_report` (warn). |
| `enforce` | `report` | Served. Logs `asset_access_scope_would_deny`. |
| `enforce` | `enforce` | The session arm fails. If `public` does not admit, the uniform 404 (ADR 1122 D3). |

`asset_access_scope_would_deny` is logged only when the read would actually be
refused: owner scope failed, and neither `operator` nor `public` admits.
`signed` is decided first and never reaches this check. Fields:
`{tenantId, reason: 'org' | 'subject', scopedBy, referrerOrigin?, dest?}`.
`scopedBy` separates a stamp made at write from one guessed by the backfill.
Never the token, the path or a query (`assetReadConsumer`, `assetAccess.ts:188`).

> **CORRECTED 2026-12-03 (P0 verification):** the field is `scopeFailedOn`, not
> `reason`. `reason` is a declared PII field name (several stores list it), so
> the logger pseudonymized the value to `pii_…` and the line could not say
> which check failed. MEASURED: the P0 report-mode tests read `pii_e87cb45c05`
> where they expected `org`. Values are unchanged (`'org' | 'subject'`).

**The issue's extra ask.** Boot logs `asset_access_off_in_production` (warn)
when `NODE_ENV=production` and `OPENWOP_ASSET_ACCESS` is `off`: an install that
never set it serves bytes to anyone holding a URL for the ~100-year backstop
(`features/media/mediaStorage.ts:23`). It is a warning, not a refusal to boot.

### D4 — Every writer passes an owner; how each one knows it

P0 classifies every production `storeMediaAsset` call site:

| Writer | Owner |
|---|---|
| Library `mediaStorage.put` (`features/media/mediaStorage.ts:38`) | the route's `orgId` and the request's `ownerSubject` (D5.1); `put` gains an `owner` argument |
| `POST /media/upload` (`routes/mediaAssets.ts:172`) | the body's `orgId` and `ownerSubject`, authorized (D5.2). With none: `{ orgId: tenantId }` |
| AI provider outputs (`aiProvidersHost.ts`, 8 sites) and `bootstrap/nodes.ts:2523` | `ownerFromRun(tenantId, runId)`, a new function in `host/assetOwnerOfRun.ts`: the run's client org from `runClientStamp` (`host/runClientOrg.ts`), the run's project from `runProject` (`host/runProjectBinding.ts:53`), with the project's org from `resolveSubjectOrg` winning when both exist and differ. A refused or absent stamp: `{ orgId: tenantId }`. One run read per stored output. |
| Slides, documents, CAD, app-builder exports | the source record's `orgId` and `ownerSubject` (a canvas has both since ADR 1160; a document has both) |
| Podcasts mux (`features/podcasts/surface.ts:238`) | the show's org |
| Host brand assets (`host/brandAssets.ts:90`) | `{ orgId: null, why: 'system:brand' }` |
| Test seams `media/put`, `media/generate-image` | `{ orgId: null, why: 'system:test-seam' }` |

`ownerSubject` is written only when the writer knows a project. A non-private
project costs nothing at read (D2 rule 4). A project made private later protects
its existing bytes at once, because privacy is read live.

> **CORRECTED 2026-12-03 (P0 build) — the writer table above undercounts.**
> MEASURED on `ecdc9f91be`: there are **nine** AI-provider sites in
> `aiProvidersHost.ts`, not eight (`ownerFromRun` on all nine), and
> `mediaStorage.put` has **thirteen** production callers, not one. Each passes the
> org it already holds, and nearly all of them write a library row in that org
> beside the bytes: `media/routes.ts` (upload, bulk), `media/surface.ts`
> (createAssetFromServeUrl), `media/imageGenRoutes.ts` (two),
> `documentsService.ts` (PDF render, plus its scratch exports, which take the
> document's `orgId` and project `ownerSubject`), `creative-briefs` render,
> `creative-video`, `campaign-ops` intake, `crm` sign certificate,
> `demoMediaSeed`, and `systemSiteBlog` (its library org). Two need a decision
> the table did not make:
> - **CAD meshes** (`features/cad/meshAssets.ts`) are content-addressed and
>   deduped **tenant-wide** (one row per sha256 serves every org), so they are
>   stamped `{ orgId: tenantId }`, the root. Stamping the first uploader's org
>   would lock every other org out of a shared mesh.
> - The **node-surface exports** (`cad` meshExport, `app-builder` export of an
>   inline app) have no canvas record, so they take `ownerFromRun`. Route exports
>   take the canvas's own `orgId`/`ownerSubject` through `mediaOwnerOf`.
>
> **CORRECTED 2026-12-23: the slides export stamped its output and never checked its
> input.** `slidesExport.ts` read whatever token a slide's image URL named, with no
> tenant comparison, so a copy went around the serve route. It now asks
> `ownerIfCopyable` (`host/assetAccess.ts`) about each image: same tenant, the
> D2.1 org floor, then `passesOwnerScope`. For bytes that name no owner, the library's own
> record of the file decides, as in `readTokenAs`. It ignores both switches, because they
> stage who may open a URL, not what may be copied into a file. A refused image is the
> "Linked image" placeholder. Two limits: an image that only a public grant opens is
> refused too, and a deck holding a private project's image was still stamped with the
> deck's own owner (one hour, and only the exporter is given the address).
>
> **Closed the same day:** `ownerOfExport` gives an exported deck or document to the
> private project of an image in it, when its source is not in that project already. A
> file with images of two private projects is refused with 422, the `ownerOfDerived`
> rule. **The app's own logo still embeds:** its bytes sit under the reserved tenant
> `host:brand` (ADR 0511), which everyone sees, so that one exact id passes the tenant
> check in `ownerIfCopyable` and `readTokenAs`.
>
> `put` takes `owner` as a member of its input, not a third argument, so both
> doors have one shape (below).
>
> **CORRECTED 2026-12-03 (DeckTalk review F1) — adopters write bytes in-process,
> so the required `owner` is a compile break for them. Decision: keep it
> required.** The pinned in-process signatures, from P0:
>
> ```ts
> // host/inMemorySurfaces.ts
> export type MediaOwner =
>   | { orgId: string; ownerSubject?: { kind: 'project'; id: string } }
>   | { orgId: null; why: `system:${string}` };
> export async function storeMediaAsset(tenantId: string, input: {
>   contentBase64: string; contentType: string; ttlSeconds?: number;
>   aiOrigin?: MediaAiOrigin; owner: MediaOwner;   // NEW, required
> }): Promise<{ token: string; url: string; bytes: number; expiresAt: string }>;
> export function mediaOwnerOf(tenantId: string, record: { orgId?; ownerSubject?; projectId? }): MediaOwner;
>
> // features/media/mediaStorage.ts (re-exports `MediaOwner`)
> export async function put(tenantId: string, input: {
>   contentBase64: string; contentType: string; owner: MediaOwner;   // NEW, required
> }): Promise<StoredBytes>;
> ```
>
> `createAsset`, `findAssetByContentHash` and `withOrgCapacity` are unchanged in
> P0. An adopter fixes each write site by passing the org it already passes to
> `createAsset` or `withOrgCapacity`: `owner: { orgId }`. DeckTalk's 13 sites ship
> as a stacked adopter PR in the same train as P0.
>
> Why not a transitional optional `owner`: (1) the compile error IS the inventory,
> and adopter writers are exactly the ones this repo cannot list (DeckTalk alone has
> 13 nobody upstream had counted); an optional field would leave each of them writing
> unscoped rows with no signal. (2) Those rows would never be fixed by the backfill
> for most adopters, whose bytes are referenced through their own stores, not
> documents or canvases (F3). (3) The fix per site is one line with a value the
> caller already holds. (4) The break is caught at build time, before deploy, never
> as a runtime lockout. A JavaScript caller (or a cast) that omits `owner` at
> runtime still stores the row, unscoped (tenant floor, counted), and logs
> `asset_owner_missing` once per process, so the failure direction is never a lost
> write. The P0 PR body calls out the break for adopters and the release notes must
> list it.

**Replay and fork.** Nothing is stamped on a run, so ADR 1133's "derived, never
stamped" rule still holds. A replayed event's URL points at the original row
and its original stamp. A forked run that generates again mints a new token,
stamped from the fork's metadata, which `:fork` copies verbatim
(`runClientOrg.ts` module doc), so it gets the same org.

### D5 — The adopter write seam

#### D5.1 Library: `POST /host/openwop-app/media/orgs/:orgId/assets` (and `/assets/bulk`)

`orgId` stays in the path, authorized as today (`requireCmsScope`, `workspace:write`).
The body gains one optional field:

```jsonc
{
  "contentBase64": "…", "contentType": "image/png", "name": "hero.png",
  "collectionId": "…",            // unchanged
  "ownerSubject": { "kind": "project", "id": "<projectId>" }   // NEW, optional
}
```

For `/assets/bulk`, `ownerSubject` sits at the top level of the body and applies
to every item.

Validation, in `features/media/mediaService.ts` `resolveAssetOwnerSubject`, the
same checks as Documents' `resolveOwnerSubject` (`documentsService.ts:291-320`),
narrowed to `project`:
- not `{kind:'project', id: non-empty string}`: `400 validation_error`, field `ownerSubject`;
- the project's org (`resolveSubjectOrg`) is not the path `orgId`, or the
  project does not exist: `404 not_found` "Owning project not found in this
  organization." (no existence leak);
- the caller cannot write the project (`subjectWriteAllowed`,
  `subjectAccess.ts:187`): the same `404`.

`MediaAsset` gains `ownerSubject?: { kind: 'project'; id: string }`. The bytes
are stored with `owner: { orgId, ownerSubject }`. The 201 response, and every
`MediaAssetView`, carries `orgId` (already) and `ownerSubject`.

A content-hash dedup hit (`findAssetByContentHash`, `routes.ts:171`) whose
existing row has a different `ownerSubject` does not merge. It creates a new
asset, because merging would widen or narrow someone else's asset.

`PATCH …/assets/:assetId` accepts `ownerSubject` (an object, or `null` to
clear it). It needs `workspace:write` in the org, and `subjectWriteAllowed` on
both the old project and the new one. As with `canWriteDocument`
(`documentsService.ts:723-728`), an old project that no longer exists does not
block the change: that is how a deleted project's assets are recovered. It then
calls `setMediaAssetOwner` on the byte row, after the library row commits. A
failed byte re-stamp is retried by the backfill's reconcile (D6), which treats a
byte row that disagrees with its library row as `backfill:library`.

**Library reads filter by project.** Every library read applies the D2 project
check, so a URL never leaks through the list. The list and page routes
(`routes.ts:279-297`), get (`:303`), select (`:261`), provenance (`:389`) and
usage (`:416`), the `openwop:media.list` agent tool (`features/media/agentTools.ts`)
and the node surface's `selectAssets` (`features/media/surface.ts:53-70`). They
drop the row, or return 404, exactly as `documents/routes.ts:100` and `:539` do.

> **CORRECTED 2026-12-23 — two readers were missing from this list.** The Library
> (`host/artifactProjection.ts`: list, open, revisions, a run's and a chat turn's
> outputs) checked the org only, and so did the knowledge import of a media folder
> (`ingestMediaCollection`). Both now ask `assetReadFilter`. In the Library a check that
> fails leaves its row out and is logged; the import stops.

> **CORRECTED 2026-12-03 (P1 build) — three precisions.** (1) The library filter
> is the serve route's own rule, not Documents': one function,
> `assetProjectReader` (`host/assetAccess.ts`), answers both, so a `null` (no
> `project` resolver) drops the row here too, where `canReadDocument` would admit.
> Two gates that disagree about one row would leak the URL through the list.
> (2) A project asset the caller cannot read is absent from EVERY per-asset
> route, not only the reads: PATCH, DELETE, `use`, `autotag` and `alt-text` also
> 404 it, as a write on a document the caller cannot read does. (3) Org editors
> outside a private project therefore cannot delete its assets; the project's
> members with `workspace:write` and the org's admins can.

> **CORRECTED 2026-12-23 — the rule also covers a feature that is given an asset id.**
> The list above named Media's own routes. A feature that takes an id from a brief, a
> campaign, a run or a request checked the org only. Three rules now hold:
>
> 1. **One lookup.** `readAssetAs(tenantId, orgId, assetId, subject)` answers an asset
>    only if `subject` may read its project; "not yours" and "not there" are one answer.
>    `subject` is the request's caller, the run's acting user, or the person who started
>    the run (below), never the `actor` attribution string. With no subject (a public page, a run with no person) it reads
>    everything except a private project's files.
> 2. **What is made from a file keeps its project.** `ownerOfDerived` decides it for an
>    AI edit, an upscale and a rendered creative, before the paid call or the drawing.
>    Two different private projects in one picture are refused (422); a private and an
>    open one give the private one; several open ones give none, as before.
>    A picture made from several open projects therefore has no project, and it stays
>    open to the organization if one of those projects becomes private later.
> 3. **A stored id is not a grant.** A brief may hold an id its reader cannot open. Each
>    reader is asked when the id is used, so someone who leaves the project loses it.
>
> **Who a run with no acting user reads for.** `orgScopeSubject` (ADR 0832 D3) names two
> different people: someone who did something just now (pressed Run on a board card,
> approved the proposal) and someone who set something up earlier (an event trigger, a
> schedule, a card the daemon starts by itself). Only the first may open private files.
> The host stamps the first kind with `orgScopeSubjectStartedRun`, a reserved key: the
> manual board Run and the approval set it, a sub-workflow child inherits what its parent
> could open, and a fork drops it. `runFileReader` reads it. Such a person is asked what
> they can open and is not write-checked, because they did not write; the result keeps the
> project either way. (Narrowed in the note below.) A run with no such person is told "This run has no person, so it
> cannot open images from private projects", from the missing person alone, so the
> answer is the same for a file that does not exist.
>
> **Note (2026-12-24): write access, and the background.** The steps that start a render, a
> product shot, an edited scene or a video ask for `workspace:write` in the organization first
> (ADR 0832 D1), for the run's acting user or the person it was started for, someone who
> approved a proposal included. That was so before this note, and it does not answer for the
> project, which has its own write check. `runFileMaker` (`host/actingRun.ts`) names the person
> a sub-workflow or a board card's run acts for, so the project gives them the answer their
> direct run gets, before anything is paid for. Two runs are still not asked about the project:
> one with nobody behind it, and one someone only approved. Reading a video job's status asks
> for read access only, as before. A product shot also reads its background together with its
> photo, before the background removal is paid for: a background its person cannot open, one
> that does not exist, or one from another private project ends the step there. Cases:
> `test/adr1211-p1-media-write-seam.test.ts`, in real runs and sub-workflows.
>
> **A product's photo is read the same way.** `productShotSource` hands out the photo's
> bytes, so it reads the photo as the run's person and answers the project that the
> cut-out, the shot and the edited scene must carry. A photo of a private project can
> therefore be used only by someone who can open it, even when the product is shared.
>
> Moved to this rule: AI edit and upscale, and creative briefs (mood board, PDF, public
> page, agent tool, renders, product shot and product check). The organization-only
> lookups that remain are counted per file in `adr1211-p0-writer-owners.test.ts`; that
> count may only go down. Still open there: the photos the product check compares
> with, ads, social posts, and the knowledge import by token. A page or an ad that is
> already published keeps its picture: publishing it was the decision.
>
> Files made before this change were stored with no project. They are not re-stamped.
>
> **What is said about a file (same day).** These read a private project's file, or told
> someone about it, on the organization check alone. Now they ask first:
> - alt text (the tool and a run; the route already asked);
> - comments on a file: reading, writing and being told. A comment on a project's file
>   sends no host event, the ADR 0881 D8 rule. An admin's delete still works;
> - asking for a creative review, with the same not-found as an unknown file. The approver
>   is chosen by role, and still sees the file's name in the request even when they are
>   outside the project. Such an approver cannot open the evidence, so the inbox leaves
>   Approve disabled: a policy that picks only people outside the project can only be
>   answered with a rejection;
> - a campaign's linked files. One the reader cannot open and a deleted one are both
>   `unavailable`, with no name;
> - images in a film's presenter view and approved playback;
> - `total` on a page of the media list. It counts hidden files, so someone who cannot
>   open one of the organization's private projects gets none (`listReadablePage`);
> - a page of the media list. The project check ran after the page was cut, so empty pages
>   counted the hidden files, their cursors held the ids, and `q` or `tag` said whether a
>   hidden file matched. `listAssetsPage` now passes over a hidden row before it matches,
>   counts or points at it, so the answer never depends on what a hidden file is called. A
>   page is read until it is full, at most to the end of the library, which
>   `OPENWOP_MEDIA_ORG_MAX_ASSETS` limits. A full page always has a
>   cursor for someone with a project check, so the page after the last visible file is empty
>   for everyone and says nothing about hidden files. (The app's own screens do not page this
>   list; another caller must accept an empty last page, as it already did with `q`.)
>
> **Product videos and ad variants (same day).** A video made from a still (`imageToVideo`)
> reads the still as the run's person, before any spend. The job row carries the still's
> project, because the video is often finished later by someone else's status check. The
> video and its bytes get that project, and a job of a private project is listed and
> answered only to someone who can open it. The project is part of the request hash:
> otherwise the same picture in a project and outside it would be one job, and the second
> person would be handed a video they cannot open. Hashes with no project are unchanged.
> So an older video of a picture in ANY project, open or private, is not found under the new
> hash. Asked for from the same still, the row is found by its still (below) and answers. Asked
> for from another copy of the picture in a project, also by a workflow that runs again, it
> sends and pays for one new job, and later requests reuse that.
>
> Like older files, older jobs are not re-stamped. They stay listed to the whole
> organization. The exception is a job that was in flight: its row names no project, so when
> it finishes it takes the project the still is in then, and the row is stamped with it. If
> the still was deleted meanwhile, nothing says which project it was in and the video is open,
> also when the still had joined a project while the job ran.
> A still moved from an open to a private project mid-job leaves that one video in the open
> project: the row names the project of the request, and only a row with none looks again.
>
> A row can so end in another project than its hash says. Its video is not given to somebody
> asking from an open copy of the same picture: the request then uses the next hash
> (`apart`), the same one each time, so they pay for one job of their own. The person whose
> own still moved while they waited gets the job they paid for, not a second one.
>
> The project in the hash must not charge the same request twice either. Before the hash, a
> request looks for a row it already made from this very still (`requestKey`, the hash with
> no project), and uses it when that row's video is in, or going to, the project the still
> is in now, or is finished and open to the whole organization (it then stays open: the asker
> could open the still, and everyone can already open the video). So a still that joins a project after the request, or whose project is deleted
> while the video is made, still means one job. The row holds the still from its first
> write, so this also covers a submit that is still on its way or whose outcome is unknown.
> A finished video counts as being where its FILE is now: one that somebody moved to another
> project is no answer outside it, and the next request there makes one new video. A still
> moved from one project to another, or taken out of a project that still exists, while its
> video is made or after it finished, also needs one new job: the first video stays in the
> first project. One narrow race is left: when the still moves between the read and the claim
> of two simultaneous requests, each can claim its own row, so two jobs are paid for.
>
> A variant set takes a new image or video only from someone who can open it, and keeps the
> files it already holds when someone else saves another field.
>
> **Files named by their token (same day).** Some features hold a file's serve token, not
> its id, and checked only the tenant. `readTokenAs` is `readAssetAs` for them.
> `assertReadablePicks` refuses a NEW choice of a file the person cannot open and keeps
> what the record already holds, because a page's share image, a listed product's photo
> and a published episode are public, and a product download goes to every buyer. Moved:
> the page share image, product images and downloads, profile pictures, podcast clips
> and mixes (a mix keeps its clips' project), and images in a document export. Which
> photos a product has stays known to everyone who works on it; a photo's bytes go only
> to someone who can open it (`productShotSource`, above). The brand logo is the workspace's own and is unchanged. Still open:
> - images inside page sections, and a podcast show's cover, which publishing also makes
>   public;
> - audio a podcast run generates for a private notebook. `ownerFromRun` finds no project
>   for it, because only campaigns register a `RunProjectResolver`. A podcast resolver
>   would read `metadata.podcastEpisode`, which `POST /runs` does not strip from a caller
>   and the ADR 1254 key list omits, and it would also decide who may read every podcast
>   run (ADR 1133). That needs its own change.

#### D5.2 Scratch upload: `POST /host/openwop-app/media/upload`

The body gains two optional fields:

```jsonc
{
  "contentBase64": "…", "contentType": "image/png", "name": "x.png",   // unchanged
  "orgId": "<orgId>",                                                   // NEW, optional
  "ownerSubject": { "kind": "project", "id": "<projectId>" }            // NEW, optional
}
```

- `orgId` given: the caller needs `workspace:write` in it (`assertOrgScope`).
  Otherwise `404 not_found`, the same body as an unknown org.
- `ownerSubject` given: validated as in D5.1. Its org must equal `orgId`. When
  `orgId` is omitted it is derived from the project.
- Neither given: `owner: { orgId: tenantId }`. That is the root, read at the
  tenant floor: today's behaviour, now recorded as a decision rather than an
  absence.

The 201 response echoes `orgId` and `ownerSubject`. The shared chat composer's
`frontend/react/src/client/mediaClient.ts` sends the active conversation's org
and project when the conversation has them (P1). An adopter that uploads from its
own client passes them directly.

> **CORRECTED 2026-12-03 (review F1 on #6603) — the refusals above start at
> `report`, not at P1's merge.** As first built, an `orgId`/`ownerSubject` the
> caller could not write was a 404 at every setting, so with the default
> `OPENWOP_ASSET_SCOPE=off` a chat poster without write on the conversation's
> project or client org lost the attachment: a live behaviour change behind a
> switch that promised none. At `off` the upload now stores such a file at the
> root (`{ orgId: tenantId }`, exactly what it did before), logging
> `media_upload_owner_ignored`; a writable owner is still stamped. At `report`
> and `enforce` the 404 stands. Test: `adr1211-p1-media-write-seam`, "at
> OPENWOP_ASSET_SCOPE=off behaves as before".

#### D5.3 Node surface: `ctx.features.media.createAssetFromServeUrl`

Args gain `ownerSubject?: { kind: 'project'; id: string }`, validated as in D5.1
against the run's acting user (`assertRunScopeOrg`, `surface.ts:49`; an actorless
run needs no write check, as for `orgId`, and the project must still be in the
org). Promoting a scratch token into the library stamps its byte row with
`setMediaAssetOwner`:
- an unstamped row, or a row stamped `{ orgId: tenantId }`, takes the library's owner;
- a row already stamped for a **different** org or project is refused, `404
  not_found`, as a foreign token is. One set of bytes cannot be owned by two
  orgs. The caller stores a copy instead.

> **CORRECTED 2026-12-03 (P0 build) — the node surface does not promote a token
> in place; it copies.** `createAssetFromServeUrl` (`features/media/surface.ts`)
> resolves the scratch token and stores its bytes again through `mediaStorage.put`,
> under a NEW token, so the library row's bytes are a fresh row stamped at write
> with the library's owner (P0). Nothing re-stamps the scratch row, and
> `setMediaAssetOwner` has no promotion caller. The refusal above still matters,
> for a different reason: copying a row stamped for org B (or a project the
> caller cannot read) into org A would launder B's bytes into A under a new token.
> P1 therefore refuses, `404 not_found`, a source row stamped for a different org,
> or for a project other than the one the copy names; an unstamped or
> root-stamped source is copied and takes the library's owner. (The one in-place
> promotion in the codebase, `mediaStorage.promoteToDurable`, is the profiles
> feature's and writes no library row.)

> **CORRECTED 2026-12-03 (review on #6603):** an **inherited** project is
> write-checked too. A source owned by project P copied with no `ownerSubject`
> mints a new library asset in P, so the caller needs write on P, exactly as when
> naming P (`resolveAssetOwnerSubject`; the same 404). As first built, only a
> named project was checked.

> **Correction (2026-12-24): sub-workflows.** The person checked is the run's acting user, or
> in a sub-workflow the person behind the run that started it (`actingPersonBehind`,
> `host/actingRun.ts`). Run on a board card counts as the person who pressed it. A run started
> by an approval, a trigger or a schedule has nobody behind it here, and still needs no project
> write check. This covers the copy step (`createAssetFromServeUrl`) only. Case:
> `test/adr1211-p1-media-write-seam.test.ts`, in a real child run.

### D6 — Backfill for rows written before this ADR

**Driver.** A bounded step, `backfillAssetOwnerScopeStep(cursor)` in a new file
`host/assetOwnerBackfill.ts`. It is called from the ADR 1122 asset-grant
reconcile tick (`host/assetGrants.ts`, `startAssetGrantReconciler`) on its own
cursor, as P1c's `backfillStep` is. It runs only while `OPENWOP_ASSET_SCOPE` is
`report` or `enforce`.

**Walk.** Pages `media:bytes` (and the legacy `media:asset` byte rows, through
the `isLibraryAsset` guard in reverse) by key, 200 rows a step, with
`kvListPage`. It skips every row that has a `scopedBy`, and every row of a
personal tenant (nothing to scope). It stops a step at the first row of a fourth
distinct tenant, so per-tenant reference maps (below) stay bounded, as ADR 1122
P1a's reconcile does.

> **CORRECTED 2026-12-03 (review F2 on #6604) — rows were bounded, work was not.**
> A `refs` source can scan far more than its tenant (Documents' source lists every
> document row), and a step could do that three times. The reconcile tick's
> `withTimeout` does not cancel a step, so a slow one kept running and could race
> the next tick on the cursor and counts. A step now:
> - stops at a wall-clock budget (`STEP_BUDGET_MS`, 8 s, under the tick's 10 s);
> - builds at most one tenant's reference map, and a row that needs a second
>   ends the step before it;
> - caches each map for 5 minutes, so a tenant is scanned once per pass rather
>   than once per step;
> - caps a map at 50,000 references.
>
> A failed, timed-out or over-cap scan answers nothing for that tenant: its rows
> count `unresolved`. Steps never overlap within a process (single-flight; a tick
> that finds one running gets `busy`). The progress row is written by
> compare-and-swap against the row the step read, so a step that raced another
> instance drops its write (`asset_scope_backfill_raced`).

**Sources, in priority order.** The first source that answers decides:

1. **`library`.** The token-index point read (`orgOfServeTokenIndexed`, extended
   to return `ownerSubject` too, via the existing `AssetOrgResolver` seam, which
   gains `ownerOf`). The library row IS the owner. This source is also the repair
   path when a byte row disagrees with its library row (D5.1 PATCH).
2. **`run`.** `aiOrigin.runId` on the byte row (set by the AI adapter since ADR
   0945 D4, `inMemorySurfaces.ts:2027-2031`), passed to `ownerFromRun` (D4). A
   run that is gone, or has no client and no project, gives no answer.
3. **`refs`.** Which documents and canvases show the token. There is no
   token-to-record index, so the step builds a map once per tenant per step,
   through a new seam: `registerAssetOwnerRefSource(name, (tenantId) =>
   AsyncIterable<{ token; orgId; ownerSubject? }>)`. Two sources register in P2:
   - documents: each version's `renderedMediaToken`, and the asset tokens in each
     version's `content` (`assetTokensInText`, `host/assetServePath.ts:61`),
     with the document's `orgId` and `ownerSubject`;
   - canvases: the asset tokens in `state` (`assetTokensInValue`,
     `assetServePath.ts:78`), with the canvas's `orgId` and `ownerSubject`
     (ADR 1160 D1), registered by the host canvas store.

   > **CORRECTED 2026-12-03 (DeckTalk review F3) — adopters' bytes are
   > referenced through neither documents nor canvases.** DeckTalk's non-library
   > bytes (narration takes, render outputs, delivery bundles, carousels,
   > handouts, clip reuse) are held in its own stores and announced only through
   > `registerExternalByteRefProvider` (`features/media/mediaStorage.ts`), which
   > returns bare tokens for the ADR 0579 orphan sweep. **Decision: one seam,
   > `registerAssetOwnerRefSource`, exported for adopter use.** The external
   > byte-ref provider is NOT widened: its contract is a lifecycle one (a throw
   > must fail the sweep closed, an exact token set), and an org on it would
   > make two seams answer "who owns this token". Documents and canvases register
   > through the same export. The adopter registration shape (P2):
   >
   > ```ts
   > import { registerAssetOwnerRefSource } from '<host>/host/assetOwnerBackfill.js';
   > registerAssetOwnerRefSource('decktalk-renders', async function* (tenantId) {
   >   for (const row of await listRenderOutputs(tenantId)) {
   >     yield { token: row.mediaToken, orgId: row.orgId };   // ownerSubject only for a host `project`
   >   }
   > });
   > ```
   >
   > A source's answers go through the same agreement rule as the built-in ones.
   > A name registers once (a re-registration replaces it). A source that throws
   > skips that tenant for the step (counted, never a guess).

   **Agreement rule.** The org is stamped only when every reference names the
   same org. The project is stamped only when every reference also names the same
   project, otherwise org only. A disagreement stamps nothing and is counted
   `ambiguous`. A guess that is too narrow locks someone out; too wide changes
   nothing. Refusing to guess is the safe side.

**Unresolved rows** stay unscoped: tenant floor, counted.

**Progress and evidence.** One host row, `asset:scope-backfill` (a new
`DurableCollection` in `host/assetOwnerBackfill.ts`, declared with
`declareCollection`, ADR 1169: `owner: 'host'`, `tenantKey: 'host-global'`,
`pii: []`, `erasure: 'not-subject-keyed'`), holding `{cursor, passStartedAt,
completedAt?, counts: {stamped: {library, run, refs}, ambiguous, unresolved,
skipped}}`. A completed pass logs `asset_scope_backfill_complete` with the
counts. A Data Health check, `asset-owner-scope`, reports the counts and whether
a pass has completed. Each stamp logs nothing per row. Each ambiguous row logs
`asset_scope_backfill_ambiguous {tenantId, orgCount}` (no token).

A pass then repeats from the start (only to catch library re-stamps, so later
passes are cheap: they skip every stamped row).

> **CORRECTED 2026-12-03 (P2 build) — four precisions.** (1) The reconcile tick
> used to return at once while `OPENWOP_ASSET_ACCESS` was `off`. It now runs when
> either switch is on: the grant steps still need `ASSET_ACCESS`, the owner step
> needs only `ASSET_SCOPE`. (D3 makes the scope check inert while `ASSET_ACCESS`
> is `off`, so a backfill running then is preparation, not enforcement.) (2)
> `AssetOrgResolver.ownerOf` is optional on the seam, so a resolver registered
> before ADR 1211 still compiles; with none, the `library` source answers
> nothing. (3) "Skips every row that has a `scopedBy`" and "the repair path when a
> byte row disagrees with its library row" are one rule: a stamped row costs one
> index point read per pass and is rewritten only to match its library row. (4) A
> source that answers "no client and no project" for a run is NO answer, not the
> root: the `run` source uses `knownOwnerOfRun`, the half of `ownerFromRun` that
> does not fall back, so a later source can still decide. The Data Health check
> has no localized strings yet; the page falls back to its English text (the
> existing rule for an unknown id).

### D7 — Unscoped rows: report, then the tenant floor

Rows without `orgId` that are not `system:` are **unscoped**. Under
`OPENWOP_ASSET_SCOPE=report|enforce`, a session read of an unscoped row in a
membership-rooted workspace increments a per-instance, per-tenant counter. The
counter is flushed as `asset_access_scope_unscoped {tenantId, reads}` at most once
per tenant per 10 minutes, so a busy page does not log once per image.

An unscoped row stays at the tenant floor under `enforce` too. Nothing can
invent its owner, and refusing it would break every pre-ADR upload. Its count
falls as the backfill runs. Whether to refuse unscoped rows in a membership-rooted
workspace after the backfill completes is OQ-1, decided on the measured residue.

### D8 — Isolation and erasure ratchets

- **ADR 0464 (`test/subject-erasure-coverage.test.ts`).** `media:bytes` stays
  `REVIEWED_EXEMPT`. Its reason (`:261`) is rewritten to say the row now holds
  an org id and a project id, and that neither names a person. This holds only
  because `ownerSubject` is `project`-only (D2). A `user` owner would make it
  subject-keyed and need an eraser. The new `asset:scope-backfill` row is
  added as `REVIEWED_EXEMPT` (no subject: a cursor and counts). `media:asset`
  (a feature store, already `erasure: 'eraser'`) gains a project id, which is not
  personal data. The `declareCollection` entries for `media:bytes` and
  `media:asset` gain `references: [{ field: 'ownerSubject.id', target:
  'projects:project', onDelete: 'keep' }]`.
- **ADR 1185 ISO-10.** `GET /host/openwop-app/assets/:token` is in the
  shrink-only uncovered list (`test/adr1185-iso10-uncovered-routes.json:246`).
  P0 adds its cross-tenant case to `test/adr1185-iso10-cross-tenant-routes.test.ts`
  (tenant A's session, tenant B's token, `OPENWOP_ASSET_ACCESS=enforce`: the
  uniform 404) and removes the line. P1 adds `POST /host/openwop-app/media/upload`
  with tenant B's `orgId` (404) if that route is in the suite's registry.

  > **CORRECTED 2026-12-03 (P1 build):** `POST /host/openwop-app/media/upload`
  > has no path parameter, so it is not in the ISO-10 by-id registry and gets no
  > case there. Its cross-org refusal (`orgId` of another org, or of another
  > tenant, is the uniform 404 with the quota unchanged) is pinned in
  > `adr1211-p1-media-write-seam.test.ts` instead.
- **Tenant isolation of the stamp itself.** `orgId` is always validated against
  the writing tenant (D5). The read check passes the row's own `tenantId` to
  every resolver, never the request's.

### D9 — Rollout order for DeckTalk

1. **Now.** `OPENWOP_ASSET_ACCESS=report` stays. Nothing here changes it.
2. **About 2026-12-10.** DeckTalk moves `OPENWOP_ASSET_ACCESS` to `enforce` on its
   existing plan. That is independent of this ADR, and is required before step 7
   can refuse anything (D3 table).
3. **P0 + P1 released upstream and deployed to DeckTalk**, `OPENWOP_ASSET_SCOPE`
   unset. From this deploy, every new byte row is stamped. Behaviour is
   unchanged.
4. **DeckTalk adopts the write seam** (D5): `ownerSubject` on library writes for
   project-owned deck media, and `orgId`/`ownerSubject` on its own uploads.

   > **CORRECTED 2026-12-03 (DeckTalk review F2):** DeckTalk projects are not host
   > `project` subjects. They are DeckTalk-kind Documents with no `ownerSubject`
   > (DeckTalk's `projects.ts` refuses owned documents). Step 4 is therefore:
   > **`orgId` on every DeckTalk write; `ownerSubject` is not used.** Its 13
   > in-process write sites pass `owner: { orgId }` (the D4 correction), and its
   > registered ref source (the D6 correction) answers `orgId` only.
5. **P2 deployed; `OPENWOP_ASSET_SCOPE=report`.** The backfill starts. Check that
   the person who downloads a delivery bundle for the renderer can read the
   project (the renderer itself fetches nothing).
6. **Wait** for `asset_scope_backfill_complete`, and then **seven days** with zero
   `asset_access_scope_would_deny`. Every `scopedBy: 'backfill:refs'` line is
   either fixed (PATCH the library owner, or re-upload) or accepted. Read the
   `asset_access_scope_unscoped` residue for OQ-1.
7. **`OPENWOP_ASSET_SCOPE=enforce`**, by the operator's env write, through
   `scripts/update-env.sh` (never a bare `gcloud run services update`; see
   CLAUDE.md, CE-16).

Backing out: `OPENWOP_ASSET_SCOPE=off` restores ADR 1122's behaviour at once.
Stamps stay and are harmless.

## The wire

No wire change and no RFC. The serve route and the media routes are
host-extension paths under `/host/openwop-app/*`. RFC 0055 §C rule 1 requires an
asset URL to be scoped to the run's tenant and unguessable. This ADR narrows who
may read inside that tenant, which tightens the rule and does not change it, as
ADR 1122 did. No capability is advertised. Nothing is stamped on a run or on a
run event, so replay and `:fork` are unchanged (D4). The conformance legs
(`media-url-inline-cap.test.ts`) fetch with the harness's own credentials in a
single-org tenant, whose rows are stamped `{ orgId: tenantId }` and read at the
tenant floor.

> **ADDED 2026-12-03 (DeckTalk review F4, verified):** the D2 check sits on the
> serve route only. `decideAssetRead` has one caller,
> `GET /host/openwop-app/assets/:token` (`routes/mediaAssets.ts`); neither
> `resolveMediaAsset` nor the media library's `getAsset` reads either switch. So
> a job that reads input bytes in-process under its own `scope.orgId` (DeckTalk's
> `hostedRenderMedia.ts`) is unaffected under `enforce`. Pinned by
> `adr1211-p0-owner-scope.test.ts` ("only the serve route decides": the HTTP door
> refuses a reader while `resolveMediaAsset` returns the bytes).

## Alternatives

| Option | Cost now | What it leaves or forecloses | Reversible |
|---|---|---|---|
| **A. Stamp the byte row; one check in the session arm (chosen)** | A required `owner` at ~20 writers; three optional fields; a backfill | One owner per set of bytes: a shared image needs a copy per org | Yes: the switch |
| B. Derive the owner at read time from whatever references the token (documents, canvases, runs) | No write changes | A reverse index for every surface that can hold a URL, kept in step with every edit. A token pasted into a second org's document would silently widen access. The serve path's cost grows with references | Yes |
| C. Library-only: require every byte to be a library row, so P1c covers it | Move chat uploads, exports and AI outputs into the library | Floods the library with scratch and export files, and changes ADR 0579's lifecycle | Poorly |
| D. A new value on `OPENWOP_ASSET_ACCESS` (e.g. `enforce-scoped`) | One switch | Couples two seven-day windows; DeckTalk could not enforce the tenant gate on 2026-12-10 without this one | Yes, but only both together |
| E. Make `ownerSubject` accept every `Subject` kind, as Documents does | Parity of shape | `user`/`agent` owners promise privacy that nothing enforces (no resolver), and make `media:bytes` subject-keyed under ADR 0464 | Hard: stored rows |
| F. Short-lived signed URLs for every non-public read | — | Rejected in ADR 1122 (stored and replayed URLs) | — |

**Dominant force:** the bytes must be owned by the same rule as the records that
show them, without rewriting stored URLs. The only place every writer passes
through, and the serve path already reads, is the byte row. A is the only option
that covers non-library bytes without a read-time reverse index.

**What would change this:** a real need for one set of bytes to be readable in
two orgs without a copy. That would need a grant list on the row, which A can
grow into (a `sharedWith` org list) without changing the stamp.

## Failure modes

| Failure | Behaviour |
|---|---|
| Org or project lookup throws | Retried once, then refused (fail closed), `asset_scope_lookup_failed`. Under `report`: logged and served |
| Stamped project deleted | The resolver answers `none`: unreadable by session (as Documents). Recovery: library PATCH re-points or clears `ownerSubject` (D5.1); non-library bytes stay readable by `operator`, `public` and `signed` only (OQ-2) |
| Stamped project deleted (**CORRECTED 2026-12-03**, see D2 rule 4) | The project leaves the private-project set, so the org rule decides: readable by members who can read the stamped org, as a deleted project's runs are (ADR 1133). The row above described the resolver path, which the cost rule skips for a project that is not private. OQ-2 still decides whether that is the intended end state |
| No `project` resolver registered | Refused (D2 rule 4). Logged `asset_scope_no_resolver` once per process |
| Private-project probe fails | Falls back to the full resolver call (never skips the check) |
| Byte re-stamp fails after a library PATCH | Library row is right; the byte row is repaired by the next backfill pass (`backfill:library`). Until then the byte row's older owner applies |
| Backfill guesses an owner from references | Only on agreement (D6). Each guessed denial is visible as `scopedBy: 'backfill:refs'` in the report window |
| Backfill step throws | That step's cursor is not advanced; the next tick retries. Never fails a read or a write |
| `ownerFromRun` cannot read the run | The output is stamped `{ orgId: tenantId }` (tenant floor) and logs `asset_owner_run_unreadable`. Storing a generated image never fails on this |
| An upload names an org the caller cannot write | `404 not_found`, nothing stored, no quota charged (the check runs before `chargeUploadQuota`, `routes/mediaAssets.ts:167`) |

## Phases

Each phase lands through `npm run ci` and a train. Every new test that guards a
refusal is sabotage-witnessed: the PR records which line, when removed, turns
which case red.

### P0 — the stamp, the check, the switch

- `host/inMemorySurfaces.ts`: the three fields (D1); `storeMediaAsset` requires
  `owner`; `setMediaAssetOwner(tenantId, token, owner, expect)` under CAS.
- Every call site in D4 passes its owner. New `host/assetOwnerOfRun.ts`
  (`ownerFromRun`).
- `host/assetAccess.ts`: `assetScopeMode()`; `callerReadsOrg` extracted from
  `passesOrgFloor`; `passesOwnerScope`; `decideAssetRead(req, token, tenantId,
  entry?)` takes the entry. The route passes it.
- `routes/mediaAssets.ts`: the log lines `asset_access_scope_would_deny` and
  `asset_access_scope_unscoped` (D3, D7).
- `index.ts`: the boot warnings `asset_access_off_in_production`,
  `asset_scope_inert` and `asset_scope_enforce_under_report`.
- Ratchets: `test/subject-erasure-coverage.test.ts` (D8 reason text);
  ISO-10 asset case added and the uncovered line removed.
- Tests:
  - `test/adr1211-p0-owner-scope.test.ts`, route level (`createApp` + listen +
    cookie jar). One membership-rooted workspace, orgs A and B, a private project
    P in A. Users `a` (A, not in P), `p` (A, in P), `b` (B), `admin`
    (`host:members:manage`). Rows written with `storeMediaAsset` owners. Under
    `ACCESS=enforce, SCOPE=enforce`: an A-row reads for `a`/`p`/`admin`, 404 for
    `b`; a P-row reads for `p` and for the project's org admin, 404 for `a` and
    `b`; a root row reads for all; a `system:` row reads for all; an unscoped
    row reads for all and is counted. A 404 equals the unknown-token body and
    headers. A public grant still admits `b`; a valid signature admits with no
    session.
  - The same file: the D3 matrix, six cases, including `report` serving byte for
    byte as `off` and logging exactly one `asset_access_scope_would_deny` with
    the right `reason`; and no log when `public` admits.
  - Fail-closed cases: a throwing org lookup and a throwing project resolver
    each give 404 under `enforce`; an unregistered `project` resolver gives 404.
  - `test/adr1211-p0-writer-owners.test.ts`: a ratchet over
    `storeMediaAsset(` call sites in `src/` that pins the set of `system:`
    reasons, so a new `system:` writer is a reviewed change; and `ownerFromRun`
    for a client-stamped run, a project run (board and schedule attribution),
    and an unstamped run.

### P1 — the adopter write seam and library filtering

- `features/media/mediaService.ts`: `MediaAsset.ownerSubject`;
  `resolveAssetOwnerSubject`; create, bulk, PATCH, promotion (D5.1, D5.3); the
  dedup rule; read filtering in list, page, get, select, provenance, usage.
- `features/media/routes.ts`, `features/media/surface.ts`,
  `features/media/agentTools.ts`, `features/media/mediaStorage.ts` (`put`
  takes `owner`).
- `routes/mediaAssets.ts`: `/media/upload` `orgId` and `ownerSubject` (D5.2).
- `frontend/react/src/client/mediaClient.ts`: sends the conversation's org and
  project when known. `frontend/react/src/features/media/mediaClient.ts`:
  `ownerSubject` on create and PATCH, and the type on views.
- `FEATURES.md`, media section: the new fields.
- Tests:
  - `test/adr1211-p1-media-write-seam.test.ts`, route level, same two-org
    fixture: create with `ownerSubject` in A (201, the byte row stamped
    `{orgId: A, ownerSubject: P}`); a P project id through org B's path (404); a
    `user` kind (400); a caller without write on P (404); bulk; PATCH by `p`
    re-stamps the byte row (then `a` gets 404 on the URL) and PATCH clearing
    restores `a`; PATCH from a deleted project succeeds.
  - Library list, get and `openwop:media.list` as `a` omit the P asset; as `p`
    include it.
  - `/media/upload`: with `orgId: B` as `a` (404, quota unchanged); with
    `ownerSubject: P` as `p` (201, stamped, `orgId` derived); with nothing
    (stamped root).
  - Promotion: an unstamped scratch token promoted into A takes A; a token
    stamped for B promoted into A is 404.
  - Frontend: `mediaClient` sends `orgId`/`ownerSubject` when the conversation
    carries them (vitest).

### P2 — the backfill

- New `host/assetOwnerBackfill.ts`: the step, the `asset:scope-backfill` row,
  `registerAssetOwnerRefSource`. The `AssetOrgResolver` seam gains `ownerOf`.
  The ref sources: documents (`features/documents/feature.ts`) and canvases
  (`host/canvasSurface.ts`). Called from the reconcile in `host/assetGrants.ts`.
  The Data Health check `asset-owner-scope`.
- Tests, `test/adr1211-p2-backfill.test.ts`: a pre-ADR library row takes the
  library's owner; a pre-ADR AI output takes its run's client org and project; a
  row shown only by an org-A document is stamped A; a row shown by an A document
  and a B canvas stays unscoped and counts `ambiguous`; two A references with
  different projects stamp org only; a stamped row is never rewritten except to
  match its library row; a step stops at the fourth tenant and resumes;
  `asset_scope_backfill_complete` carries the counts; nothing runs while
  `SCOPE=off`.

### P3 — production rollout (operator, per deployment)

D9's steps. For openwop-app's own production the same order applies, after its
`OPENWOP_ASSET_ACCESS` is `enforce`. Measure, under `report`, the read p95 of
`/assets/:token` before and after, and record it here. The gate for `enforce` is
the user's own env write.

### P4 — remove the second org read

Once `asset-owner-scope` reports a completed pass with zero unscoped library byte
rows, `passesOrgFloor` reads the byte row's stamp instead of the library index,
and P1c's index read is removed. Same tests, plus P1c's
`adr1122-p1c-org-floor.test.ts` kept green.

## Open questions

- [ ] **OQ-1.** After the backfill completes, should unscoped rows in a
      membership-rooted workspace be refused under `enforce`? A possible switch is
      `OPENWOP_ASSET_SCOPE_UNSCOPED=tenant|deny`, default `tenant`. Decide on the
      measured `unresolved` and `asset_access_scope_unscoped` counts.
- [ ] **OQ-2.** When a project is deleted, should its non-library bytes be
      re-stamped to the project's org (readable again by the org) or stay
      unreadable by session until their TTL? Documents stay unreadable. A
      `registerSubjectDependent('project', 'media-assets', …)` registration
      (ADR 0839 D2) would be the seam either way.
- [ ] **OQ-3.** Should `board` (advisory-board) subjects be accepted as asset
      owners? They have an access resolver but no org resolver
      (`resolveSubjectOrg` answers only `project`), so D1's org invariant would
      need one.
- [ ] **OQ-4.** Is the chat composer's org and project (D5.2, P1) enough for
      chat attachments, or should the upload route default to the caller's
      active org when the body names none? There is no request-level active org
      today. Defaulting to the root is the honest choice until there is.

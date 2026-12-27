# ADR 1309 — Knowledge library for marketers: who can open it, versions, owners, links, and where each document is used

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements (Campaign Studio): KNO-05 (R1, the rest of it), KNO-08 (R1, the rest), KNO-13 (R1, the page-access half), KNO-09, KNO-10 (the rest), KNO-11, KNO-12 (the rest) (all R2).

Owner: `features/kb`. Consumers: `features/campaign-brief`, `features/campaign-orchestration`, `features/brand` (claims, ADR 1308).

## Context

Most of the knowledge library is built: bulk upload with per-file status (KNO-01), URL refresh (KNO-02), extraction and corrections (ADR 1283), folders and tags (ADR 1250), access at retrieval (ADR 1285), citations that open at the passage (ADR 1286), and the strict grounding mode (KNO-07). What a marketer still cannot do:

1. **Open the page.** `/kb` has `tier: 'admin'` (`frontend/react/src/features/kb/routes.tsx:16`). The admin shell admits only `isAdminCaller` (the `admin` role or a `host:*:manage` scope). The routes ask only for `workspace:read` or `workspace:write` (`backend/typescript/src/features/kb/routes.ts:135-450`). So an editor may read every document by API, and a citation link (`/kb?org&collection&doc&passage&fp`) from a campaign takes them to a page that refuses them.
2. **Search the whole library.** `/kb` searches one collection (`routes.ts:416`). The cross-collection retrieval exists for chat and runs (`tenantRetrieve`, `kbService.ts:3299`) and has no route.
3. **See or make a version.** `listDocumentRevisions` (`kbService.ts:975`) has no route and no screen. A person cannot replace an uploaded file with a newer one; the only replace path is `upsertDocument` (`kbService.ts:2557`), "not exposed as a user route".
4. **Know who looks after a document.** Review and expiry dates exist (`documentLifecycle.ts`). There is no owner, and no one is told when a date comes near.
5. **See everything that used a document.** `DocumentUsedIn.tsx` lists briefs only. A changed document marks briefs stale (`briefService.ts:728` `markKernelsStaleForDoc`) and nothing after them.
6. **Say what a document proves.** Tags are free words (ADR 1250). Nothing joins a document to a real product, persona or case study.
7. **Keep a gap list.** `CoverageCheck.tsx` checks up to ten typed lines and forgets them.

### Boundaries audit (state on `origin/main` `f3d6e28813`)

| Need | Existing owner | Decision |
|---|---|---|
| Documents, search, dates, labels | `features/kb/kbService.ts`; `commitLabels` (`:2675`) is the one label and date writer | Extend |
| "A document changed" | `host/knowledgeLifecycle.ts` `onKnowledgeDocumentChanged` | Reuse; campaign-orchestration becomes its second consumer |
| Naming documents to other features | `host/knowledgePassages.ts`, `host/orgBrandDirectory.ts` (registered at boot, so no feature imports another) | Copy the pattern for two small registries |
| "Used by" view | `listUsageForAsset` (`mediaService.ts:1649`) stores refs for media | Pattern only. Documents derive usage, so no refs store is needed |
| What a channel draft cited | the generate node's recorded `outputs.sources`, read by `campaign-orchestration/channelChecks.ts` `readChannelOutputs` (`:198`) | Reuse |
| Channel outcome | `ChannelOutcome` (`campaign-orchestration/types.ts:144`), one writer `recordChannelOutcome` | Extend additively |
| "Needs a person" flag | `CampaignAttention` (`types.ts:166`), cleared by `setCampaignLinks({clearAttention})` | Add one reason |
| Timed work | `host/timerSweepPasses.ts` `onTimerSweep` | Reuse; no KB daemon (the ADR 0643 rule) |
| Personas, products | `campaign-brief/personaService.ts`, `commerce/commerceService.ts` `getProduct` | Read through a registry |

No new feature package, toggle, store, agent tool or route family. Every field below is on a row that exists.

## Decision

### D1 — `/kb` moves to the workspace tier

`routes.tsx`: `tier: 'workspace'`, `archetype: 'standard-index'`, same path, same nav group label (so saved links and menu settings keep working). Controls stay gated per organization by `useKbOrgAccess`: write controls on `workspace:write`, reindex on `host:org:manage`, restriction on `host:members:manage`. A read-only member sees documents, passages and usage, and no write control. The server is unchanged: its gates were already right.

The setup-heavy panels (index quality, reindex, retrieval settings, sync sources) move into one closed "Search settings" section, shown only when the caller can use one of them.

### D2 — Search the whole library

`POST /host/openwop-app/kb/orgs/:orgId/search` `{ query, topK?, filter?, mode? }`, `workspace:read`. It calls `tenantRetrieve` with the acting subject and `collectionIds` set to the org's readable collections, so ADR 1285's gates and ADR 0830's org rule apply once, in the place that owns them. An org with no readable collection answers `[]` before the call: `tenantRetrieve` returns `null` for a tenant with no knowledge, and that must never fall through to demo content here. Each hit carries collection name, heading path and page. The page gets an "All collections" choice, and it is the default.

### D3 — Versions a person can see and make

- `GET …/documents/:documentId/revisions` over `listDocumentRevisions`.
- `POST …/documents/:documentId/replace` `{ expectedRevision, title?, text | contentBase64+contentType | mediaToken }`, `workspace:write`. It follows `correctDocumentText` (`kbService.ts:2927`): `refuseManagedCollection`, the revision check (409 on a newer one), then `upsertDocument` with `caller`. Folder, tags, dates, owner, links and access stay; `corrected` clears, because the corrected text is gone. A document owned by a sync source is refused with `synced_document` (the next sync would undo it).
- History shows revision, title, when, and whether the text or only the title changed (by hash). The log keeps hashes, not old text (ADR 0351 decided that for size); the screen says "Earlier text is not kept". Restore is not offered.

### D4 — An owner, and reminders

`KnowledgeDocument.ownerUserId?: string`: a current member of the org, validated on write, edited through the same `PATCH` and `commitLabels`. Absent means none; `createdBy` is not shown as the owner. It is a person field: the declaration for `kb:document` lists it, `eraseSubjectKb` clears it, `exportSubjectKb` includes it.

`features/kb/documentReminders.ts` registers `onTimerSweep('kb-document-dates', …)`. Once an hour it looks at a slice of tenants (the slice rule of `kanban-due-reminders/dueSweep.ts` `dueSweepTickAt`), and for each document whose `reviewBy` or `expiresAt` is within `LIFECYCLE_SOON_DAYS` or has passed it sends one in-app notification to the owner. With no owner, or an owner who left, it goes to the collection's creator if they are still a member, else to no one (the warning list still shows it). The notification id is a hash of tenant, document, date kind, date and state, so a restart or a second instance sends it once. Before sending, it re-checks that the recipient may read the document. No email or text is sent by this feature.

### D5 — Typed links

```ts
type DocumentLink =
  | { kind: 'product'; id: string }
  | { kind: 'persona'; id: string }
  | { kind: 'document'; collectionId: string; id: string; relation: 'proof' | 'case_study' };
KnowledgeDocument.links?: DocumentLink[];   // max 30, unique
```

- `host/knowledgeLinkTargets.ts` (sibling of `orgBrandDirectory.ts`): commerce registers `product`, campaign-brief registers `persona`; each lists `{id, name}` for one org. No lister means that kind is not offered. A link to an unknown id, another org, or a document the writer cannot read is refused.
- A target that is later deleted shows as "no longer exists" and can be removed. Nothing cascades.
- **Used when choosing evidence.** `ragQuery` takes `prefer?: { productIds?, personaIds? }`. Among the hits that already pass the relevance floor, hits from linked documents come first; order is otherwise unchanged. It never admits a hit below the floor and never hides an unlinked one, so coverage (`ok | thin | none`) is computed exactly as today. The channel and brief packs pass the campaign's `productRefs` and `personaIds`.
- Links live on the document row only, never in vector metadata, so an edit needs no re-embedding (the ADR 1250 rule).

### D6 — Where a document is used, and what goes stale

**Recording.** `ChannelOutcome` gains `sources?: Array<{ collectionId; documentId; fingerprint? }>` (unique, max 60). When a channel records its outcome, the campaign-orchestration surface reads the run's own recorded `outputs.sources` through `readChannelOutputs` and stores the refs. They come from the host's recorded output, never from the node's argument, so no pack changes. An outcome recorded before this has no `sources`; the screen says "not recorded", not "not used".

**Reading.** `host/knowledgeUsage.ts` `registerKnowledgeUsageProvider(key, fn)`, where `fn(tenantId, orgId, caller, documentId)` returns `{ kind: 'brief' | 'page' | 'email' | 'ad' | 'social' | 'claim'; id; title; href; live: boolean }[]`. Providers: campaign-brief (from `kernel.sourceDocIds`), campaign-orchestration (one row per channel, `live` when its state is `published`), and brand claims. `GET …/documents/:documentId/used-in` runs them, each bounded to 5 s; a provider that fails is reported as `failed`, never as "no use". Rows the viewer may not open are counted and not named. The list view asks for counts in one batch call.

**Staleness.** campaign-orchestration registers `onKnowledgeDocumentChanged('campaign-orchestration', …)`. For each campaign in the org whose channel `sources` include the document it adds `CampaignAttention { reason: 'source_changed'; channel; documentId; live: boolean; at }` (one per channel and document) and notifies the campaign's `ownerUserId`. The campaign page shows "A source changed since this was written", with links to the document and the channel's regenerate action. **Nothing live is changed, paused or unpublished.** A deleted document is treated the same way, with its own wording. Before a person replaces, corrects or deletes a document, the dialog says how many live and draft items quote it.

### D7 — Coverage per brief, and the gap list

`CampaignBrief.coverage?: { checkedAt; kernelAt?; lines: Array<{ id; text; origin: 'key_message' | 'proof_point' | 'question'; state: 'ok' | 'thin' | 'none' | 'failed'; note? }> }`, max 40 lines, on the brief row. `POST …/briefs/:id/coverage` builds the lines from the brief's own proof points and key messages plus any questions the person typed, asks `ragQuery` for each with `STRICT_COVERAGE_FLOOR`'s value and the brief's filter (ADR-1295), and stores the answer. No model is called. The brief shows the state beside each line and "Knowledge gaps" (thin and none) with "Add a document". `/kb` lists open gaps across the org's briefs, read through the usage registry's sibling call on campaign-brief. A gap closes by checking again; it is never closed by hand.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | `features/kb`, plus additive fields in campaign-brief and campaign-orchestration. Three small host registries, no store |
| 2 | Toggle + admin UI | None; kb is always on |
| 3 | Workflow surface | `ctx.features.kb.rag` takes `prefer`; nothing else |
| 4 | Node pack | `feature.kb.nodes` `rag` input gains `prefer`; campaign-brief and campaign-channels nodes pass it. Version bumps |
| 5 | AI-chat / envelopes | None (envelopes are deleted, ADR 1007). The existing search tool is unchanged |
| 6 | Agent pack | None |
| 7 | Public surface | None |
| 8 | RBAC + isolation | Existing org scopes and `readGate.ts`; every new read passes `caller`; usage rows filtered per viewer |
| 9 | Replay / fork | `rag` results are recorded node outputs; a fork replays them. Outcomes record only from the owning run |
| 10 | Frontend | `/kb` in the workspace tier; document view gains Versions, Owner, Links, Used in |

## RFC verdict

None. Host-extension routes and host-private rows only.

## Authorization, privacy, erasure, replay

- No route widens what a person may read. D1 changes only which shell draws the page.
- `ownerUserId` is erased and exported with the document. Notifications are erased by `host/notificationSubjectErasure.ts`.
- `sources`, `links` and `coverage` hold ids and the brief's own words. Deleting a document leaves refs that show as unavailable.
- A usage or staleness handler that throws is logged with its key and never fails the document write.

## Alternatives weighed

- **A `/library` page beside `/kb`.** Rejected: two pages for one store.
- **A usage refs store like media's.** Rejected: the facts are on briefs and outcomes already; a copy would drift.
- **Keeping old document text for restore.** Rejected again for size (ADR 0351 P3).
- **Auto-regenerating stale channels.** Rejected: it spends AI budget and can replace approved copy without a person.
- **Links as tags.** Rejected: a tag cannot be checked, renamed with its product, or found missing.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and sabotage |
|---|---|---|---|
| P1 | D1, D2: `kb/routes.tsx`, `KnowledgeBasePage.tsx`, `kb/routes.ts`, `kbClient.ts`, 4 locales | An editor opens a citation link and sees the passage; org-wide search never returns another org's or a restricted document | `kb-cross-org-isolation.test.ts`, `kb-subject-gate-doors.test.ts`, FE `orgAccess`. Sabotage: drop `caller` in the new route ⇒ red; set the tier back to `admin` ⇒ red |
| P2 | D3: `kbService.ts` (`replaceDocument`), `routes.ts`, new `DocumentVersions.tsx` | Replace keeps labels, dates and access; stale revision 409; synced and managed refused | `kb-revisions-staleness.test.ts`, `kb-route.test.ts`. Sabotage: skip the revision check ⇒ red |
| P3 | D6: `host/knowledgeUsage.ts`, `campaign-orchestration/{surface,types,campaignLinks,feature}.ts`, `campaign-brief/feature.ts`, `DocumentUsedIn.tsx`, campaign page | A replaced document flags the live page channel once, names it in Used in, and changes no live asset | `kb-revisions-staleness.test.ts`, `gen05-channel-checks.test.ts`, `campaign-orchestration.test.ts`. Sabotage: match on title instead of id ⇒ red; swallow a provider failure as empty ⇒ red |
| P4 | D4: `documentLabels.ts`/`documentLifecycle.ts`, `documentReminders.ts`, `kbService.ts` erasure and export | One notice per date and state across two sweeps; erased owner is gone from row and export | `kb-1250-document-labels-route.test.ts`, `kb-erasure-retention.test.ts`. Sabotage: random notification id ⇒ red |
| P5 | D5: `host/knowledgeLinkTargets.ts`, `documentLinks.ts`, `kbService.ts` `ragQuery`, commerce and campaign-brief registration, three packs | A linked document outranks an unlinked one above the floor and never lifts one below it | `kb-route.test.ts`, `campaign-grounding-policy.test.ts`. Sabotage: apply `prefer` before the floor ⇒ red |
| P6 | D7: `campaign-brief/{types,briefService,routes}.ts`, `BriefEditor.tsx`, `CoverageCheck.tsx` | A failed line reads "could not check", never "not covered" | `campaign-brief-kb-integration.test.ts`, FE `coverageCheck`. Sabotage: map `failed` to `none` ⇒ red |

## Dependencies and overlaps

- **PR 7286 (ADR-1295) first**: it edits `kbService.ts`, `routes.ts`, the three packs, `BriefEditor.tsx` and kb i18n. P1 may start before it; P5 and P6 may not.
- Core area: the campaign page and `campaign-orchestration/types.ts` (P3). Copy-and-ads area: the campaign-channels pack (P5).
- ADR 1308 registers the `claim` usage provider after P3.
- P2 to P5 all touch `kbService.ts`: run them in order.

## Open questions (defaults chosen)

1. Should viewers see `/kb` in the menu? **Yes**, read-only.
2. Email reminders for owners? **No.** In-app only, under each person's notification settings.
3. Should an expired source flag live campaigns too? **Yes**: P4's sweep raises the same `source_changed` attention on the day it expires, once P3 is in.

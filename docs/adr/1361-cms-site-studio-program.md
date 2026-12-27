# ADR 1361 — CMS site studio program

Status: Accepted (2026-12-23, owner direction: build the program). D6 fixes implemented; the children carry their own status
Date: 2026-12-23
Companion analysis: `docs/research/deep-research-cms.md` and `docs/research/cms-gap-analysis.md`, Part A of each (the December 2026 refresh, PR #7489)
Children: ADR 1362 to ADR 1370
RFC verdict: none needed. Every route is under `/host/openwop-app/*`

Path shorthand in this ADR and its children: `BE/` is `backend/typescript/src/`, `FE/` is `frontend/react/src/`. Lines were read at `458585cc22` and will drift.

## Context

The gap analysis graded the CMS C− against the December 2026 market. It is a capable editor for one page and a weak one for a whole site: nobody can type on the page, customer sites get less than our own site, and a launch of several pages cannot be previewed, approved, published or undone as one.

**First customer (decided 2026-12-23):** a small marketing team and the agency that serves it. So the order of work is edit safely, launch safely, then scale. A program for solo owners would have started with AI site creation instead.

## Decision

### D1 — Extend the one CMS

No new CMS, no second chat, no second workflow engine, no second content store. Each child names the owner it extends.

### D2 — Two July decisions in ADR 0205 are reversed (decided 2026-12-23)

| ADR 0205 | July | Now | Limit that stays |
|---|---|---|---|
| D4, structured collections | Non-goal | In scope (ADR 1367) | One kernel, `BE/host/contentKernel/`. Never a second store |
| D3, releases | Deferred | In scope (ADR 1366) | Releases group existing drafts. They are not a branch system |
| D7, image sizes | Deferred over a native library | In scope (ADR 1370) | Still no image library on the server |
| Site search and personalisation | Deferred | Still deferred here | ADR-1318 (PR #7293) owns page content rules |

### D3 — One draft model: ADR 1356 stands, and ADR 1321 is narrowed

Two accepted records on `main` describe the draft of a live page differently:

- **ADR 1356, implemented:** the draft is its own page row, `<pageId>~draft`.
- **ADR 1321, accepted and not built:** the draft is one `cms:pageversion` row with a base version.

ADR 1321 rejected a second page row because references and comments key on the page id. ADR 1356 then shipped that row, and the editor, AI tools and preview links work on it unchanged.

**Keep ADR 1356's row, and move the parts of ADR 1321 it lacks onto it:**

| From ADR 1321 | Outcome |
|---|---|
| Base version, and a 409 `live_moved` when the live page moved | **Adopt.** `openLiveDraft` stores `draftBaseVersion`; `publishLiveDraft` compares it (`BE/features/cms/cmsService.ts:3504`, `:3562`). This fixes silent overwriting |
| Keep mine, or discard, after a conflict | **Adopt** |
| Tags, menu and post fields in the draft | **Adopt** on the draft row |
| Autosave, the "Version 4 draft, version 3 is live" header, compare | **Adopt** |
| P5: shared-section history, staging, compare-and-swap, impact route | **Adopt unchanged.** ADR 1366 needs it |
| D1 to D3: the draft as a `working` version row | **Drop** |

Comments pinned to a section (PR #7355) sit on the draft row, so publishing must move open threads to the live page before it deletes the draft. ADR 1317 owns that. It was written to write the working copy, so it must write the draft row instead.

A note in ADR 1321 points here. Until this ADR is accepted, it is only a proposal.

### D4 — One address for every editable part

On-page editing, comments, the assistant, checks and compare all need to point at the same thing. They share one address:

```ts
interface FieldAddress { sectionId: string; path: string }  // path: 'heading', 'items/2/title'
```

- `path` is made of keys and list positions inside `Section.data`. List items have no ids today.
- A write by address carries `expected`, the value the author saw. A different stored value is a 409, never a write to the wrong item.
- The type and its pure get and set helpers live in one host module, mirrored to the frontend by a parity test. ADR 1364 builds it.

### D5 — What this program does not own

These are decided elsewhere. Children compose them and do not repeat them.

| Need | Owner |
|---|---|
| Presence, co-editing, section comments | ADR 1317 |
| Redirects, addresses, shared sites domain | ADR 1315, ADR 1349 |
| Page checks, social card, structured data editor | ADR 1316 |
| Approved claims, brand rules at publish | ADR 1308; ADR 0354 addition (PR #7293, #7368) |
| Landing page from a brief | ADR-1292 (PR #7341) |
| Page rules by audience | ADR-1318 (PR #7293) |
| Page import, zip export, embed | ADR-1320 (PR #7316) |
| One client's data export | ADR-1344 (PR #7322) |
| A page for each record | ADR 0653 and its addition (PR #7293) |
| Components written in code | ADR 1046 |
| Compare view, client review package | ADR-1307 (PR #7293) |
| Publisher right, `host:content:publish` | ADR 0942 addition, D13 (PR #7293) |

**Two gap-analysis children get no ADR of their own.**
- *Claims and brand checks:* the owners above cover it. What remains is that a claim reopens when its sentence changes. That belongs in ADR 1308, keyed by the D4 address.
- *Site export and import:* ADR-1320 and ADR-1344 cover export. Restoring a whole site into an empty organisation is **not** covered. It is deferred until both land, then added to ADR-1344.

### D6 — Defects that need no ADR

Ship these first, as ordinary fixes:

1. Draft base version (D3). *Correction while building:* a version alone would refuse a draft after a harmless change of address, tags or search text on the live page, which a draft never carries. The draft stores the live version **and** a digest of its title and sections; the digest decides, the version is what the message names.
2. "Edit this page" links to a missing route. `FE/features/site/EditThisPageLink.tsx:58` builds `/cms/{org}/{page}`; the route is `/cms/p/…` (`FE/features/cms/routes.tsx:17`). A test pins the wrong address.
3. The "approved" notice links to the deleted draft (`BE/features/cms/contentApproval.ts:668`).
4. Section tone is not emitted on customer domains (`BE/features/publishing/sectionHtml.ts:752`).
5. Text over 120 characters in a content record is cut without a word (`BE/host/customFields/index.ts:206`). Refuse instead.

The sixth, no screen to give a site its colours, is ADR 1363.

## Children and order

| ADR | Child | Toggle | Depends on |
|---|---|---|---|
| 1362 | One site renderer | Existing `custom-domains.designed-pages` | None |
| 1363 | Site styles | Existing `custom-domains.designed-pages` | 1362 P1 |
| 1364 | On-page editing | New `cms-inline-editing`, off | 1362 P2 |
| 1365 | Composed components and design limits | New `cms-components`, off | 1363, 1364; ADR 1046 for the shared section type |
| 1366 | Site releases | New `cms-site-releases`, off | D3 fix, 1370 P1, ADR 1321 P5 |
| 1367 | Collection content on pages | Existing `entities`, off | 1362; ADR 0653 addition for links |
| 1368 | Assistant on the open page | New `cms-page-assistant`, off | 1364 |
| 1369 | Content workflow packs | None; packs are independent of toggles | 1366, 1368, ADR 1316 |
| 1370 | Delivery speed | None | None |

```
Phase 0  D6 defects
Phase 1  edit safely     1362 → 1363 → 1364 → 1365        1370 beside them
Phase 2  launch safely   1366, 1367
Phase 3  scale safely    1368, 1369
```

ADR 1368 may start as soon as ADR 1364 lands. It sits in phase 3 only because one team cannot do everything at once.

## Out of scope

A free-form canvas, a plugin marketplace, a new commerce engine, several sites in one organisation, site search, and a second AI chat.

## Program evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | Extends `cms`, `publishing`, `custom-domains`, `entities`, `brand`, `media`. No new package |
| 2 | Toggles | Four new, all off, `bucketUnit: 'tenant'`. A site is a shared surface |
| 3 | Workflow surface | `ctx.features.cms` grows in ADR 1366 and ADR 1369 |
| 4 | Node pack | `feature.cms.nodes` |
| 5 | Chat | `EmbeddedChatPanel` only. Tools and structured outputs; the AI Envelope is deleted (ADR 1007) |
| 6 | Agent pack | `vendor.openwop-app.cms.agents`, existing agents |
| 7 | Public surface | Existing public page routes, published content only |
| 8 | RBAC | `workspace:write` to edit; publishing as today, then `host:content:publish` once it lands |
| 9 | Replay | No variant steers a run. Writing nodes follow `test/cms-node-replay-classification.test.ts` |
| 10 | Frontend | `FE/features/cms`, four locales, the `ui/` layer |

## RFC verdict

**None.** Three choices would need one, and each is avoided:

| Would need an RFC | Avoided by |
|---|---|
| Pages in the protocol export bundle (RFC 0098 closes its list of kinds) | The host export |
| Collections on the protocol `/content/*` routes (RFC 0206) | Host public routes |
| Component packs in the public registry | Components stay organisation data |

New `host.cms.*` event names are host-owned, but they change the operator event catalogue (ADR 0617 D4). ADR 1366 takes that step once. No wire capability is advertised.

## Corrections to the gap analysis

- It listed twelve children. Two already have owners (D5) and one is a set of fixes (D6), which leaves nine.
- It listed eight open code PRs and missed the design records behind them in PR #7293. Several have since landed on `main`.
- It proposed that ADR 1356's draft become a release with one page in it. Reversed: a release holds drafts, and the single-page draft keeps its simpler path.

## Alternatives weighed

- **Build a new site builder beside the CMS.** Rejected: two editors, two histories and two approval paths.
- **Adopt a headless CMS.** Rejected: it loses the governed runs, approvals and tenant isolation that set this product apart.
- **Releases before on-page editing.** Rejected for this customer: teams feel typing on the page every day, and D3's base version already stops the data loss.
- **ADR 1321's row instead of ADR 1356's.** Rejected: it would rebuild shipped, tested behaviour for a tidier key.

## Open questions, with the default used

1. Who accepts D3? **Settled 2026-12-23: the owner accepted it with this ADR.**
2. When do the four toggles come on by default? **Each after its last phase and one real site has used it.**

# ADR 1365 — Composed components and design limits

Status: implemented — "Turn into component" (D4) deferred
Date: 2026-12-23
Program: ADR 1361. Complements ADR 1046; extends ADR 0204 C4
RFC verdict: none, while components stay out of the public registry

## Context

An agency wants to build a card once, let a client change its words, and know the design will hold. Today there are shared sections, which are identical everywhere, and any editor can change any section's tone, layout and motion. ADR 1046 covers components written in code by a developer and installed by an operator. It has no code yet. Nothing covers a component arranged on screen.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Component section type | ADR 1046 D2: `component`, flat fields, major version pinned | Share it. One section type, two sources |
| Reuse by reference, impact list, detach | `SharedSection`, `cmsService.ts:3992`, `:4188` | Reuse the mechanics |
| Staging and history of a shared item | ADR 1321 P5 (kept by ADR 1361 D3) | Extend to components |
| Field descriptions and forms | ADR 1364 D2; `PropertyForm.tsx` | Reuse |
| Refusing part of an edit on the server | `assertLocaleScopedSectionsPatch`, `cmsService.ts:3954` | Copy the approach |

## Decision

### D1 — A component is a small tree of known parts

```ts
interface ComposedComponent {
  componentId: string; tenantId: string; orgId: string;
  name: string; major: number; version: number; status: 'draft' | 'published' | 'retired';
  tree: ComposedNode;                 // at most 60 nodes, 6 deep
  fields: ComposedField[];            // at most 24
  variants: { id: string; label: string; set: Record<string, string> }[];  // at most 8
  slots: { id: string; accepts: string[]; max: number }[];                 // at most 3
}
```

- Parts are a closed list: stack, grid, box, heading, text, image, button, icon, list, slot.
- Appearance comes from site-style names (ADR 1363), such as `space: 'm'`. No raw CSS, HTML, script or URLs outside `link` and `image` fields.
- A field binds one part's content to a name the editor sees. A variant is an approved set of appearance choices.
- A slot takes only the named components, and never the component itself, directly or through another. The server checks for loops.

Store: new collection `cms:component`, tenant and org on each row, declared in the data catalogue with `createdBy` and `updatedBy` as personal fields.

### D2 — It renders through ADR 1046's `component` section

`data` is `{ ref: 'composed:<id>', major, variant?, ...fields }`. ADR 1046 refs name a pack; the prefix keeps the two apart. Fields stay flat, so translations and stale marking work as ADR 1046 D2 explains.

One pure function turns a tree and values into a normalised tree. `sectionHtml.ts` writes it as HTML and `SectionRenderer.tsx` as React. ADR 1362's parity test covers it.

If ADR 1046's section type has not landed, P1 adds it as that ADR specifies.

### D3 — Changing a component

- Adding an optional field or variant is a minor change. It reaches every page when it is published.
- Removing or renaming a field, or changing its kind, is a new major. Pages stay on the old one until someone upgrades them, and the upgrade shows what will be lost.
- Publishing shows the pages affected, before and after. It is compare-and-swap on `version`, and an earlier version can be restored.
- A retired component keeps working where it is used and disappears from the picker. Deletion is refused while a page, draft, release or version uses it.

### D4 — Shared sections stay

A shared section is content that is the same everywhere. A component is a design with different content each time. **Turn into component** converts a shared section, with its text as the default values. Nothing is migrated automatically.

### D5 — "Only designers change design"

A new organisation setting in CMS settings, off by default. When on, people without the new right `host:content:design` may change content but not design.

- `host:content:design` joins `DELEGABLE_HOST_SCOPES` and is implied by `host:members:manage`. It administers nothing, which is the rule ADR 0942's addition sets for that list.
- The server compares the stored page with the save. A change to a presentation key (ADR 1362 D2's list), a section's variant, the site style or a component is a 403 `design_locked` naming the field.
- Adding, moving or removing sections is a second choice under the setting: allowed by default.
- The check sits in the one page write, so the editor, tools, nodes and API keys all meet it. Agents never hold the right while the setting is on.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `cms`: `componentService.ts`, `componentTree.ts` |
| 2 | Toggle | New `cms-components`, off, `tenant`. Turning it off hides authoring; pages keep rendering. D5 is a setting, not a toggle |
| 3 | Workflow surface | `ctx.features.cms.listComponents` (read). Creating components stays with people |
| 4 | Node pack | `feature.cms.nodes.list-components` in ADR 1369's bump |
| 5 | Chat | The section catalogue tool lists published components with their fields, generated from D1 |
| 6 | Agent pack | The content editor may place a component and fill fields. It may not design one |
| 7 | Public surface | None new |
| 8 | RBAC | Read `workspace:read`; author `workspace:write`, plus `host:content:design` when D5 is on; publish as for a page |
| 9 | Replay | The version used is stored on the page version, so an old page version draws as it did |
| 10 | Frontend | Component editor on the ADR 1364 canvas, picker category with real previews, four locales |

## Privacy and erasure

`createdBy` and `updatedBy` are redacted by the CMS eraser and reported by its export. Component text is organisation content.

## Alternatives weighed

- **Only code components (ADR 1046).** Rejected: a marketing team would need a developer for a card.
- **Only composed components.** Rejected: a calculator or map needs code.
- **Let editors override anything per page.** Rejected: that is how shared designs drift, and what this ADR prevents.
- **Hide design controls in the browser only.** Rejected: an API key would pass straight through.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 store and validation, D2 rendering | A component built through the API renders the same in both renderers; a loop is refused | CMS route and parity tests. Allow a self-slot: red |
| P2 | Component editor and picker | A person builds, publishes and places a card with no JSON | `CmsPage.test.tsx`, one browser flow |
| P3 | D3, D4 | A minor change reaches pages, a major does not, a used component cannot be deleted | Shared-section tests. Skip the usage check: red |
| P4 | D5 | An editor without the right gets 403 by every write path | `cms-gate-bypasses.test.ts`. Check only in the route: red |

P4 has no dependency on P1 to P3 and may go first.

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `componentDesign.ts` (the same file in both packages), `componentStore.ts`, the `component` section type in both renderers, Markdown and the field list | `adr0836-cms-integrity.test.ts` "ADR 1365 — a component", `adr0384-section-html.test.ts` parity fixture |
| P2 | `ComponentsPage.tsx`, `componentEdit.ts`, `ComponentFields.tsx`, the Components group of the section picker, four languages | `designSections.test.tsx` "a component a person arranges". No browser flow yet |
| P3 | `componentService.ts`: versions, where a component is used, updating pages, retire, delete; `ctx.features.cms.listComponents` and the node `list-components` | the same backend tests, `cms-nodes.test.ts` "a run finds the published components", `adr1185-iso10-cross-tenant-routes.test.ts` "page components" |
| P4 | `host/designPolicy.ts` (`cms:designpolicy`), `designLock.ts`, `designKeys` in the field list, the right `host:content:design`, the editor and site-style screens | `adr0836-cms-integrity.test.ts` "ADR 1365 D5", `adr0384-section-html.test.ts` "the design lock covers", `designSections.test.tsx` "where design is locked" |

> **CORRECTED while building P1 to P3.**
> - **A page names one exact version, and nothing reaches it by itself.** D3 sent a small change to every page on publishing. That would change live pages with no review, outside any release, and an old page version would no longer draw as it did. A published version never changes. "Update pages" moves the pages: a live page gets the change in its draft. A page with words the new design has no place for is skipped, and the screen names those fields.
> - **Only a published version can be named (2026-12-25, review of #7597).** Publishing writes the version before the component names it, so a publish that stopped half way left a row one above the component's version. A page could name that row, and the next publish wrote over it: the live page changed with no review. A page can no longer name or draw a version above the component's own.
> - **So publishing a component needs no review of its own.** No page changes until its own change goes live, by the route any change takes.
> - **`data` is `{ ref, version, columns, items }`.** One section holds up to 12 items, because a row of cards is one section. Each item keeps its words in four lists by kind (`texts`, `prose`, `links`, `images`) instead of flat fields. The field list can then describe them, and translation, media checks and link checks work as they do for any section.
> - **No `composed:` prefix.** ADR 1046's code components do not exist yet. When they do, their ids name a pack, and these start with `cmp-`.
> - **No slots, so no loops to refuse, and no icon part.** A component inside a component adds a second level of versions for little gain. Slots can be added later without changing a stored design.
> - **Deletion looks at page history and releases too.** Both must still show what they showed. Anything used is retired instead.
> - **The list of components can be read while the feature is off.** Pages keep the components they have, and the editor must draw them.

**Deferred.**
- **"Turn into component" (D4).** A shared section is any section type, and most of them have no equal in these eight parts. A conversion would lose their layout without saying so. The four starting designs cover the same need.
- **Before and after on publishing (D3).** The screen lists each page and its version. The page's own preview shows the change before it goes live.
- **The assistant placing a component.** It has no tool that adds a section. ADR 1368 P3 brings one, and `openwop:cms.list-components` with it.

> **CORRECTED while building P4.**
> - **The refusal is `forbidden_scope` with `details.reason: 'design_locked'`,** not a new error code. The editor already reads `reason` for the live-page refusal.
> - **An added section needs its own rule.** With only "stored sections keep their look", removing a section and adding it back restyles it. An added section must be plain, or look like one of the same type the site already has. Copying a page or a section still works.
> - **Each language is checked too.** A translation may repeat the base choice or keep what it had.
> - **The setting is not a field of the language settings.** It has its own row in `host`, because `custom-domains` (the site style) asks as well as `cms`.
> - **An experiment that promotes a version is not asked about the design lock again.** Each version met the lock when it was saved. *Corrected 2026-12-25 (review of #7597):* a one-change test version did not, and could name a component version that was never published. It now meets the same checks as a page save, and a promotion asks again that its components are published.

## Open questions, with the default used

1. Share components between client organisations? **Not here.** Copy to another organisation comes later, as a copy.
2. A public marketplace? **No.** That would need an RFC.

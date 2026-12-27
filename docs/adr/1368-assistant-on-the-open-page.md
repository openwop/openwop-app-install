# ADR 1368 — Assistant on the open page

Status: implemented (accepted 2026-12-23, owner direction)
Date: 2026-12-23
Program: ADR 1361. Composes ADR 0073, ADR 0768 and ADR 1040; extends ADR 0592 §3
RFC verdict: none

## Context

"Ask the content editor" leaves the page, opens the main chat and sends only the page's title (`FE/features/cms/CmsPage.tsx:1418`). The agent then cannot find the draft: its `list-pages` returns published pages only. When an agent does change base text, nothing marks it, and undoing its work means restoring the whole page.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Chat in a feature | `FE/chat/EmbeddedChatPanel.tsx`; saved conversations and `beforeSend` (ADR 1040) | Mount it. **No second chat** |
| "Which thing is open" | `BE/host/conversationFocus.ts`. Only `canvas` is registered | Register `cms-page` |
| Page tools | `BE/features/cms/agentTools.ts` over `surface.ts` | Extend |
| Agent | `vendor.openwop-app.cms.agents.content-editor` | Reuse |
| Rewriting one section | `BE/features/cms/rewrite.ts`, `SectionAiBar.tsx` | Keep. Same accept screen |
| Machine-made mark | `Section.aiDrafted`, for translations only | Extend to base text |
| Page checks | ADR 1316 | The assistant reads the result |

## Decision

### D1 — The editor gets the one chat, docked

A side panel mounts `EmbeddedChatPanel` with the content editor agent and one saved conversation per person and page. Below 1100 px it opens as a drawer. The key gate, streaming and interrupt cards come from the shared panel.

The CMS imports the chat; the chat does not import the CMS, so a plain import is allowed.

### D2 — The agent knows the page, and only through the server

- `cms` registers the focus kind `cms-page`. Its `authorize` uses the same page read and role check as the route. Tools take the focus as their default page.
- The selected element travels as a `FieldAddress` (ADR 1361 D4) with its section id. The server reads the text itself; the client's copy is never trusted.
- `beforeSend` saves pending edits first, so the agent reads what the person sees. If the save conflicts, the message is not sent.
- `openwop:cms.list-pages` gains `include: 'published' | 'drafts' | 'all'`, default `published`. Drafts need the same right as the page list.
- Page text reaches the model as untrusted workspace content, as the tools already declare.

### D3 — In the editor the assistant proposes; a person applies

New tool `openwop:cms.propose-page-changes`:

```ts
{ pageId, baseVersion, summary,
  changes: { address: FieldAddress; expected: string; value: unknown; reason?: string }[],   // at most 40
  sections?: { op: 'add' | 'move' | 'remove'; … }[] }                                        // at most 10
```

- Its schema is generated from ADR 1364 D2's field list, which the agent reads through a catalogue tool.
- The server checks every change with the validator and D2's `expected`. An invalid change is a typed failure that names it, with one repair turn. It is never saved as a success with nothing in it.
- A valid proposal is stored for seven days as `cms:proposal` and shown on the canvas: old and new, with Accept and Reject for each change and for all.
- Accept goes through the normal page save **as the person**, so their role, translator limits, design limits (ADR 1365 D5) and the approval gate apply.
- If the text changed meanwhile, that change is marked out of date and cannot be accepted.

`update-section-draft` stays for workflows, where nobody is watching. The agent's instructions say to propose when a page is in focus, and the tool refuses a direct write to the focused page from a chat turn, so this does not rest on the instructions alone.

### D4 — Every agent edit says so

```ts
Section.agentEdits?: { at: string; agentId: string; source: 'accepted' | 'run'; runId?: string;
                       acceptedBy?: string; paths: string[] }[]   // newest 10
```

- Written by the server only, as `sourceDigest` is. A client's value is ignored.
- When a person edits that field, its path is removed. An accepted proposal names both the agent and the person.
- The editor shows a small mark, and history names the agent rather than a raw id.
- The marks never appear in public output. Telling visitors about AI use is the site owner's choice and is not decided here.

### D5 — Undo one run's work

Before a run's first write to a page, the server keeps a version with origin `agent` and the run id. **Undo this agent's changes** restores the fields that run wrote, using a normal save. Fields edited since are listed and left alone unless the person picks them.

These versions count toward the 50-version limit; at most one is kept per run and page.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `cms`: `proposalService.ts`. Focus through the host registry |
| 2 | Toggle | New `cms-page-assistant`, off, `tenant`. D4 and D5 are not behind it: labels must not depend on a setting |
| 3 | Workflow surface | None new. Runs keep `updateSectionDraft`, now labelled |
| 4 | Node pack | None new |
| 5 | Chat | `propose-page-changes`, a field catalogue tool, wider `list-pages`. Allowlisted in the pack, never in the default set |
| 6 | Agent pack | Content editor: new tools and instructions; version bump |
| 7 | Public surface | None |
| 8 | RBAC | Tools share the route's check and fail empty without an acting user. No publish tool |
| 9 | Replay | A proposal is a chat result, not a run effect. The before-run version uses a run-derived id, so a replay does not make a second |
| 10 | Frontend | Panel, change review, marks; keyboard accept and reject; four locales |

## Privacy and erasure

`cms:proposal` holds page text and the person's id. It joins the data catalogue, the CMS eraser and export, and expires after seven days. `agentEdits.acceptedBy` is redacted on erasure. The conversation is erased by the chat's own path.

## Alternatives weighed

- **A chat box built for the CMS.** Rejected by the one-chat rule.
- **Let the agent write to the draft while the person types.** Rejected: autosave and the agent would fight over the version, and the person would lose track of what changed.
- **Use `trackChanges.ts` from the document editor.** Rejected: it marks characters inside one document. A page is typed fields.
- **Send the page in the prompt.** Rejected: it goes stale and skips the read check.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D4, D5 for the tools and nodes that exist | A run's edit to base text is labelled and can be undone alone | `cms-ai-provenance.test.ts`, `cms-node-replay-classification.test.ts`. Accept a client's label: red |
| P2 | D1, D2 | "Make this shorter" acts on the selected headline of the open draft; another tenant's page id gives nothing | `cms-agent-tools.test.ts`, conversation focus tests. Skip `authorize`: red |
| P3 | D3 | Two of three changes are accepted; the third stays out; an edited field cannot be overwritten | The same, plus `CmsPage.test.tsx`. Drop `expected`: red |
| P4 | `SectionAiBar` uses the D3 screen | One accept screen for both | `CmsPage.test.tsx` |

P1 needs nothing else in this program and may go first.

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `cms/agentEdits.ts` (marks and undo, pure), stamped in `createPage` and `updatePage`; the page kept before a run's first write; `GET …/pages/:pageId/agent-runs/:runId/changes`; `AgentEditsNote.tsx` | `cms-ai-provenance.test.ts` "ADR 1368 D4/D5", `aiProvenance.test.tsx` "a section an agent changed" |
| P2 | Focus kind `cms.page` with a chosen part (`host/conversationFocus.ts` `parts`); `get-draft-page` defaults to the open page and returns `selected`; `list-pages` `include`; `PageAssistant.tsx` beside the page | `adr0836-cms-integrity.test.ts` "ADR 1368 — suggested changes", `adr1040-focus-kinds.test.ts` "takes a part only", `cms-agent-tools.test.ts`, `cmsWorkspace.test.tsx` "the assistant beside the page" |
| P3 | `proposalStore.ts`, `proposalService.ts`, `proposalRoutes.ts`; tools `list-section-fields` and `propose-page-changes`; the save rules shared with the page route in `pageSave.ts` | The same, plus `cms-erasure.test.ts` "forgets who accepted" |
| P4 | `ProposalReview.tsx`, used by the assistant and `SectionAiBar.tsx`, which now takes one field at a time | `cmsWorkspace.test.tsx` "an AI rewrite is a proposal" |

*Notes from building P1 (2026-12-23):*

- `agentId` is optional: a plain workflow step has none. `source: 'accepted'` and `acceptedBy` come with P3, which is the first thing that writes them.
- `paths` also names translated fields, as `@fr/heading`, so undoing a run covers its translations.
- Undo writes nothing on the server. The server says what the run changed; the editor puts the chosen fields back and saves the page as usual, so every rule of a normal save applies.
- A page that an agent created has marks but nothing to go back to, and the editor says so.

*Notes from building P2 to P4 (2026-12-24), where the build differs from the decision:*

- The focus kind is `cms.page`, not `cms-page`: the registry asks for `<feature>.<name>`.
- `propose-page-changes` takes no `pageId` and no `baseVersion`. It works only on the open page, and each change's `expected` text already refuses a page that moved, without refusing changes to text nobody touched.
- `value` is a string. Models send strings reliably; the server turns it into the field's kind and refuses a value the page would not keep.
- Suggestions appear in the panel beside the page, not drawn on the canvas. Old and new are shown side by side there, and the same screen serves the section AI bar.
- A suggestion may use only pictures and files already on the page. It cannot bring one in.
- `list-section-fields` covers the built-in section types. Fields of a workspace's own components (ADR 1365) are not listed yet, so the assistant changes them only by paths it read on the page.
- The panel docks beside the page above 1200 px, the nearest shared breakpoint, and is a drawer below it.
- Suggestions belong to the person who asked. Nobody else on the page sees or decides them.

- **Added after the first release (agents pack 1.4.0).** `list-section-fields` also names the per-screen settings. The assistant reads the client's brand voice before it writes, and leaves a `[TODO: …]` note, which stops a publish, where it has no source for a price, date, quote or figure. It is told to; nothing checks a claim it makes anyway. It cannot see the phone page.

*Corrections from the review of #7746 (2026-12-25):*

- The panel saved whatever was typed before a message went out. On a live page that put
  unfinished text in front of visitors. On a live page with unsaved edits it now sends
  nothing, takes no change, and asks the person to save or discard first.
- Erasing a person cleaned `acceptedBy` on pages only. Kept versions and the frozen words
  of a release hold it too, and are now cleaned. A release's content hash leaves the marks
  out, so erasing someone does not undo an approval. The access export says which pages
  and versions hold a suggestion the person accepted.

## Open questions, with the default used

1. May the assistant add a whole page? **Yes, as a new draft,** through ADR-1292's section contract (PR #7341) once it lands.
2. Can an API key publish a page while the gate is off? **Yes, today, and this does not change it.** The key carries authority a person gave it. History names the key.

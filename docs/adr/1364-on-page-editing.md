# ADR 1364 — On-page editing

Status: Accepted (2026-12-23, owner direction). P1 to P6 implemented (P4: the forms)
Date: 2026-12-23
Program: ADR 1361. Extends ADR 0828, ADR 1280 and ADR 1287
RFC verdict: none

## Context

The canvas draws the real sections, but choosing Edit swaps the section for a form (`FE/features/cms/CmsCanvas.tsx`, `renderEditor`). Nobody can click a headline and type. Thirteen of the 26 section types that can be added are edited as raw JSON (`FE/features/cms/DesignJsonFields.tsx`), and one screen size shows at a time.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Canvas, drag, keyboard moves | `CmsCanvas.tsx` | Extend |
| Undo, autosave | `CmsPage.tsx` | Reuse. An on-page edit is an ordinary edit |
| Rich text | TipTap, `FE/features/document-editor/` | Reuse with a smaller set of marks |
| Forms from a description | `FE/canvas/PropertyForm.tsx`, `CanvasPropDef` | Reuse for the JSON types |
| Limits and cleaning | `buildSectionData`, `BE/features/cms/cmsService.ts` | Stays the one judge |
| Translator limits | `assertLocaleScopedSectionsPatch`, `cmsService.ts:3954` | Applies unchanged |

## Decision

### D1 — The renderer marks what can be edited

In editor mode only, both renderers add `data-cms-field="<path>"` to each element that shows one field, inside its section's existing id. The path is ADR 1361 D4's address. Published HTML never carries it, and a test checks that.

### D2 — One description of each section's fields

`cmsSectionFields.ts` lists, for every section type, each field's path, kind (`text`, `rich`, `image`, `link`, `choice`, `list`), limit, label key and whether it is translatable. The canvas, the side form, the checks and the assistant all read it.

`buildSectionData` stays the validator. A parity test builds a full section from the description and proves the validator keeps every field at its limit and drops anything the list does not know. That stops the drift that hand-kept lists have caused here before.

### D3 — Type on the page

- Click a text element, or press Enter on it, to edit it where it stands. Escape cancels; leaving it commits one undo step.
- Plain fields accept text only. `rich` fields use TipTap with bold, italic, link and lists, and store the same text format as today, so no data changes.
- Pasting drops styles.
- Near the limit a counter appears. At the limit typing stops with a message; text is never cut silently.
- Computed or bound text (dynamic text, record fields) shows what it is bound to and opens the side form instead.

### D4 — Images and lists on the page

- Click an image to replace it, by picker, drop or paste. It uploads through the media library, so scanning, quotas and alt text rules apply.
- List items can be added, moved and removed in place, with keyboard equivalents.

### D5 — The side form is for settings

Text leaves the form's first view. Settings are grouped as Content, Layout and Devices, with rarely used ones folded. The 13 JSON types get `PropertyForm`, fed by D2. The raw JSON view stays behind "Advanced" until each type has a form, then goes.

### D6 — All sizes together

**All sizes** shows the page at 390, 834 and 1280 px side by side in real frames, scaled to fit. Only the selected frame takes edits; the others follow. Below 1100 px of window width it falls back to one size.

Each frame also reports sideways scroll, clipped text and touch targets under 24 px, by section. These are hints in the editor. ADR 1316 owns the checks that can block.

### D7 — Works on both renderers

The editing layer reads only the D1 mark, so it works on React's canvas and on the customer HTML from ADR 1362 D3. On the latter, the typed element updates at once and its section is redrawn after a pause, never while the cursor is in it.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `cms`; marks in `publishing/sectionHtml.ts` through a render option |
| 2 | Toggle | New `cms-inline-editing`, off, `tenant`, no variants. Off means today's form |
| 3 | Workflow surface | None |
| 4 | Node pack | None |
| 5 | Chat | None here. ADR 1368 uses the selected address |
| 6 | Agent pack | None |
| 7 | Public surface | None. Marks are never published |
| 8 | RBAC | The existing page save, so role, translator limits, version check and approval gate all apply |
| 9 | Replay | Not a run |
| 10 | Frontend | See Accessibility; four locales |

## Accessibility

Every on-page action has a keyboard path and a place in the side form, so nothing needs a pointer. The edited element is a labelled text box whose name is the field and section. Focus returns to the element after commit. Motion respects the reduced-motion setting.

## Privacy and erasure

No new stored data.

## Alternatives weighed

- **Make the whole page one rich text document.** Rejected: it loses typed sections, per-field limits and field-level translation.
- **Free placement by dragging.** Rejected in ADR 1361: it breaks on small screens.
- **Stable ids for list items.** Better than positions for co-editing. Not needed here because each write carries the expected value; ADR 1317 may add them.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D2, and the address helpers from ADR 1361 D4 | Every section type is described and matches the validator | CMS section validation tests. Remove a field from the list: red |
| P2 | D1, D3 for hero, rich text, call to action, columns, FAQ | A headline is edited by keyboard alone and saved as one undo step | `CmsPage.test.tsx`; one flow in `e2e/ce12-smokes.spec.ts`. Publish the marks: red |
| P3 | D4, and D3 for the remaining types | An image is replaced by drop, and the upload obeys quota | The same. Skip the media library: red |
| P4 | D5 | No section type needs JSON | Section editor tests. Remove one type's form: red |
| P5 | D6 | Sideways scroll is reported on the right section | `viewport.spec.ts`. Report the wrong section: red |
| P6 | D7 on customer HTML | The same flow works on **Your site** | The P2 flow, second source |

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `cmsSectionFields.ts`, the same file in both packages, with the address helpers | `adr1060-hero-art.test.ts` "ADR 1364 D2" |
| P2 | `fieldMarks.ts`, `InlineFields.tsx`, `InlineRichEditor.tsx`, `proseDoc.ts`, toggle `cms-inline-editing` | `cmsWorkspace.test.tsx` "typing on the page" |
| P3 | Marks on the remaining types, `listItems.ts`, the picture and list parts of `InlineFields.tsx`, `replaceImage` in `CmsPage.tsx` | `cmsWorkspace.test.tsx` "every mark names the stored field", "a file dropped on a picture", "a list item is moved" |
| P4 | `SectionForm.tsx` for the 13 JSON types and pricing's plans, `fieldNames.ts`, the `cms-fields` catalog | `designSections.test.tsx` "the form drawn from the field list" |
| P5 | `AllSizes.tsx`, `sizeHints.ts`, `FollowingPage` in `CmsCanvas.tsx` | `cmsWorkspace.test.tsx` "all sizes" and "a size hint". Checked in Chromium with a word wider than the phone |
| P6 | `publishing/fieldMarks.ts` on the server; `SitePreview.tsx` takes edits and redraws in place | `adr0384-section-html.test.ts` "ADR 1364 D7", `PublicPreviewFrame.test.tsx` "editing on the page" |

> **CORRECTED while building.**
> - **Dynamic text** (`{{city}}` tokens) is edited in place, not sent to the side form. The box shows the text as stored, tokens included, which is what the form would show.
> - **Rich text** opens as formatted text only when it can be put back exactly (`proseRoundTrips`). Text it would change is edited as written.
> - **An emptied text** that the save would refuse, or that would drop its list item, is put back with a message (`needed` in the field list).
> - **`embed` and `downtimeCalc`** refused the motion and per-screen settings the editor offers on every section. The parity test found it; they now take them.
> - **Pictures and lists belong to the base language.** On a translation only words are typed on the page, so a translated page never drifts in shape.
> - **Still edited in the form only:** the calculators (date, margin, allowance, downtime), the schedule, films, and the hero's drawn pictures other than its queue. Their figures are state the reader changes, not text.
> - **Opening a section's form shows that size alone** until it closes. A form drawn at under half size cannot be read.
> - **The JSON view stays** under "Advanced" for these types. A schedule can hold 1,500 decisions, and pasting is the only practical way in.
> - **Regrouping the hand-written forms** (Content, Layout, Devices) is not done. Only the forms drawn from the list are grouped.
> - **The browser flows** are in `ce12-smokes.spec.ts`, "CMS site studio": typing on the canvas and on Your site by keyboard alone, and All sizes at its three true widths. The gate's backend is given a pages address (`e2e-routes.sh`), or the Your site half would skip itself.
> - **All sizes ran off the screen** until it was driven in a real browser. The unscaled row widened the editor before the scale was measured, so Publish went off the right edge at 1440 px. The row is now contained.
> - **P6 does not work in Safari, and says nothing it cannot do.** WebKit runs no listener in a sandboxed document without `allow-scripts`, and that permission would let the page itself run scripts as the app. The preview tests whether it is heard; if not, it shows the page without offering to type on it. Typing on the canvas (Edit) works in Safari. Links in the preview are held still by a `<base target>` the sandbox refuses, because the click listener did nothing there either.
> - **P6: no section type has code for its marks.** The server draws a section a second time with each field wrapped in characters no page may hold, and reads off where every field landed. The marks count only if, taken out again, they leave exactly the markup a visitor gets. This covers every section type and layout but `fields` and `component`, whose forms stay the way in.
> - **P6: a mark is taken only where the drawn value is the editor's own.** The server leaves out unfinished list items, so its places can differ from the editor's.
> - **P6: the bar for list items is not shown on Your site.** The keys work there, and the bar is on the canvas.
> - **P6: only what changes on the page.** The whole page is redrawn after the pause, not one section, because a heading can change the menu and the numbering around it. The reader's place and focus are kept.

### Record: gaps found by grading against the market report (2026-12-25)

| Gap | Now | Test |
|---|---|---|
| Autosave stopped for an empty hero only; any other unfinished section failed again and again | `sectionNeeds.ts` names the section and waits | `cmsWorkspace.test.tsx` "knows an unfinished section" |
| "Edit as draft" dropped typed words, also when the draft was read again on opening | carried into the draft; a draft that differs is left alone | `CmsPage.test.tsx` "words typed before" |
| Size hints and the assistant's pointer looked for the app preview's attribute only | `frameSections.ts` knows the section's three names | `cmsWorkspace.test.tsx` "a size hint", `PublicPreviewFrame.test.tsx` |
| Forms were missing from Your site without a word | a note where the form goes | `PublicPreviewFrame.test.tsx` "says where a form will be" |
| ⌘K was dead inside the preview, and found no pages | relayed from the frame; pages are offered once something is typed | `PublicPreviewFrame.test.tsx`, `CommandPalette.authority.test.tsx`, `CmsPage.test.tsx` |
| Every setting shown at once | look, motion and screen settings folded until in use | `designSections.test.tsx`, `DomainsPage.test.tsx` |
| The picker, AI bar, comparison and publish checks had no styles since 2026-10-05; seven dialogs had no background | `cmsEditor.css`, `surface-card` | `listRoleRatchet.test.ts` "every `cms-` class", "every dialog" |
| A new section started empty | `sectionStarters.ts`: its finished shape with `[TODO: …]` notes, plain for someone who may not design | `publishChecks.test.ts` "a section added from the picker", `CmsPage.test.tsx` "a template under the design lock" |

The unfinished-section list is not every rule the server has. A save it refuses still says why.

### Record: text limits and the publish gate (2026-12-26)

- **Words are never cut.** A text past its field's limit was stored up to the limit, sometimes in the middle of a word. Every write now refuses it (400, `reason: 'too_long'`, with the field, its length and its limit): the API, the assistant's tools, imports and translations. A rewrite or a translation by the AI is told the limit and asked once more. In the form a count stands under the field from 85% of its limit, and the page waits to save. What is already stored is read as it is (`cmsText.ts`). A list with too many items is refused in the same way (`too_many`, with the count and the most it holds). The count is taken from what the check would save, so a row left empty, which was never stored, does not fill a list; an empty table cell keeps its place and counts.
- **A limit can be newer than the words.** An over-long text or list that the workspace already stores in the same field may stay: the page opens, saves, publishes, restores, copies and translates, and only a changed text is refused (`keeping`, `translating`). The form says that it stays until it is changed. A seed, a migration and a run's new draft store their words whole and write one warning, `cms_long_text_kept`, with the page, the fields and the lengths; an installation's own content never stops a start. A built-in page (home, features, comparison, the marketing and help pages) takes newer built-in content in one write; it was taken down first. When the gate refuses that content the page stays live as it was, the log names it (`system_site_seed_refused`), and the next start tries that page again, and only that one (`putSeedLive`).
- **A note reaches no reader.** One gate, `assertReadyForReaders`, reads the page as readers get it: shared sections and components in place, every stored language (ADR 0836 D9, corrected). `publishBlockers(page)` lists what it finds and is the one place to add another reason.
- **What was kept or left out reaches a person.** Where nobody is there to ask (a seed, a run's draft), a long text is kept whole and a list keeps what fits. The draft step's result (`toCheck`) and both checklists then name the texts and the number of items left out, as a suggestion.
- **A picture new to readers is described, or marked as decorative** (`decorative`, drawn with an empty `alt` on purpose). One function, `picturesOf`, finds the pictures of every section. A picture that is live without a description stays: the page can be edited and published, and the checklist suggests one. "Live" means the last published version, also of a page that is taken down, archived, restored or waiting for an approval (`seenByReaders`); when that version is no longer kept, the picture is a warning. So is a picture in a shared section that was on that version and has changed since: saving that section asks about its new pictures on live pages, and a new name must not keep a page off the site. A shared section added to the page later is asked about. A component's picture and a mark in a strip of logos still need their description.
- **The gate reads the languages readers get.** A `pt-BR` reader of a page that only has `pt` gets the `pt` words, so asking whether the organisation offers `pt` was the wrong question: a note there went live. One function, `servedLocalizationTags`, answers it for the gate, the page checks and the approval gate's language rule: for each offered language the one it falls back to (exact, script, language), without those withheld on the page. The editor's twin is held to it by shared cases. A stored language that nobody is served stops nothing.
- **Words go live by a change of languages too.** Releasing a language on a live page, and adding one to the organisation, are asked about the words that readers would get after it and do not get before, also in shared sections and in the versions of a running test. Adding one is refused with the pages named (`assertLanguagesReady`): finish, remove or withhold those translations first. The editor shows a stored language that is not offered for this. Withholding is never refused, because it is how a wrong text is taken down: when its readers would then get a language with a note, that one is withheld in the same write, and the answer and the editor say so (`alsoWithheld`). What readers see already is not asked.
- **A note readers see already does not block another change.** A live page with an old note in its Spanish text saves a change of tags; a new note, or the same one a second time, is refused.
- **A test's winner goes live in one write.** Restore and publish were two, and a refusal between them left the site without the page. It sends `restored` and `published`, as the two writes did, so a workflow that starts on a publish runs once. What it replaces is kept in History first. Behind the approval gate the live page stays and is served, and the winner waits as its draft (ADR 1356). Approval replaces the page in one write; turning it down leaves the page alone and closes the promotion's receipt. Taking a promotion back works the same way: a winner that still waits is withdrawn, and one that is live stays until the old content is approved. Where the page has a draft with somebody's changes, the promotion is refused (`draft_exists`) and nothing is written over. A rollback that meets such a draft may not stop in silence, because the page still shows the version that lost: publishers and the test's owner get one notice with a link to the draft, the test's page says it, and the sweep goes on when the draft is discarded (`heldRollback.ts`). Whether the page still shows that version is decided by its content: a receipt moves along with a write that leaves title and sections alone, and a page whose content was changed is not written over, which is said once as well and can be dismissed on the test. A draft that is published over the page, alone or with a release, ends the wait. A write that closes a receipt is held to the receipt it read, so an approval in the same moment makes the rollback start over. So does a change that somebody saves in the waiting winner at the last moment: that draft is then theirs and stays. A promotion and its rollback use one receipt and one draft id, so a draft counts as the open request only when it was opened over the page as it is now, and a published draft is removed only if it is still that draft (a conditional delete in the content kernel). Publishing reads the draft again after the live page, so a draft that a rollback has just taken back does not go live. If the draft is published, its content has replaced the page and nothing is rolled back. Without the gate a rollback writes the page and leaves the draft alone, as it always did; publishing that draft then says that the page has moved. The receipt names the test, so a promotion that a server stop cut short goes on when it is asked for again, and two that are asked for at once end as one review.
- **A review names whoever asked, not whoever files it (2026-12-28, ADR 0859 D4).** Three ways led to a review that its own asker could approve: the sweep filed a rollback that had waited in the host's name; a promotion that a server stop cut short named only the person who finished it; and a draft that was submitted without its review got one, on Approve, that named nobody. The promotion's receipt on the live page now keeps `askedBy` from its first write: the person, the people and keys behind their run, and whoever asks again or goes on with it. The review of a promotion or rollback takes its names from there, also when a person submits the draft it left, or approves it before its review was filed. A submit counts only a promotion of the version the page still has: one that was given up earlier says nothing about other words. Not covered: a promotion by hand of a page that is not live has no receipt, so a stop between its submit and its review leaves no name, like any ordinary submit. The waiting row (`cms:rollback-held`) holds no person, so there is one place to erase and to export; who may read the page in the workspace sees the names while the request is open, as they see `createdBy`, and nothing outside the workspace, no copy, no kept version and no release carries them, and the names leave the receipt once the review is filed. An erased asker becomes `[erased]`, as an erased submitter of any review does (`applyApprovalRedactorsForSubject`): the rollback goes on as somebody's request and names nobody. The sweep does not file one that names nobody; it goes on when a person asks again. A rollback starts its own list, so whoever promoted a version may approve taking it back.
- **A time that cannot be kept is told to a person.** Setting it answers with what blocks the page today (`blockers`) and sets it anyway. When the time comes and the page is refused, or its whole window has passed, one notice with the reason and a link goes to everyone who may publish, and to whoever set the time if that is a person who may still read the page.
- **A refusal says where.** `field` is a path (`sections[1].plans[2].blurb`), with the section's name, the language and the item. The design lock compares looks only and never judges a length.
- **Three roads that lost everything over one text.** A funnel template shortens a long funnel name in its page titles; a playbook installs a long page whole and names it in its result; an import splits a paragraph longer than a section at the end of a sentence.
- **What the app ships passes its own gate (2026-12-28).** The example home page showed a picture without a description, so "Load example data" stopped at its first page. One test now loads all example data with every feature on, removes it and loads it again, and puts every built-in page, example page, page template, look and funnel template to the gate and to the length limits (`example-data-route.test.ts`). A new seed is asked without being listed. The launch post is the one page named as not ready: its notes are for its author.


## Open questions, with the default used

1. Edit on the public site itself? **No.** "Edit this page" opens the editor. The public site stays free of editor code.
2. Inline editing of a shared section? **Opens the shared section** and names the pages it affects.

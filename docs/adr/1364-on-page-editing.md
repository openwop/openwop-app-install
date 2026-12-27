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


## Open questions, with the default used

1. Edit on the public site itself? **No.** "Edit this page" opens the editor. The public site stays free of editor code.
2. Inline editing of a shared section? **Opens the shared section** and names the pages it affects.

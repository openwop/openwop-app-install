# feature.cms.nodes

## Full description

_Moved from `pack.json` `description`, which the v2 manifest schema caps at 1024 characters._

CMS feature node pack (write verbs C6) — workflow nodes over the `ctx.features.cms` surface shipped by the CMS feature. Reads: `get-page` (published page resolved for a target locale, exact → language-family → base) and `list-pages`. Generative: `translate-section` (sparse per-locale overlay via the run-scoped ctx.callAI). Governed writes: `update-section-draft` (DRAFT-only section patch, sanitized like an editor save) and `submit-page` (the SAME approval-gate composition as the editor submit — a node can draft and submit but NEVER publish). Reads are role:action (outputs recorded; replay/fork read the recorded result). The three WRITERS are role:side-effect (ADR 0668 D5): `update-section-draft` and `submit-page` mutate the pages store and are replay-SERVED; `translate-section` also writes and is additionally NON-DETERMINISTIC (it calls the model), so the generator holds it back from the served set as an ai-invocation-log and it re-executes on replay by design — RFC 0041 §B divergence injection depends on that, and the ADR 0326 invocation log is its discharge. Overlays are sanitized on persist.

## Added in 1.8.0 (ADR 1369 D1, ADR 1366 P6)

- `find-pages` — pages of any status, by status, tag, age or translation state. At most 200, and it says when more matched.
- `open-live-draft` — the separate draft of a live page. The live page does not change.
- `add-section` — one section added to a draft. Its id comes from the run, so a second delivery adds nothing.
- `set-page-seo` — a draft's search title and description. Values already there are kept unless `replace` is true.
- `create-release`, `add-to-release`, `get-release`, `submit-release` (ADR 1366) — prepare several pages as one release and send it for one human review. No node publishes it.
- `translate-page` and `store-translations` (ADR 1369 P2) — every section of a draft into several languages, then stored on it. One language failing does not stop the rest, and the output names it.

## Added in 1.9.0 (ADR 1365)

- `list-components` — the organization's published page components, each with its fields, its looks and example data that `add-section` takes as it stands.

## Added in 1.10.0 (ADR 1369 D1)

- `suggest-page-edits`, `apply-page-edits` (ADR 1369 P3) — one instruction on several live pages. The first asks the AI and stores nothing; the second puts each change in that page's own draft. A page someone is already editing is left out and named.
- `outline-pages`, `write-pages`, `store-draft-pages` (ADR 1369 P4) — a set of new pages from a brief. The first two ask the AI and store nothing; put an approval between them. The third stores drafts. The model never writes a link.
- `run-page-checks` — the pre-publish checks of a page as it is now. A check that could not be made is counted as `unknown`, and `clear` is then false.

## Added in 1.12.0 (ADR 1377 item 20)

- `simulate-visitors`, `store-simulated-visits` — AI plays named kinds of visitor who each try one task on a page as it is now, a draft too, and say in which section they stop. Both need permission to edit the organisation. The first asks the AI and stores nothing; the second keeps the result beside the page, marked as simulated. At most five visitors, three pages each and one repair a page, and 20 tries an hour for a workspace. A try that meets a limit (a page too long to read whole, a fourth page, or a link that cannot be read here) ends as `limited`, neither done nor given up; one that follows a link to another website ends as `left`, and one whose link leads to a page that does not exist as `stopped` with `deadLink`. The visitor on a phone reads what a phone shows, the others what a desktop shows. No form is sent, and nothing reaches the visitor figures.

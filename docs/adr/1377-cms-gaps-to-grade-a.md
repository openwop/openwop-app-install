# ADR 1377 — Closing the gaps between the CMS and the best in the market

Status: Accepted (2026-12-25, user direction: list every gap between the grade given and an A, close each one, grade again, and repeat until all are an A)
Date: 2026-12-25
Extends: ADR 1361 (the site studio program) and its children
RFC verdict: none planned. A lane that finds it must change the wire stops and raises an RFC

## Context

On 25 December the CMS was graded C+ against the December 2026 market, on 29 items. One item is in
the A range. The grades came from reading the code from screen to server; nothing was tested by
anyone outside the team.

## Decision

### D1 — What an A is

An item is an A only when all three hold. The person who built it does not grade it: a separate
reader does, from the code and the running app, and takes the lower grade when torn.

1. **It does what the leader does** for the first customer, a small marketing team and its agency.
   The "A means" column below is the test, fixed before the work starts.
2. **It works in the running app**, checked in a browser, with tests that fail when it is broken.
3. **Its evidence exists.** A claim about people or real devices needs people or real devices.
   Until then the item is "A in code, evidence owed" and is not reported as an A.

A gap is never closed by editing its "A means" text, by weakening a test, or by leaving it off by
default without saying so.

### D2 — The gaps

| # | Item | Now | A means | Lane |
|---|---|---|---|---|
| 1 | Visual page editing | B | Typing on the exact visitor view works in Chrome, Safari and Firefox | L2 |
| 2 | Responsive control | B+ | A heading, picture or button has its own size, order and visibility per screen | L2 |
| 3 | Templates and reusable sections | C− | At least 20 designed page templates and 3 looks per common section, drawn with pictures and in the site's own styles | L1 |
| 4 | Structured content | C+ | Every record of a type can have its own page and address, listed and linked | L5 |
| 5 | Drafts, scheduling, history | B | Two versions side by side as drawn, with the changes marked | L2 |
| 6 | Search basics | B− | Redirects are managed on a screen: add, change, remove, bulk load, with loops refused | L9 |
| 7 | Speed by default | B | Speed on real phones is shown per page against the Core Web Vitals limits, and a budget test stops a heavier page | L9 |
| 8 | Roles and permissions | B | The starting roles are one click, per site, and say what each may do | L8 |
| 9 | Real-time co-editing | D+ | Two people on one page see each other and both keep their words | L6 |
| 10 | Site-wide design system | B− | Every section takes its look from the site's styles; one change reaches all | L8 |
| 11 | Components with editable fields | B− | A new version can reach every page in one reviewed step, or by itself where the owner allows | L8 |
| 12 | Branching and grouped releases | B | A release is compared with the live site side by side; a copy of the whole site can be worked on and launched | L10 |
| 13 | Localising images and layout | C+ | A section can be hidden, reordered or given another look in one language | L2 |
| 14 | Testing and personalisation | C+ | Page content by audience, first match wins, with a normal-page share kept to measure | L7 |
| 15 | Content export | D+ | A whole site downloads as open files, pictures included, and loads into another workspace | L10 |
| 16 | Agents that edit the canvas | B− | Suggestions are drawn on the page and accepted there | L2 |
| 17 | Access for outside AI tools | D+ | An MCP client can find, read, draft and send a page for review, with a scoped key | L4 |
| 18 | House style for the agent | C | One voice source is used by every AI write: assistant, bulk edits, rewrites and translation | L3 |
| 19 | Being found in AI answers | B | A report of visits from AI tools and of AI crawlers, by page | L9 |
| 20 | Simulated visitors before launch | F | Named visitor types try a task on a draft and report where they stop, marked as simulated | L9 |
| 21 | AI output stays editable | A− | An AI section keeps its links to components and styles | L3 |
| 22 | AI works on a branch and waits | B | Nothing without a person can publish unless the workspace said so | L4 |
| 23 | Plan first, then generate | C+ | The plan covers every section kind a person can add, and pictures | L3 |
| 24 | Preview matches the live page | B− | One renderer draws both, or a test holds them equal for every section | L2 |
| 25 | Common controls first | B− | Each section shows at most five settings before "More", and they are searchable | L2 |
| 26 | Safe path is the easy path | B | Off-style colours, low contrast and tiny text are offered a one-click fix | L8 |
| 27 | High design floor | D+ | A page made from any template needs no design work to look finished | L1 |
| 28 | One keyboard search | B | It also runs the common actions: new page, publish, open styles | L8 |
| 29 | AI that invents facts | C− | Every AI-written price, date, figure and quote with no source is marked, in every AI lane | L3 |
| 30 | AI and the phone layout | C | The assistant is given the phone page's measured problems and checks its own fix | L3 |
| 31 | Whole page locked by one editor | B− | Closed by item 9; a stale save still asks | L6 |

The document counted 29 rows; two table rows held two promises each and are split here.

### D3 — The lanes

Each lane is one or more pull requests from the head of the last site studio branch, or `main` once
that is merged. A lane extends the owner named and never adds a second one.

| Lane | Scope | Owner it extends | Order |
|---|---|---|---|
| L1 | Designed templates, section looks, sketches with pictures | `cms/pageTemplates.ts`, `sectionStarters.ts`, ADR 1363 styles | Wave 1 |
| L2 | Editing and preview: Safari, per-part screen settings, drawn compare, language layout, suggestions on the page, one renderer, fewer controls | ADR 1362, 1364, 1368, 1370 | Wave 2 |
| L3 | One voice, source checks, wider plans, phone checks for the assistant | ADR 1368, 1369; the claims module of #7341 | Wave 2 |
| L4 | CMS tools over MCP, reading drafts with a scoped key, publishing by key only when the workspace allows it | `host/mcpServerRouter.ts`, `cms/contentProtocolRoutes.ts` | Wave 1 |
| L5 | A page for each record | ADR 0653 phases B and C | Wave 1 |
| L6 | Editing together | ADR 1317 P2 to P4 | Wave 1 |
| L7 | Content by audience | ADR 1318 P1 to P4 | Wave 2 |
| L8 | Styles reach every section, component roll-out, one-click roles, fixes offered, actions in search | ADR 1363, 1365, 0942 | Wave 2 |
| L9 | Redirect screen, phone speed, AI visits, simulated visitors | ADR 1315 P2, 1370 D4 | Wave 3 |
| L10 | Whole-site copy, release compare, site download and load | ADR 1366; export of ADR 1344 (#7322) | Wave 3 |

**Work already open elsewhere is built on, not repeated:** #7341 (claims on generated pages),
#7322 (one client's export), #7368 (brand rules stop a page), #7373 (all pages), #7401 (kept edits).

### D4 — Choices taken, each reversible

The owner was asked these on 25 December and then asked for every gap to be closed, so the
recommended answers are built and can be switched back.

- An API key cannot publish or change a live page unless the workspace allows it. This changes what
  existing keys can do, so it ships with an operator note and one switch per workspace.
- An AI figure, date or claim with no source warns. A price or a quote with no source stops publishing.
- Typing on the page stays off by default until five editors have tried it. That is evidence, not code.

## What only people can supply

- Five content editors doing the same timed tasks (items 1, 5, 9, 25).
- Speed figures from real visitors on real phones, which need the release to be live (item 7).
- A reader outside the build for the final grades of items 3 and 27.

## Record

| Round | Date | Overall | Items at A | Notes |
|---|---|---|---|---|
| 0 | 2026-12-25 | C+ | 0, and one A− | Start |
| 1 (part) | 2026-12-25 | C+ | 0 | Independent reader, first builds, not merged. Item 3: B+. Item 27: B. Item 4: B−. All three went back to their builders. The other items had no independent grade yet |
| 2–4 (part) | 2026-12-27 | C+ | In code, not merged: 6, 7, 18, 19, 21 | Latest independent grade of each item. A−: 3, 14, 15, 16, 17, 20, 23, 28, 30, 31. B+: 2, 8, 11, 12, 22, 25, 27. B: 5, 10, 24, 26, 29. B−: 4, 9, 13. C+: 1. An A in code still owes its live evidence |

This record was numbered 1375 until 2026-12-26, when ADR 1375 (organization-owned provider keys)
reached `main` first. Commits before that date that cite "ADR 1375" for CMS work mean this one.

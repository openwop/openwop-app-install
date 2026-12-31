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

### D5 — A website role opens the website, not the admin area (item 8, 2026-12-27)

Every website screen is on the `admin` tier, and `AdminLayout` refuses whoever is no administrator.
A person whose only role was Writer, Publisher or Reviewer was therefore told to ask for an admin
role. `isAdminCaller` is not widened. A screen says for itself who else may open it.

- **How a screen opts in.** Its route declares `opensFor` (`chrome/featureTypes.ts`): the right its
  READ route asks the server for. Whoever holds that right in at least one organization of the
  workspace gets that screen, and no other admin screen. A screen that stays closed says
  `'admin-only'`. Every admin route under `/cms` must declare one of the two; `features.test.ts`
  lists them and fails for one that does not. Outside `/cms` nothing declares it, so nothing changed.
- **What the screen must do itself.** List only the organizations where the person holds the right
  (`GET /orgs?holding=<scope>`), and leave out, or explain in one line, what the server would refuse
  (`useCmsOrgAccess`). An unread right hides nothing; the server decides.
- **The menu.** `nav.forOthers` says how the entry reads in the workspace menu for these people:
  "Website", once, also on a phone. The admin menu is as it was. Menu settings lists the entry for
  them and can hide it; it cannot be moved there, since the administrator's arrangement is of the
  admin menu. The screens then call themselves "Website" too, not "CMS · Page Builder".
- **Rights are per organization.** `GET /access/effective` without an organization answers
  workspace-wide, so it now also lists the caller's OWN rights in each organization (`orgs`). The list
  is absent for whoever sees every organization, for a named member, and while viewing as one. A
  failed read shows "could not check" with a retry, never "ask an administrator". One resolver
  answers, over member, group and role rows read once per request (`accessRowsOf`), so this costs
  the same for 5 organizations and for 50. `holding` is the organization's own answer for everyone:
  a workspace administrator with no role in a client's organization is refused by every website
  route there, so that organization is not listed for them either.
- **A link to a site that is not theirs** says "You don't have access to this website" with a way
  back. No other site opens in its place.
- **A translator** is refused every change to pages, releases and components outside their
  languages, whatever their role holds, so
  `useCmsOrgAccess` answers no for them, `/cms` opens their own surface (`/cms/translate`), and
  releases and components can be looked at.
- **Site styles** has a screen of its own, `/cms/styles`, with the same panel Site address shows.
  Publishing names the waiting draft it was looking at (`draftSavedAt`). If someone saved another
  since, the server answers 409 `draft_moved` and the panel shows the new one first. Discarding names
  it the same way. A client that names none is served as before. When the live styles moved instead (`live_moved`), the panel reads
  again and never discards the waiting draft. A draft from before a brand was chosen elsewhere can
  be published by naming it; the panel says before Publish that the live styles changed and which
  brand is live. Not covered yet: a translator whose role may write can still save a
  waiting draft of the styles; it is not live until someone who may publish has looked at it.
  Site address and other host settings stay with administrators.
- **Redirects and simulated visitors** (2026-12-28, with ADR 1315 P2) open with `workspace:read`, as their
  lists do. A redirect is saved, loaded and removed by whoever manages members, so nobody else sees those
  buttons, the offer after a live page is unpublished or deleted, or the link to the domains. Starting
  visitors asks for the right to write, there and in the workspace itself; anyone else reads the results.
- **A page that moved on while someone wrote.** Their browser keeps the unsaved words
  (`unsavedCopy.ts`). A live page is shown to a writer, not edited, so the notice there puts the words
  into the page's one draft, and forgets them only when that draft is stored. Where no draft can be
  made (in review, archived, no right to write) the text can be copied. The words wait until the draft
  is shown with them: a page is opened once per visit, so the answer for the page being left cannot
  take the draft's place on the way (two of nine tries in the browser, before this). What a draft does not hold
  (address, tags, menu, search settings) stays kept. Overwriting a newer version is offered only to
  someone who may save that page. A delete names the status the person was told (`?expectedStatus=`), so
  a stale list cannot delete a live page as a draft: 409 `status_changed`, and the live warning follows.
- **A consequence.** Anyone who may read the workspace, a Viewer included, now sees "Website" and can
  look at it. They could already read the same pages through the API.
- **Not offered to these roles.** The workflows over many pages ask for `runs:create`, which none of
  the five roles holds. Languages and starting a page test stay with administrators.

The role called "Spender" reads "Ad spend approver": it approves ad spend and answers approvals.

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

**Item 20, the hourly limit (2026-12-26).** A replay of a run does not take one of the workspace's 20 tries: the
executor gives it the recorded step, and the count itself skips a replaying run too. A branch of a run asks the AI
again, so it takes one. The copy of the
workflow that a try makes is archived as soon as its run is started, so leaving the screen leaves nothing in the list.

**Item 20, who may read a try, and what a visitor reads (2026-12-27).** The copy of the workflow holds the task and the
page, so it is stamped for the page's organisation (ADR 1132) and other clients cannot read it. The workspace itself is
no client: the server refuses it as one, so the screen names none there. The visitor on a phone reads the page as a phone
shows it and the others as a desktop does: sections hidden there are left out, and a section with a place of its own
there stands in it. Each page read keeps a mark of its words, shared sections included, so a result can say which pages
changed since. A visitor who follows a link to another website has `left`; a link that cannot be read here (mail, phone,
a part of the site that is no page) is our limit, so `limited`.

**Item 6, whole addresses (2026-12-27).** One function (`features/cms/siteAddress.ts`) says which addresses are an
organisation's own. On the pages host that organisations share, only the part under its own name is, for the old address
and the target, typed or in a file. A rule answers whatever follows a "?", so of an old address only the known parameters that count
visits (`utm_*`, `gclid`, `fbclid`, …) are left out; anything else is refused (`query_in_address`), by hand and in a file,
because `/product.php?id=12` and `?id=13` would become one rule and send one of them to the wrong page. The preview of a
file shows the address that will be saved. In a target it is refused in words and no longer silently dropped.

**Who may start a try (measured, round six).** In a shared workspace a template is started by
people whose role in the workspace itself allows it (ADR 0815 D1b). Someone who is an editor
only of a client organisation gets 403 there, for this and for every other template. The screen
says which right is missing. `client_required` is reached only where memberships are enforced
outside shared workspaces. The harm in a shared workspace was the unstamped copy.

**Links that lead nowhere (round seven).** A visitor's link is followed through the site's own
redirects as they are served (`visitorEndsAt`; a loop leads nowhere). A `/p/` or `/blog/` address
with no page, and one of a single part such as `/contact` that nothing answers (the rule of the Redirects screen), ends the try as "stopped", a fault of the page and not a limit of ours. A page reached
by a link that is not published is read, and the result says real visitors cannot open it yet.
The model is not told that a link is dead: it finds out by opening it. The page checks warn about
`/contact` too, by one case table for the server and the editor. They say nothing at a site where the app itself answers
(`appAnswersFor`: the built-in front page, and the organization of `OPENWOP_PUBLIC_SITE_ORG_ID`), and a
redirect that does not work today counts as no answer.

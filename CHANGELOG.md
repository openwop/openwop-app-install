# Changelog

All notable changes to **openwop-app** are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/); the project follows
[Semantic Versioning](https://semver.org/) per **ADR 0052**. Pre-1.0 caveat: while
on `0.x`, a `0.MINOR` bump MAY carry breaking changes (SemVer §4).

What bumps which part (ADR 0052 §D1): **MAJOR** = a breaking change to a
customer-facing contract (route/config/env removal or rename, dropped capability,
a migration unsafe for the prior binary); **MINOR** = additive & backward-compatible
(new feature/route/capability, **any** forward-only schema or app migration);
**PATCH** = a fix with no contract or migration change.

The operator upgrade contract lives in **`DEPLOY.md` § "Upgrading"**. Each released
section below — and its **"Upgrading from"** block — is generated from Conventional
Commits by the `/cut-app-release` skill; required upgrade stops are tracked in
**`RELEASES.md`** / `releases.json` (ADR 0052 §D2/§D7).

## [Unreleased]

## [0.29.0] — 2026-12-29

#### Upgrading from 0.28.0

- **Required stop:** no. **Rolling-safe:** yes, from 0.28.0: no schema change, and 0.28.0 reads moved media.
- **Schema:** unchanged (sqlite 69 / postgres 67). **App migrations:** none (28).
- **Operator actions** (as in `releases.json`):
  - Media, action needed before upgrading if you want the old behaviour: OPENWOP_MEDIA_BYTES=auto
    now puts new media files in the database's media_bytes table when there is no object storage
    (object storage when there is), and the media-bytes-to-table conversion moves the older ones
    there; OPENWOP_MEDIA_BYTES=table selects the table outright (ADR 1219 P5). The default is now
    auto: an install that never set OPENWOP_MEDIA_BYTES starts moving its media on this upgrade, to
    object storage where it has one, else to the media_bytes table. After this upgrade, do not roll
    back past 0.28.0. To keep media bytes in their rows as before, set OPENWOP_MEDIA_BYTES=inline
    before you upgrade.
  - Media expiry now runs only in the hourly row-expiry sweep (ADR 1219 P6b): with
    OPENWOP_ROW_EXPIRY_SWEEP=off or report, or OPENWOP_RETENTION_SWEEP_DRY_RUN=true, expired media
    files are removed only when someone reads them.
  - Coming from 0.26.x or older, without object storage: that code cannot read a media file in the
    new media_bytes table, so its last instances show new media as missing until they stop; set
    OPENWOP_MEDIA_BYTES=inline for the first deploy if that matters, and remove it once 0.29.0 is
    settled
- **Breaking config** (as in `releases.json`):
  - With OPENWOP_AUTHORIZATION_ENFORCEMENT on, an OPENWOP_API_KEYS key with no member row now has
    the owner's rights in the tenant it is bound to (a key written without a tenant is bound to
    default), and removing a key's member row gives it those rights; to stop a key take it out of
    OPENWOP_API_KEYS, and to restrict a caller issue an owk_ key with only the scopes it needs (ADR
    0006)
  - Intranet pages: OPENWOP_WEBHOOK_ALLOW_PRIVATE and OPENWOP_WEBHOOK_ALLOW_ORIGINS no longer open
    private addresses for web research, core.web.fetch, an agent's page reading, knowledge links,
    brand rules from a website or a page brought in to the site; upload that content as a file (ADR
    1320)
  - Website content that is too long or has too many items is refused with HTTP 400
    validation_error, where it was cut before and answered 200; publishing can be refused with 422
    publish_blocked for a note or an undescribed picture that is new to readers
  - A message that starts or answers a workflow no longer carries the provider's reply credential
    (any field whose name ends in token, and the fields secret, response_url, response_urls,
    trigger_id and interactivity_pointer); a workflow that replied with one must send through the
    connection (ADR 0175)
  - The public site's footer text (footerText, VITE_BRAND_FOOTER_TEXT) no longer shows inside the
    signed-in app; set App footer text in Appearance or VITE_BRAND_APP_FOOTER_TEXT (ADR 1107 D4)
  - Copies of Re-engage a Contact and Segment Winback made earlier are refused in a workspace with
    clients; make each again from its template (ADR 0955 D1)
  - A default menu saved before must be saved once more, in the workspace it is for, before
    colleagues get it
  - Comparing runs and diagnosing a failed one show what a run was given and produced only to the
    person who started it and to workspace admins, as the run page does; the response header
    X-Run-Results-Withheld says when results are left out (#4543)
  - The approval step core.hitl.approval-request (pack core.openwop.hitl 2.0.0), if your own
    workflows use it: its approvers, quorum and deadlineSeconds settings now take effect, so only
    the people whose ids are in approvers, or someone actively standing in for one of them, can
    decide; it fails with CONFIG_INVALID on an empty approvers list, an email, role or group in it,
    a quorum below 1 or above the number of approvers, a deadline of 0, or one of the three bound to
    a run input with no value; its decision output is always accept or reject, so an edge that
    compares it with approve must compare it with accept; and a request already waiting with any of
    these settings is asked once more (ADR 0899)
- **New settings, all optional:** `OPENWOP_ANALYTICS_DASHBOARD_READS`, `OPENWOP_ARTIFACT_VIEWER_PLUGINS`,
  `OPENWOP_PG_RLS_GROUPS`, and for the frontend build `VITE_BRAND_APP_FOOTER_TEXT`.
- **Background conversion:** `media-bytes-to-table`. Without object storage it moves media files into their own
  table, now by default. With object storage, `media-bytes-to-object-storage` (from an earlier release) moves them there.
- Back up the database first. After the upgrade, `/readiness` reports `version` 0.29.0.

### Added

- **A contact limit for a plan** (ADR-1346), set with `contacts` in `OPENWOP_BILLING_PLAN_LIMITS`; without
  a number nothing changes. At the limit a person or a workflow cannot add a contact, and an import that
  does not fit is refused before its first row. Contacts from forms, chat and bookings are always kept.
- **A site can send old addresses to new ones (ADR 1315).** Content has a **Redirects** screen: add, change or remove
  a redirect, or load up to 500 from a file and see what each line would do before saving. Whole addresses can be
  pasted. Circles, addresses of another website and an address that already has a page are refused. Parameters that
  only count visits (`utm_*`, `gclid` and the like) and a place on the page (`#team`) are left out; any other `?…` is
  refused, because it can name another page. On the address that organizations share, only an old page address
  (`/p/…`, `/blog/…`) can lead to another website; on your own domain every address can. The screen says when a
  redirect cannot work yet, and which step is missing.
  While your own domain is being set up, other addresses can be saved too; they start to work with that domain.
- **Analytics shows how fast each page is on visitors' own devices (ADR 1370 D4).** Loading, reacting and movement,
  by page, with a plain verdict, the usual cause of a slow part, and a link to the page in the editor. No verdict is
  given while a part has too few visits.
- **Analytics shows page views from AI tools and which pages AI crawlers read (ADR 1377).** Crawlers whose address
  could be confirmed are marked.
- **Simulated visitors (ADR 1377), off by default (`cms-simulated-visitors`).** AI plays up to five kinds of visitor
  with a task you give, on a draft or a live page, and says where each one stopped and why, in your language. It
  follows links and the site's redirects, says when a link leads to a page that does not exist or is not published,
  and never sends a form. Results are marked as simulated, only people who may see the page's client can read them,
  and a workspace has 20 tries an hour. `feature.cms.nodes` 1.12.1.
- **Correct a wrong column match when importing results** (Campaign Studio INT-01,
  ADR-1304). After a CSV is checked, each field is a list of the file's own columns.
  Changing one checks the file again, and the import saves with the match that was
  checked. A file whose columns were not recognised can be matched by hand.
- **Won and lost deals credited to campaigns (Campaign Studio CRM-13, ADR 1296 P1).**
  - Campaign Intelligence has a deals section: won, lost and open deals per campaign, each
    currency apart, with the attribution model named. It counts only deals you may see. The
    same figures are at `GET /campaign-intel/orgs/:orgId/revenue` and in campaign results.
  - A deal has an optional `lossReason` (price, timing, competitor, no budget, no response,
    not a fit, other). It can be set only on a lost deal and is cleared when the deal leaves
    lost.
  - The deals CSV export has a `lossReason` column, added last so the other columns keep
    their places.
- **A warning before any connection ends for good (Campaign Studio PLT-14).** Only Meta
  connections used to get one. Now any sign-in whose provider gave an end date and no way to
  renew gets one notice a week ahead, and the Connections page offers Reconnect. Sign-ins
  shorter than 24 hours are left out. Existing connections join at their next reconnect.
- **Find a past test by its result, losses included (ADR 0949, EXP-20).** When a Decide test
  stops, its result is now kept: won, lost, no clear difference, invalid, or not enough data.
  The experiment list shows it, filters by it, and also searches the change that was tested.
  Conversions that arrive late can still change a result for 30 days after the stop; the list
  says so until then. Tests that already ended get their result from the hourly check, within
  a few hours of the upgrade.
- **Funnel rules by answer and device (Campaign Studio FUN-04, ADR-1326 D1).** A step's
  rule can send a visitor on by what they answered on that step's form, by their device,
  or by several conditions together. The server reads the answers from the stored
  submission, never from the address. A step can name another step to use while its page
  is not published; without one, visitors go to the next step in order. This changes live
  funnels: when a landing, opt-in, sales, webinar or thank-you page in the middle is
  unpublished, visitors now go on to the next step, where before they got "not found". A
  checkout is never skipped, and the first step takes no such step. A buyer who acts on
  an offer that has closed is told that it is not available and that nothing was charged,
  instead of "Order not found". When an accepted offer gets no answer, the page no longer
  says that nothing was charged. A routing rule with a condition the server does not know is now refused
  instead of losing that condition. A condition on a
  multiple-choice question now offers "contains" with its options; "is" could never match,
  in a form or a funnel. A form that has such an "is" condition must be corrected before
  its next save.
- **A client's message can say which item it is about (ADR 1099 D13, #7925).** A portal section can offer "Ask about
  this". The item is named on the message, the review card and the client thread, to whoever may see it. The member
  who approves the message can add, change or remove the link. A portal section can also put a question in the chat
  box for the client to send (#7924).
- **A chat says when it is waiting for the AI provider (#7729),** and a feature can offer next steps on the card of a
  finished run.
- **Your inbox tells you when somebody in a shared chat waits on your reply (ADR 1390, #5922):** when a message
  addresses `@channel`, or in a chat of two people with no agent. One notice per chat until you open it.
- **More create forms open from a button instead of standing above the list (#5921).**
- **One campaign calendar, on the server (Campaign Studio CMP-11, ADR 1302 P1); it has no screen yet.**
  `GET …/campaign-orchestration/calendar` lists campaign dates, launches, emails, posts, page
  schedules, reviews, deliverables and milestones in time order, each read under its own feature's access rule. A
  source that fails or is off is named; the others still show.
- **The business data export covers many more features (ADR 1227 P5).** Among them billing, brand, campaigns, content,
  documents, email, knowledge bases and social posts. It reads only the workspace being exported, and leaves
  out the digests of tool approvals.
- **3D material-flow twins can open in chat (ADR 1251), behind a switch that is off by
  default.** A workflow's `feature.twin3d.nodes.render` node emits a
  `community.openflow3d.canvas.twin3d` artifact. With `OPENWOP_ARTIFACT_VIEWER_PLUGINS=on`,
  the chat workbench shows it in the sandboxed openflow3d viewer plugin
  (`vendor.openwop.openflow3d-twin3d-viewer`), which the host approves per artifact type.
  The viewer can read only the artifact on screen, and no read of it goes to the server.
  With the switch off, a twin shows as its JSON. The artifact validates against
  openflow3d's own twin schema, vendored with the viewer from openflow3d 1.4.0.
- **For a distribution of its own, under `frontend/react/src/adopter/`:**
  - `home.ts` gives the app its own home at `/dashboard`, or chooses the starting tiles. The sidebar logo goes to the
    home set by `VITE_BRAND_APP_HOME_PATH` (ADR 1107 D2).
  - `superadminOnly: true` in `menu.ts` shows a menu entry to operators only. It hides the entry and closes nothing:
    turn the feature's toggle off to refuse its routes (ADR 1236 O2).
  - `projectTabs.ts` hides and orders the tabs of a project, and a feature's tab can be the one a project opens on
    (#5793).
  - A feature package can replace the stock tutorials and place its own hints (ADR 1378).
- **The signed-in app has a footer line of its own (ADR 1107 D4):** "App footer text" in Appearance, or
  `VITE_BRAND_APP_FOOTER_TEXT`. `--app-footer-font` and `--app-footer-case` style it.
- **Heat maps show scroll depth and attention on the page (ADR 0951 P5, Campaign Studio BEH-02).**
  Scroll depth is drawn as a band for every 5% of the page, with the average first screen
  marked. Attention tints each section of the chosen page layout, and says where on the page
  the time goes. A map can be saved as CSV or an image that names its page, filters, sample
  size and date; one with too few page views cannot. "Copy link to this view" keeps the
  filters, and whoever opens it needs their own access.
- **Comments on campaigns, channels, email templates and funnels (Campaign Studio
  GOV-04, ADR-1307 D1).** Each can now hold a comment thread, visible only to people
  who can open the item. A comment can point at a template's subject or body, or at a
  field of a channel's draft. The template and funnel editors link to their thread, and
  a campaign's Review step links to the campaign's and each channel's.
  Deleting the item deletes its comments.
- **Client requests in the inbox (Campaign Studio GOV-06, ADR-1307 D6).** Requests
  that wait on the agency are cards in the Inbox's "Needs you" list and count in its
  tab, each with a link to the request. The newest 50 are shown, and the list says when
  more wait. New read: `GET /host/openwop-app/campaign-orchestration/attention`, with
  `?source=` to read one source.

### Changed

- **New media files leave the database rows by default (ADR 1219 D6).** `OPENWOP_MEDIA_BYTES` now defaults to `auto`:
  new media goes to object storage where one is configured, else to the database's `media_bytes` table, and the
  conversions move older files there. An install that never set the variable starts moving its media on this upgrade
  and must not roll back past 0.28.0 afterwards. Set `OPENWOP_MEDIA_BYTES=inline` before upgrading to keep the old
  behaviour.

- **A web address that a person or a run supplies is read from the public web only (ADR 1320).**
  `OPENWOP_WEBHOOK_ALLOW_PRIVATE` and `OPENWOP_WEBHOOK_ALLOW_ORIGINS` no longer open private or
  intranet pages for these:
  - web research and the `core.web.fetch` step
  - the page-reading tool of an agent
  - a link added to the knowledge base
  - brand rules imported from a website
  - a page brought in to the site

  Operators, before you upgrade: if you read intranet pages this way, it stops working; upload the
  content as a file where the feature takes one. The settings still apply to the search provider
  address you choose (`OPENWOP_WEBSEARCH_BASE_URL`).
- **People with a website role reach the website screens (ADR 1377).** Anyone who may read a
  workspace's website now has a "Website" entry in the menu: pages, releases, redirects, components
  and site styles, for the sites where they hold the right. What they may not do is hidden or explained.
  Before, a Writer, Reviewer or Publisher was told to ask for an admin role. A workspace Viewer
  sees it too, read only. Languages, page tests and host settings stay with administrators.
- **Pictures copied by a page import stay hidden until the page is saved (ADR 1320).** Until then the
  media library does not show them and nothing else can use them. If the server stops in between,
  they appear in the library after an hour.
- **Personal workspaces answer by membership (ADR 0508).** The person a personal workspace
  belongs to, and anyone given the owner role on it, has owner access in every client, as
  before. Every other member has the role they were given in each client, and nothing where
  they have none. An API key made in a personal workspace holds what the person who made it
  holds, limited to its declared scopes. This applies to existing keys, and a key stops
  working when its maker is no longer in the workspace.
  A schedule saved before signing up runs as the account it was moved to.
  Operators: with `OPENWOP_DEMO_MODE=true`, a person in `default` is no longer its owner by
  default; give them a role. A configured operator key stays its owner, with no row needed.
- **A person's own canvas opens only for a run that person started.** A run they
  merely caused, such as a nested workflow or a triggered one, could read and write
  it. It now stops with a message that says what to do: use the canvas in the
  workflow that person starts, or share it with a project. App Builder steps in a
  nested workflow, or in a run started from a board card, answer "not found" for a
  design that is private to one person. Canvases of a project or the organization are
  unchanged.
  - **"Run now" on a colleague's schedule** still runs as that colleague, with their
    connections and shared items, but no longer opens their private canvases. The
    same applies when you approve a held run of theirs. Their own "Run now" and the
    schedule itself still open them.
  - **Picking a new workflow for a project's schedule** makes it run as the person who
    picked it, as on the Schedules page. Changing only its time or switching it on or off
    does not.
  - **In a shared chat** an agent opens a private canvas only for its owner's own
    messages. When a colleague posts, it says that the owner has to ask themselves.
    The same goes for a message posted into a workflow that waits for a reply, and
    for people who write in through a connected channel. When a colleague ends that
    conversation, the rest of the workflow, and any workflow that waits for it, no longer
    opens the owner's private canvases.
  - **An approval you gave an agent for one call** is not used up when a colleague's
    message comes first and the agent is refused something private to you before it
    changes anything.
  - **A workflow no longer exports an app design that is private to one person,** not
    even for its owner, because the download link would stay in the run where other
    people can see it. Export it from the canvas, or share it with a project first.
- The checks before publishing warn about a button that leads to an address with nothing behind it, such as
  `/contact`, in the editor and for agents.
- A workflow template opened from a client's page, or with a client's organization chosen, is made for that client.
- Each public page sends one speed report per visit instead of several.
- The assistant button leaves room below a page that has a table. On phones it comes after the page.
- **Usage events no longer mark a billed AI call as free (ADR 0148).** When a provider reused
  part of a prompt it had seen before, the run's `provider.usage` event said `cacheHit: true`,
  which in OpenWOP means that no AI call was made and nothing was charged. Those calls were
  made and charged, with a discount on the reused part. The event now reports only the reused
  tokens, as `cacheReadTokens`. If you add up AI cost from usage events and skipped the ones
  with `cacheHit: true`, count each one in the run that made the call. Do not count it again
  in a replay or fork of that run, which repeats the original run's usage events as copies.
  Events already recorded are not changed. The trace attribute `openwop.ai.cacheHit` is gone;
  use `openwop.ai.cachedReadTokens`.
- **Page text is never cut (ADR 1377).** A text longer than its field holds used to be
  stored up to the limit, sometimes in the middle of a word. It is now refused, and the
  form counts under the field and says by how much to shorten it. An AI rewrite or
  translation is told the limit and asked once more. Words stored before a limit stay
  whole: the page opens, saves, publishes, restores and translates, and only a changed
  text is refused. An installation's own seed pages, posts and packs never stop a start
  over length; the log names them once (`cms_long_text_kept`: page, field, length).
- **A note left for the author can no longer reach visitors through a shared section or a
  translation (ADR 0836 D9).** Every way to publish reads what visitors would get, in every
  language. The refusal names the section, the language and the shared section, and the
  editor leads there. Editing a shared section that a live page uses is checked too.
- **Upgrading: writers that relied on silent cutting now get a refusal.** HTTP 400,
  `error: "validation_error"`, `details: { field, reason: "too_long", length, max }`, where
  a write was answered 200 and cut before. `field` is now a path that says which section and
  which item (`sections[1].plans[2].blurb`), with `path`, `section` (its name) and `locale`
  beside it; a page's title and tags keep the bare name. For a shared section the path
  starts at the field itself (`plans[2].blurb`), without `sections[n]`.
  It applies to creating and changing pages and shared sections by API, the protocol's
  section write, page import, proposals, the page tools of agents, and the nodes
  that add or change a section. A new draft made by a node (`create-draft-page`,
  `store-draft-pages`, `publish-landing-page`) keeps the words whole and returns
  `longTexts` instead. `store-translations` stores the other languages and reports
  `too_long` for the one that does not fit. Limits in characters: page title 160,
  heading 200, eyebrow 80, intro line 280, caption 240, picture description 200, label 120,
  text 5,000, long text 20,000, menu label 40, address 2,048.
- **Upgrading: a list with too many items is refused too.** HTTP 400, `validation_error`,
  `details: { field, reason: "too_many", count, max }`, for a page's sections (over 50),
  its tags (over 12) and every list inside a section, a shared section included. A row left empty is not counted.
  Before, the rest was dropped without a word. A longer list that is already stored stays
  whole and saves until that list is changed. A draft made by
  a node keeps what fits and names what it left out (`leftOut`). An installation's own
  seeds and packs never stop a start over it; the log names the lists that were cut
  (`cms_list_items_left_out`: page, lists).
- **Upgrading: more can be refused with 422 `publish_blocked`.** Publishing, approving, a
  release, an edit of a live page or of a shared section on one, and releasing a language
  on a page answer `details: { reason: "publish_blocked", blockers: [{ rule, sectionId, name, locale?,
  sharedSectionId?, words? }] }` for a note or an undescribed picture that is new to readers,
  in any language they are served: a `pt-BR` reader gets what is stored under `pt` when there
  is no `pt-BR`. What readers see already does not block. `PUT …/language-settings` can answer
  the same, with `pages: [{ title, slug, onlyShared? }]`, when a language you add would show notes on live
  pages: finish, remove or withhold those translations first. `onlyShared` says that the text sits in shared
  sections, which have their own editor. The page editor now also shows
  a stored language that the organisation does not offer. With content localization switched off,
  stored translations can still be read, changed and cleared; withholding, releasing, confirming and AI translation
  need the switch, so the editor does not offer them then.
  **Before you take a page down, or set a time for it, describe its pictures and finish its
  notes,** also those in a translation or a shared section. When it goes live again, every note
  is asked for, and every picture that readers have not had from the last published version,
  also by a timer that nobody is watching. A page whose last published version is no longer
  kept gets only a warning for undescribed pictures.
- **Upgrading: with page approvals on, promoting a test's winner no longer takes the page off
  the site.** Visitors keep the page they have while the winner waits for approval as the page's
  draft. Approval replaces the page in one step, and turning it down changes nothing for
  visitors. Taking a promotion back works the same way. In the answer of
  `POST …/experiments/{id}/promote`, `page` is now that draft (`draftOf` names the live page).
  A page whose draft holds other changes answers 409, `reason: "draft_exists"`; page and draft
  stay as they are. When that stops an automatic rollback, the test says so, and whoever may
  publish the page gets one notice (type `cms.rollback-held`). It goes on by itself when the
  draft is discarded; a draft that is published replaces the page instead. A page whose content
  was changed in the meantime is not written over: the test and a second notice say so (a
  person can dismiss it on the test), and the earlier version stays in History. A waiting winner
  that somebody changed stays as a draft when its test is rolled back.
  The review names everybody who asked, also when a rollback had to wait or another person
  finished what a server stop cut short, so none of them can approve it while somebody else can.
  In the workspace, a page's `promotionReceipts` list them in `askedBy` until the review is filed.
- **Upgrading: new fields in answers.** `POST …/pages/{id}/schedule` adds `blockers` when the
  page could not go live as it is (the time is set all the same). Pages can carry
  `scheduledPublishBy` and `leftOut`; draft steps return `longTexts`, `leftOut` and
  `toCheck`. A playbook's applied item can carry `kept`. A change job can end with the reason
  `too_long` or `too_many`, which read `publish_blocked` before.
- **A time that could not be kept is told to someone.** Everyone who may publish the
  page, and the person who set it if they can still read it, get one notice
  (type `cms.schedule-stopped`) with the reason and a link.
- **A picture needs a description before it goes live.** Publishing asks for one, or for
  the new tick "Decorative", which writes an empty `alt` on purpose. A picture that was
  already live without one stays a warning, so an old page can still be edited and published.
- **A language that is withheld no longer blocks the page.** It is checked when it is released.
  Withholding one always works. When its readers would then get another language that has a
  note, that one is withheld with it, and the answer (`alsoWithheld`) and the editor say so.
- **A built-in page could go offline after an upgrade.** Newer built-in content took the home,
  features, comparison or marketing page down before it was checked, so content of your own
  installation with a note or an undescribed picture left it down on every start. The page now
  stays live as it was, and the log says why (`system_site_seed_refused`).
- **Drafts made by a run say what a person has to look at.** `store-draft-pages` returns
  `toCheck`, and both checklists list long texts and items that were left out.
- **Upgrading: the public site's footer text no longer shows inside the signed-in app.** An install that set it
  (`footerText`, `VITE_BRAND_FOOTER_TEXT`) shows only the privacy link there until it sets the app's own line.
- **Dashboards can read closed days from stored daily totals (ADR 1226 P4a).**
  `OPENWOP_ANALYTICS_DASHBOARD_READS` takes `live`, `auto` or `warehouse`. `auto` is the default only on an install
  first started on 0.29.0 or later; it falls back to live reads.

### Fixed

- **The plan editor's delete button says "Delete plan".** It said "Delete campaign", but it deletes only the
  plan. The dialog now says the linked campaign is kept.
- **The public showcase no longer rebuilds itself each time the server starts.** Its oldest
  runs were deleted by the hourly clean-up, so the next start put all of them back while requests waited. They are
  now kept. Expect one more rebuild after this upgrade.
- **Page history, kanban boards and canvas lists read the items themselves (ADR 1220 P9).** They used to read a
  stored summary that could be out of date or point at a removed item. For a canvas, the summary's owner and
  organization also decided who could see it in a list; the canvas's own now do.
- **Approving a note or source an MCP client asked for adds it (ADR 0087).** The approval step
  (`core.hitl.approval-request`, pack `core.openwop.hitl` 2.0.0) now reads the `action` the
  approval cards send. A missing or unknown answer, or two that disagree, is a reject.
  Operators, before you upgrade, if your own workflows use this step:
  - **Its `decision` output is always `accept` or `reject`.** An edge that compares it with
    `approve` should compare it with `accept`.
  - **`approvers`, `quorum` and `deadlineSeconds` now take effect.** Until now anyone who could
    approve could decide, once, at any time. Check that `approvers` holds the ids of the people
    you mean: nobody else can decide, except someone actively standing in for one of them.
  - **The step fails with `CONFIG_INVALID`** when `approvers` is empty, has a blank entry, or
    names an email, a role or a group; when `quorum` is below 1 or above the number of
    approvers; when `deadlineSeconds` is 0; or when one of the three is bound to a run input
    that has no value.
  - **Requests already waiting when you upgrade, if they have any of these settings, are asked
    once more.** When someone answers the old request, the answer does not count. The step
    asks again, now with the settings, and the deadline starts over. Requests without these
    settings are not asked again.
- **What a waiting step asks is shown to the people it concerns (#4543).** Its prompt, options and
  draft go to the people who may act on it, the run's owner and the workspace's admins. Others see
  its kind, title and status, in the inbox and on the run. The draft saved for the step opens for
  the same people, and an escalation notice names the step by its title to anyone else. In a shared chat, a channel and Builder
  Pair, an earlier run's outputs reach the model only when the person who sent the message may read
  that run.
- **An opt-out now outlives a hold, a contact merge and a re-import.**
  - Placing or lifting your own hold on an address no longer erases that person's
    unsubscribe. The suppression list shows both, and lifting the hold leaves the
    unsubscribe in place. A hold no longer replaces a bounce or a complaint.
  - Releasing a bounce or a complaint no longer removes an unsubscribe with it. That
    is a second release, and its dialog says so. A release now names the reason you
    were shown; if the entry has changed since, nothing is released and you are told.
    API callers of a forced release must send `reason` (400 without it, 409 if it differs).
  - Release on the suppression list now acts on the row you clicked: its channel
    (email or SMS) and its client. Before, it could lift the workspace-wide entry, or
    nothing, and still say "released". SMS rows show their number.
  - Merging a contact who refused all marketing into one who accepted email now stops
    email too, and that no still counts for the other channels after they said yes to
    one. A STOPALL text is no longer read as a no to email.
  - Deleting a contact, by hand or by retention, keeps its email, SMS and topic
    refusals under the address, so importing the address again does not undo them.
    The same holds when you change or remove a contact's email or phone, and when you
    move a contact to another client: the client it leaves keeps the no.
    If a refusal cannot be saved, the change is not made and you are told why. In a bulk
    move the other contacts still move, and the result says how many did not.
  - When a person turns messages back on themselves, on the preference page or with a
    form's opt-in box, that ends the kept no for that client. The preference page no
    longer says "saved" while a bounce, a complaint or a hold still stops them.
  - A no kept from a deleted contact outside any client no longer stops a sender that the
    person said yes to themselves, at that address: on a preference page, with a form's
    opt-in box, or by texting START. It still stops every other sender. Editing, moving,
    merging or importing a contact does not carry that yes along. A yes from before this
    version is not on record, so the no holds until they say yes again.
  - After a contact moves to another client, an old preference link changes only what its
    own sender may send, also when that client was deleted. Before, it could stop the new client.
  - After a bulk assign, the contacts that were not assigned stay selected.
    A personal-data erasure request is never held up by a full suppression list.
  - An erasure request by address now also cleans the notes and names on suppression
    rows of a contact that was already deleted. The address stays, so it is still not
    contacted.
  - Releasing an unsubscribe, bounce or complaint is now kept in the decision log
    with who released it, not only in the server log.
  - Refusals already lost this way are not recovered.
- Saved redirects also work on the address that organizations share.
- iPhones no longer report every page as perfectly still. Older readings of movement are left out.
- Four more AI crawlers are recognised.
- The example site's "Shop" buttons lead to its shop page.
- **A test's winner, or its rollback, could leave the site without the page** when
  the last step was refused. A live page now changes in one write, and a promotion that a
  server stop cut short goes on when it is asked for again.
- **Words of an old live page could be missing from History** after a roll back or a
  published draft took their place. They are kept first now.
- **Three things failed whole over one long text.** A funnel from a template with a long name, a
  playbook with a page stored before the limits, and an import with one very long paragraph.
- **A list was cut without a word in two more places.** A shared section, and a
  section changed by a tool or an agent, stored a long list up to its limit and reported
  success. Both are refused now.
- **A translated strip of logos lost its last marks.** A strip holds 24, but its
  translation was cut to 16.
- **A change to your own menu is there on the next load.** The server told the browser that
  nothing had changed, because it only looked at the workspace's part of the menu. Entries you
  hid, moved or renamed for yourself could come back after a reload. Saving the workspace default
  no longer fails with a conflict when the menu is long enough to be sent compressed.
- **The default menu of a workspace reaches everybody in it.** A default saved in Menu settings
  was stored for the person who saved it, so nobody else got it. Menu settings now also names the
  workspace the default is for, and a deleted workspace takes its default with it.
  **Upgrading:** a default that was saved before must be saved once more, in the workspace it is
  for. From then on it changes the menu of every colleague there. Until then nobody's menu changes,
  except that the person who saved it no longer sees it in that workspace.
- **A contact keeps its hold on its email address when two saves arrive together.** When one
  contact was saved twice at the same moment with the same new email, or assigned twice to one
  client, the save that was refused also gave up the address for the one that went through
  (ADR 0627).
- **Saving a test's plan on screen keeps its guardrails** (ADR 0949 P7, Campaign Studio).
  The plan form has no guardrail editor and saved an empty list, so limits set through the
  API were erased by any save or lock. They are now kept and shown, and a person can remove
  one after a confirmation. When the page or step can't measure one, the lock is refused
  and the message names the limit to remove.
- **Going straight from one agent to another starts its page afresh.** The Instructions tab kept
  the first agent's description, and Save wrote it to the second. Every tab and dialog on the
  agent page is now reset when the agent changes.
- **The team-ledger check no longer reads approval previews (ADR 0855).** Its findings
  go to the whole project, so it now compares only what a run finished: its results, its
  documents and its final output.
- **Schedules on the days the clocks change.** A schedule at a fixed time, such as 02:00 on
  Sundays or 01:00 on the 1st, was skipped on the spring day when that time does not exist
  and ran twice on the autumn day when it happens twice. It now runs once: moved forward by
  the skipped hour in spring, and at the first of the two in autumn. Hourly and other
  repeating schedules are unchanged. This applies to every schedule that has a time zone.
- **A custom role can be edited, and the roles page describes the scopes correctly
  (ADR 0942 D13).** Each custom role has an Edit button that opens it in the same form;
  the change applies to everyone who has the role. The page no longer says that every
  `host:` scope manages the workspace, or that a custom role can carry any scope.
- **The two relay chat steps stop when nobody knows whether the message went out.** They used to
  report it as an ordinary failure in their output, and the workflow went on (ADR 0769).
- **A legal hold no longer keeps a person's subscription charging (ADR 1328).** When a hold
  refuses an erasure, the app now cancels that person's product subscriptions at Stripe and
  still deletes nothing: every record and the link to the person stay. The answer says that the
  deletion waits for the hold, and whether the charge has stopped. If Stripe cannot be reached,
  the host tries again every 15 minutes. If it is not certain whose subscriptions they are, none
  is cancelled. No payment is refunded. On the Consent page, Erase becomes "Stop their charges"
  while a hold is on; that button can never delete anything, also when the hold is lifted before
  the click. Send the erasure again once the hold is lifted.
- **Re-engage a Contact and Segment Winback start in a workspace with clients (ADR 0955 D1).**
  A copy made for a client and started without naming the client again did not start. Segment
  Winback was refused. Re-engage was refused too, or, for a contact assigned to a client,
  finished without enrolling anyone, as if the contact could not receive it. Both now carry
  their client: the contact is enrolled under it, and a segment sweep reaches only that
  client's contacts. A copy made without a client is always refused, and the message names
  the field to fill in (`orgId`).
  **After you upgrade:** copies of these two made earlier keep the old steps and are refused,
  even when a client was picked. Make each one again from its template; the message says so
  too. In a workspace with clients, a saved workflow that uses the older journey
  `eligibility` step is also refused there, because that step cannot name a client. Replace
  it with `channel-eligibility`.
- **An approval read too early can no longer skip a proposal's checks (#7925).** A decision stops when the approval
  has already been decided.
- **The `/workflow` inputs form no longer redraws without end (#8100),** and a form field's label keeps a usable width
  on a phone (#7640).
- **The offline write queue (#7904).** Signing out of all devices warns about unsent changes, a change that was refused
  can be tried again, and switching workspace no longer marks waiting changes as refused.
- **The Docker Compose pack builds, starts and accepts changes from a browser.**

- **With `OPENWOP_AUTHORIZATION_ENFORCEMENT` on, an `OPENWOP_API_KEYS` key without
  a member row is the owner of its own tenant (ADR 0006 Phase 3).** Boards, content and MCP already
  read these keys this way. In the one tenant it is bound to, such a key can now:
  - start, read and cancel runs, read their artifacts, and answer approvals;
  - manage webhooks and trigger subscriptions, and send trigger events that start runs;
  - call the A2A methods that need those rights, and start voice sessions;
  - read the connection-provider, plugin and tool catalogs, and the dashboards built from runs.

  It can read the artifacts of every run in its tenant, except runs that belong to a client. It
  cannot see the inputs, variables or event data of runs it did not start, or open runs that
  belong to a client.

  Operators with enforcement on: this covers every key in `OPENWOP_API_KEYS`. A key written without
  a tenant is bound to `default`. **When a key has a member row in its own tenant, that row decides
  the rights listed above.** It does not decide everything: boards, content, MCP and creating an
  organization do not read it. To restrict a caller, issue an API key in the app (`owk_`) that
  declares only the scopes it needs. Cases to check:
  - **Removing the row gives the key the owner's rights**, because nothing is left to tell it from
    a key that never had one. Deleting the organization the row is in does the same. A replaced
    key also starts without a row.
  - A row in one organization of a shared workspace gives no workspace-wide rights, so the key is
    refused. Creating an organization with the key adds such a row. Give the key a role in the
    workspace itself to lift that.
  - To stop a key, take it out of `OPENWOP_API_KEYS`. A row without a role stops only the rights
    listed above.

  In any other tenant a key still needs a member row. API keys issued in the app (`owk_`), and installs with enforcement off, do
  not change.

### Security

- **`ws` 8.23.4 (and 6.2.9) and `js-yaml` 4.3.3**, past three high-severity advisories published on 2026-12-30:
  GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr (the server's live-editing and terminal connections use `ws`), and
  GHSA-2xrw-5p2q-h55j (`js-yaml`, build tools only). No settings change.
- **Postgres row-level security can watch a second group of tables (ADR 1185).** `OPENWOP_PG_RLS_GROUPS=1,2` adds
  events, interrupts, webhooks and the audit log, among others, in shadow mode only. Unset means group 1, as before.
- **Channel reply credentials stay with the host (ADR 0175).** A message that starts or
  answers a workflow no longer hands it the provider's own reply credential. Removed
  from the message event, at any depth and in any spelling: fields whose name ends in
  `token`, and `secret`, `response_url`, `response_urls`, `trigger_id` and
  `interactivity_pointer`. Operators: a workflow that replied with one should send
  through the connection instead.
- **The notice about webhooks nobody is recorded for is not lost or repeated (ADR 0755).** If the
  server stops while sending it, the next start sends it again, and nobody gets it twice. A
  workspace that turns the Operations Console on later gets it then, without a restart.
- **A chat turn that runs through an API key is under the personal daily AI budget of whoever issued the
  key** (ADR 0396), and its use counts for them. A key that cannot be traced to a person has only the
  workspace's cap, as before.
- **Run comparison and failure diagnosis follow the run-payload rule.** What a run was given and
  produced is shown to the person who started it and to workspace admins, as on the run page.
  Other members still see which steps ran, which one failed, and the error (#4543). A comparison
  that leaves results out now says so (response header `X-Run-Results-Withheld`), and the campaign
  replay then says the steps match instead of calling the results identical.

## [0.28.0] — 2026-12-27

A MINOR release under ADR 0052: Postgres migration 67 (SQLite 69 is an empty step that keeps
the two in line). It carries the work merged since v0.27.0, much of it asked for by adopters:
requests kept on the device while offline, comments, share links and PDF export for every
canvas type, links between projects and customer records, a record of who started a run,
removal of a whole tenant, and API keys limited to some organizations. It also closes an
access gap between organizations of one workspace (#7849).

#### Upgrading from 0.27.0

- **Required stop:** no. **Rolling-safe:** yes: a 0.27.0 revision runs against the migrated
  schema. Migration 67 checks existing messaging routing rules against the rule 0.27.0 already
  enforces on new ones, and locks out neither reads nor writes while it does. If a rule names
  neither a workflow nor an agent, the check stays as it was and the boot logs a warning.
- **Postgres:** 67 waits for the contracts 61 and 66. If one of them is not yet granted, 67
  runs on the deploy that grants it. A contract that is not granted no longer stops the
  migrations after it (ADR 1374).
- **Operator actions** (as in `releases.json`):
  - Optional: set OPENWOP_ACTOR_TRAIL=true to record who copied a workflow, started a run and
    answered its approvals, with address and browser, for 30 days; it is personal data, so say
    so in your privacy notice first (ADR 1381)
- **Breaking config** (as in `releases.json`):
  - A workflow last saved by an API key now runs with that key's limits, whoever or whatever
    starts it, and stops working when the key is revoked; a saved workflow keeps its behaviour
    until its next save, and a person ends the limits by changing and saving it (ADR 0787)
  - The assistant tools list-commitments and compose-briefing need workspace:read, and
    list-pending-actions needs workspace:write, as their routes do; a commitment the assistant
    keeps for a signed-in person in a shared workspace is now private to that person and to
    holders of host:members:manage
  - A project health or phase provider is no longer asked when a request names no person, so
    an API key with no user sees no computed health or phase
- **New settings, all optional:** `OPENWOP_ACTOR_TRAIL`, `OPENWOP_CHAIN_COPY_CAP` and
  `OPENWOP_CHAIN_COPY_CAP_PER_HOUR` (limits on template copies),
  `OPENWOP_WORKFLOW_CHAIN_CATALOG_PACKS` (which host packs the template list offers),
  four limits for sites on their own domain (named under Fixed, #7940), and for the frontend build
  `VITE_OPENWOP_ADVERTISED_LOCALES` and `VITE_OPENWOP_CHOOSABLE_LOCALES`.
- **Background conversion:** `kv-json-verify`, on Postgres only. It checks the feature store's JSON
  copies against their values and clears a copy that differs; the values themselves are never
  changed, and the app is fully usable while it runs (ADR 1180). **App migrations:** none.
- Back up the database first. After the upgrade, `/readiness` reports `version` 0.28.0.

`node scripts/upgrade-plan.mjs 0.27.0`: one step, no required stop, rolling-safe ("The schema
permits 0.27.0 instances during 0.28.0 migrations"); migrations sqlite 68 → 69, postgres
66 → 67, app 28 → 28; one conversion, `kv-json-verify`.

### Added

- **A campaign can send its approved ads to an ad account.** The Plan step has a new "Where
  approved ads go" panel. With an account chosen, approving the ad copy creates one paused
  campaign on the platform; without one it still becomes a draft document. Before this, the
  campaign page had no way to name an account, so ads never reached a platform (ADR 0167).
  `feature.campaign-channels.nodes` 1.31.0.
- **Changes made offline are sent later (ADR 0873 D14).** A feature can declare writes that wait
  on the device and go out in order when the connection returns. The person sees how many are
  waiting, and why one was refused. No built-in page uses it yet (#7229).
- **Any canvas type can have comments, a public share link and a PDF export** (#5924). It can
  also add items to a frame's menu and place its element list. Drawings have an Export PDF button.
- **Room concepts** (`scene-composer`, off by default). Places up to eight product cut-outs in one
  empty room and saves the picture. The products are never redrawn (ADR 1383, #5888).
- **Projects, board cards, quotes and orders link to each other,** and projects and cards to
  contacts, companies and deals. A feature can keep its own fields on a project (#7217).
- **Snooze a request in the inbox** for 3 hours, until tomorrow or until Monday. It stays open
  for everyone else (ADR 1384, part of #5922).
- **Who did what on a run.** Administrators can see who copied the workflow, started the run and
  answered its approvals. Off unless `OPENWOP_ACTOR_TRAIL` is set (ADR 1381, #5893).
- **Remove a whole tenant,** with a count of what would go first. It needs the operator's admin
  token, and never passes a legal hold (#7539).
- **API keys limited to some organizations** (#7227), and **a member can be deactivated and
  brought back** with the same roles (#7223).
- **Edit a held draft before approving it,** where a feature registers an editor (#7222).
- **A parent workflow carries on when its child workflow finishes** after an approval (#7220).
- **The agent firewall tells drafting a message from sending it** (#7459).
- **A client's portal page can show files and have buttons** (#7216, #7218).
- **A tutorial for each Campaign Studio page,** and Tutorials is in the main menu.
- **The workspace data export covers ten more features:** forms, recommendations, approval
  handoffs, the team ledger, podcasts, customer success accounts, scheduled chats, environments,
  evals and manual test runs (ADR 1227, #7928, #7935, #7942).
- **Smaller additions:** filter a board by due date (#7224), send a waiting signer's invite again
  (#7219), delete a client report definition (#6235), and limits on template copies (#5893).
- **For adopters:** choose which host packs the template list offers (#7919), a layout for
  transactional mail (#7228), fewer languages in a build (#5887),
  a tutorial library (#7823), cards on the Keys page (#5957), comments on a feature's own records
  (#7215), files from a chat message kept in Media (#7221), typed approval previews (#5844), PDF
  page rendering (#7225), request middleware (#5893) and which pages light a menu entry (#7256).

### Changed

- **A workflow runs with the limits of whoever last changed it (ADR 0787).** When an API key
  was the last to change a workflow, or a key starts it, the run acts as that key, whoever or
  whatever starts it: Run now, a schedule or an event. Its rights are the key's, narrowed by
  the rights of the person it runs for. Workflows last changed by a person run as before.
  Operators, before you upgrade: nothing changes for a saved workflow until its next save. After
  a key saves one, its runs can no longer use a colleague's own connections or rights the key
  does not hold, and they stop working when the key is revoked. To end the limits, a person
  changes the workflow and saves it.
- **Postgres migrations after a deferred contract now run (ADR 1374).** A contract
  migration the revision was not granted (`OPENWOP_PG_CONTRACT_GRANT`) is skipped
  instead of stopping the boot, and every later migration still applies. The
  skipped versions are recorded in `__schema_version.deferred_versions`, and the
  deploy that is granted them runs each once. The migration guard no longer refuses a
  release whose migrations come after a deferred contract. It refuses one whose later
  migration names an SQL object the contract names, unless that migration declares
  `after=pg:N` and waits for it. Grant values are unchanged.
- **Create forms open from a button, in a dialog,** on Users, Domains, Sharing, API keys and the
  eight customer-record pages. They used to sit above the list (part of #5921).
- **Each person's commitments are private to them** in a shared workspace (#7364).
- **The deploy canary no longer counts the deploy's own readiness checks as errors** when a
  provider key is not configured (#6813).

### Security

- **A member of one organization can no longer read another organization's people in the
  same workspace.** With the other organization's id, `GET /host/openwop-app/orgs/:orgId/members`
  returned its member names and emails. That read, and the reads of the organization
  itself, its teams, groups and roles, now answer 404 for an organization that
  `GET /orgs` does not list for the caller (#7849).
- **Three assistant tools ask for the access their pages ask for** (#7214).
- **Nobody behind an API key can approve what that key's run asks for,** also when several keys
  started the run (ADR 0787, #7909).
- **Erasing a person reaches more of a board item:** their id where they, or a run of theirs,
  asked for it (#7909), and their details in what it is started with. An automatic item changed
  this way waits for a person to start it (#7929).
- **Project health and phase providers are not asked without a caller** (#6091).
- **The desktop app moves to Electron 45.8.2.**

### Fixed

- **Page editor: unsaved changes kept in a browser belong to the person who made them.** On a shared
  computer the next person to sign in and open the same page was offered them as their own. Changes kept
  before this version do not say whose they are, so they are no longer offered and are removed the next
  time the editor opens a page (ADR 0592).
- **Words typed on a CMS page are no longer lost.** Text typed straight onto the page now survives an
  autosave, a new section's first save and somebody else's change. Words that have no place left stay
  on the screen to copy. This applies where typing on the page is switched on (ADR 1364).
- **Chat:** an approval card survives a reload, and the approval chip follows a Decline (#7814,
  #7727). Chats are no longer titled "English" (#7728). A rate-limited reply waits as long as the
  provider asks, says so, and offers Retry (part of #7729).
- **A workflow continues after its approval is answered** on Postgres with row-level security
  enforced for runs (`OPENWOP_PG_RLS`). The decision was recorded, but the run could stay
  waiting (ADR 1189, #7938).
- **An edit made while approving in chat is used.** The run went on with the original (#7222).
- **Names instead of internal ids** on schedules, contacts and builder templates (#7812).
- **Phones and screen readers:** the canvas editor's missing phone text, tab lists and nested page
  regions, the contrast of closed booking days, and pages a long name made too wide (#7638,
  #7639, #7813, #7640).
- **Muted conversations** reach a second device, and muting there no longer erases the others.
- **Campaign Studio:** a follow-up campaign's brief can be confirmed, a rejected draft is recorded
  as rejected, and alert links open Campaign Intelligence. Confirming a brief brings its draft
  campaign up to date; the campaign used to keep an empty channel list. Confirm the brief again
  to fix a campaign already in that state (ADR 1154, #7939). Rejecting a core message no longer
  leaves the Brief step at "Needs you" with no way to confirm it (ADR 1020, #7947).
- **A database error while answering a message from an outside chat no longer stops the server.**
  The message's turn is dropped and logged.
- **The `data.pool.pressure` alert counts only real waits for a database connection**
  (ADR 1242 D5 correction, 2026-12-26). A `pg_pool_pressure` line used to be written
  whenever one connection request started while every connection was busy, even when a
  connection came free microseconds later, so on the reference install every 30 s window
  logged one and the alert could not go quiet. A request now counts only if it waited at
  least 100 ms (when the probe can time connection requests, a queue seen by one sample
  no longer counts by itself). The line gains `maxWaitMs` and `waitThresholdMs`, and
  `topCallers` lists only callers that waited. The alert now tickets on the first
  evaluation that sees 1 such window in 15 minutes (it needed 3 windows and two
  evaluations), because a real burst fills a single window.
  `OPENWOP_DATA_ALERT_DATA_POOL_PRESSURE` still overrides the count.
- **Two expired API keys no longer lock both their issuers out** of approving the same request
  (ADR 1355, #7917).
- **A draft's autosave no longer writes into a page that went live** in the meantime. The editor
  says so and offers to put the words in a draft (ADR 0592, #7931).
- **Inbox cards fit a phone,** and a wide table in a message scrolls by itself (#7930).
- **Keyboard and screen readers:** deciding a "Needs you" card keeps focus in the queue, and the
  run-log loop's Pause button says its state once.
- **A busy site on its own domain no longer turns readers away early.** The site's style, font and
  script files counted as page views, so some 50 new visitors in a minute could use up the site's
  limit. They have limits of their own now (`OPENWOP_CUSTOM_DOMAIN_FILE_REQS_PER_MIN`, 6000, and
  `OPENWOP_CUSTOM_DOMAIN_FILE_IP_REQS_PER_MIN`, 600). They and the site's statistics no longer
  count towards the app-wide limit for forms, so a contact form from a busy office gets through; one
  address has limits of its own for them over all sites (`OPENWOP_RATELIMIT_IP_SITE_FILE_REQS_PER_MIN`,
  3000, and `OPENWOP_RATELIMIT_IP_SITE_CALL_REQS_PER_MIN`, 600). A reader who is over the limit sees a
  short page in their language instead of a technical message (ADR 0295).
- **A slow reply no longer pulls you back to an agent you left.** "Check now" and Delete moved
  you to that agent's board, or to the agent list, even after you had opened another page.
- **The last words typed before leaving a Markdown editor are kept.** Its draft was written
  0.6 seconds after typing stopped, so leaving, or closing the tab, sooner lost them. A draft on
  offer now stays while you only look at the page; once you type, the new text replaces it.
  Saving right after typing no longer leaves a draft behind.
- **An unsaved agent description or prompt is offered only to the person who typed it.** On a
  shared browser the next person could be offered it. Older drafts, which name nobody, are
  removed. Without a personal sign-in the browser can identify (company or password sign-in,
  or none), no draft is kept.

## [0.27.0] — 2026-12-24

A MINOR release under ADR 0052: Postgres migrations 62–66 and SQLite 64–68. All are
expand only (two indexes, a nullable `webhooks.created_by` and the empty `media_bytes`
table) except pg 66, a contract that checks new messaging routing rules (SQLite 68 adds
the same check as triggers). Three background conversions run: `kv-expiry-stamp`,
`kv-expiry-restamp` and `analytics-run-cost-history`. One app migration (28) keeps
existing custom-domain sites' look while new sites get the designed look by default. It
carries the work merged since v0.26.1: webhook administration in shared workspaces
(ADR 0755), SAML owner fixes, the Campaign Studio work (forms, consent, experiments,
budget plans, ad uploads, dynamic page text), the workspace knowledge search, and access
fixes for media and slide exports.

#### Upgrading from 0.26.1

- **Required stop:** no. **Rolling-safe:** yes: a 0.26.1 revision runs against the
  migrated schema (two new indexes, a column and a table it never reads, and a check its
  own route already enforces). Neither migration 63 nor the conversions depend on the
  0.26.1 contract migration 61; the 0.27.0 code also runs on a Postgres database held
  below it, or held at 65 below the pg 66 contract.
- **Operator actions** (as in `releases.json`):
  - Postgres: pg 62-66 come after the pg 61 contract (0.26.1). With deploy.sh's
    migration guard, a 0.27.0 deploy is refused while pg 61 is still deferred: finish
    0.26.1's second deploy (OPENWOP_PG_CONTRACT_GRANT=61 or all, once pg 60 has been
    live OPENWOP_CONTRACT_MIN_DAYS, 7 days) first. From 0.24.x or 0.25.x, do 0.26.1's
    two deploys, then 0.27.0. Without the guard, an unset grant runs 61 in the same
    boot, which is safe only once no 0.24/0.25 revision serves (ADR 1169 F6). pg 66 is
    a contract too: a NOT VALID check that a messaging routing rule names a workflow or
    an agent, completing pg 59; the guard grants it once pg 59 has been live
    OPENWOP_CONTRACT_MIN_DAYS, and until then the boot stops at 65, which 0.27.0 runs
    on (MSG-2)
  - SAML hosts: seat an admin in OPENWOP_SAML_TENANT before upgrading if it has none,
    and review its owners with GET /host/openwop-app/sso-tenant/owners (README, "Who
    administers the SAML tenant")
  - Stripe commerce: an erasure now cancels the person's subscription; delete their
    customer record in Stripe yourself (the erasure receipt says so) (ADR 1328)
  - Optional, large tables: pre-build host_ext_kv_ns_expires and idx_runs_completed with
    CREATE INDEX CONCURRENTLY before deploying (pg 62 and 64 lock writes for one table
    scan otherwise; commands in the migration comments)
- **The two index commands:**
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS host_ext_kv_ns_expires ON host_ext_kv (ns, expires_at);`
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_runs_completed ON runs (completed_at, run_id);`
  The migration is then a no-op.
- **Breaking config:** `OPENWOP_SAML_TENANT` set to a `user:` or `anon:` value stops the
  server from starting, and a blank value now means `default`. Webhooks, trigger
  subscriptions and A2A push addresses in a shared workspace need its admin role; with
  `OPENWOP_KEY_AUTHORITY=report` or `off`, keys a member issued are refused there.
  API keys that declare scopes: approving or rejecting through `/approvals/:id/claim`
  or `/approvals/:id/reject` needs `approvals:respond` as well as `workspace:write`,
  live agent dispatch (`"live": true`) needs `runs:create`, and answering a run's
  cancellation or refinement question needs `runs:cancel` or `runs:create` unless the
  key started the run; a key without them gets a 403. Resolving an approval needs one
  of its offered actions in `resumeValue.action` (otherwise `400`).
  A workflow started with a key from `OPENWOP_API_KEYS` no longer reaches contacts from
  its sub-workflows (ADR 1256 D2).
- **Background conversions** (none deletes anything; the app is fully usable while they
  run, and progress is on the Data Health page):
  - `kv-expiry-stamp` stamps an expiry on older `host_ext_kv` rows.
  - `kv-expiry-restamp` clears the stamps of a namespace whose retention window changed,
    so `kv-expiry-stamp` stamps them again. Its first run restamps every class namespace
    once. Until a row is restamped it has no stamp, which can only delay a deletion.
  - `analytics-run-cost-history` offers the cost rows of runs completed before the
    `run.cost` outbox lane existed. It runs only while the analytics outbox is on.
- **App migration 28:** new custom-domain sites now use the designed look by default
  (`custom-domains.designed-pages` is on). The migration records every workspace that
  already has a domain as off, so a live site keeps its look until someone changes it.
  An install that already saved this toggle keeps its saved setting for every workspace,
  so turn it on there yourself for new sites (ADR 1362 D5).
- Back up the database first. After the upgrade, `/readiness` reports `version` 0.27.0.

`node scripts/upgrade-plan.mjs 0.26.1`: one step, no required stop, rolling-safe ("The
schema permits 0.26.1 instances during 0.27.0 migrations"); migrations sqlite 63 → 68,
postgres 61 → 66, app 27 → 28; conversions `kv-expiry-stamp`, `kv-expiry-restamp`,
`analytics-run-cost-history`.

### Added

- **A customer site tells AI tools what is on it.** `/llms.txt` on a workspace's own domain
  lists its public pages with what each is about, and `robots.txt` names it.
- **A Reviewer starting point for roles.** It can comment on and approve pages without
  editing them. Someone who may publish can now read a page's review.
- **The page assistant follows the client's brand voice,** knows the settings for each screen
  size, and writes a `[TODO: …]` note where it has no source for a fact.

- **More for customer sites in the CMS (ADRs 1363 to 1370).**
  - **An assistant beside the open page** (`cms-page-assistant`, off by default). Point at a
    part and ask; it suggests, and nothing changes until a person accepts.
  - **Draft a set of pages from a brief, or change many pages in one run**, sent for one review.
  - **Eight fonts** to choose from, served from the site itself.
  - **A release can restyle the site** together with its pages.
  - **An address for each language**, such as `/fr/p/about`. An old address keeps the
    reader's language.
  - **Smaller copies of images**, so a phone downloads a small file.
  - **One record on a page** can show its picture and up to three details, as lists do.
  - **⌘K finds the pages of the site** you are editing, its styles, components and releases,
    also from inside the page preview.
  - **Two people can save one page.** Changes to different sections are both kept, and the
    second person sees them before saving. A section both changed still asks which to keep.

- **Run a whole customer site from the CMS (ADRs 1362 to 1368).** The preview shows a page as
  visitors of the customer's own address get it, with its menu and footer. An agent run's
  changes to a page can be seen and undone. The rest needs a feature that is off by default:
  - **Site styles** (`custom-domains`): colours, type and spacing, as a draft that can be
    published and undone. A workspace that already had its own domain keeps plain pages until
    "Designed pages on custom domains" is turned on for it; the page says so.
  - **Collections on pages** (`entities`): long text, and lists with filters and pages.
  - **Typing on the page itself** (`cms-inline-editing`) and **reusable components**
    (`cms-components`).
  - **Site releases** (`cms-site-releases`): launch, time or undo several page changes as one,
    with a private link for the client.

- **Ad accounts are checked against the client (ADR 1022 follow-up).** Publishing an ad and uploading an audience now ask which client the ad account belongs to, with the same rule the connector settings use, and stop with a typed error when it is another client's or cannot be read. An account no client has claimed still works. An audience approval names the account's client and records who asked; that person cannot approve it while someone else can. Audience approvals opened before this release are asked again.

- **Chat says which AI model was called.** A failed reply now names every model it called, in order, so a turn that fell back to the saved model no longer reads as if only one was tried; the server log lines carry the same list. When the provider's answer names the model that served it, the receipt under the reply shows it, and says when it is not the one asked for. A saved model that left our catalog is shown as no longer in our list in the AI key settings, the media default and the chat header, with a choice of listed models. The saved choice is never changed for you, and a model id you typed yourself is never marked. When the free tier fails, the reply, the run event and the error card name only the free tier; they used to show the provider behind it and its raw error.

- **Campaign Studio: write a channel's next draft for a buyer stage, a pain point and a
  tone, or more like one item (ADR 1347 P2, GEN-04).** Generate and "Run again" now offer the
  buyer stage, one of the chosen persona's pain points and a tone, each from the brief's own
  lists; the server checks them again and refuses anything else before a run starts. The
  draft records what it was written for, and an item rejected in review keeps that on its
  bank line. When a channel's run has ended, each item that was not rejected offers "More
  like this", which starts a new run from that one item, read by the server from the ended
  run. Packs: `feature.campaign-channels.nodes` 1.29.0, `feature.campaign-orchestration.nodes`
  1.11.0, chain pack `campaign-channels` 1.9.0.

- **Funnels on the client's own domain (Campaign Studio FUN-03, ADR 0948 P6b / D13).** On a bound custom domain, `/fn/<slug>` serves the funnel's entry and `/fn/<slug>/<n>` its steps, each as the step's page with that address as its canonical and share URL. It works with script off: "Continue" is a link answered with a 303 to the step the funnel's rules pick, and a clean form post on a step moves on with its submission and the link tags. The lead keeps the step it came from. Checkout and after-purchase offers hand off to the platform address with the tags and no visitor key. Another org's funnel is a 404 there, and nothing answers off a bound domain. A funnel's public link now uses its primary domain while that domain serves. The JSON routes and the new door share one resolver.

- **Funnels: "continue where you stopped" across visits (Campaign Studio FUN-03, ADR 1326 P5).**
  With analytics consent, a funnel keeps a visitor's place on the server: the step reached,
  the link tags they came with and the ids of the forms they sent on each step (never the
  answers). A later visit to the funnel's link offers to continue, and continuing keeps the
  tags and submissions, so a tag rule picks the same branch and a server-decided step can
  still be decided. Without consent nothing is kept or read. The place is deleted on consent
  withdrawal, any refusal, finishing the funnel, "start again", erasure, funnel delete, and
  after 30 days. Upsell and downsell steps are never kept as a place.

- **Text messages as a campaign channel (Campaign Studio GEN-02, ADR 1347 P6/D9).** A brief can turn on `sms`, the sixth channel. Its chain `campaign-studio.channel.sms` drafts one to three texts; each must pass the host's own SMS rules (`smsBodyProblem`: the STOP opt-out word and the 10-segment ceiling) on the text as a person would get it, with one repair that names each failing text, else the run fails with `sms_body_invalid` and nothing goes to approval. Each approved text shows its segment count and is saved as an SMS template on the Email page (`publish-sms`). Nothing is sent: a journey sends a template through the consent, quiet-hours and STOP checks. The campaign preflight says the channel needs Email. `feature.campaign-channels.nodes` 1.30.0, `feature.campaign-orchestration.nodes` 1.12.0, chain packs `campaign-channels` 1.10.0 and `campaign-orchestration` 1.5.0.

- **A form can tell several people about a new response, by email too (Campaign
  Studio FRM-11, ADR 0330 addition A1).** With "Tell me when a response arrives" on,
  the form page lists the org's members: tick up to ten. No one ticked still means
  the form's creator. Each person is checked for access when the alert is sent, and
  someone who muted "New form responses" in their notification settings gets nothing.
  "Also send an email" mails each person through the opt-in email lane, only if their
  own email notifications are on, to the address they saved; the page names anyone
  whose copy will not be sent. The email names the form and links to it and carries
  no answer. A form sends at most 20 such emails an hour; the 21st says so, and later
  responses that hour are in the app only. Erasing a person takes them off every
  alert list.
- **New form responses can post to a Slack channel (Campaign Studio FRM-11, ADR 0330
  addition A3).** "Post new responses to a Slack channel" on the form page makes a
  workflow from the new `forms-intake.notify-chat` chain with that form and channel
  filled in, and binds it to the new-response event. Each post is the form's name and
  a link, never an answer, and goes through the person's own Slack connection. A held
  response, or another form's, posts nothing. The workflow can be paused or removed
  under Event bindings. Packs: `feature.forms.nodes` 1.3.0 (new `response-notice`
  node), `vendor.openwop-app.workflows.forms-intake` 1.4.0.
- **A form fills a new contact's phone and custom fields, and an existing contact
  gets "New details" to accept (Campaign Studio FRM-05, ADR 1323 P3).** In the form
  builder, **Contact fields** maps each question to a contact's name, email, phone,
  company or one of its custom fields. Only fields the question can fill are offered,
  and the server checks the custom fields when the map is saved and again when a
  submission arrives: an answer whose contact field was deleted, or a phone that is
  not a phone number, is left off the new contact and named on the submission. A
  form still never changes a contact that already exists, because anyone can type
  someone else's address. Instead the contact's **New details** shows what its own
  submissions say that its record does not, beside the current value, and a person
  uses one value, all of them, or dismisses them. A form with no map works as
  before.

- **Advice per campaign and split comparison (Campaign Studio INT-05, INT-08, ADR 1305 P3).** Campaign Intelligence now advises each campaign with 14 days and 1,000 impressions of history: scale, reduce, pause, refresh creative, retarget or move budget, each from a fixed rule, with the figures and dates behind it and a link to where a person can act. The what-if comparison shows each split's likely range, any platform limit it crosses and spend past recorded history, and the Analyst can compare up to four splits with the new `compare-splits` tool.
- **Saved budget plans and forecasts (Campaign Studio INT-03, INT-06, ADR 1305 P2).** Campaign Intelligence can save the shown plan, optionally as a campaign's plan, and save the forecast. The server computes what it saves. A campaign's saved plan appears on its Plan step. Forecasts now carry a likely range from the campaign's own weekly history and the assumptions they rest on. Once a saved forecast's period ends, the list shows the actual figure, whether it fell inside the range, and by how much it missed; a period with a day of missing data is not scored. The hit rate appears from three scored forecasts.
- **Consent boxes keep the exact words each person agreed to (Campaign Studio FRM-01,
  ADR 1323 P2).** A checkbox can carry consent wording. Each time the words change,
  the form gives them a new version number, never reused. Every submission records,
  for each consent box the person was shown, the words, their version, a hash, whether
  it was ticked and when. If the words change while someone has the form open, their
  submit is refused, the boxes are unticked and the new words are shown, so nobody is
  recorded as agreeing to words they did not see. Erasure removes the words from the
  record but keeps the version, hash, answer and time. The builder edits the wording
  and shows its version; a submission shows each consent answer.

- **Media library: personas, product shown and shot role; video; SVG logos
  (Campaign Studio MED-01, ADR 0352 addition D7).** The asset details dialog now
  sets which personas a file suits (when campaign briefs are on), the product it
  shows and which shot it is (when commerce is on). A persona or product that was
  deleted stays visible and is kept until someone clears it. The upload button
  takes MP4 and WebM video. Every upload route now checks a video's first bytes,
  so an `.mp4` holding a web page is refused (the check moved from campaign intake
  into the shared upload type list). An SVG logo is turned into a PNG in the
  browser (2048 px long edge, transparent) and only the PNG is uploaded, because an
  SVG served from this site could run script.

- **Publisher and spender rights for custom roles (Campaign Studio GOV-01, ADR 0942
  addition D13).** Two rights can now go on a custom role: "Publish pages" (publish,
  schedule, take down, roll back and change a live page, and decide its review) and
  "Approve ad spend". Before, the only way to let someone publish was to let them
  manage members. Admins and owners hold both, so nobody loses anything. The role
  editor shows them in plain words and offers "Publisher" and "Spender" as starting
  points. Page reviews now reach whoever may decide them. Workspace governance gains
  "Ask for a spender to approve ad spend" (off by default): when on, deciding an ad
  spend approval also needs the spender right, and it can only be turned on once
  someone holds it. Page experiments, translator grants and language settings still
  need member management.
- **Write a search article from a campaign (Campaign Studio GEN-02, ADR 1347 P6/D9 search half).** The Create step lists the campaign's search articles and offers "Write a search article". It starts the SEO chains from the brief as the campaign's runs: `seo.keyword-brief` researches the topic (the brief's product and objective, or one the person names) and saves a draft brief document, then `seo.draft-for-review` drafts the article in the core message's tone and holds it at a person's publish gate. The draft starts when the brief finishes; "Write the draft" starts it if that did not happen, under the same id, so a brief never gets two drafts. Routes `GET|POST …/campaigns/:id/search-articles` and `POST …/search-articles/:briefRunId/draft` need edit rights and `runs:create` on the client. At most 10 per campaign. Nothing is published.

- **The install bundle publishes only code production runs.** `scripts/publish-install-repo.sh` now reads production's commit from `/api/readiness` (`BASE`, default `https://app.openwop.dev`) and refuses a HEAD that is neither that commit nor an ancestor of it. It also refuses when no commit can be read, since a publish is immutable and can wait. `--allow-unverified-live` (or `OPENWOP_ALLOW_UNVERIFIED_LIVE=1`) waives the check. A downstream distribution sets `BASE` to its own deployment. The v0.26.1 bundle was published about 75 minutes before production was verified on it.

- **Dynamic text from campaign links (Campaign Studio PAG-10, ADR 1351).** Page text can hold `{{utm_term|Running shoes}}`: a visitor whose link carries a plain-words value (up to 40 characters, no web or email address) sees it, everyone else sees the default. Prerendered pages stay one cacheable document with the default, filled in the browser as text; the editor warns about malformed tokens and previews link values.

- **Budget plans with platform limits and falling returns (Campaign Studio INT-03, ADR 1305 P1).** The goal planner on Campaign Intelligence, the Analyst's `plan-budget` tool and the `plan-budget` node take a minimum and a maximum per platform. Money the maximums leave over is shown, never spent, and a limit set that cannot be honoured is a typed error. Each platform says whether its falling returns were measured, from 8 or more full weeks of different spend: spend past its highest week then buys conversions at the measured extra cost. A split past 1.5× its highest week lowers the plan's confidence.

- **TikTok and LinkedIn sheets, ad groups and images in the upload files (Campaign Studio ADS-14, ADR 1310 P6).** On approved ad copy, the Create step now offers a sheet to paste for TikTok and for LinkedIn, beside the Google and Meta import files. An approved variant set's concepts become ad groups, with each platform's images. A person can also pick from the campaign's own images. A zip download holds the sheet and exactly the images it names. A file stays marked unverified until someone in the workspace reports that it imported correctly.

- **Knowledge base for every member, and one search across it (ADR 1309 P1).** `/kb` is a workspace page again, so an editor or viewer can open it and a citation link no longer stops at the admin shell; its write, reindex and restriction controls stay gated per organization as before, and the setup controls sit in one closed "Search settings" section. A new search box covers every collection you can read and opens a passage in its document; the per-collection search stays. `POST /host/openwop-app/kb/orgs/:orgId/search` (`workspace:read`) applies the project, organization and restricted-document gates of the existing retrieval, and answers an empty list, never demo content, when nothing is readable.

- **Forms have multiple choice, radio buttons, hidden fields and the author's own
  error text (Campaign Studio FRM-01, ADR 1323 P1).** A **Multiple choice** question
  takes any of its options and stores them in option order; a condition reads it with
  "contains". A choice question can be **shown as radio buttons**. A field **filled
  from the link** records a parameter such as `utm_campaign` (or a fixed value) and is
  never shown; it can't be required, conditional or sensitive, can't use an email or
  phone parameter, and is never used as the lead's name, email or company, because
  anyone can change a link. Each question can carry **its own error message**. The
  public form, custom-domain pages, the builder, the submissions list and CSV, and
  erasure and export all handle them.

- **Tests with more than two versions, and tests of one change (Campaign Studio
  EXP-02, ADR 1290).**
  - The Experiments create form now takes up to five variants besides A for a page,
    and three for a funnel step, splitting traffic evenly.
  - "Make a variant that changes one section" copies the live page and changes only
    the section you pick, so a test can compare one headline, one section's text,
    one form or one offer. Making one needs publish rights.
  - Where page changes need approval, such a variant cannot be used until approved.
    It never appears in the page's history.
  - A funnel step test now counts a paid order placed from the step as a
    conversion, so offer steps can be tested.


- **Click map by where visitors came from (Campaign Studio BEH-01, ADR 1288).** Heat
  maps can be filtered and compared by source: direct, search, social, email, paid,
  other campaigns, other websites or AI assistants. Only the source is stored, never
  the link's tags or the referring site. Sources with fewer than 30 page views are
  withheld, as experiment versions are. The blog, blog posts, pricing, the
  storefront and each funnel step now record clicks too, as does a custom domain's
  blog index. A container covering most of the page no longer takes the credit for
  every click inside it.


- **Draft changes beside the live page (Campaign Studio PAG-07, ADR 1356).** "Edit as draft" opens one draft of a published page; visitors keep the live page while it is edited, and "Publish changes" writes it into the live page, which stays live and keeps the old version in its history. Under the approval gate the draft is submitted, and approving it publishes the changes; a live page no longer has to be unpublished to be changed.

- **A page address for workspaces with no domain (Campaign Studio PAG-07, ADR 1349).** A separate pages host (`OPENWOP_PAGES_HOST`) serves each signed-up workspace's published pages at `https://<host>/<orgId>/…`: hidden from search engines, a "Report this page" link on every page (`OPENWOP_PAGES_HOST_REPORT`, required), and a redirect to the workspace's own domain once one is live. The Publishing page now copies that address instead of the JSON read. Off until both settings are set.

- **Import brand rules from a guide or website (Campaign Studio BRD-02, ADR 1291).**
  "Import rules" on a brand reads a website page or a brand guide file (PDF, Word,
  PowerPoint, OpenDocument, text or Markdown, up to 10 MB). The AI proposes rules:
  voice, guidelines, formality, tagline, pitch, differentiators, approved and banned
  phrases and the like. Each one shows the passage it came from, and a rule whose
  passage is not in the source is left out. A person accepts or rejects each rule.
  An accepted rule is saved like any other brand edit (audited, lock-checked).
  Visual and channel rules are not imported.

- **Per-device page settings (Campaign Studio PAG-04, ADR 1287).** A page section
  can now differ on desktop, tablet and mobile: hidden, placed at another position,
  with less or more space, aligned differently, a size smaller or larger, or with its
  columns stacked. The section editor edits one screen at a time, starting on the
  screen the preview shows. The settings apply on the app's public pages and on
  prerendered and custom-domain pages alike. Before this, a per-device value was
  silently dropped on save.
- **Videos are measured (Campaign Studio CRV-09, ADR-1313 P1).** A stored MP4 now
  carries its real length, displayed size and whether it has sound or text tracks, read
  from the file on the server. A generated clip records what came back, not the length
  that was asked for. A file that cannot be measured says why. Videos stored before this
  have no measurement yet, and nothing is blocked from it until P3.

### Changed

- **A group's roles count only for members of the group's own organization.** Adding a member
  of another organization to a group is refused. If a group already lists one, its roles no
  longer count for that person, and the entry goes when the group's members are next saved. To
  give someone a role in another organization, add them there.
  Operators, before you upgrade: look for groups that list members of another organization, and
  add those people directly where they need the role.

- **One role rule for every approval (ADR 0068, ADR 0778).** Approving or rejecting an
  item asks for the role its kind needs, in the client the item belongs to, on both the
  approvals and the reviews routes. Approvers named on an item, and people an item
  belongs to, decide as before. Answering a run's cancellation question
  needs `runs:cancel`, and a refinement question `runs:create`, in the run's client, or in
  the workspace when the run has none. The person the run acts for can always answer.
  Chat turns and clarifications stay open to everyone who may see them.
  Merging two contacts from an approval needs write access to both.
  Operators, before you upgrade: **an API key that approves or rejects through
  `/approvals/:id/claim` or `/approvals/:id/reject` must declare `approvals:respond`**
  as well as `workspace:write`. A key that declares only `workspace:write` now gets a
  403; issue a new one with both. A key that answers a run's cancellation question needs
  `runs:cancel`, and a refinement question `runs:create`, unless it started the run.

- **Webhooks in a shared workspace are managed by its admins (ADR 0755).**
  Registering, listing, testing, changing or removing a webhook, a trigger
  subscription or an A2A push address now needs the admin role there, including for
  API keys a member issued. Personal workspaces and operator keys are unchanged.
  The role is asked for in the workspace the request names, whichever one is open.
  Existing webhooks keep delivering. One whose creator was never recorded is marked
  for review on Operations → Webhooks; one whose creator's data was erased says that a
  former member registered it.
  The admins of a shared workspace with such webhooks get one notice, where the
  Operations Console is on; on the page they keep a webhook, which records them, or
  delete it.
  Operators, before you upgrade:
  - **SAML installs:** `OPENWOP_SAML_TENANT` counts as a shared workspace. If nobody
    there is an admin yet, seat one first (README, "Who administers the SAML tenant");
    an operator key works meanwhile.
  - **Postgres installs without migration 61:** the migration guard holds this release
    until migration 60 has been live for seven days.
  - **`OPENWOP_KEY_AUTHORITY=report` or `off`:** keys a member issued are refused for
    webhooks in a shared workspace. Under `enforce`, the default, a key acts as the
    member who issued it.

- **Walkthrough drafts made by an agent are made for a person (ADR 0368).** An agent
  registers one only in a turn started by a person who can edit the workspace's
  workflows. The drafts also keep to the workspace's limit on unsaved AI drafts, which
  already counted them; archive one to free a slot.

- **Workflows started or answered by a connected message follow the outside-content rule
  (ADR 1009, ADR 0175).** A run that a message from a connected chat account or a paired
  messaging device starts, and a waiting run that a message answers, now count as having
  read content from outside the workspace, as runs started by other triggers already do.
  In these workflows:
  - A change an agent wants to make waits for the person who started the run. A run that
    a message started has no such person, so the change is refused and the run goes on.
  - An approval can only be decided by someone signed in to the app. An emailed link, an
    API key or an MCP client no longer decides it.
  Steps that are not an agent's own choice run as before. Runs that have already started
  keep what they were started with; one that a message answers from now on is included.


- **The `campaigns` toggle is the Campaign Studio menu layout only (ADR 1154 D9).** On:
  one Campaign Studio entry, shown only while at least one campaign page is on (a
  workspace with none on no longer gets an entry onto an empty home). Off: each
  campaign page has its own menu entry. A campaign always opens on its guided path
  now, whichever way the toggle is set; with it off, the breadcrumb leads back to the
  campaigns list, and Autopilot sits on the campaign overview. **Upgrading:** a
  workspace that had `campaigns` off keeps its per-page menu but now sees the guided
  campaign page. On a plan without the Marketing bundle, Operations and Playbooks
  keep their own menu entries beside the locked Campaign Studio entry.
- **Saving relay settings checks the workspace.** Saving a relay connector or a routing rule under
  an id that belongs to another workspace answers `404`, like the other relay routes. A
  connector id in the form of another workspace's default id answers `400`.

- **Channel messages answer questions, and approvals are decided with an explicit
  action (ADR 0175, ADR 0778 D11).** A follow-up message on a connection that starts
  a workflow answers the run's open question, conversation or matching external event.
  When the run waits for something else (an approval, a form, a request from an MCP
  server or another agent), the message is recorded and the step waits for a
  person in the app. Resolving an approval without one of the actions it offers
  (`resumeValue.action`), or with an older field that says something else than the
  action, answers `400`; `openwop interrupts resolve` and `respond` need
  `--data-json '{"action":"approve"}'` on an approval.

- **`campaigns.guided` is retired.** It changed nothing since the tabs were retired;
  its stored overrides are deleted at boot.

### Fixed

- **The channel node pack's descriptions name the text-message (SMS) channel.** The pack
  and its `generate` node listed five channels and left out `sms`, which the pack has
  produced since ADR 1347 D9. `feature.campaign-channels.nodes` 1.30.1; no behaviour change.

- **Erasing a person from form alert lists no longer overwrites an edit saved at the same
  moment.** Each form is now rewritten by compare-and-swap and read again after a lost race,
  as the other erasure rewrites are (ADR 0330 addition A1, FRM-11).

- **The page editor has its styles back.** Since October the section picker, the AI bar,
  the comparison view and the checks before publishing showed as plain text, and seven
  dialogs had no background.
- **A new section starts laid out.** It holds notes that say what to write in each part,
  and a page cannot go live until they are replaced. Page templates are drawn as their
  sections. Neither takes this app's own artwork.
- **An AI request you typed is not offered back as a suggestion,** and the assistant on a
  live page says that changes need a draft first.
- **The page editor no longer loses or hides work.**
  - "Edit as draft" keeps the words typed before it. A draft with other changes is not
    overwritten.
  - A page with any unfinished section waits to save itself, and names the section. It used
    to show the same save error again and again.
  - "All sizes" points out text that does not fit on the visitor's page too.
  - The preview says where a form will show.
  - Site styles offer the brands' colours, not this app's own.
  - Look, motion and screen settings stay folded until used.
- **A schedule keeps its owner and its pause.**
  - Posting over a schedule through the scheduler API no longer drops the project, agent or person
    it belongs to. A private project's schedule stays hidden from the rest of the workspace, and an
    agent's schedule keeps that agent's pause and approval rules. A person's own schedule can be
    replaced, or pointed at another workflow, only by that person. Other writers can still pause,
    re-time or delete it. A time zone left out keeps the one the schedule has.
  - Saving settings no longer restarts a paused schedule. This covers client reports, Insights &
    Drafting, the strategy cadence, the daily autonomy digest and the scheduler API. Changing when it runs, or sending
    `enabled: true` to the scheduler API, still turns it on.
  - Pausing a Drive sync's schedule through the scheduler API or the command line now pauses the source too, so its
    panel says so. It no longer starts again when the server restarts.
  - Resuming a Drive sync, or switching it to another account, reports an error when its schedule
    could not be started. Before, it said active and never ran. After a failed switch the source
    keeps the new account and stays paused.
  - Settings → AI → Insights & Drafting has a Resume button for a weekly run that was paused or
    deleted in Schedules (`POST …/insights-suite/schedule/resume`).
  - A client report's schedule has its own pause and resume:
    `POST …/report-definitions/:definitionId/schedule/pause` and `…/schedule/resume`.
- **Customer sites now send old page addresses on (ADR 1315).** On a workspace's own
  domain, a renamed page's old address answers with a permanent redirect to the new one,
  and redirects saved for other old addresses are served. The visitor's query string is
  kept, so campaign links keep working. Before this, saved redirects had no effect.

- **Products show on customer sites.** A product grid on a workspace's own domain lists
  its products with pictures and prices. It used to show only a heading and a link that
  led to a missing page. There is no checkout on a customer domain yet.

- **Page templates cannot go live half filled in.** Every placeholder in a template is now
  a `[TODO: …]` note, which stops a page being published until it is replaced or removed.

- **Restoring a version no longer loses the draft.** The page as it was before the restore
  is kept in History.

- **Removing a sync source tells you about documents that stay (ADR 1101, ADR 1285).** Documents
  you may not open were counted as removed, but stayed with nothing to find them by. You now get a
  count of what stays, without names, and an owner or admin can finish with "Finish removing".
  Deleting a whole collection is refused, with a count, while it holds documents you may not open,
  and while it still has a synced folder: remove that folder first.
  Deleting a notebook or project along with its sources follows the same rule.
  A synced folder can now be removed while knowledge sync is turned off or not in your plan.
  Also, a refused correction of an outdated document no longer drops the current version from the
  search index.
- **The form page says when it could not check something.** If the check on who has email
  notifications on fails, the form says some people may not get the email. If your contact fields
  cannot be loaded, it says so, and a saved field is no longer shown as deleted.
- **A goal schedule started from a sub-workflow keeps its person** (ADR 0908 D2). Its runs are
  checked against the person who caused the sub-workflow, and it stops when they leave the
  workspace, are deactivated or are erased, like one they start directly. A goal schedule started
  through the API with a key now stops with the person who issued the key; one started by a run
  that a key started does not pause when they leave, as before. In a personal workspace with no
  member record, such as a trial, the permission-checked steps of a schedule started from a
  sub-workflow are refused; one started directly still works. Goals started by a system run
  with no person work as before. Schedules saved earlier are unchanged; start the goal's schedule
  again to record the person.
- **The step rail no longer collapses.** Two causes left every step 0px wide, with its text
  outside its box: a rail that grew past 900px with the page open, for example by closing the
  sidebar, and a rail placed in a flex row, as on the design-system page.
- **The page editor's comment buttons show their words.** Opening a page straight in
  the editor could show internal text names on the page and section comment buttons,
  because their translations were not loaded there. The commerce sweep that finishes
  an owed erasure now reads only the subscriptions that wait for one, not all of them.

- **Tools and side reads follow the run's own access rule (ADR 1121, ADR 1133).** The
  chat's failure diagnosis and eval summary, the eval workflow node and eval baselines,
  the compensation console, the CRM run read and the App Builder review tool now answer
  for a run only to people who may open it: its client's people, its private project's
  people, and workspace admins.

- **A channel draft started from chat reaches its campaign's Review step** (ADR-1307 D7,
  Campaign Studio GOV-04). When the brief had no campaign yet, the approval showed only in
  the inbox, even after the campaign was made. It now counts and lists under the brief's
  campaign. When the campaign cannot be looked up, the chat tool says so and starts nothing;
  before, it started a run outside the campaign's stop and spending limits.
  A draft for a brief with no campaign now belongs to the brief's client, so the run and its
  approval follow the client rule below.
- **A2A 0.3: an unknown task id is answered "task not found".** With durable tasks on,
  `message/send` with an `id` that names no task now answers `-32001`, as the 1.0 interface
  does. Send without an `id` to open a task (ADR 1045 D4).
- **A2A 0.3: a reply names its task in the message.** `message/send` now also reads
  `message.taskId`, where the protocol puts it; before, only `id` beside the message was
  read. `id` still works, and two different ids are refused with `-32602` (ADR 1045 D4).
- **A2A 0.3: a reply no longer overwrites a workflow run's task.** `message/send` into a task
  that was opened over 1.0 answers `-32004`, as on the 1.0 interface. Before, the task was
  reported as completed while its run went on (ADR 1045 D4).
- **A2A 0.3: task records from before tenants were recorded are operator-only.** They answer
  "task not found" to every other caller, as on the 1.0 interface. No row is deleted
  (ADR 0552 P2 correction).

- **A client's reviews are seen and decided only by that client's people (ADR 1121).**
  In a workspace with several clients, a review of a run made for one client now shows,
  in the inbox, by link and in the live update, only to people who can read that client,
  to workspace admins, and to the approvers the step names. Deciding a step with no named
  approver needs approval rights in that client. Runs with no client and personal
  workspaces are unchanged. A workspace member who cannot read a client no longer sees
  its reviews, as they already could not open its runs. Reviews of a private project's
  runs follow the project in the same way (ADR 1133). The escalation of an overdue step
  follows the rule its first request already did (ADR 1140).

- **Scheduled agents work the same as chat in a new personal workspace.** A schedule, a goal's check-in or
  a message from your own linked chat now runs with the same standing in your personal workspace as
  a chat you start in the app. Schedules and goals saved before this are covered too; nothing needs to
  be saved again.

- **Erasing a buyer now stops their subscription, and a cancellation at Stripe reaches the
  store (Campaign Studio COM-06, COM-12, ADR-1328).** Erasing a person left their product subscription
  charging their card, still linked to them, and reported success. The erasure now cancels
  the subscription at Stripe first and only then removes the link. If Stripe refuses, or no
  Stripe key is configured, the erasure reports itself incomplete, and the host tries again
  every 15 minutes until the charge has stopped. A subscription canceled or past due at
  Stripe now shows that state in the store; before, the store kept calling it active. An
  invoice paid before the end but reported to us after it still places its order; any other
  payment on an ended subscription is written to the audit log for a refund. The
  data a person can export now lists their subscriptions. **Action for operators:** Stripe
  itself keeps the person's customer record, with their email, and their past invoices; the
  erasure receipt now says so. Delete that customer in Stripe. The subscription row here keeps
  its Stripe subscription ID, which leads to the customer. If you changed Stripe accounts or
  keys, a subscription created under the old one cannot be stopped with the new key: the
  erasure stays incomplete until the old account's key is configured again. If that account
  is gone, the host's operator can now record "I
  confirmed in Stripe that this subscription has ended"
  (`POST /host/openwop-app/commerce/orgs/:orgId/subscriptions/:subscriptionId/confirm-ended`),
  with a reason. It is accepted only when Stripe answers that it does not know the
  subscription, and it is audited. If it is wrong, the person may still be charged. The
  failed erasure tells a workspace administrator to ask the operator.

- **Importing agents keeps their existing settings.** A workspace import skips an agent that
  already has a profile, and says so. A new agent arrives with its permissions, required
  connections and allowed actions, and the result lists any setting the bundle did not include.
  Saving an agent, or loading demo data again, keeps settings that were not part of the change.
  The guardrails page offers Retry when it cannot load, and says that an empty list of allowed
  actions allows every action. Reloading demo advisors no longer turns memory writing back on.
  API scripts that cleared `autonomy.withinPolicyActions` by leaving it out now keep it: send `[]`
  (or `null`) to clear it. Importing now also needs `workspace:write`, which every built-in role
  that can import already has.

- **Schedule ids that a feature derives are reserved.** Creating a schedule through the API with a
  `jobId` that belongs to a feature (strategy cadence, knowledge rebuild, campaign digest,
  assistant loops, imported, personal, chat and example schedules) now answers 409. Leave `jobId`
  out to get one. Schedules you already have keep working and are edited as before, except that a
  strategy cadence, a knowledge rebuild and the campaign digest are changed from their own pages.

- **More links and ids are checked against the workspace.** An assistant commitment links only to a
  card on one of the workspace's own boards; a link to any other card reads as a deleted card. A
  trigger subscription id that is already in use elsewhere answers 409. The runner conformance
  routes exist only when the test seams are on, and need a signed-in caller.

- **The role editor offers the publish, ad-spend and comment rights (ADR 0942 D13).** You can
  tick `host:content:publish`, `host:ads:spend` and `host:comments:write` for a custom role.
  The Publisher and Spender starting points now fill in their own right, and `runs:read`,
  which Reviews asks for. Existing roles are not changed: for one made from either starting
  point, make the role again and assign it, or send its full scope list to
  `PATCH /host/openwop-app/orgs/{orgId}/roles/{roleId}`.
- **Settings that could not be loaded are no longer saved over.** The agent voice panel and the
  Publishing SEO form offer Retry after a failed read, and a first save of agent voice or
  compaction settings is refused if the agent's profile was created in the meantime. The voice
  form is disabled until its settings have loaded.
- **Saving one of an agent's instruction panels no longer blocks the next.** Saving voice,
  guardrails or compaction made the next save in another of them fail with "Someone changed this
  agent". They now follow each other's saves and keep what was typed.
- **Contacts in a sub-workflow follow the same client rules as in the run that started it
  (ADR 1256 D2).** This covers reading, listing a segment, matching an email, changing,
  converting and looking up a customer. In a personal workspace, a workflow its owner starts
  can use all of the owner's contacts. This includes a schedule a person created: its
  sub-workflows follow that person's client rules. Workflows started by a trigger or a
  webhook, or by a schedule that acts for nobody, do not change. **Server-configured keys:** a
  workflow started with a key from `OPENWOP_API_KEYS` no longer reaches contacts from its
  sub-workflows, the same as from its own steps. A developer key follows the person who made it.

- **A contact linked to a CRM or commerce record must be one you can see, in the same client
  (ADR 1256 D2).** This covers deals, tasks, activities, orders, quotes, subscriptions and the
  signed-in cart checkout, on the routes, in the workflow steps that take a contact and in the
  quote chat tool. A contact
  with no client can still be linked by anyone who can see it. Any other id is answered as a
  contact that does not exist. Existing links are kept. A server key from `OPENWOP_API_KEYS`
  reaches no contacts, so it can no longer link one; a developer key follows the person who made it.

- **Support tickets, price lists and custom fields check the records they point at (ADR 1256 D2,
  ADR 0878).** The contact on a ticket a person files, the buyers of a price list and a custom
  field that points at a contact follow the rule for linked contacts. A quote's company and deal,
  and a price list's companies, must belong to the store's own organization. Saving a record
  with the values it already has still works. Tickets from forms, chat and WhatsApp do not change.
  The create-contact workflow step follows the same rule when its id is already in use.

- **An SEO save no longer fills another page's form.** Opening a second page before the first
  page's save finished could put the first page's title, address and indexing choice on it.
- **Two people editing one page's search settings no longer overwrite each other.** A save from
  the Publishing page or the page editor is refused if someone saved those settings after you
  opened them. The page editor then offers to reload their version or to put only the fields
  you changed on top of it, and restoring unsaved changes kept in the browser does the same.
- **The page editor no longer shows one page's search settings on another.** Switching pages
  before a read or save finished could carry them over, and returning to a page during its save
  could save the old text again.
- **Run on a board card reaches the contacts of the person who pressed it (ADR 1256 D2).**
  The workflow, and any sub-workflow it starts, follows that person's client rules, like a
  workflow they start anywhere else. Nothing changes for a workspace admin, for the owner of a
  personal workspace, for a card the board starts by itself, or for an approved proposal. Run
  called with a key from `OPENWOP_API_KEYS` reaches no contacts, like any run that key starts.
- **Live agent dispatch and the add-todo tool ask for a matching permission.**
  `POST /host/openwop-app/agents/{agentId}/dispatch` with `"live": true` needs a signed-in
  caller with `runs:create`, and its managed AI usage is counted for that person. An agent
  files a todo only for someone with `workspace:write`, like the board itself. Dispatch without
  `live` does not change. **API keys:** a key that declares scopes and sends `live` needs
  `runs:create` as well as the `workspace:write` this route already asks for.

- **Workflow steps that change a board use the board's own permission (ADR 0774 D5).**
  Creating a board, adding, assigning or moving cards, and adding planned work items from a
  workflow now need `workspace:write` for the person the run acts for, or for whoever caused
  it. On a project's board they need write access to that project. A card's assignee can
  still move that card. Runs with no person behind them, such as webhooks, do not change.
  In a personal workspace, a workflow started by another workflow uses its owner's
  permission, for boards and for canvases.

- **Strategies, priority lists and App Builder designs in a sub-workflow follow the access of
  the person who started it (ADR 0842 D1, ADR 0845 D1, ADR 1160 D2).** This covers listing and
  reading strategies, their health and check-ins, metric sync, every priority list step,
  reading, exporting and repairing an app design, and a deployment's status. Run on a board
  card counts as that person too. Workflows that act for nobody, such as the strategy
  check-in schedule, do not change.

- **Translator grants and project files apply in a sub-workflow too (ADR 0205, ADR 1211 D5.3).**
  The CMS steps that edit a section, create a draft page or submit a page keep to the languages
  granted to the person who started the workflow. The step that copies a generated file into the
  media library needs that person to have write access to the project the file goes into. Run on
  a board card counts as the person who pressed it. Workflows started by an approval, a trigger
  or a schedule do not change.

- **A product shot checks its background before the paid step, and sub-workflows match direct
  runs (ADR 1211 D5.1).** A background that is missing, that the person cannot open, or that
  belongs to another private project than the photo now stops the step before the background
  removal, not after it. Members already needed write access to the organization to make a
  render, a product shot or a video, and still do. In a sub-workflow, or run from a board card,
  saving one into a project now asks the project the same question a direct run asks, before
  anything is paid for.
- **Comments pinned to a page section (Campaign Studio PAG-16, ADR-1317 P1).** With the
  Comments feature on, the page editor opens comments for the whole page or for one
  section, and shows how many are open. A comment stays on its section while the page is
  edited. When the section is removed, its comments are still listed and can be answered
  and resolved. Publishing a draft of a live page moves the draft's comments to the live
  page; before, they were deleted with the draft. Before this, the server accepted section pins that no screen could make
  or show, and refused one if the page had saved since.



- **Workflows the host creates for a sync or a rebuild are written only by the host.** Saving or
  restoring a workflow whose id belongs to a knowledge rebuild, a Gmail sync or a folder sync now
  answers `404`, also for the workspace that owns it. A workflow id derived from one workspace has
  one owner: if a second ownership record exists, scheduled and manual runs of it do not start. A
  knowledge rebuild whose id is not available continues while its page is open, as it does when the
  rebuild pack is not installed.

- **A workflow the host creates for a sync or a rebuild always launches its current definition.** A
  published revision on one, also one restored from an environment snapshot, is not used. A Gmail
  sync runs only the single-node workflow the sync created: otherwise its schedule skips the slot as
  `target-refused` and "Sync now" answers `409`. Remove the sync and add it again to fix it.

- **`GET /host/openwop-app/workflows` no longer lists the workflows the host creates for a sync or a
  rebuild.** They are not editable, so the workflow page and the pickers do not offer them. An API
  caller that needs them, for example to show a run's workflow name, adds `includeManaged=true`.
  Reading one by its id is unchanged. They also no longer count towards the limit on unsaved
  AI-generated drafts.


- **Which pictures a public page shows stays right when two updates arrive together** (ADR 1122).
  The last state of the page now always wins. Only installs with `OPENWOP_ASSET_ACCESS` on.


- **An old failure no longer answers a new message in a long chat.** When a chat with more than 100 stored events was opened again, the web app read only the first 100, so an older failed reply could show up as the answer to the next message. It now reads to the end, and if that read fails it says so and sends nothing. Stop also works while the chat is being read.
- **A finished AI reply is no longer lost when the provider leaves the connection open.** The
  reply is used after 5 seconds with nothing new instead of failing at the 2-minute limit. A
  reply that was cut off is retried with more room, never less. When a provider
  call does time out, the log now says which provider and model, and how far the call got. A
  campaign brief whose source could not be read now says so to screen-reader users too.
- **An AI step whose provider timed out fails after one limit, not several.** The same request was
  sent again with a fresh 2-minute limit, so a failure took 4 to 6 minutes to show. A campaign
  brief now says which provider is not answering, and server errors from a provider are logged.

- **One identity for approval decisions (ADR 1355).**
  - Every approval lane now recognises a person the same way, however their session
    or key names them: for "you asked for this, so someone else has to approve it",
    and when a decision needs more than one person.
  - A delegate who only covers the person who asked no longer counts as someone
    else, and a policy that allows no delegation is honoured on every lane.
  - The person a commission statement pays cannot approve it or mark it paid,
    whichever of their ids is used.
  - Reviews and votes that are already pending keep working. Someone who voted both in
    the app and with their own key now counts once, so a pending approval can need one
    more person. Someone who covers two approvers as their delegate still supplies
    two votes, as before.
  - If the only other approver is a second membership of your own, the message says
    to sign out and in again, which joins the two.
- **Booking emails are sent.** Confirmation, reschedule and cancellation emails for CRM
  booking pages went to a stub that delivers nothing. They now go out from the workspace's
  sender address, through the booking page owner's email connection, with the calendar
  invite attached. The booking page says the email went out only when the email provider
  accepted it, and a retried booking never sends it twice. **To receive them,** set a sender
  address for the workspace and connect an email account. The email includes the
  "reschedule or cancel" link only when `OPENWOP_PUBLIC_BASE_URL` is set. Times are shown
  in the visitor's time zone, named. One address gets at most 8 booking emails a day from a
  workspace, and the public booking calls are limited per visitor (30 in 10 minutes) and per
  booking page (3 times `OPENWOP_CRM_BOOKING_DAILY_CAP` bookings and moves a day).

- **A listed operator can start brief, copy-bank, funnel, podcast and experiment runs
  in any workspace (ADR 1108).** In a workspace whose plan leaves the feature out, the
  operator could build a brief, but "Read and propose", copy bank, funnel
  and podcast generation were refused at the end, and an experiment promotion started and then
  failed. Those starts now keep the operator's plan exemption. Customers are still
  refused by their plan, and a switched-off feature or a missing role still refuses
  everyone.


- **A Facebook Page post goes through the same picture check as an ad** (ADR 0945 D5,
  Campaign Studio MED-07). The posting adapter sent any library picture. An AI picture of a
  product that was not made from the product's own photos, or that did not pass its check, is
  now refused before anything is sent, as it already was for ads and pages. An AI-made
  picture is labelled in the caption even when nobody ticked the box. No screen or workflow
  publishes a post yet, so nothing that was published is affected.


- **False `run_node_pin_mismatch` warnings (ADR 0766).** Almost every run that used a
  pack node was logged and recorded as running a different node version than its
  workflow pins, because the check read the pack's version instead of the node's. A
  real difference is still reported. `metadata.nodePinMismatches` on runs made before
  this fix is unreliable, and forks copy it.

### Security

- **A slide deck export includes only images the person exporting may open** (ADR 1211 D4).
  An image address in a slide was read without checking whose file it was, so an address
  from another workspace, organization or private project could be downloaded inside the
  .pptx or .pdf. Such an image now shows as the "Linked image" placeholder.


- **Desktop packaging tools no longer use the `tar` and `minimatch` versions with known advisories.** They are build-time tools and were never part of the shipped app. The dependency audit now passes with no exceptions.

- **In a shared tenant that is not a `ws:` workspace (for example the one SAML users share),
  only an owner can add a client.** The person who adds a client owns its organization, and in
  such a tenant that made an admin an owner of everything. `POST /campaign-ops/clients` and
  `/campaign-ops/house` now answer an admin there with 403 "Only an owner can add a client
  here." Ordinary workspaces do not change. **Action if you use campaign operations in such a
  tenant:** check who holds `owner` in each client organization; rows made earlier are kept.
- **SAML sign-on: opening the app no longer makes a person an owner of the shared SAML
  tenant.** With `OPENWOP_SAML_*` configured, the workspace list wrote an `owner`
  membership in `OPENWOP_SAML_TENANT` for every SAML user who loaded it, so any of them
  could manage its members and settings. It now writes nothing there and shows the roles
  a person really holds. The first visitor also can no longer become an owner by creating
  the tenant's first organization. Hosts without SAML are not affected.
  **Action for hosts with SAML on:** existing rows are kept, because a real owner looks
  the same. Review them with `GET /host/openwop-app/sso-tenant/owners` and remove
  the ones you did not intend: every row of that person, in every organization, and any
  group that makes them an owner. One row left is enough to own the tenant. In an
  organization they created, first seat an owner with the `POST` below and its `orgId`. On a new host,
  seat the first owner with `POST` on the same path (README, "Who administers the SAML tenant").
- **SAML sign-on without `OPENWOP_SAML_TENANT`: people lose owner rights they were never
  given.** SAML users then share the tenant `default`, which the app treated as one person's
  own, so each of them had owner scopes on workspace-wide features (entities,
  environments) with no role. They now have only the roles they hold.
  **Action if you run SAML on `default`:** seat an owner with the `POST` above, then give
  people roles; the server logs `saml_tenant_has_no_owner` at start until you do. API keys
  made by a person with no role there stop working for these features, and an operator key
  scoped to `default` no longer has owner scopes on them. Each person now gets their own
  free AI allowance instead of sharing one; set `OPENWOP_MANAGED_TENANT_DAILY_TOKEN_CAP`
  to cap the total. `OPENWOP_SAML_TENANT` set to a `user:` or `anon:`
  value now stops the server from starting. A blank value now means `default`; it used to name
  a tenant with an empty id, so people who signed in that way start again in `default`.
  Hosts without SAML are not affected.

## [0.26.1] — 2026-12-20

### Added

- **The messaging kernel can be written by hand, and holds objections** (ADR 1274,
  Campaign Studio CMP-06): each objection a buyer may have, with the answer every channel
  gives. A person can edit the kernel, or write the first one, without regenerating it;
  an edit made while someone else changed the brief or the kernel is refused, and the
  typed text is kept. A channel drafted from an older kernel is marked out of date on
  the campaign's Create step.

### Added

- **Each page's views by source, device, location, test variant and new or returning
  visitor** (ADR 1276, Campaign Studio ANL-03): a Breakdown action on every row of the
  analytics page's top pages. The blog, pricing, storefront and funnel pages now count
  their views too. Device and country are read by the server (country only where a region
  header is configured), and an ad click is noted without its identifier.

### Fixed

- **The Library shows a project's media to the people who can open the project.** Its list
  and its links now use the same check as the media library (ADR 1211 D5.1), and so does
  importing a media folder into a knowledge collection. Documents imported earlier are not
  changed.

- **A short database outage no longer restarts the server through Claude Code's timers.** The
  overdue-task check and the terminal heartbeat run every 30 seconds. When a read failed, for
  example while the database restarted, the error had no handler and the server shut itself
  down. It happened on 2026-12-09 and 2026-12-15. The error is now logged and the next tick
  tries again.

- **Signed inbound webhooks start their runs again.** Since row-level security was enforced on
  `runs` (production, 2026-12-10), every signed delivery to a trigger subscription (RFC 0230)
  answered `409 subscription_not_active` and started no run. The ingest route carries no OpenWOP
  credential, so it now runs the delivery as the subscription's tenant (ADR 1185 D2a). A failed
  delivery attempt is now logged (`trigger_delivery_attempt_failed`) instead of vanishing. Found by
  the 2026-12-19 certification cut.
- **AI edits and creative briefs follow a project's media access.** An AI edit, an upscale, a
  mood board, a brief's PDF and public page, a rendered creative and the product check now use
  only the files the person asking can open in Media, and a picture made from a project's file
  stays in that project (ADR 1211 D5.1). A picture cannot combine files of two private projects.
  A run started from a board card or an approval opens what that person can open; one started by
  a trigger or a schedule has no person, cannot open private projects' images, and says so. A
  product photo kept in a private project can be used only by someone who can open it.
- **A page's share image, a product's images and downloads, a profile picture and podcast audio
  can only be files the person adding them can open** (ADR 1211 D5.1). What was already chosen is
  kept, in the same place only: a private download cannot be moved to a product's public images.
  A document export leaves out images its reader cannot open. An exported deck or document
  that holds a private project's image belongs to that project, and one file cannot hold images
  of two private projects.
- **What the app says about a file follows its project** (ADR 1211 D5.1). Alt text, comments,
  creative review requests, a campaign's linked files and the images in a film now answer only
  for files the person can open. The media list gives no total to someone it hides files from,
  and a search or a page of it no longer gives away how many files are hidden, their ids or their names.
  In a campaign's links, a deleted file and one the reader cannot open are both `unavailable`
  (a deleted one was `missing`).
- **A video made from a project's picture stays in that project** (ADR 1211 D5.1). Animating a
  picture needs access to it, and only people who can open the project's files see the video or
  its job. A new image or video in an ad variant set must be one the person adding it can open.
  **Possible charge:** a video made before this version is made again, once, when it is asked for
  from ANOTHER copy of the picture that is in a project, open ones included, also by a workflow
  that runs again. That is one new paid video job. Asked for from the same picture, the older
  video is reused. Older videos and their jobs stay as they were.
  Asking again for a video after its picture joined a project, or after its project was deleted,
  does not make or charge a second one. A finished video that somebody moved to another project is
  not given to people outside it: they get one of their own, which is a new paid job. So does a
  picture that was taken out of a project, or moved between two, after its video was started.

### Added

- **A contact shows its campaign touches** (ADR 1275, Campaign Studio CRM-03): the first
  and last, and every visit from an ad, an email or a tagged link, with the campaign, the
  ad and the page they landed on. A visit counts once the visitor sends a form or clicks a
  tracked email. Touches are read from the analytics events, not copied, and a client's
  contact shows only that client's campaigns.

### Fixed

> **Skip v0.26.0: upgrade to 0.26.1 instead.** v0.26.0 is not rolling-safe from 0.24.x or 0.25.x
> and runs the Postgres `envelope_correlations` DROP (pg 61) in the same boot as its expand (pg 60);
> its notes said it had no migrations. 0.26.1 can apply the two in separate deploys. An install
> already on 0.26.0 needs nothing: its code no longer uses the table.

A PATCH release under ADR 0052: no migration beyond what the v0.26.0 code already carries
(sqlite 63, postgres 61, app migrations 27). It adds the gated two-step for Postgres contract
migrations (ADR 1169 F6), fork fixes for the core-shrink and distribution checks, and the work
merged since v0.26.0. No route, env var or config key is removed or renamed.

### Added

- **Choose who can read knowledge, and which brand it is for (Campaign Studio KNO-13,
  ADR 1285).** An admin can limit a knowledge collection or a single document to chosen
  roles; owners and admins always read it. Everyone else, and any workflow running with
  no person behind it, no longer sees it in lists, search, AI answers or campaign
  drafts. Collections and documents can also name brands: a campaign for one brand no
  longer grounds on another brand's documents. Untagged documents serve every brand.

- **See the source behind every claim in a campaign draft (Campaign Studio KNO-06,
  ADR 1286).** A channel draft's claims check now lists every factual claim, including
  any figure and anything the AI cited, not only percentages and "best" claims. Each
  says whether its cited source states it, cites the wrong source, has no source that
  states it, or cites nothing. A source you may open links to the knowledge base at
  that passage, which is quoted, marked in the document and flagged if it changed after
  it was cited. Sources you may not open show only their number. Scores and strict
  grounding are unchanged.

- **Not confirmed, on the campaign (Campaign Studio LIF-06, ADR 1266 P4).** A campaign with
  unconfirmed emails has a "Review not confirmed" panel: who is still being checked with the
  provider, who is ready to send again, and who is held. A held person has **Send again** (sent
  on the next "Continue sending") and **Drop** (recorded as not sent), both needing write access
  to the client and both audited. The campaign's author and the org's admins are told once per
  send, when the first person is held.
- **A timed-out email is settled, retried once, or held (Campaign Studio LIF-06, ADR 1266 P3).**
  A new minute sweep decides each email whose provider did not answer in time, once it is 15
  minutes old. On Postmark it searches for the message by its send tag; a hit marks it sent.
  If Postmark answered and has no such message, or a SendGrid, Postmark or SES webhook for the
  workspace delivered a verified event in the last 7 days, the email is released for ONE retry
  and its campaign goes back to sending ("Continue sending", or a running schedule's next
  batch, sends it). Otherwise (SMTP, no live webhook, or a second timeout) it is held for a
  person, still counted as not confirmed. A released person is now sent by the next pass;
  before this, any unconfirmed row kept them out for good.

- **A campaign brief can hold its offer** (ADR 1273, Campaign Studio CMP-05): the promise,
  price, bonuses, guarantee, a deadline or other reason to act now, and the risk reversal.
  Every draft is written from it and states only its terms. The quality report names any
  price, discount, push to act now or guarantee in the copy that the offer does not hold.
  Changing the offer marks an approved core message out of date.


- **Start a campaign brief from chat, a web page or a document (ADR 1272, Campaign
  Studio CMP-03).** The Brief Strategist can create a draft brief from a chat
  request (`create-brief`) and read a web page into a brief (`seeds.run`, which asks
  first in safe mode). On the brief page, **Start from a source** takes a web page or
  a document and proposes personas, a product summary and competitors, with the
  passages they came from. Nothing reaches the brief until a person ticks what to
  keep and applies it; the server re-reads the proposals from the run.

- **Funnel templates that need no AI (Campaign Studio FUN-05, ADR 1277).** Funnels gains
  **Start from a template**: lead magnet, webinar, product launch, consultation, tripwire,
  B2B demo request and account campaign. Each card shows the steps and what the funnel
  needs before it can go live. Using one creates the step pages as drafts, with starter
  text in the reader's language (English, Spanish, French, Portuguese), and a draft
  funnel bound to them. New routes: `GET …/funnels/orgs/:orgId/templates` and
  `POST …/funnels/orgs/:orgId/funnels/from-template`.

- **Guided setup per client (Campaign Studio PLT-01, ADR 1278).** A client's Operations page
  gains **Setup**: domain, brand, tracking, email sender and integrations, in order, each
  with what was found, the next step marked, and **Fix**, which opens the page where it is
  set up with that client selected. **Check now** re-verifies pending domains, looks up the
  sender domain's SPF and DMARC, and tests the client's connections where the caller may
  test them. New routes: `GET …/campaign-ops/clients/:orgId/setup` and
  `POST …/campaign-ops/clients/:orgId/setup/check` (spaced 30 s per client).

- **Heat maps by page layout (Campaign Studio BEH-09, ADR 1279).** Each heat batch now
  names the page version the visitor saw, and the server keeps it only when the page
  stored that version. The heat map gains a **Layout** picker. Choosing a layout shows
  only those visits, with the clicks drawn over that version's own sections, redrawn at
  the device's width. The public page JSON gains `layoutVersion`, the prerendered head
  gains `<meta name="owp-layout-version">`, and `GET …/analytics/orgs/:orgId/heatmap`
  takes `?version=` and lists `versions`.

- **Live pages keep every version readers saw, and roll back without going offline
  (Campaign Studio PAG-07, ADR 1280).** A direct edit of a live page is now kept in its
  History as a version, like a publish. A live page's History marks the version readers
  see now and offers **Roll back** on the others: one write puts that version's content
  back on the public page, which stays live, and the rollback is itself kept, so you can
  roll forward again. Restore (into the draft) is unchanged. Admin only, and refused
  where changes to live pages need approval, with the restore-and-submit path named.

- **Funnels have a flow view (Campaign Studio FUN-01, ADR 1281).** Beside the list of
  steps, **Flow** shows the funnel as a canvas: each step with its page, the "next"
  link between steps in order, and each routing rule as a labelled link. Drag steps to
  arrange them (the layout is saved), connect two steps to add a rule and set its
  condition below, add a step after another, and press Enter on a step to edit it in the
  list. Everything works from the keyboard, and Undo/Redo (also Ctrl/⌘+Z) covers both
  views. New steps can be linked before the first save.

- **An event list per client, checked by the site (Campaign Studio ANL-01, ADR 1282).**
  The Analytics page has an **Event list**: the events a client's site sends, each with
  a category and typed properties, and every change kept as a version (with history
  and retiring). The app's own events and the customer-data event types are listed
  too. Once a client lists an event, the site's intake checks named events against the
  list and shows what it sent that the list does not cover (not listed, retired, or a
  property missing or of the wrong type). An admin can make the intake refuse those
  events instead; it is off by default and asks first.

- **See and correct what a knowledge document says (Campaign Studio KNO-03, ADR 1283).**
  Under a document in the knowledge base, **Headings, tables and figures** lists its
  headings, its tables and the sentences that carry a figure (a percentage, money, a
  date or another number), each with its page. Editors can correct a figure or any
  passage; the correction keeps the document's page numbers and source, is checked
  against the version that was open, and is what search and AI answers use from then
  on.

- **Dashboard campaign figures no longer show 0 for numbers nobody reported (Campaign Studio ANL-17).**
  The Ad spend tile shows ROAS and conversions as "Not reported" when no imported record reports
  them, and says what period its figures cover and, when only some records report revenue, how
  many the ROAS rests on. The Campaign KPIs tile does the same for conversions. The platform-claims
  table on Campaign Intel now says how fresh its data is and how many spend records it covers.
  API: each row of the campaign funnel (`/host/openwop-app/campaign-intel/overview`) gains
  `conversionsReported`.
- **Resume a failed campaign run from the step that failed (Campaign Studio AGT-04).** On the
  campaign's Command tab, a failed run now offers "Resume from the failed step". It starts a new
  run that keeps every step that finished and runs the failed step and what follows again. Every
  send, publish or spend asks for approval again. "Fork from a step" now opens the run's page,
  where any step can be picked; before, it was a disabled button.
- **Strict grounding leaves out a bad claim instead of throwing away the draft (Campaign Studio KNO-07).**
  Under a brief's strict grounding, a claim the knowledge base does not support, or one with no source,
  is now taken out of the draft and listed on it with the evidence it would need ("a passage that states
  '99%'"). The reviewer gets the rest of the draft at the approval gate. The draft is still refused when
  leaving the claim out would empty a headline, a section or an email body. Strict grounding also now
  refuses a brief whose knowledge base matched only one passage.
- **Contacts per client (Campaign Studio, ADR 1256 P1).** A contact now belongs to one client or
  to none. A client's own people see only that client's contacts; the workspace's own members also
  see contacts that belong to no client; a workspace admin sees all of them and can assign or move
  them in bulk from the Contacts tab. A client's people must choose their client when they add a
  contact. Lists, by-id reads, edits, exports, segment counts, duplicate and match lists, customer
  lookups (including the agent tool) and a client's pipeline funnel all follow the same rule; a
  contact you cannot see answers like a missing one. Two clients' contacts are never merged.
  **Existing contacts start with no client**, so a client's pipeline funnel reads zero until an
  admin assigns them.

- **One contact per address per client (Campaign Studio, ADR 1256 P2–P3).** A form, booking,
  webinar or store checkout now files its lead under its own client, and the same email can be one
  contact in each client. A capture under a client finds only that client's contact. What belongs
  to the person still reaches every copy: an erasure or data request, an unsubscribe link, an SMS
  STOP and the marketing email consent check (each client's contact must allow the send). Assigning
  a contact to a client that already has that address reports a conflict for that contact and
  changes nothing; a workspace admin can merge the workspace's own copy into the client's. A
  customer lookup for an address held by several clients asks which client; the service desk links
  a ticket to its own client's contact.
- **A form ending can send the visitor on by itself, to the client's own domain only (FRM-03).**
  In the form editor, tick "Send visitors to this link automatically" on an ending. It is saved only
  when the link is on one of that client's own verified domains. Any other address stays a Continue
  link. If the domain is later removed, visitors get the link again. An embedded form never
  navigates by itself (ADR 0330 addition).
- **A timed-out email is never sent twice (Campaign Studio LIF-06, ADR 1266 P1).** When the email
  provider does not answer in time, the email may still have gone out. It is now marked "not
  confirmed" instead of "failed". The campaign shows how many are not confirmed, and no later pass,
  retry or fork sends it again. A connect, greeting or TLS timeout sent nothing and stays an
  ordinary failure. Every send now carries a tag the provider echoes back (SendGrid custom args,
  Postmark metadata, an SMTP header, and an SES message tag), so a later phase can settle each one
  from the provider's own record.
- **A client whose policy requires approval now has its pages approved before they go live
  (Campaign Studio GOV-02, ADR 0942 addition).** When a client's autonomy policy says page publishing
  needs approval (for example the "Review everything" preset), a person can no longer publish or
  schedule that client's page directly: it goes through review, approved as the exact version. Pages
  of workspaces without such a client policy publish as before, and the workspace-wide approval
  switch still works.
- **An agent no longer overwrites an email draft someone just edited (Campaign Studio AGT-07, ADR 1269).**
  To change an existing draft's copy, an agent must now name the version it read. If a person edited
  the draft after that, the agent's save is refused and it reads the new copy first, so the edit is
  never lost. An agent also can no longer change a template that a sent campaign used.
- **A copy bank per brief (Campaign Studio GEN-01, ADR 1270 P1).** Ask the Brief Strategist for a
  copy bank and it writes a number of headlines, subheads and calls to action (20, 10 and 10 unless
  you say otherwise; up to 50 each) from the approved messaging kernel into the hook bank, as
  candidates you promote. The numbers are checked in code: near-duplicates and over-long lines never
  count, one follow-up asks for exactly what is missing, and anything still short is reported by kind
  instead of padded. The brief page has its own Copy bank panel too (P2): choose how many of each
  kind, write them, and see the brief's lines by kind with their status, plus what the last run could
  not fill and why. It starts runs through the same checks as the chat, so a missing or out-of-date
  kernel, a bad count or a second start of the same run are refused the same way.
- **Scheduled email sends (Campaign Studio LIF-02, ADR 1257 P1).** An approved campaign can be
  scheduled 10 minutes to 30 days ahead by someone who has sent themselves a test of that exact
  version in the last 24 hours. It needs a sender address and the workspace's postal address. A
  one-minute sweep sends it in batches through that person's own email connection. Cancel works
  until the first batch, and "Stop the rest" and "Resume" work after it. A provider failure stops it
  for a person and never retries by itself. An edit after approval cancels it and says so. Off by
  default (`email.scheduled-sends`).

- **Ad copy as files to upload by hand (Campaign Studio ADS-14, part).** Once a campaign's ad copy is
  approved, its card offers a Google Ads Editor file and a Meta Ads Manager file. Enter the landing
  page and, if you like, a daily budget. Everything in the file is paused. Over-long Google lines are
  left out and counted, unmapped Meta buttons are named, and cells a spreadsheet would run as formulas
  are neutralised. **Neither format has been checked against a real import yet; the panel says so**
  (ADR 0952 addition).
- **The broken-split check runs hourly for every client and tells the test's owner
  (Campaign Studio EXP-09).** Before this it ran only where someone scheduled it. A
  running test whose traffic split no longer matches its plan is stopped and its owner
  notified. A client can choose "only tell the owner" on the Experiments page, and the
  test then keeps running with a note on its page (ADR 0949 correction).

- **A funnel visitor can copy a link to continue on another device (ADR 0559).** A funnel can now opt in, in the funnel editor, to a "Copy a link to continue on another device" button in the returning-visitor offer. The link is the funnel's own step link (`?step=N`) and nothing else: no token, no expiry, no answers and no personal data. It is off by default, and a visitor who continues on another device is counted there as a new visitor.
- **A Material 3 look for the signed-in app (ADR 1267).** Fields, sections, buttons, cards, lists,
  tables, dialogs, menus, tabs, chips, navigation and the builder, chat and admin pages take one
  app-scoped layer. Its thirteen `--app-*` tokens are set by default and mix from the brand's
  `--clay`, `--paper` and `--ink`, so a re-branded install follows its own colours; a fork can set
  its own values. The public site and CMS preview keep the stock look (#7104, #7113–#7116, #7118,
  #7120, #7122, #7125, #7127, #7135, #7147, #7166).
- **Podcasts: timed public transcripts and chapters (ADR 0562 P1–P2),** plus an AI ingest lane for
  uploaded audio with a Producer chat tool and a Studio upload, behind `podcasts-ai-ingest`
  (P3a–P3b; #7107, #7112, #7132, #7133).
- **Approve without edit rights (Campaign Studio GOV-01, ADR 1258).** An agency approver who cannot
  edit a client's work can approve its changes; the change is written by the voter if they can edit,
  else by its author. Agency-only reviews now take votes only from the client's named approver roles
  (403 `not_a_named_approver` otherwise; #7098, #7179, #7203).
- **Follow-up campaign and suggested experiment from the Measure step (ADR 1246 P7),** guided-flow
  names and a Live status (P8), and ways into Operations, Performance and Intelligence with client
  requests in Needs you and the Review step (ADR 1154 P6; #7119, #7123, #7126, #7159, #7160).
- **Destination sync: an admin page over the existing routes, run records and per-sync pause**
  (ADR 0266 follow-up, ADR 1268 P0–P4; run records behind a default-off sub-flag; #7121, #7151, #7153).
- **Subject access export behind a signed, expiring link (ADR 1170 P3–P4),** for a person's own
  export and the admin export, with stored exports under a legal hold reported, and in-app notice
  to a workspace's admins when a data request nears or passes its deadline. Off until an operator
  sets `OPENWOP_SUBJECT_EXPORT_DELIVERY` (`auto` or `link`; default `stream`, unchanged) (#7128,
  #7145, #7149, #7155). The comments feature gains a workspace data exporter (ADR 1157 P1, #7124).
- **Scheduled email sends in each recipient's own time zone (ADR 1257 P2),** and chains can
  schedule an email through `ctx.features.email.schedule` (P3; #7205, #7210).
- **Project phase providers and a Material 3 projects page (ADR 1271, #7230).**

### Changed

- **Campaign Studio has no tabs any more (ADR 1154 P6 step 3).** `/campaign-studio` is
  always the guided home: what needs you, every campaign on its six steps, and the
  Library. Each old tab's page keeps its own address, and an old `?tab=` link opens
  that page. With Campaigns (`campaign-orchestration`) off, the page says so and lists
  the campaign pages that are on. The `campaigns.guided` switch no longer changes
  anything; turning the `campaigns` console off still gives each campaign page its
  own menu entry.
- **The Postgres boot defers a contract migration it was not granted (ADR 1169 F6, #7165).** A
  migration declared `migration-kind: contract` runs only when `OPENWOP_PG_CONTRACT_GRANT` allows it
  (unset or `all`: every contract, as before; `N`: contracts at versions ≤ N; anything else: none).
  The boot stops before the first one it may not run and logs `pg_schema_contract_deferred`.
  `deploy.sh`'s migration guard now defers an un-aged contract instead of refusing the deploy, and
  stamps the grant on the new revision. This is what makes the two-deploy upgrade below possible.
- **Deploy tooling (no runtime change):** the image's two bundles can be built once on the deploy
  host (opt-in, ADR 1253 D4, #6997); Tracegate full-run records sync between machines and through
  the proof store (ADR 0880 D8, #7086, #7091, #7148); the release tooling warns when the newest
  restore drill is overdue or failed (ADR 1218 D6, #7207).

### Fixed

- **Unsubscribing from a client's email stops only that client (ADR 1256 P5).** The unsubscribe
  page names the client and offers two choices: stop this client's email, or stop every sender on
  the account. A mail app's one-click unsubscribe stops only the client whose email it came from.
  A client can no longer email an address on the strength of another client's consent.
- **A client's email reaches only that client's contacts (contacts per client, ADR 1256 P4).**
  An email campaign, a journey fanning out over a segment, and an ad audience upload in a client
  now reach only that client's contacts. In a workspace's own business (not a client) they reach
  its contacts plus the ones not yet assigned to a client, as before. Contacts not yet assigned are
  never emailed by a client's campaign. The send confirmation now shows an estimated count for every
  audience, and both it and the approval review say how many not-assigned contacts were left out, so
  an admin can assign them.

- **Signed inbound webhooks start their runs again.** Since row-level security was enforced on
  `runs` (production, 2026-12-10), every signed delivery to a trigger subscription (RFC 0230)
  answered `409 subscription_not_active` and started no run. The ingest route carries no OpenWOP
  credential, so it now runs the delivery as the subscription's tenant (ADR 1185 D2a). A failed
  delivery attempt is now logged (`trigger_delivery_attempt_failed`) instead of vanishing. Found by
  the 2026-12-19 certification cut.
- **Forks: the core-shrink and distribution checks read the fork's overlay** (ADR 1241 G4), so a
  fork that excludes or adds features no longer reds them after a sync, and every count ratchet uses
  one first-party walk (ADR 1031 P3; #7146, #7163, #7164, #7175).
- Contacts per client: three cross-client contact paths closed (ADR 1256, #7185); a form ending
  redirect never answers 500 after a saved lead (#7176); campaign spend-cap and delivery-request
  stamps match the written ad account's org (ADR 0571, #7090, #7108); funnel in-page Back loads the
  earlier step (#7162); a re-entered campaign start resolves only once its run exists (#7106); an
  abandoned chat turn starts no further tool round (#7196); Google tool rounds use the chat lane's
  thinking ladder and log where a slow round's time goes (#7195).

### Security

- **Anonymous visitor runs: a caller can no longer set the anon-actor markers** (`metadata.anonPrincipal`,
  `metadata.principalKind`) on `POST /runs` or a scheduled job, which other code took as proof of a
  visitor turn and as the run's owner (RFC 0132, #7152); and `:fork`, `:pause` and `:resume` of an
  anonymous visitor's run are refused (ADR 1264 D5, #7150). Reference ui-plugin pages take
  `ui-plugin/1` messages from the host only (#7177).
- **An `owk_` API key can no longer decide an approval in an untrusted-context run, or answer an
  untrusted clarification on a run with no acting person** (ADR 1009 correction, ADR 1001 D4;
  #7193, #7209).

#### Upgrading from 0.26.0 (or 0.24.x / 0.25.x — skip 0.26.0)

`node scripts/upgrade-plan.mjs <your version>` prints the plan. From 0.26.0: one step, rolling-safe,
no migration runs. From 0.25.x or 0.24.x it says to stop every old instance first, because the
0.26.0 entry is now marked not rolling-safe (corrected 2026-12-20). The two-deploy path below is the
rolling alternative on Postgres. Do the 0.26.0 items first if you are coming from 0.24.x or 0.25.x
(postal address, channels in narrowed plans, include-mode forks); the plan lists them.

- **Postgres, from 0.24.x or 0.25.x: deploy twice.** Those binaries still delete from
  `envelope_correlations` when a run is deleted, so the pg 61 DROP must wait until no old revision
  serves.
  1. First deploy with `OPENWOP_PG_CONTRACT_GRANT=60`. The boot applies pg 60 and stops before 61,
     logging `pg_schema_contract_deferred`; `/readiness` reports `version` 0.26.1.
  2. When the old revision has stopped serving (`deploy.sh`'s guard waits
     `OPENWOP_CONTRACT_MIN_DAYS`, default 7 days, of healthy deploys), deploy again with
     `OPENWOP_PG_CONTRACT_GRANT=61` (or `all`). The boot applies pg 61.

  With `deploy.sh`'s migration guard you set nothing: it defers 61 on the first deploy, stamps the
  grant on the revision, and grants 61 on a later deploy of the same commit once pg 60 has aged.
  **Unset means `all`**: a plain deploy runs the DROP in its first boot, so stop every old instance
  first if you go that way.
- **SQLite** has no contract deferral; it drops the table in sqlite 62. A single-process install
  has no old revision serving, so nothing is needed.
- **From 0.26.0:** Postgres is already at 61. With the guard, the first 0.26.1 deploy stamps
  `OPENWOP_PG_CONTRACT_GRANT=61` and applies nothing.
- **Behaviour notes:** the signed-in app takes the Material 3 look by default (ADR 1267; set the
  `--app-*` tokens to re-brand it). Agency-only campaign reviews accept votes only from the
  client's named approver roles.
- **After upgrading:** `/readiness` reports `version` `0.26.1`.

## [0.26.0] — 2026-12-19

A MINOR release under ADR 0052. **Install this one:** it supersedes v0.25.1, which
was tagged but never published to the install repo, so an install on v0.24.0 jumps
straight here and must read "Upgrading from 0.24.0" below. It carries the Campaign
Studio build-out (about 100 PRs), core-shrink Wave 3 (core 29 → 28), journey mode in
the builder (ADR 1254) and a required postal address on marketing email (ADR 1249).
**No schema or app migrations** (sqlite 61, postgres 59, app migrations 27, all
unchanged). No route, env var or config key is removed or renamed.

> **Correction (2026-12-20, at the v0.26.1 cut): the paragraph above is wrong about migrations.**
> The tagged v0.26.0 code (99682a61f1) also carries sqlite 62–63 and postgres 60–61; pg 61 drops
> `envelope_correlations` (ADR 1008 P2). It is not rolling-safe from 0.24.x or 0.25.x, and it runs
> that DROP in one boot. **Skip it: upgrade to 0.26.1.** `releases.json` records the correction
> (ADR 1235 E3). The sections below also carry entries for PRs batched in after the cut; their
> repeated headings were folded at the same time, with no entry changed.

### Added

- **Journey mode in the workflow builder (ADR 1254 P0–P1, behind the `campaign-journeys`
  toggle, off by default).** Node card summaries and branch labels for every
  builder user; in journey mode, a journey wait, an Entry panel, journey versions and
  a "here now" overlay of how many runs sit at each step (#7012, #7013).

- **Launch later (ADR 1246 P2).** Under Go Live, pick a time to launch; schedule,
  change or cancel it, on the existing scheduler. A launch whose campaign is not ready
  at that time is skipped with the reason (#6961, #6963).

- **The campaign overview says what is next and why (ADR 1246 P3).** Every step that
  is not done carries one reason code; the overview shows the next step, the blocking
  launch checks still failing, and what has been decided so far (#6967, #6968).

- **Operator settings that advertise less than the host implements** (unset by
  default): `OPENWOP_EVAL_SUITE_WITHHOLD` and `OPENWOP_AGENT_DEPLOYMENT_STATES`, so the
  conformance suite can observe an unadvertised feature being refused (#6956).

- **Inbox retention, off until an operator turns it on (ADR 0566).** Two new knobs on the hourly retention sweep: `OPENWOP_NOTIFICATIONS_RETENTION_DAYS` deletes notifications older than N days (recommended 180), and `OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT` trims each person's inbox above N rows (recommended 2000), archived rows first, then read rows, never an unread one. A notification whose approval or step is still waiting is never deleted. Held tenants are skipped, every deletion is audited, and the retention dry run reports what would go. Both unset = nothing changes.
- **A funnel step test can keep each visitor in the same group as another step's test (EXP-04, part).** When starting a 50/50 split on a funnel step, you can choose another step that has a running split: a visitor who gets the challenger there gets the challenger here too. The page says that each step's result then measures both changes together. Existing splits are unchanged (ADR 0294 addition).
- **The page editor keeps unsaved changes in your browser (PAG-01, part).** Changes to a live page wait for Save, and used to be lost if the tab closed first. The editor now keeps them in the browser and, when you reopen the page, offers to restore or discard them. Restoring puts them back in the editor; nothing is saved until you press Save. Kept for seven days, on that browser only (ADR 0592 addition).
- **A production plan warns where it asks for more than it has (PRO-06, part).** The plan dialog now warns when in-house work needs skills the plan says the team lacks, when the items add up to more than the plan's total, when a milestone falls after the delivery date, when the delivery date has passed, and when the plan costs more than the campaign's whole budget. A plan with warnings can still be approved (ADR 0172 addition).
- **A form can end differently depending on an answer (FRM-03, part).** In the form editor, add up to ten endings: a rule on one question, a message, and an optional https link. After submitting, a visitor sees the first ending their answers meet, or the form's usual message. The link is shown as a Continue link; the form never navigates by itself (ADR 0330 addition).
- **A brief shows its ad angles against hook formats, with the gaps (GEN-10, part).** The intel workspace has a table of each angle by each hook format in use: how many hooks are written, how many are marked tested in the hook bank, and where there is none. A retired hook does not count as cover (ADR 0403 addition).
- **Two heat maps side by side, with the sample size on each (BEH-08, part).** The heat map view can set the selection beside another device, period or experiment version of the same page, and can now show one experiment version on its own. A side with too few page views is named and not drawn (ADR 0951 addition).
- **A knowledge document shows the campaign briefs that used it (KNO-12, part).** An open document lists the briefs whose generated messaging cited it, with links, and documents in the list carry a count. Pages, ads and emails are not tracked yet, and the screen says so (ADR 1250 addition).
- **The media library filters by tag and kind of file, and keeps saved filters (MED-05, part).** Pick a tag, pick images, videos, audio or documents, and save the combination under a name to use again. Saved filters are kept in the browser, per organization (ADR 0352 addition).
- **A pipeline stage says whether it means open, won or lost (CRM-05, part).** A deal moved onto a stage takes that stage's meaning. Before this, a deal was won or lost only when the stage's name contained the English word, so a renamed or non-English stage never closed a deal. Stages nobody has set behave as before (ADR 0008 addition).
- **A creative brief PDF can be written for the team, a contractor or an agency (PRO-05, part).** The contractor copy leaves out the messaging strategy and the reasons behind each direction; the agency copy leaves out the team's working notes. An outside copy of an unapproved brief says so (ADR 0353 addition).
- **A campaign page shows the change history of its ads (ADS-08, part).** Who published, changed the daily budget, paused or started each ad campaign, when, and the value before and after. The value before is what the previous recorded change left; where none exists it says "Not recorded" (ADR 0952 addition).
- **A custom role can vote for the agency on a client's changes, when named on that client (GOV-01, part).** On a client whose changes need both the client and the agency, an admin can name custom roles to cast the agency's vote beside owner, admin and editor. A named role must be able to respond to approvals and edit the client's work. Changing the list closes that client's open reviews. Default behaviour is unchanged.

- **Run a channel again for one persona (GEN-04, part).** The "Run again" dialog on a campaign's Create step can write the new draft for one of the brief's personas. This also fixes the generator's persona option, which named the persona by an internal id the model never saw; it now points at the persona's place in the brief's audience list. A persona that is not in the brief is refused before a run starts.

- **Ask for a retried channel draft to differ in one named way (GEN-06, part).** The "Run again" confirmation offers: simpler, shorter, more technical, more urgent, with proof, or another angle. The draft is still written from the brief and its approved message. "With proof" and "another angle" are new and are told to invent nothing.

- **Run one ended channel of a campaign again from the campaign page (AGT-03).** On the Create step, a channel whose run was rejected or stopped before approval has a "Run again" button. It asks first, then starts a new run of that channel from the brief; the new draft waits for review as before and the ended run is kept. Needs a role that can edit the client's work and start runs. One retry at a time per channel.

- **Check what a knowledge collection covers, and see the gaps (KNO-08, part).** On a collection's page, type the questions or claims a campaign will rely on, up to ten. Each is looked up the way a strict campaign draft looks things up and marked Covered, Thin or Not covered, with the documents it was found in. Thin and uncovered lines are listed as knowledge gaps. A line that could not be checked says so and is not counted as a gap. Nothing is saved.

- **A brief refuses another client's persona (PLT-02).** Saving a brief with a persona that belongs to a different client of the same workspace is now refused. Nothing leaked before (the persona was dropped when the brief was read), but the id was stored. A new test checks that a member of one client cannot reach another client's briefs, personas, brands, campaigns, knowledge search, media or AI reads.

- **The brief review checks claims against a source (CMP-02, part).** Validating a brief now warns when its proof points or value proposition have no knowledge collection to be checked against. In strict evidence mode a brief with no knowledge collection no longer validates: it is stopped at the review, where before it failed later during generation.

- **Brand change history you can read (BRD-12, part).** Each entry names the person who made the change instead of a user id, and says what changed in words: phrases added and removed, a value's before and after, how many rules a list had. Twenty entries show at a time with a button for more. A change of parent brand is now recorded.

- **See a channel draft's checks by name on the campaign page (GEN-05, part).** On the Create step, each drafted channel has a "Checks" button showing five named checks (claims, duplicates, reading level, length, brand), each with a state in words, the findings and the offending text. A check that did not run says "Not checked", never "Passed". The panel reports only; it does not stop an approval.

- **A campaign can have an owner (CMP-01, part).** The Plan step of a campaign shows who owns it. Someone who can edit the campaign picks the owner from the members of that campaign's client. The owner is a label: it grants no access and sends nothing. If the owner later leaves the client, the page says so. Erasing a person clears them as owner, and their data export lists the campaigns they own.

- **A buying stage on the brief (CMP-02, part).** A brief can name the buying stage its campaign speaks to. It overrides the stage on each persona for that campaign, and the copy is written for it. Changing it counts as a content change: the brief's version goes up and a validated brief returns to draft.

- **One switch to serve default versions everywhere (RTE-07).** On the Experiments page, a client can return every public page and funnel to its default version from the next visit, and resume later. Tests stay running and pick up with the same assignments. Tests on journeys and email sends are not affected.

- **A new brief starts with the client's usual brand and personas (CMP-09, part).** The new-brief dialog pre-ticks the brand and personas the client's latest brief used (or the client's only brand when there is no brief yet). Each can be unticked before creating.

- **Variant sets say which variants are too alike (CRV-11, part).** Each saved version of a campaign's variant set is now scored, and the Variants section names every group of variants an ad platform is likely to treat as one ad, marks them on the board, and says what was compared (wording; images are not compared yet).

- **Forms hold submissions sent too fast to be a person (FRM-06).** Public forms now carry an invisible timer. A submission sent within two seconds of the form opening is held for review (kept, releasable, same thank-you), with nothing for the visitor to solve. A new per-form option also holds submissions that arrive without the timer. `OPENWOP_FORMS_MIN_FILL_MS` sets the minimum.

- **A test with a broken traffic split is stopped, not just labelled (EXP-09, part).** The new schedulable `experiments.split-watch` workflow stops a client's running Decide tests whose split no longer matches the plan, so visitors see the page's own content again. The experiment page says it was stopped automatically, when, and on what visitor counts.

- **A client change can be sent for review with a due time (GOV-05, part).** Approvers are reminded before it, and if it passes with no decision the client's owners and admins are told. A due time never approves or rejects anything. The Operations page shows the due time on a change in review and marks it overdue.

- **Knowledge documents can have a review date and an expiry date (KNO-10, part).** Past its expiry date a document is left out of search and of everything generated from the collection; it is kept, and clearing the date brings it back. A review date only warns. The knowledge page marks each such document and lists them above the documents.

- **Heat maps show where the first screen ends (BEH-02, part).** The scroll view says how far down the page the first screen ends on average, what share of page views went further, and the same per device; the click map draws it as a dashed line. It is measured from page views recorded after this release and shown once enough have reported it.

- **A page test's time estimate can use the page's measured traffic (EXP-05, part).** While planning a test on a page, the experiment page shows how many new visitors a day the page has had over the last 14 days and offers that figure for the estimate. Each visitor who allowed analytics is counted once; nothing is filled in until you ask.

- **Check a draft against a brand (BRD-05, part).** A brand's row has a new "Check a draft" button. Paste a piece of copy, optionally choose a channel, and the dialog shows whether it passes, its score, the text with every match marked, and one line per broken rule: a banned phrase (the brand's own or a parent brand's), a phrase the voice or the channel avoids, words too casual for the brand's formality, or text past the channel's length limit. For an avoided phrase it lists the brand's own sample phrases to use instead. Nothing is saved, and the check does not judge tone or accuracy. New route `POST /host/openwop-app/brand/brands/:brandId/check`; each issue in the brand compliance report now also carries its rule, phrase and text offsets (additive) (ADR 0354 addition).

- **A published email sequence keeps what it planned (LIF-14, part).** When an AI-drafted email sequence is published, each draft campaign now keeps its place in the sequence, the delay the draft planned, every subject line it drafted, its preview text and its call to action. The email page shows them on the campaign's row ("Email 2 of 3. Planned for 3 days after email 1.") and, while the campaign is a draft, lets you put another drafted subject line on the template. Before this, only the first subject line and the body survived. The plan is a record: nothing is scheduled, and each email is still sent by a person. Sequences published earlier have no plan (ADR 0162 addition).

- **A production plan shows who and which vendors back each route (PRO-03, part).** In a production plan, each asset now lists the people the plan suggests (name, role and reason), the skills that match, what is missing, and the vendors it matched (name, type and reason). A warning appears when an in-house route names no one, or an outside route matched no vendor on file. The names and reasons are the plan's own; a vendor is always one from the directory, and a person's name is not checked against the team (ADR 0172 addition).

- **Generated copy is checked for stock phrases (GEN-11, part).** The quality report on generated channel copy now names stock phrases from a maintained list ("game changer", "in today's fast-paced world", "look no further" and about thirty more) with how often each occurs. It is a warning worth 2 points a phrase and 10 at most, so it never fails a draft by itself. When variants are near-duplicates, the report now also says how many are really distinct ("only 2 of 4"). English only. Channels pack 1.23.0 (ADR 0355 addition).

- **A returning funnel visitor is offered the step they left (FUN-03, part).** Opening a funnel's entry link again now shows "You were on step 3 of 5 last time" with a button to continue from there and one to start again. The place is kept in the visitor's own browser for 30 days, only when their consent choice allows device storage, and is never sent to the server. It is an offer: the entry step still opens first.
- **Edit a media file's tags and marketing details (Campaign Studio MED-01,
  part).** The library stored a product, SKU, angle, background, industry and use
  case for each file, and campaign image selection reads them, but only the API
  could set them and tags could not be changed at all. Every file in the Media
  library now has an "Edit tags and details" action. Saving keeps the details the
  dialog does not show (linked product, shot role, personas, palette).

- **A tracking check on the Analytics page (Campaign Studio ANL-06, part).** "Run
  the check" shows, for the chosen client, whether a page view, a form submission
  and a purchase have each arrived, when the last one did, and what to try when
  one has not. Form submissions and purchases are the ones the server records, so
  a browser cannot fake them. Ad platform events are not checked here.

- **A screen to connect the email bounce and complaint webhook (Campaign Studio
  LIF-07, part).** The Email page has a "Bounce and complaint webhook" section. It
  says when none is connected, takes the provider (SendGrid, Postmark or Amazon
  SES) and the value its deliveries are verified with, and shows the address to
  give the provider. Before this, connecting one took an API call.

- **Page templates by goal and industry (Campaign Studio PAG-06).** "Start from a
  template" on the Pages screen opens a library of eight starting layouts, filtered
  by goal (collect leads, sell, event sign-up, waitlist) and industry. Each shows its
  sections in order; using one creates a draft with placeholder text in brackets.
  Templates hold no invented quotes, figures or logos. Template text is in English.

- **A custom domain serves its own sitemap and robots file (Campaign Studio
  PAG-09, part).** `/sitemap.xml` and `/robots.txt` were a 404 on a bound customer
  domain. They now answer: the sitemap lists every published, indexable page at the
  address the domain serves it (`/`, `/pricing`, `/p/<slug>`, `/blog/<slug>`), and
  the robots file allows crawling and names that domain's sitemap. Neither names an
  app URL. The platform-origin reads are unchanged.

- **Edit a brand's visual rules (Campaign Studio BRD-01, part).** The rules the ad
  renderer enforces (where the logo may sit and how small it may get, the allowed
  text and background colours, the allowed fonts, a required disclaimer) could be
  set only through the API. Each brand on the Brand page now has a "Visual rules"
  editor. It refuses, with a reason, anything the server would silently drop: a
  malformed colour, a font with CSS characters, a logo area off the canvas.
  Changing the rules still needs the same authority as changing a brand's
  governance.

- **A tutorial for the rest of a campaign's life (Campaign Studio PLT-18, part).**
  Guidance stopped once a brief existed. "Campaign Studio: Review, Launch and
  Measure" covers reading the six campaign steps, deciding what is waiting, the
  launch checklist and what launching does and does not publish, reading results
  against the goal, and recovering from a rejected draft, a paused campaign or a
  run that ended early. It is written guidance, with no "Show me" walkthrough.

- **A campaign shows what its AI work has cost so far (Campaign Studio AGT-02, part).**
  The campaign page's run list now carries one line, "AI cost so far", summed from
  the cost each finished run recorded, and the cost beside each finished run. It
  says what the figure leaves out: runs still going, finished runs with no recorded
  cost, and older runs past the list's limit (the figure is then a minimum). No
  recorded cost reads "not recorded yet", never $0.

- **A contact created by a form says where it came from (Campaign Studio FRM-05 /
  CRM-01, part).** The new contact's lead source is set from the visit: its
  `utm_source` (with the medium), else the referring site's host, else the form's
  title. Tags are cleaned and bounded, and a referrer's path and query are never
  stored. An existing contact's source is not rewritten by a later submission.

- **Heat maps rate each section's attention (Campaign Studio BEH-03, part).** The
  attention table now labels each section hot, warm or cold beside its average
  seconds, comparing it with the section held longest on that page, and lists the
  sections on the page with no time recorded. The levels rank sections within one
  page; they are not a benchmark, and the table says so.

- **An erasure receipt says what happened in each system (Campaign Studio PLT-12,
  part).** The erasure result now carries one line per data store: rows deleted or
  scrubbed, nothing found, ran without reporting a count, failed, timed out, never
  ran, or not part of this build. The consent page lists them under the receipt. A
  store that reports no count reads "ran", never "erased".

- **Funnel analytics can be read for a period (Campaign Studio FUN-07, part).** The
  funnel page's analytics has a period picker: all time, or the last 7, 30 or 90
  days. A period counts the visitors who first reached each step in it, with their
  completions, and the orders placed in it, and the page says so. The stats read
  takes `?days=7|30|90`; any other value is refused.

- **A launch estimate on the campaign Launch step (Campaign Studio CMP-08, part).**
  Before anything is generated, the page lists what each channel will create, how
  many AI steps draft it, and a floor for the AI cost ("at least"), with the
  assumption behind it. An unknown figure reads "unknown", never $0.

- **Export buttons on the CRM lists (Campaign Studio CRM-12, part).** Contacts,
  Companies, Deals and Tasks each have "Export CSV", which downloads the file the
  server builds. The export routes existed but no screen called them.

- **A control for the brand's "hold ads for approval" rule (Campaign Studio BRD-06,
  part).** The brand editor can now set when an ad waits for approval on brand
  compliance: never, when it uses a banned phrase, or when its score is below a
  number. Until now the rule could only be set through the API. It covers ads only.

- **Growth interests on the profile (Campaign Studio PRO-01, PRO-07 part).** The
  profile page has a "Growth interests" field for the skills a person wants to
  build, and the team directory shows them on each card. The API already accepted
  them and staffing already preferred them; no screen could set them.

- **Vendor contact details and past work in the vendor directory (Campaign Studio
  PRO-02, part).** The vendor form takes a contact email, a website and past work
  (one project per line), and the directory table shows them. The API already
  stored these; the page never showed or set them.

- **Edit a client memory note in place (Campaign Studio AGT-15).** A note in a
  client's memory can be edited instead of deleted and rewritten. It keeps its id
  and creation date, the editor becomes its author, and a note someone else
  changed meanwhile is refused instead of overwritten. Notes the agents inferred
  are not editable.

- **A time limit on page-experiment assignment (Campaign Studio RTE-08).** A public
  page no longer waits on a slow experiment, consent or snapshot read. Past the
  limit (`OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS`, default 800, held to 50–5000) the
  visitor gets the published page and no experiment exposure is recorded for that view.

- **AI answer engines as a traffic channel (Campaign Studio ANL-15).** The analytics
  page shows page views that arrived from an AI assistant (ChatGPT, Perplexity,
  Claude, Gemini, Copilot and others on a maintained list), by engine. A visit is
  recognised by its referrer host or by the source tag the engine itself adds.

- **A funnel checkout cannot open two orders for one cart (Campaign Studio COM-02,
  part).** The funnel's payment step now sends an idempotency key, as the storefront
  does. A retry of the same cart returns the same order; a changed product, add-on
  or buyer starts a new one. "Already being placed" is said as that, not as a
  failed payment.

- **Share a creative brief from the brief (Campaign Studio CRV-04, part).** An
  approved brief has a "Share this brief" panel that creates a share link. The link
  expires in 30 days unless another period, or "Never", is chosen on purpose.
  Until now a brief could only be shared from the Sharing page.

- **Get told when a form gets a response (Campaign Studio FRM-11).** A form can
  notify its creator in the app for each new response. Off by default, per form.
  The notification names the form and links to it, and never includes the answers.

- **Knowledge search shows where each passage comes from (Campaign Studio KNO-05).**
  A search result names the section and, for a PDF, the page the passage sits on,
  and has an "Open document" button.

- **A changed test plan is noticed (Campaign Studio EXP-06).** When experiment results
  are read, the locked plan's fingerprint is checked again. If the plan or the traffic
  split was changed after the lock, the results page shows a warning.

- **Arrange the mood board (Campaign Studio CRV-03).** Each image on a creative
  brief's mood board has "move earlier" and "move later" buttons, usable from the
  keyboard, and the new place is announced.

- **Coupons can be switched off and back on (COM-01, part).** The pricing tab has a switch on each coupon. An off coupon stops working for new orders at once and stays listed, marked "off" in words; orders already placed keep their discount. Switching on is refused while another active coupon uses the same code. New route: `PATCH /host/openwop-app/commerce/orgs/:orgId/coupons/:couponId`, which accepts `active` only.

- **Booking gaps can be set on the booking form (ENG-01, part).** "Gap before" and "Gap after" keep time free around each meeting; until now they could be set only through the API. An edit sends a gap only when it was moved, a value set elsewhere is shown as it is, and a link with gaps says so in the list. Frontend only.

- **A published client report can be sent and withdrawn from the reports screen (ANL-14, part).** "Send to client" gives each active client contact a link and says who was emailed and who was not, with a copy button for each link. "Withdraw" asks first, then stops every client link to that report. The server routes existed (ADR 0957 P2); no screen called them. Frontend only.

- **The media library uploads several files at once (MED-02, part).** Choose up to 20 files; each one ends as added, already in the library, or failed with the server's reason, and a failed file can be retried alone. Uploads now go through the bulk route, so an identical file is not stored twice and tags are read from the file name. Frontend only.

- **A production plan shows its whole estimate (PRO-04, part).** The plan view now shows the total cost range, the delivery date, the milestones, what the estimate rests on, and a confidence level. Confidence is shown as low, with the reason, when an item has no cost or the plan has no total, whatever rating the plan gave itself. Frontend only.

- **The experiment list can be searched and filtered (EXP-20, part).** Search reads each test's name and hypothesis, and a filter narrows the list to not started, running, finished, promoted, rolled back or abandoned. The count says how many are shown, and a search that matches nothing says so. Frontend only.

- **CRM has a Duplicates tab (CRM-06, part).** It finds contacts that share an email address, shows them side by side, lets you choose which one to keep, and merges the rest into it after a confirmation that names them. Each merge made there has an Undo. The find, merge and undo routes already existed; no screen used them. Frontend only.

- **A playbook version can be published from the playbooks screen (PLT-03, part).** "Review draft" shows the draft's title, change note, last save and what it holds; "Publish version" freezes it as a new version after a confirmation. Publishing changes no client: a version reaches clients only through an approved rollout. The route existed; no screen called it. Frontend only.

- **Budget splits can be compared beside a goal plan (INT-05, part).** Under a plan in Campaign Intelligence, "Compare other splits" moves a share of one platform's budget to another and lists up to four such splits with the conversions expected and the change from the plan. Nothing is saved or sent to a platform. The server already answered these; no screen asked. Frontend only.

- **Upload many knowledge files at once (Campaign Studio KNO-01).** The knowledge
  base file picker takes up to 50 files in one go. Each file shows its own status
  (waiting, uploading, added or failed with the reason), and a failed file can be
  retried on its own.

- **Typical time per funnel step (Campaign Studio ANL-04).** Funnel statistics show
  how long a step typically takes, from a visitor's first view to completing it, as
  a range (for example 30–60 s). Under five timed completions it says there are too
  few to tell.

- **Live visitor count (Campaign Studio ANL-13).** The analytics page can show how
  many visitors were active in the last five minutes, refreshed every 30 seconds
  while turned on. Visitors who declined tracking are not counted.

- **An uploaded file can be marked as AI-made in the media library (MED-07, part).** A new button on each asset records the mark after a confirmation that says it is permanent and what it changes at publish. AI-made assets, marked or generated here, now carry an "AI-made" chip. The server already accepted the mark; no screen set it. Frontend only.

- **A brand's parent can be chosen in the brand editor, with the rules it inherits shown (BRD-09, part).** The editor lists the parent chain's banned and avoid phrases, each with the brand it comes from, and says that voice, positioning and visual rules are not inherited. The server already stored a parent and applied its phrases; no screen set one. Frontend only.

- **Campaign Intelligence has a Tagged links tab (ADR 0956 D5).** Build a link
  with UTM tags and see what breaks your naming rules before you copy it, view
  and edit those rules, check up to 100 existing links at once, and manage
  aliases for campaign names that went out wrong. People who cannot edit the
  organization see the rules and aliases with the reason. The `utm-policy` and
  `utm-aliases` reads now also return `canEdit`. Two fixes came with it: an
  alias for a campaign name of 40 or more characters was saved as a redaction
  marker (and one over 200 was cut short), so it matched nothing; it is now
  stored exactly, or refused. Allowed values that differ only in capitals are no
  longer kept twice. An alias saved as `[REDACTED:secret-shaped]` before this
  release should be removed and added again.
  A campaign brief no longer puts that marker on its links either: a long campaign
  name is kept, and one over 120 characters is refused.

- **Knowledge documents have folders and tags, and search can be limited to them
  (ADR 1250).** A document can have one folder and tags for product, industry,
  persona, type and campaign. Set them when you add a document, or edit them later
  on one document or on up to 200 at once. Filters on the Knowledge Base page narrow
  both the document list and the search. The filter is applied before results are
  ranked, so a filtered search returns the best passages inside it. Changing a folder
  or tag does not index the document again and works while a collection is being
  reindexed. Existing documents need no migration. New routes: `PATCH
  …/documents/:documentId` and `POST …/documents/labels`. `feature.kb.nodes` 1.4.0
  adds optional `folder` and `tags` inputs to its search and rag nodes.

- **Funnels find routing mistakes before launch (Campaign Studio FUN-06).** A funnel
  whose saved routing has a step no visitor can reach, or a loop no visitor can leave,
  can no longer be published: the refusal names each step. The funnel page lists the
  same problems before you press Publish, and warns about a rule that is never used.
  A draft may still be saved with a mistake in it.
  **Upgrade note:** a funnel that is already live stays live. If its routing has one of
  these mistakes, its page now says so, and publishing it again is refused until fixed.

- **Funnel test run (Campaign Studio FUN-12).** On a funnel's page, describe one
  visitor (their link tags, and whether they accept or decline each deciding step) and
  see the path they would take, with the rule that sent them to each step. It runs the
  funnel as saved, draft or live, with the same routing a real visitor gets. Nothing is
  recorded, and a visitor who would go round for ever is named at the step where the
  loop closes.

- **Four more checks before a page is published (Campaign Studio PAG-12).** The
  checklist shown before Publish now warns about a button that has words and no
  link, a button that links to a page of this workspace that is not published or
  does not exist, and a form section whose form is a draft or no longer exists
  (visitors would see no form). It also says when visits to the page will not be
  counted because Analytics is off for the workspace. Each names its section where
  there is one. All are warnings; none stops a publish.

- **Duplicate a funnel (Campaign Studio FUN-10, part).** The funnels list has a
  Duplicate action that makes a draft copy in the same workspace and opens it. The
  copy keeps the steps, their pages and names, the routing rules, offers, the
  campaign and the finish button. It does not keep step experiments, the published
  state or the primary domain, and every step gets a new id so the copy's visits
  are never counted against the original.

- **Experiment results say when the test lost (Campaign Studio EXP-08, part).** When
  the original beats every variant, the result now reads as a loss instead of
  "variant control wins", and each row is marked Winner or Lost. The results table
  also shows relative lift (the difference as a share of the original's rate) beside
  the difference in points.

- **Campaign start and end dates (Campaign Studio CMP-01, part).** A campaign can
  carry a planned start date, an end date, or both, set on the Plan step under the
  goal. They are planning dates: nothing starts or stops on them, and the panel says
  so. The campaign update route accepts `schedule` (`{ startDate, endDate }` as
  `YYYY-MM-DD`, or `null` to clear).

- **Personas record proof needs and their own words (Campaign Studio CMP-04).** A
  persona has two new lists: what the person needs to see before believing a claim,
  and the words they use for the problem. Both are edited in the persona form and
  are given to the model with the rest of the audience when messaging and channel
  copy are written. A persona saved earlier simply has neither.

- **A visual brief names its subject and its exact size, and its palette can be
  edited (Campaign Studio CRV-01).** A brief had a scene but no place for who or what
  the picture is of, a platform and format but no pixel size, and a palette that was
  shown and could not be changed. There is now a Subject field, a width and height in
  pixels (both or neither, 16 to 16384), and a palette you can type. The subject is in
  the version history, the PDF and the reel prompt.

- **A web page in a knowledge collection shows when it was read and can be checked
  again (Campaign Studio KNO-02).** A page added by address was read once and then
  never again, with nothing on screen to say how old the copy was. Each web-page
  document now shows the date its text was read. "Check the page again" reads the
  address once more: if the page is the same, only the checked date moves; if it
  changed, the document takes the new text under the same id and title. A page that
  cannot be read leaves the stored copy as it was. New route
  `POST /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/refresh`
  (`workspace:write`).

- **An experiment plan says how long it would take (Campaign Studio EXP-15, part).**
  The plan showed how many visitors each variant needs and nothing about whether the
  page gets that many. Enter the page's visitors a day and the plan now shows the
  days it would take and what to do: run it (up to 28 days), make it simpler (fewer
  variants, a larger expected lift or a busier page), or use customer research when
  no test would fit. The figure is typed by the planner and not saved; it is advice
  and does not block locking the plan. `GET …/experiments/orgs/:orgId/power` returns
  a `feasibility` block when given `dailyUnits`.

- **Forms have phone and date fields (Campaign Studio FRM-01, part).** A form could
  ask for a phone number or a date only as free text, so nothing checked either and
  a phone showed the letter keyboard on a mobile. Two new field types: **Phone**
  (an optional `+`, then 5 to 15 digits with spaces, dots, hyphens or brackets;
  the shape only, no country rules) and **Date** (a real calendar day, stored
  `YYYY-MM-DD`). Both are checked in the browser and again on the server, with the
  same rule.

- **Contact and company import can be previewed (Campaign Studio CRM-12, part).**
  `POST /host/openwop-app/crm/orgs/:orgId/import` takes `dryRun: true`. The rows go
  through the same mapping, duplicate, limit and custom-field checks, and nothing is
  written: no record, no email claim and no `imported` event. The answer carries one
  verdict per row (`create`, `skip` or `error` with the reason), including an email
  that already belongs to a contact or appears twice in the file. API only: there
  is no upload screen yet.

- **Results import checks a file before saving it (Campaign Studio INT-01).** The
  import dialog took pasted text and saved it in one step, so a wrong column match
  was found only afterwards, in the totals. It now takes a file (or a paste), offers
  the nine platform export formats, and has a Check step that shows new rows, rows
  that would replace stored ones, rows that would be skipped and why, which column
  was read as which field, and which columns were not used. Nothing is saved until
  Import, and any change clears the check. The check is the import itself run with
  `dryRun: true` on `POST /host/openwop-app/campaign-connectors/import`.

- **Removing an ad platform connection tells the workspace admins (Campaign Studio
  PLT-14, part).** When a Meta, Google, TikTok or LinkedIn ads connection was
  revoked, ad results stopped updating and the only sign was a "last attempt
  failed" line on the Campaign Performance page. The admins now get one notice
  naming the platform and how many client workspaces pull its results, with a link
  to Connections. It says results may stop, not that they have: another connection
  of the same platform may still serve the sync.

- **An experiment plan cannot be locked without a hypothesis (Campaign Studio
  EXP-01, part).** An experiment now carries a `rationale` (`evidence`, `change`,
  `audience`, optional `expectedEffect`) beside its one-line hypothesis. Locking a
  Decide plan is refused with 400 `hypothesis_incomplete` (the body lists the
  missing fields) until the hypothesis, evidence, change and audience are written.
  The experiment page has a Hypothesis section above the plan and holds the Lock
  button until they are saved; once locked they are frozen with the plan. The
  `create-draft` and `update-draft` nodes take `rationale`. **Upgrade note:** a
  draft made before this must have the four fields filled in before it can be
  locked, by a person or an agent. Locked and running experiments are unaffected.

### Changed

- **The dead `envelope_correlations` table is retired (ADR 1008 P1).** Nothing has written it since the AI envelope was deleted (ADR 1007). Its storage methods and run-deletion cascades are gone. SQLite schema 62 drops the table. Postgres schema 60 is a marker, and Postgres schema 61 drops the table; the deploy's migration guard runs 61 only after 60 has been live and healthy for a week (SQLite 63 is its lockstep no-op). No operator action.
- **A budget plan gives a likely range, and its confidence no longer adds days across platforms (INT-04, part).** The goal planner shows what the same split would produce at each platform's worst and best recorded week. Confidence now rests on each platform's own days of history weighted by budget, so a plan across several thin platforms can read lower than before (ADR 0357 addition).
- **Older page and funnel tests show no verdict while running (EXP-07).** The "significant" label and z-score on page tests and funnel step tests are valid only when read once, at the end. They are now hidden while a test runs and appear when it is stopped. Visitors, conversions and rates are still shown throughout.
- **The gate reports every failed static check in one run (ADR 1252).** It used to stop
  at the first one, so a batch with four such problems took four restarts. It now runs
  them all, lists every failure, and stops before the suites
  (`OPENWOP_CI_STATICS_KEEP_GOING=0` restores the old behaviour). Under the gate, the test
  files a change touched run first, so a real failure shows early; only the order
  changes, not which tests run or what counts as green. The merge train now
  gives the app's own packs a new version when two PRs in it claimed the same one. Authors
  still bump every pack they change. A red backend suite no longer hides the frontend
  suite: the gate runs it anyway and prints its result (`OPENWOP_CI_SUITES_KEEP_GOING=0`
  restores the old stop).
- **The visitor consent banner names heat maps, and the consent settings page says whether regions are applied (PLT-10).** The banner's analytics description now says that, on some pages, where people click and how far they scroll is counted (four locales). The settings page says when the server is not told a visitor's country, in which case every visitor is asked whatever the region list says. No consent rule changed.

- **A heat map is no longer drawn from a handful of visits (Campaign Studio BEH-18,
  part).** A page with fewer than 30 page views in the chosen period and device used
  to get a full click, scroll and attention map, so one visitor's clicks read as
  "where people click". The map is now held back until there are 30: the screen says
  how many page views there are and how many a map needs, and the API returns the
  counts without the click squares, scroll reach or attention.

- **A visual brief needs two creative directions, each with a reason, before it can
  be approved (Campaign Studio CRV-02, part).** A brief could be approved, and so
  shared outside the workspace, with one direction or none, and a missing direction
  was only a suggestion. Approval is now refused until there are at least two and
  each has a reason; the refusal names what is missing, and the editor says so while
  you type. Briefs already approved stay approved. A brief in review with fewer than
  two reasoned directions cannot be approved until they are added.

- **Core shrinks 29 → 28 features (core-shrink Wave 3, ADR 1241 P5).** `channels`
  leaves core for a new sellable `team-collaboration` bundle ("Collaboration")
  (#6960). The default distribution still composes it. See "Upgrading".

- Release and gate tooling (no runtime change): the entry budget drops to 131.0 kB
  (#6965); a new test file must name the break only it catches (#6973); ADR 1253
  stage timing, a heavy-slot watchdog and shadow measurements (#6980, #6983, #6984,
  #6986, #6990); test pruning and timeouts (#6962, #6971, #6981, #7000); the
  ADR 1242 P3 record (#6957).

- **Older page and funnel tests show no verdict while running (EXP-07).** The "significant" label and z-score on page tests and funnel step tests are valid only when read once, at the end. They are now hidden while a test runs and appear when it is stopped. Visitors, conversions and rates are still shown throughout.

- **The gate reports every failed static check in one run (ADR 1252).** It used to stop
  at the first one, so a batch with four such problems took four restarts. It now runs
  them all, lists every failure, and stops before the suites
  (`OPENWOP_CI_STATICS_KEEP_GOING=0` restores the old behaviour). Under the gate, the test
  files a change touched run first, so a real failure shows early; only the order
  changes, not which tests run or what counts as green. The merge train now
  gives the app's own packs a new version when two PRs in it claimed the same one. Authors
  still bump every pack they change. A red backend suite no longer hides the frontend
  suite: the gate runs it anyway and prints its result (`OPENWOP_CI_SUITES_KEEP_GOING=0`
  restores the old stop).

- **The visitor consent banner names heat maps, and the consent settings page says whether regions are applied (PLT-10).** The banner's analytics description now says that, on some pages, where people click and how far they scroll is counted (four locales). The settings page says when the server is not told a visitor's country, in which case every visitor is asked whatever the region list says. No consent rule changed.

- **A heat map is no longer drawn from a handful of visits (Campaign Studio BEH-18,
  part).** A page with fewer than 30 page views in the chosen period and device used
  to get a full click, scroll and attention map, so one visitor's clicks read as
  "where people click". The map is now held back until there are 30: the screen says
  how many page views there are and how many a map needs, and the API returns the
  counts without the click squares, scroll reach or attention.

- **A visual brief needs two creative directions, each with a reason, before it can
  be approved (Campaign Studio CRV-02, part).** A brief could be approved, and so
  shared outside the workspace, with one direction or none, and a missing direction
  was only a suggestion. Approval is now refused until there are at least two and
  each has a reason; the refusal names what is missing, and the editor says so while
  you type. Briefs already approved stay approved. A brief in review with fewer than
  two reasoned directions cannot be approved until they are added.

- **Bots and automation are left out of analytics, and counted (Campaign Studio
  ANL-16, part).** Heat maps already refused crawlers, AI fetchers, HTTP libraries
  and automated browsers; the main event intake did not, so they counted as
  pageviews, visitors and experiment units. The public beacon now answers such a
  post `202 {recorded:false, reason:"automated"}`, records nothing, and adds one to
  that day's count. The Analytics page says how many were left out, and the summary
  response carries `excludedAutomated`. **Upgrade note:** a server-side script that
  posts events to the public beacon with a library user agent (curl, Python, Node
  libraries) or with none is now treated as automated and not recorded.

- **Every marketing email shows your postal address, or is not sent (ADR 1249).**
  Set it on the Email page, beside the sender address. **Until an admin does, campaigns,
  test sends, journeys and other workflow marketing emails are refused**: campaigns
  answer 501 and workflow sends fail with `email_postal_address_missing`. After
  upgrading, set it for each organization that sends marketing email. Everyone who gets
  one can read the address. Transactional email is unchanged.

### Fixed

- **A generated landing page keeps its search description (GEN-02, part).** The description written with a landing page draft was dropped when the draft page was created. It is now stored on the page's search settings, only when the page is still a draft with no settings of its own, so a rerun never replaces a person's edit.
- **Posts for X count links the way X does (SOC-01, part).** X counts every link as 23 characters. A post with short links could pass the length check and still be too long on X, and one with a long link could be cut when it fitted. The check, the quality report and the last-resort cut now use X's count, and a cut never leaves part of a link.

- **Platform limits count hashtags and button text (Campaign Studio GEN-03, part).**
  A generated social post is now measured as it is published: its text plus the
  hashtag line under it. A post that is over only because of its hashtags loses
  tags from the end and keeps its text; the text is cut only when no tag is left.
  An ad's button text is capped at 30 characters on every platform set, including
  platforms the app has no other limits for. Both follow the existing rule:
  regenerate once, then fit and flag on the draft.
- **A draft written without the brand says so (Campaign Studio BRD-04, part).** When a
  brief names a brand and a channel draft is generated without its voice (the Brand
  feature is off, the brand is not found for that client, or loading it failed), or
  the finished draft could not be checked against the brand's rules, the draft and
  its quality report now carry a warning with the reason. Before, the copy was
  written without the brand and nothing was shown.
- **Competitor names and tested hooks reach the channel prompt as data (Campaign
  Studio AGT-14, part).** Both were written straight into the instructions a model
  reads when it drafts channel copy, so a competitor "name" could carry a command.
  They now sit inside the same untrusted-content fence as knowledge and customer
  quotes, with forged fence markers neutralised. A persona id that is not an id is
  refused before any model call.

- **A revision that was ever published is never pruned (ADR 1254 §3.0).** A run
  pinned to a superseded published revision, such as one in a multi-day journey wait,
  could lose its definition on a busy editing day (#7011).

- `/example-data` no longer scrolls sideways at phone width (#6958).

- **A generated landing page keeps its search description (GEN-02, part).** The description written with a landing page draft was dropped when the draft page was created. It is now stored on the page's search settings, only when the page is still a draft with no settings of its own, so a rerun never replaces a person's edit.

- **Posts for X count links the way X does (SOC-01, part).** X counts every link as 23 characters. A post with short links could pass the length check and still be too long on X, and one with a long link could be cut when it fitted. The check, the quality report and the last-resort cut now use X's count, and a cut never leaves part of a link.

- **Platform limits count hashtags and button text (Campaign Studio GEN-03, part).**
  A generated social post is now measured as it is published: its text plus the
  hashtag line under it. A post that is over only because of its hashtags loses
  tags from the end and keeps its text; the text is cut only when no tag is left.
  An ad's button text is capped at 30 characters on every platform set, including
  platforms the app has no other limits for. Both follow the existing rule:
  regenerate once, then fit and flag on the draft.

- **A draft written without the brand says so (Campaign Studio BRD-04, part).** When a
  brief names a brand and a channel draft is generated without its voice (the Brand
  feature is off, the brand is not found for that client, or loading it failed), or
  the finished draft could not be checked against the brand's rules, the draft and
  its quality report now carry a warning with the reason. Before, the copy was
  written without the brand and nothing was shown.

- **Competitor names and tested hooks reach the channel prompt as data (Campaign
  Studio AGT-14, part).** Both were written straight into the instructions a model
  reads when it drafts channel copy, so a competitor "name" could carry a command.
  They now sit inside the same untrusted-content fence as knowledge and customer
  quotes, with forged fence markers neutralised. A persona id that is not an id is
  refused before any model call.

- **Brand scoring no longer borrows another persona's rule (Campaign Studio BRD-03).**
  Content was scored against the first rule listed for its channel, even one written
  for a different persona, and the brand voice prompt fell back the same way. Both now
  use the named persona's rule, else the channel's general rule, else none.

- **The workflow cost estimate missed AI steps that take their model as an input.**
  A step whose provider and model are bound to a run parameter, as in every
  campaign channel workflow, was not counted, so those workflows showed no AI cost
  floor in the builder. They are counted now.

- **An erased customer's saved card stays erased (ADR 0296).** When Stripe sent a payment
  again after the customer was erased or their contact deleted, the saved payment method
  came back. The customer's request to save it is now withdrawn with it.
  A one-click order made while its customer is being erased no longer copies the erased
  visit from the order before it (ADR 0956).

- **An emptied field on a visual brief now stays empty.** Clearing the composition,
  camera angle, lighting, message or palette and saving brought the old value back,
  because an empty field was treated as "not sent". A field sent empty is now cleared.

- **Attribution no longer shows a figure nobody reported as 0 (Campaign Studio
  ANL-17, part).** A campaign whose ad platform reports no revenue or no conversions
  showed 0 for both, a return on spend of 0, and a cost per result of 0 when there
  was no spend data at all. Those figures are now empty in the API (`null`) and read
  "Not reported" or a dash on screen. A reported zero is still a zero.

#### Upgrading from 0.24.0 (or 0.25.x)

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs 0.24.0`
  gives one step, 0.24.0 → 0.26.0: back up the database and object store (rollback
  is a restore, not a downgrade); the schema permits 0.24.0 instances during the
  0.26.0 migrations; complete the configuration items below before deploying; start
  0.26.0 (migrations replay on boot: sqlite 61 → 61, postgres 59 → 59, app 27 → 27);
  check `/readiness` reports version 0.26.0. From 0.25.1 it is the same single step
  with only the 0.26.0 items.
- **From 0.24.0, do v0.25.0's and v0.25.1's items first.** They are listed under
  "Upgrading from 0.24.x" in 0.25.0 and 0.25.1 below, and `upgrade-plan` prints all of
  them. The ones that stop things: marketing email needs a public https base URL
  (0.25.0); a run-child write for a deleted run is refused; and, if you narrow
  `OPENWOP_BILLING_PLAN_FEATURES`, the features that left core in Waves 1 and 2 must
  be added to the plans that keep them.
- **Breaking: marketing email needs a postal address (ADR 1249).** Upgrading stops
  all marketing email until an admin sets a postal address for each organization that
  sends it (Email page, beside the sender address). Until then campaigns answer 501
  with `field: postalAddress`, and journeys, workflows and test sends fail with
  `email_postal_address_missing`. Every recipient sees the address. Transactional
  email is unchanged. Set it before, or right after, the deploy.
- **If you narrow `OPENWOP_BILLING_PLAN_FEATURES`:** add `channels`, or
  `bundle:team-collaboration`, to every plan whose workspaces should keep channels.
  Without it those workspaces lose channels. (The reference install gave `free`
  "channels", and `pro` and `team` "bundle:team-collaboration".)
- **Forks with an include-mode distribution manifest:** `channels` is no longer core;
  select it or the `team-collaboration` bundle if you need it. The default
  distribution excludes nothing and is unchanged.
- **Behaviour to expect, no action needed:** public form submissions sent within two
  seconds of the form loading are held for review (`OPENWOP_FORMS_MIN_FILL_MS`, 0
  turns it off); bots and automation leave the main analytics intake, so measured
  traffic may drop; an experiment draft made before this release needs its
  hypothesis and rationale filled in before it can be locked; a public page waits at
  most 800 ms for an experiment assignment (`OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS`).

## [0.25.1] — 2026-12-17

**v0.25.0 was tagged and deployed but not published; 0.25.1 is the release to
install.** It contains everything in v0.25.0, including the "0.25.0 addendum"
below (what the v0.25.0 tag carried beyond its original notes). **No schema or
app migrations** (sqlite 61, postgres 59, app migrations 27, all unchanged). No
route, env var or config key is removed or renamed.

> **Corrected 2026-12-18, before the tag.** These notes first called 0.25.1 "a
> PATCH release: one security fix". The release commit is the #6914 merge
> `ea7da16598`, which also carries 41 other PRs (`git log --first-parent
> v0.25.0..ea7da16598`, through the #6877 and #6914 batches), listed below. Several add features and routes, so by
> ADR 0052 §D1 this is minor-sized work under a patch number. The number stays
> 0.25.1 (user decision 2026-12-18): it is already the version production
> reports, and nothing in it is breaking or migrates data.

### Added

- **Core shrinks 43 → 29 features (core-shrink Wave 2, ADR 1241 P5).** Into
  sellable bundles: `entities` (product half) → `content` (#6862),
  `team-intent-ledger` → `leadership` (#6862), `interactive-artifacts` →
  `canvases` and `usage-analytics` → `governance` (#6864), `assistant` → `agents`
  (#6881; its toggle is default-on again). Into the non-sellable `chat-extras`
  grouping: `prompts`, `profile-memory` and `memory-auto-extract` (#6863),
  `chat-export` (product half) and `conversation-search` (#6866). Into a new
  non-sellable `monetization` grouping: `billing` and `portability` (#6859; no
  payments code changed). Standalone features: `consent` (#6861, toggle still
  default OFF) and `marketplace` (#6865). Host seams added for it: the
  pending-action queue and its approval machinery move to `host/actionQueue/`
  (#6880, behaviour identical), pack revocation routes and the per-workspace pack
  deny store move to host (#6865), the consent port registers only when `consent`
  is composed (#6861), and demo seeders move into their owning features (#6745).
  The default distribution still composes everything.
- **Speech providers (ADR 1212).** A voice verifier for OpenAI, Google, MiniMax
  and ElevenLabs (#6594) and `GET /host/openwop-app/speech/voices/verify`
  (#6595). A speech effect ledger, so a retried node never pays for the same
  audio twice (#6596). One speech-provider list at
  `GET /host/openwop-app/speech/providers`; ElevenLabs keys get their own
  "Voice and narration keys" card on the Keys page, and the agent voice panel
  offers only keys for the chosen provider (#6597). ADR 1212 build corrections: #6600.
- **Install alerts (ADR 1242).** Data Health's `backups` check splits so no signal
  hides another (#6868). An alert pass evaluates the alert catalog once per
  15-minute slot with damping, at
  `POST /host/openwop-app/data-health/alerts/evaluate` (#6876). A notifier script
  with silences and a Compose overlay (#6884). Templates for GCP
  (`deploy/gcp/alerts.sh`, dry run by default), AWS (`alerts.tf`) and Azure
  (`alerts.bicep`), both off by default (#6885, #6886). New optional settings:
  `OPENWOP_ALERT_DELIVERY`, `OPENWOP_ALERTS_TOKEN`,
  `OPENWOP_DATA_ALERTS_INTERVAL_MIN`, `OPENWOP_DATA_ALERTS_CENSUS_HOURS`. Nothing
  runs until you set them; an invalid value refuses boot.
- **Campaign orchestration (ADR 1246).** A results panel on the Measure step
  (#6851). Advisory launch checks: a registry whose checks never change `ready`
  (#6852). One Launch screen with a single checklist and one Go Live button;
  Autopilot leaves the guided Launch step (#6857).
- **Recovery and qualification (ADR 1218).** The first L2 restore drill is
  recorded, and the drill now judges the restore, not the source (#6860). A pack
  qualification table and a Compose runner (#6878).

### Changed

- The frontend entry chunk is 7.1 kB gzip smaller: the SDK client and the data
  export load on demand (#6867).
- A rate-limited AI provider no longer gets "try again in a few seconds" when its
  wait is unknown; the chat says to wait a while (en, es, fr, pt-BR) (#6869).
- Release and review tooling: forks skip the zip check, and every selected head
  is pinned (#6853); the review lane reads a diff over 300 files from a local
  fetch of the exact head (#6887); tracegate-ci 0.14.0 is re-vendored (#6847);
  two app-boot test hooks get 120 s (#6870).

### Fixed

- **An approval is used up before its action runs (ADR 0834).** Two turns at
  once could both run an approved call. The approval is now claimed by
  compare-and-delete right before the tool runs; if it is gone, the call does not
  run. A reply that fails after an approved call ran still records what ran, so
  a retry does not ask for the same action again (#6856).
- **An erasure by email finds every lead a form sent (ADR 0464, ADR 1245).** A
  contact whose index entry was never written, because the server stopped
  half-way, was missed by an erasure by email. It is found now, and the lead's
  retry completes the index. Erasing someone who sent a form also removes their
  visitor key, campaign and referrer from the form's analytics event (#6855).
- 0.25.0's notes now cover the https base URL requirement for marketing email and
  the erasure-versus-payment fix (#6854).

Documentation only: #6848 (release-manager skill), #6850 (ADR 1245 implemented),
#6871 (Campaign Studio PRD and market scan), #6872–#6875 (session handovers).

### Security

- **vite: the network-exposed dev server permitted remote code execution
  (GHSA-p4f5-76q4-ffq7, critical).** vite is a development dependency (the
  frontend dev server and build, and vitest in the backend); the production
  image and the SPA bundle do not run a vite server. The frontend moves
  7.3.7 → 7.3.8 (`"vite": "^7.3.8"`). The backend's copy comes in through
  vitest and moves 8.2.4 → 8.2.6 by an `overrides` pin: the advisory names 8.2.5,
  which was never published to npm, and 8.2.6 is the next 8.2.x. It needs
  rolldown `~1.2.18`, so rolldown and its platform bindings move 1.2.8 → 1.2.19.
  Lockfiles were rewritten with `npx npm@10.9.8`: frontend 0 added / 0 removed;
  backend 6 added (rolldown's optional `wasm32-wasi` binding and its
  `@emnapi`/`@napi-rs` runtime) / 0 removed, `@azure/core-rest-pipeline` intact.

#### Upgrading from 0.24.x (or 0.25.0)

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs 0.24.0`
  gives one step, 0.24.0 → 0.25.1: back up; the schema permits 0.24.0 instances
  during the 0.25.1 migrations; complete v0.25.0's configuration items (below and
  in "Upgrading from 0.24.x" under 0.25.0) before deploying; start 0.25.1
  (migrations replay on boot: sqlite 61 → 61, postgres 59 → 59, app 27 → 27);
  check `/readiness` reports version 0.25.1.
- **If you narrow `OPENWOP_BILLING_PLAN_FEATURES` and price a bundle:** before
  upgrading, add each feature that joined it here to every plan that should keep
  it: `entities` (`content`), `team-intent-ledger` (`leadership`),
  `interactive-artifacts` (`canvases`), `usage-analytics` (`governance`),
  `assistant` (`agents`). The non-sellable `chat-extras` and `monetization`
  groupings need no plan change.
- **Forks with an include-mode distribution manifest:** the 14 features that left
  core (above) are no longer composed unless you select them, their bundle or
  their grouping. The default distribution excludes nothing and is unchanged.
- **Alerts are opt-in.** Nothing changes until you set `OPENWOP_ALERT_DELIVERY`
  and run the template for your platform; see ADR 1242.
- From 0.25.0: the three items above apply; nothing else to do.

## [0.25.0] — 2026-12-16

### 0.25.0 addendum (written 2026-12-17, for 0.25.1)

The notes below were written at `ef2cda9ad1`. The v0.25.0 tag is `dd861ce217`,
which also carries the 19 first-parent merges in
`git log --first-parent ef2cda9ad1..dd861ce217`, among them the #6849 batch of 66
PRs. None of them is in the original notes. What they changed:

- **Core shrinks further, 51 → 43 features (core-shrink Wave 1, ADR 1241 P5).**
  `goals` (#6795) and `task-deck` (#6840, with a new `chatHeaderActions` slot)
  join the `agents` bundle; `manual-tests` and `structured-handoffs` leave core
  (#6838); `tutorials` is a standalone feature with a default-on toggle (#6841);
  `heartbeat-admin`, `managed-tier-admin` and `runtime-posture` join a
  non-sellable operator-console grouping (#6842). Host seams added for it: the
  Stripe client moves to `host/stripe/stripeApi.ts` (#6737), the
  conversation-export predicate and renderer to `host/` (#6733), and a host
  consent seam denies non-essential purposes when consent is absent (#6738).
  Distribution checks: core reachability (#6769), fork core-sync (#6770), and a
  dropped feature's eraser and exporter keep shipping (#6787). **Operator action:**
  forks with an include-mode manifest select these features if they need them;
  if you narrow `OPENWOP_BILLING_PLAN_FEATURES` and price the `agents` bundle, add
  `goals` and `task-deck` to the plans that keep them.
- **Privacy and erasure.** CRM erasure by a merged contact's address unmerges
  first and erases only that contact, never the client it was merged into; a
  refused unmerge erases nothing and reports `erasure_partial`; an access export
  by a merged address never returns the surviving contact (ADR 1245, #6817).
  An end-to-end export/erase proof fixed five export and erasure defects (ADR 1227
  P1/P4, #6753). Retention: the draft GC never collects a definition a scheduler
  job names (#6672). Data follow-ups for ADRs 1185, 1188 and 1191 (#6719).
- **Data health.** Backup age, drill record and recovery observations (ADR 1218,
  #6722); an alert catalog with a coverage ratchet and `OPENWOP_DATA_ALERT_<id>`
  overrides (ADR 1242 P0a, #6763); a daily namespace growth snapshot with budgets
  (ADR 1221 P6, #6805). **Tenant operation lock fence** (ADR 1223 P1–P4, #6728):
  tenant-wide operations fence concurrent writers; `OPENWOP_TENANT_OP_FENCE=off`
  restores re-check-only locks for one release.
- **Page tests, orders and campaigns count what visitors do (ADR 0236, ADR 0951;
  #6826, #6827, #6832).**
  A visitor who allows analytics now sends one page view with its campaign tags and
  referrer, so measured traffic will step up. A stored form and a paid order count as
  conversions for page tests, once per visitor, for 30 days. A paid order keeps the
  visit that led to it, so the storefront now shows the consent banner. Forms on a
  custom domain render and take submissions, a failed CRM write is retried, and heat
  maps record clicks and section attention on published pages. **Check saved funnel
  rules that match on campaign tags: they never matched before and now route visitors.**
  A campaign's web conversions count events, so one visitor who sends a form and then
  buys is 2, and the reported cost per conversion will fall. The public analytics beacon
  now refuses `form.submitted` and `commerce.order.paid`, which only the server records.
  It still accepts other conversions from anyone, and one sent with no name counts for
  a page test's goal, so treat conversions a site reports itself as unproven.
- **Campaigns and marketing.** Pausing or deleting a campaign stops everything it
  runs (#6829); real channel limits, checked sources and no double bookings
  (#6830); even test splits and honest sample sizes (ADR 0949, #6831); journey and
  workflow marketing emails carry an unsubscribe link (ADR 0848, #6828); one
  campaign results read for Measure (ADR 1246 P1a, #6819); org pickers tell the
  workspace from the house client (#6794).
- **Chat, keys and models.** Choose which saved key the chat uses (ADR 0517
  correction, #6836); a rejected approval reads as Rejected, not "Workflow failed"
  (#6793); one approval cannot let through a second call that reuses its id
  (ADR 0834, #6835); the time spent waiting out a provider 429 is logged and bounded
  (ADR 1238 D7, #6844); the New chat menu and ⌘K no longer show raw text keys
  (#6845); the knowledge base reports its embedder honestly, with a recall@10 floor
  (ADR 1225, #6724).
- **Shell and navigation for adopters (ADR 1236).** An adopter default-menu layer
  below workspace and personal menus (#6699); an optional `labelKey` on feature nav
  groups (#6714); app-scoped tokens for adopter brands, no stock visual change
  (#6692); the shell holds the selected organization (#6705); adopter wording
  overrides for stock namespaces (#6706); host event binding writes require
  `workspace:write` (#6685).
- **Media, films and site.** Ranged image-header reads from object storage (ADR 1219
  P3, #6726); shared motion curves and in-scene camera moves for films (#6698);
  reversible cues, so Back plays backwards (ADR 1207 P3, #6572); CMS video copy and
  footnotes show in every layout (ADR 1247 D7, #6833); inline form rows line up on
  their controls (#6792).
- **Dependencies.** Open Dependabot alerts patched: glob, protobufjs and the
  desktop's tar (#6796); Electron 45.5.0 → 45.7.0 in the desktop client (#6648).
- **Release, CI and tooling (no runtime change).** Upgrade-fixture builder and the
  0.22.0–0.24.0 and 0.23.0-50t fixtures (ADR 1215 P4, #6723), and the release being
  cut is never in the fixture set (ADR 1215 D5 correction, in #6837); merge trains build on
  `origin/HEAD` (#6822); a risky PR trains only with `local/review` on its exact head,
  and a `drain.pause` switch (ADR 1230 D5, #6659); `gen-distribution` follows a
  registry re-export (#6821); review-lane covers the test recorder and the approval
  gate (#6843); the deploy canary ignores live streams (ADR 1169 F5, #6846); and
  #6498, #6524, #6579, #6580, #6582, #6654, #6707, #6715, #6727, #6743, #6764, #6765,
  #6766, #6789, #6790, #6812, #6834, #6839. Docs only: #6713, #6798, #6803, #6820.

**The original 0.25.0 notes (written at `ef2cda9ad1`) follow.**

A MINOR release under ADR 0052. It carries the first core-shrink wave (ADR 1241:
core goes from 56 to 51 features), Proofline (ADR 1237 P1–P5: phase-split
selection, a warm backend test pool, content-addressed proofs, and a host
manifest + conformance kit lane that forks re-vendor from this release), run-child
integrity (ADR 1222 P1–P3), Postgres row-level security behind an evidence bar
(ADR 1185, off by default) and many fixes. **No schema migrations** (sqlite 61,
postgres 59, app migrations 27, all unchanged), but **the app-migration runner
changed** (ADR 1241 S4). No route, env var or config key is removed or renamed.
Read "Upgrading from 0.24.x".

### Added

- **Core shrinks from 56 to 51 features (ADR 1241 Wave 0 + Wave 1).** Wave 0
  added the seams (feature-owned daemon starts via `BackendFeature.onStart`,
  `registerExchangeObserver`, feature-owned app-migration bodies, a share
  resolver registry, model-route, document-source and discovery-facet seams,
  account-deletion hooks, a distribution-filtered dashboard tile registry, and
  public pages and overlays through the shell registry). Wave 1 moved five
  features out of core: `tool-output-compaction` and `agent-deployments` join
  the `governance` bundle (#6799, #6800; `agent-deployments` gets its own
  default-on toggle), `chat-autotitle` joins a non-sellable `chat-extras`
  grouping (#6801), org invitations leave core and send mail through a host
  mail port (#6788), and `collab` becomes a frontend-only standalone (#6791).
  Distributions get a steward-only mark and the ADR 0630 P3 tier gate (#6779).
  The default distribution excludes nothing, so a stock build is unchanged.
- **Proofline (ADR 1237).** The backend lane splits start-up phases as a
  selection rule with its own enforcement bar and auto-triage (P1, #6686,
  #6717); a warm backend vitest pool with boot-leak fixes (P2, #6690);
  content-addressed proofs, a shared proof store and per-package proof keys
  (P3, #6688, #6709); the daemon proves the next train's tree before it
  launches, and a remote prover moves proofs between machines (P4, #6689,
  #6695); a host manifest + conformance kit lane with generated probes, and
  subject-probe triage into owner findings (P5, #6687, #6710, #6691).
- **A run's child rows can no longer outlive it, and a nightly check counts
  the ones that already did (ADR 1222 P1–P3).** Deleting a run, the retention
  sweep and account teardown now remove every child of a run from one list on
  both databases. Teardown used to leave a run's artifacts and clarification
  checkpoints behind, and every run delete left dead dispatch-outbox rows. A new
  nightly check reads each child table a little at a time and reports any
  rows whose run is gone on **Settings → Data health → Run history
  integrity**. It deletes nothing. A write of a child row for a missing run is
  now refused instead of creating an orphan: on Postgres by foreign keys added
  `NOT VALID` at boot (new rows only, no scan), on SQLite by a check in the
  same transaction. `OPENWOP_PG_RUN_CHILD_FK=off` turns both off. See DEPLOY.md
  §11c.

- **Pausing or deleting a campaign stops everything it runs.** Pausing now also
  holds its email broadcasts and asks the ad platform to stop its ads; deleting is
  refused while an ad may still be running. A workflow run that reaches a marketing
  email, text, post or ad step of a stopped campaign fails there and is not
  continued by resuming: start a new run. Deleting never releases what a pause
  held, and only setting the campaign to Active resumes it. An ad platform whose status writes this host has not
  verified (`OPENWOP_ADS_VERIFIED_STATUS_WRITERS`) cannot be stopped from here, and the
  campaign says so.

- **Erasing a member keeps the chat widgets they created serving.** A subject
  erasure now replaces the creator's id on a public chat widget with the erased
  marker, and the widget keeps its embed token, allowed domains and agent. A
  subject export lists the widgets the person created, never the token. This
  clears the last store the ADR 0464 census recorded as actor-attributed debt.
  (#6501)
- **Postgres row-level security can be enforced on the group-1 tables (ADR 1185
  correction, #6620, #6677).** `runs`, `dispatch_outbox`, `idempotent_response`,
  `workspace_files` and `chat_sessions`, gated on replayed evidence instead of
  a four-week log-only period. The default stays `OPENWOP_PG_RLS=off`.
- **Chat:** the composer accepts Word and Excel files (ADR 1195 P2, #6506);
  background chat turns are logged and bounded, and keep their tenant after the
  response (ADR 1238, #6711, #6810).
- **Connections:** a credential whose refresh failed reads as "provider
  unavailable" (`upstream_unavailable`), not "not connected", and Access Hub's
  Retry makes a real attempt (ADR 1214 P2/P3, #6716, #6720, #6806).
- **Films:** scene elements, transitions, a closed adopter film registry,
  renderer pins, shared audio analysis and closed-form physics (ADR 1208,
  #6573–#6577, #6693, #6718, #6721, #6742); private rehearsal takes can be
  approved for silent playback (ADR 1162, #6550).
- **CMS:** editorial section fields, site-port blocks (YouTube facade, film
  dialog, embed, pricing nav) and a split video layout (ADR 1061, 1243, 1247;
  #6528, #6809, #6823).
- **Delete engine:** the REF-2b evidence bar replaces the 14-day switch-over
  wait (ADR 1188 P2, ADR 1235 F1; #6606, #6674). Backfills gain applicability,
  retirement and published-entry checks (ADR 1235 F5, #6678).
- **Release tooling:** `releases.json` conversions, `requires` + `finishOn` and
  the ladder rule (ADR 1215, #6651); the release bus gets push delivery (ADR
  0991 D10, #6785); trains can board only heads that passed alone and land
  every car (#6563, #6786); the night release window is retired (ADR 1166,
  #6562).

### Changed

- **Child-row writes for a missing run are refused** with `run_not_found`
  (Postgres: `NOT VALID` foreign keys on five cold tables, added by a boot
  reconciler; SQLite: an in-transaction check). `OPENWOP_PG_RUN_CHILD_FK`
  (`off` | `cold` | `all`, default `cold`); an unknown value refuses boot.
- **`OPENWOP_AGENT_VERSIONS=on` refuses boot in a build without the
  `agent-deployments` feature** (it did nothing before; #6800).
- **The chat area's i18n catalog is split by surface** (channels, voice,
  library) (#6697).

### Fixed

- **Data and storage:** a tenant-less host run list is refused (#6611); eval
  runs and the showcase seed carry their tenant (#6671); `deleteRun` of a run
  the caller cannot see deletes nothing on Postgres (ADR 1185, #6818); a
  blob-backed asset survives a tenant fold (ADR 1219, #6653); a fork's cost
  stamp is its own spend (ADR 1226, ADR 1235; #6652, #6676); the carried Data
  A+ grade items (#6607).
- **Chat and AI:** failed-attempt presentation and stale-load fences (#6530);
  a staged draft belongs to the identity that staged it (#6547); committed
  unsent agent intent and voice lifetimes (ADR 1149, #6665); private Google
  tool continuations across BYOK tool rounds (#6535); a native-lane replay
  read failure refuses as `ai_replay_lookup_failed` (#6701); provider dispatch
  stalls are logged (#6814).
- **Campaigns:** guided-flow fixes, the Plan step sets the goal, the Launch
  step catches up (ADR 1154; #6554, #6644, #6645, #6755); five Campaign Studio
  fixes and brief provenance in prompts (#6531, #6532).
- **Publishing:** `/blog` crawler doors, `llms.txt` and `robots.txt` answer
  honestly (#6541, #6638, #6750); the SPA shell probe needs six good answers in
  a row and logs `spa_shell_changed` (ADR 1224; #6650, #6660); a page with no
  hero takes its first section heading as its h1 (ADR 1244, #6815).
- **Other:** a rejected approval gate says so (#6435); a refused workflow
  delete says how to get out (#6670); forms intake lookups (#6525); production
  plan ownership and atomic writes (#6526); SMS grapheme counting (#6546);
  creative-brief handoff fencing (#6548); an unsupported saved BYOK binding is
  kept (#6549); shared host fixes from the DeckTalk and Codex lines (#6517,
  #6523); adopter ratchet exceptions and film registry fixes (#6756, #6684).
- **Erasing a customer can no longer undo a payment (ADR 0238).** An erasure that ran
  while an order was being paid or refunded could put the order back to pending. A
  payment that arrives while its order is being edited is now recorded, not dropped.
  Forms keep a visitor's analytics key only when that visitor allows analytics.

### Security

- **Erasure:** a per-row guard for subject erasers (ADR 1237 P5, #6691);
  expected erasers follow the build's distribution (ADR 0586 D6, #6731);
  erasure fan-out logs hash the subject key (#6752).
- **Auth:** token publication and notification feed lifetimes are fenced (ADR
  1148, #6593); the self-serve data export throttle fails closed (ADR 0934,
  #6679).
- **Dependencies:** cross-spawn, i18next 26, fast-xml-parser (#6578, #6696),
  the desktop node-tar and semver advisories (#6673, #6825).

#### Upgrading from 0.24.x

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs 0.24.0`
  gives one step:
  1. back up the database (and object store) — rollback is a restore, not a downgrade;
  2. the schema permits 0.24.0 instances during 0.25.0 migrations; complete the
     configuration below before deploying;
  3. start 0.25.0. Migrations replay on boot: sqlite 61 → 61, postgres 59 → 59,
     app 27 → 27;
  4. check that `/readiness` reports version 0.25.0.
- **No new background conversions.**
- **Migration runner changed (ADR 1241 S4).** App-migration bodies are now
  owned by features in host-kept slots. A slot whose owner is not in the build
  is recorded in `__app_meta.app_migration_pending_owners` and replayed when
  the owner returns. The 0.24.0 binary ignores that key.
- **Run-child keys (Postgres).** On boot a reconciler adds `NOT VALID` foreign
  keys to five cold run-child tables: it scans nothing, holds its lock for
  milliseconds and retries if the lock is busy. A 0.24.0 instance still running
  beside 0.25.0 works; the one difference is that its write of a child row for a
  run already deleted fails instead of leaving an orphan. Set
  `OPENWOP_PG_RUN_CHILD_FK=off` to keep the old behaviour. See DEPLOY.md §11c.
- **Config:** `OPENWOP_PG_RUN_CHILD_FK` must be `off`, `cold` or `all` if set.
  `OPENWOP_AGENT_VERSIONS=on` needs the `agent-deployments` feature in the
  build. `OPENWOP_PG_RLS` stays `off` unless you opt in.
- **Paid plans:** if you narrow `OPENWOP_BILLING_PLAN_FEATURES` and price the
  `governance` bundle, add `agent-deployments` and `tool-output-compaction` to
  each plan that should keep them **before** upgrading.
- **Forks with an include-mode distribution manifest:** `orgs`, `collab`,
  `tool-output-compaction`, `agent-deployments` and `chat-autotitle` are no
  longer core. Select the `governance` bundle, the `chat-extras` grouping, or
  the `orgs` / `collab` features if your build needs them.
- **Steps:** back up, deploy the new backend image and then the frontend, and check
  that `/readiness` reports `"version": "0.25.0"`.

### Changed

- **Every marketing email carries a working unsubscribe link, or is not sent.**
  Journey and workflow emails used to go out without one. The link needs a public
  `https://` address: the first https one of `OPENWOP_EMAIL_LINK_BASE_URL`,
  `OPENWOP_OAUTH_CALLBACK_BASE_URL` and `OPENWOP_PUBLIC_BASE_URL`. Where none is https,
  these sends now fail with `email_unsubscribe_base_missing`. Set one before upgrading.
  - A marketing email to several people, cc and bcc included, now goes out as one
    message each, so they no longer see each other. Someone who opted out is skipped and
    the others still get it. An address list that cannot be read as one plain address per
    person fails with `email_recipient_invalid`.
  - A workflow send marked `transactional` is unaffected only when the run acts for
    someone who manages the workspace. From any other run, or one with no acting user, the
    mark is ignored: the send is marketing, carries the link and needs the https address.
  - Not covered: one-off emails sent from a person's own Gmail or Outlook after they
    approve them (`core.email.send`) carry no unsubscribe link.

## [0.24.0] — 2026-12-05

A MINOR release under ADR 0052. It carries the Data A+ plan (Waves 1–3: migration
lock, background conversions, tenant keys, recovery tiers, Data Health, Download my
data, the data catalog), collaborator chat attachments on the client portal (ADR
1197), Meta sign-in and Facebook Page posting (ADR 1204, ADR 0953), asset owner
scoping (ADR 1211, off by default) and many fixes. **Schema migrations run**
(sqlite 54 → 61, postgres 52 → 59; app migrations unchanged at 27), all expand-only,
and **the migration runner changed** (ADR 1163). No route, env var or config key is
removed or renamed. One in-process API change (`storeMediaAsset` / `mediaStorage.put`
need `input.owner`, see Security) and deploy-pack changes that apply when a pack is
re-applied (see Changed). Read "Upgrading from 0.23.0".

### Added

- **Connections warn a week before a sign-in that cannot refresh ends** (ADR 1204 P2, #6555). A Meta connection's long-lived token has no refresh token. The owner (or, for an org connection, the workspace admins) now gets a notice and a `reconnectBy` date, instead of finding out when scheduled posts start failing. Merged after the first 0.24.0 notes were written; it is in the 0.24.0 release commit.
- **One site header and footer for every public page (ADR 1213 D1–D3).** The
  site-tier pages (`SiteShell`: a white-label's own product pages such as
  `/today` or `/guide`) now render the same header as the CMS and public pages:
  the grouped menu with theme and language in its closing row, the site call to
  action, and sign-in, with the product strip as the primary nav. They also get
  the site footer. `VITE_BRAND_SITE_PUBLIC_MENU` is retired: still accepted, no
  effect; delete it when convenient.
- **A full-height agent chat page (ADR 1213 D4–D5, ADR 1040 D5).**
  `AgentChatPage` (from `chat/public.ts`) puts one agent's saved conversations,
  the chat and an optional right rail on one page. A `site` route declared
  `chrome: 'chat'` fills the viewport under the header with no footer, so only
  the message feed scrolls. `useChatSessions({ agentId })` lists one agent's
  conversations.

- **Each install declares a recovery tier (ADR 1201).** `OPENWOP_RECOVERY_TIER`
  is `evaluation`, `small-team` (zero extra database spend: daily backups, RPO 24
  hours, RTO 4 hours) or `production` (HA and point-in-time recovery: RPO 5
  minutes, RTO 60 minutes). `OPENWOP_RECOVERY_PITR=true` gives small-team a
  5-minute RPO. A value the app does not know, `production` on SQLite, or
  `production` with `OPENWOP_RECOVERY_PITR=false` stops the server from starting.
  Unset changes nothing: Postgres installs are assumed `small-team`, others
  `evaluation`, and Data Health says it was assumed. Data Health and
  `scripts/doctor.mjs` show the tier, what the app could observe, and the
  targets. **Operator action:** declare the tier that matches your database.
- **A feature can replace the public header and footer on pages it names (#6288).** `FrontendFeature.publicChrome` declares `{ match, Header?, Footer? }`. On a matching path (for example `/sign/:token`, `/shared/:token`, `/f/:formId` or a feature's own public page), `PublicShell` renders that `Header` and `Footer` in place of the menu, primary nav, wordmark and grouped footer. The skip link, `<main>`, page actions and a legal row stay: the privacy link, plus "Privacy choices" when `VITE_BRAND_CONSENT_FOOTER=link` points at the built-in privacy page. With no declaration nothing changes. See ADR 0630's note of 2026-11-27 and `frontend/react/WHITE-LABEL.md`.
- **Feature-store rows get their collection and tenant filled in (ADR 1180, #6395).**
  A background conversion stamps rows written before the upgrade. It fills
  empty columns only, never changes a value, and shows its progress on Data
  Health.
- **Compare-and-swap on the feature store also checks the row's version (ADR
  1180, #6398).** A write that changed a row and then changed it back between
  a read and a dependent write is now caught. No operator action.
- **The upgrade window is written down (ADR 1201).** Every published release
  upgrades to the current one. From 1.0, any release within 12 months upgrades
  directly and older ones go through a named upgrade stop.
  `node scripts/upgrade-plan.mjs --fixture-set` lists the releases upgrade
  fixtures start from. `releases.json` entries may carry `migrationRunnerChange`.
- **A nightly report of rows pointing at missing records (ADR 1181, #6399).**
  It deletes nothing. It runs after the retention sweep under a time budget,
  and Data Health shows the result. `OPENWOP_ORPHAN_SCAN=false` turns it off.
- **The restore drill checks your recovery tier's targets (ADR 1201).**
  `scripts/restore-drill.sh --tier <tier>` fails a restore slower than the
  tier's budget (half its RTO), and with `--newest-backup` a backup more than 25
  hours old. The report lists each target's verdict. Without a tier it behaves
  as before.
- **Vectors record which embedder made them (ADR 1184, #6402).** A search
  compares only vectors from its own embedder. Collections re-stamp themselves
  on their first search after the upgrade. The pgvector index is built in the
  background and never blocks boot.
- **The local secret key can be rotated (ADR 1183, #6400).** New secrets
  record their key id and are bound to their row. To rotate, set a new
  `OPENWOP_BYOK_ENCRYPTION_KEY_ID`, keep the old key in
  `OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS`, wait for the re-encrypt job to
  finish, retire old revisions, then remove the old key. The compose, fly and
  render packs now generate the key in hex (`openssl rand -hex 32`); the old
  base64 instruction failed at boot.
- **An analytics outbox, off by default (ADR 1186, #6409).** With
  `OPENWOP_ANALYTICS_OUTBOX=on`, run events also write one outbox row each, in
  the same transaction. Postgres migration 55 and SQLite migration 57 add the
  table. Nothing reads it yet.
- **Feature-store guards (ADR 1180, #6411).** A value over 256 KB is refused
  in development and tests and logged as `hostext_value_over_cap` in
  production. `OPENWOP_HOSTEXT_VALUE_CAP_MODE` and
  `OPENWOP_HOSTEXT_VALUE_CAP_BYTES` override it.
- **Feature-store collections can declare a row schema (ADR 1182 P5).** A
  write that does not match is still stored, counted, and logged as
  `hostext_value_schema_invalid` (the path and rule, never the value); Data
  Health shows the count. Tests refuse such writes. `workflow:ownership` and
  `workflow:revision` declare one. `OPENWOP_HOSTEXT_SCHEMA_MODE`
  (`warn`/`enforce`/`off`) overrides the mode. No operator action.

- **The feature store records what each row is (ADR 1180, #6391).** Every write
  now stamps the owning collection, the tenant where known, a version number
  and an expiry column. Existing rows are left as they are and are filled in by
  a later background job. Postgres migration 54 and SQLite migration 56 run on
  boot and add columns and indexes only. An operator with a very large
  `host_ext_kv` table can pre-build the two indexes without a write lock (the
  commands are in the migration's comment).
- **Data Health shows the feature store's shape (ADR 1180, #6392, #6393).**
  "Count everything" now also lists the 25 largest collections by size, with
  rows, largest value and oldest write, and `scripts/doctor.mjs --deep` prints a
  summary.
- **Download my data (ADR 1170).** A signed-in person can download a copy of
  their own data from the account menu, covering their personal workspace and
  every shared workspace they belong to. Workspace admins can export one
  person's data from the consent console's data-subject lane
  (`GET …/consent/orgs/:orgId/subjects/:subjectKey/export`). Covers account
  records, CRM contacts (with bookings, signature requests and suppressions),
  commerce orders, carts and saved payment methods, conversations, message
  ratings and reactions, read markers, approval-email preferences, personal
  memory, twin grants, email history, consent records, profile, form
  submissions, comments, notifications, kanban cards, projects, chat posts,
  service-desk tickets, schedules, approvals, documents, canvases, strategy
  check-ins, priority-matrix votes, knowledge-base documents, CMS page
  attribution, team-ledger changes, media, WhatsApp windows, assistant
  actions, org invitations, connections (no credentials), goals, follow-ups
  creative briefs and videos, brand edits, podcasts, social posts, marketplace
  listings, sales commissions, dealer registrations, territories, job
  applications, voice sessions, tutorial and walkthrough progress, email topic
  opt-outs, job-search drafts and answers, personal settings, the navigation
  menu, the prompt library (with its share links), job-search attestations,
  campaign days, queue and steering, scheduled agent chats, debug pins, tool
  summaries, workflow budgets, proposal policies, workspace joins, project client threads
  and memory proposals, decision suggestions, computer-use sessions, builder
  pairing, agent drafts, knowledge bindings, Teams approval delivery, review
  votes, proposals, customer-success accounts, share links, lead intel, channel
  conversations, external-collaborator records, compensation reasons, dashboard,
  memory-extraction grants, model-router config, manual-test runs, per-client
  channel consent, approval delegations, relay devices, arena verdicts, experiment exposures,
  BI metrics, promotions, workflow and agent revisions, operator access,
  sign-in blocks, webinar registrations, directory sharing, app-builder repo
  bindings, workspace memberships, analytics events, developer-key details (no
  key material), knowledge-sync sources, agent purchases, journeys, autonomy
  policy, campaign intel and playbooks, approvals and decisions, feature-toggle
  cohorts, evals, session replays, CDP events, campaign ops, CRM tasks, Claude
  Code devices, managed usage and the person's own data-subject
  requests. Every store an erasure reaches is now covered, except three
  that hold nothing per person. No operator action.
- **Data-subject request log (ADR 1178).** Every access and erasure request is
  recorded with its 30-day due date. Admins can log a request that arrived by
  email; the export or erasure that answers it closes it. An hourly check logs
  `dsar_request_due` for requests open longer than 20 days; alert on it. The
  consent page shows the log with each request's due date and urgency, and
  has an **Export Data** button beside Erase.
- **Data catalog (ADR 1182).** Settings → Deployment → Data catalog lists every
  store the install keeps (all 607 are now declared), with its owner, personal data, erasure route and
  retention.
- **Collaborators can attach files in the client portal chat (ADR 1197 P2–P4,
  #6478, #6626, #6633).** The firm's client tools read the attachment text through
  one shared, bounded file-to-text seam (`host/fileText`, ADR 1197 P1, #6453,
  #6500).
- **An untrusted chat tool reads the person's own turn and its files (ADR 1195 P1,
  #6432).**
- **Meta sign-in: long-lived tokens, granted permissions and Login for Business
  (ADR 1204 P1, #6394).** Facebook Page posting adapter (ADR 0953 P1a, #6310), with
  one library image per Page post (P1b, #6496).
- **Campaign Studio: guided home (ADR 1154 P4, #6304, #6465), per-step depth (P5,
  #6485), channel chains note their state on the campaign (D4, #6308), the canvas
  agent is "Campaign Planner" (D10, #6305), and Go live on the Launch step (D8,
  #6539), with its `GET …/campaigns/:id/launch-plan` and `POST …/go-live` routes
  (#6486 via #6637).**
- **Both the agency and the client approve (ADR 0924 P2b, #6296).** Listed early in
  the 0.23.0 notes; it ships in this release.
- **A workspace's own logo in the signed-in shell (ADR 1193, #6428).**
- **Canvas types get a rail-section slot and `selectFrame` (ADR 1196, #6430).**
- **Form fields can carry an allow-listed autofill token (WCAG 1.3.5, #6589).**
- **`defineTable`, a typed-table storage port for features (ADR 1203 P1, #6538).**
- **Asset owner scope (ADR 1211 P1–P2, #6603, #6604).** The library, upload and node
  routes record the owner, the library filters by it, a backfill stamps older
  assets, and `registerAssetOwnerRefSource` lets a feature name its owners. Data
  Health checks it.
- **Anonymous BYOK secrets can persist with an expiry, off by default (ADR 1202,
  #6491).** Postgres migration 57 / SQLite 59 add `expires_at`.
- **Database-enforced tenant isolation, observe only (ADR 1185, #6459, #6470).** An
  RLS table-to-shape map, a read-only isolation posture probe and shadow policies on
  table group 1, all off by default. Tenant keys reach the last four tables
  (ISO-9, #6492; postgres 58 / sqlite 60).
- **OAuth: the next (unversioned) redirect URI is shown beside the current one (ADR
  1194 O0, #6438);** idempotency keys dual-read the v2 namespace and still write v1
  (I1, #6439).
- **Deploy tooling:** a post-deploy browser smoke with opt-in automatic rollback (ADR
  1198, #6447); a canary window, auto-rollback and migration guardrails (ADR 1169
  F5/F6, #6325).

### Changed

- **Campaign Studio is one guided entry by default (ADR 1154 P6).** The
  `campaigns` console and its `campaigns.guided` flow are now on by default.
  `/campaign-studio` is a home: what needs you, each campaign on its six steps
  (Brief, Plan, Create, Review, Launch, Measure) with the next thing to do, and a
  Library. **What changes for an existing install:** a workspace that uses
  campaign features and has not set `campaigns` itself loses its separate
  Marketing nav entries; they collapse into the one Campaign Studio entry. Every
  page keeps its own address, and saved menu overrides keep working. To keep the
  old layout, turn `campaigns.guided` off (the console shows tabs) or `campaigns`
  off (separate entries) in Features. Nothing changes for a workspace with no
  campaign features on.

- **Deploy packs take a recovery tier (ADR 1201).** `aws` (`recovery_tier`),
  `azure` (`recoveryTier`) and `gcp` (`OPENWOP_RECOVERY_TIER` for `up.sh`) choose
  `small-team` or `production` and set the same tier on the app. **What changes
  for an existing stack:** AWS now turns deletion protection on by default (set
  `db_deletion_protection = false` and apply before a destroy) and refuses
  `db_backup_retention_days = 0`; Azure adds a `CanNotDelete` lock on the
  database server, and `dbHighAvailabilityMode` other than `Disabled` now moves
  the server to a General Purpose SKU; Compose without the backup override now
  declares `evaluation`, and with it `small-team`. Compose does not offer
  `production`. DEPLOY.md §11 gives the Cloud SQL command per tier.
- **New installs keep finished runs for 180 days by default (ADR 1172).** An
  install created on this release or later removes finished runs (with their
  events) 180 days after they finish, unless `OPENWOP_RUN_RETENTION_DAYS` is set.
  Set it to `0` to keep runs forever. **Existing installs are unchanged** and
  keep runs forever unless you set the variable. Data Health shows which
  applies.

- **New production installs refuse unsigned registry chain packs (ADR 1172
  D6).** On an install created on this release or later with the strict
  profile, a registry-installed chain pack that fails signature verification is
  refused. Set `OPENWOP_REQUIRE_CHAINPACK_SIGNATURES=false` to keep the old
  warn-only behaviour. **Existing installs are unchanged**; set it to `true` to
  enforce.
- **A transient OAuth refresh failure is retried instead of asking for a reconnect
  (ADR 1214 P1, #6624).**
- **Meta Marketing API v27.0, accepting its new create defaults (ADR 0907, #6568,
  #6569).**
- **`core.openwop.ai` 1.6.0: `chatCompletion` accepts a bare string input (ADR 0498,
  #6522).**
- **Per-locale i18n catalogs are split so no locale chunk sits at the size budget
  (#6475).**
- Desktop: electron 45.3.4 → 45.5.0 (#6408).

### Security

- **Untrusted framing needs a complete frame (`core.openwop.ai` 1.6.1, #6592).**
- **Dependency advisories patched:** dompurify 3.5.1 (two high advisories, #6623);
  ws and tar (#6529, #6536); two tar < 8 DoS advisories in desktop packaging are
  excepted, build-time only (#6565), as are the 12-05 desktop tar and glob highs
  (#6640).
- **Tenant scope holds for bare `BEGIN`s and aborted requests (ADR 1189, #6488).**
- **Auth: a bound person's bearer-only request keeps its shared workspace (ADR 1187
  P1, #6407); the cookie path honours the workspace selection token (#6405); an
  unbound cookie resolves the canonical subject of a re-keyed shared workspace (P2,
  #6468).**

- **An asset's bytes carry their owning org and project (ADR 1211 P0, #6504).**
  Every stored media file now records the org that owns it, and the project when
  the writer knows one. `OPENWOP_ASSET_SCOPE` (`off` by default, `report` or
  `enforce`) makes a signed-in read of `GET /host/openwop-app/assets/:token` also
  need read access in that org and, for a private project, in that project.
  `report` serves and logs `asset_access_scope_would_deny`; `enforce` refuses with
  the same 404 an unknown asset gets. It only narrows reads, and does nothing
  while `OPENWOP_ASSET_ACCESS` is `off`. Public grants, signed reads and operators
  are unchanged, and files written before this release stay readable by the whole
  workspace (counted as `asset_access_scope_unscoped`) until the P2 backfill. Boot
  warns `asset_access_off_in_production`, `asset_scope_inert` and
  `asset_scope_enforce_under_report`.
  **Breaking for in-process adopters:** `storeMediaAsset(tenantId, input)` and
  `mediaStorage.put(tenantId, input)` now require `input.owner`. Pass the org you
  already pass to `createAsset`/`withOrgCapacity`: `owner: { orgId }`
  (`{ orgId: tenantId }` for workspace-wide bytes).

- **Signing out clears personal data from the browser (ADR 1171).** Cached
  chat threads, unsent drafts and provider choices are removed from the browser
  on sign-out, and when the server ends a session (account disabled or erased,
  sign out everywhere). Themes and other device preferences stay. Saved prompts
  are kept because they exist only in that browser. No operator action.

- **Rate limits hold across instances (ADR 1174).** On Postgres installs, the
  per-IP, per-key, MCP, A2A and channel limits are now shared by every
  instance, with no extra database call per request. Set
  `OPENWOP_RATELIMIT_SHARED=off` to count per instance as before.

- **Dependency advisories patched.** react-router and react-router-dom
  7.18.2 → 7.18.5 (GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj,
  GHSA-mjj8-rxh9-q8f5) in the web app, and cross-spawn 7.0.6 → 7.1.2
  (GHSA-ghv9-86vm-4v8m) in the backend and the desktop shell. Patch releases
  only; no operator action.

### Fixed

- **Messaging: agent-only routing rules are stored (ADR 1200 SEC-7, #6516).** They
  failed their insert and the route answered 500. Postgres migration 59 / SQLite 61
  make `workflow_id` nullable.
- **Replay binds the selected pack roles to replay outcomes (ADR 1151, #6519).**
- **Campaign Studio guided flow (ADR 1154, #6637):** the Brief step can finish
  (**Confirm brief**), it shows the review cards while it needs a decision, an
  artifact-only approval preview shows the evidence instead of "Linked artifact:
  <id>", and a new campaign's Create step no longer says its drafts predate recording.
- **Campaign Studio keeps a lost landing-publish lease lost (ADR 0162 / ADR 0585,
  #6601),** and preflight names a channel whose feature is off (ISS-060, #6412).
- **Chat:** a second agent's reply is not settled by the first agent's replayed
  error (ISS-021, #6404); dollar amounts render as text, not math (ISS-062, #6396);
  the default assistant's subline uses the brand's assistant name (ISS-026, #6397).
- **Pack nodes' typed refusals name their cause in the run-failed notice (#6354).**
- **`/privacy` names the page, and the adopter policy seam is documented (#6401).**
  Public pages' lazy-load fallbacks hold the full-height box (#6390). An adopter
  collision entry whose owner is not composed is dormant, not stale (#6449).
- **Consent: a data-subject request is logged from a dialog (#6479).**
- **`packs:prune` reports stale registry chain packs and parks them on
  `--park-stale` (#6364).**
- **Deploy packs:** the AWS RDS maintenance window is pinned clear of the backup
  window (#6315); the frontend deploy runs as the service account (#6322).
- **Recovery tiers: honest numbers and a drill that works outside UTC (ADR 1201
  grade fixes).** The production tier no longer shows an invented "fails over in
  about 5 minutes": it says "automatic, in minutes". The AWS and Azure packs keep
  at least 7 days of backups in every tier (Terraform refuses to plan below it;
  Bicep raises it). `scripts/restore-drill.sh --newest-backup` reads the dump's
  creation time in `--backup-tz` (default `UTC`) instead of failing on a drill
  machine in another zone, refuses to run without a tier, and its report gains
  `targetsMet` (`all` or `partial`). Render no longer generates
  `OPENWOP_BYOK_ENCRYPTION_KEY`: set it yourself (`openssl rand -hex 32`) and
  keep a copy outside Render; an existing Render service keeps its current value.
- **Product search no longer lists unrelated products after the real matches (ADR 1110 P2, #6217).** A product that only semantic recall found joined the result whatever its score, because the vector store returns its top 96 regardless of relevance, so a search could list up to 96 unrelated products and count them in `total`. A semantic-only product now joins only at a cosine similarity of at least 0.05, measured on the seeded catalogs: unrelated products score 0, and the weakest real match scores 0.12. Set `OPENWOP_DISCOVERY_SEMANTIC_MIN_SCORE` (a cosine from -1 to 1) to change it, for example for an embedder that scores differently. Products the keyword search finds, and the ranking inside a collection, are unchanged.

- **A tool approval lasts only while its approver still has authority (#6386).**
  When a conversation changes owner, approvals given by the old owner are
  dropped and the next call asks again. Unanswered in-app asks are removed after
  30 days (`OPENWOP_PENDING_ASK_RETENTION_DAYS`). A voice call stops using a
  conversation that was deleted or that its owner can no longer see; a brief
  database error refuses one tool call instead of ending the call. A commission
  deal held by a statement that no longer exists is released, so it can be paid.
- **Promoting a chat to a board group keeps its tool limits (#6387).** Before,
  the agent's tools widened back to its full set.
- **Deleting a user agent closes its open deployment approvals and retires its
  policy (#6389).** A new agent with the same name no longer inherits them. If
  the clean-up fails it is retried, and re-creating the agent waits for it.
  Deleting a funnel or a CMS page removes its stats or SEO settings, so the org
  can be deleted afterwards.
- **More rows are removed with what they belong to (#6385, #6389).** Campaign
  vetoes, creative-review bindings, waiting approvals of finished runs, channel
  threads of deleted conversations, old Claude Code tasks and terminals, webinar
  rows, trigger deliveries (30 days, legal hold honoured) and an org's webinar
  sync state.
- **Erasing a person reaches about 40 more stores (#6384, #6388).** Their name
  is replaced by `[erased]` on records others still need (policies, domains,
  host bindings, funnels, forms, vendors and others), their own preferences are
  deleted, and text that names them by email or user id is redacted. Bare names
  are never matched. Host-wide records change only from a super-admin
  workspace. Erasure and Download My Data now also find the `user:` form of an
  id. Unfinished Copilot sign-ins expire after a day, and break-glass client
  IPs are dropped after 90 days.
- **Data clean-up gaps (#6377).** Deleting an org removes its pending invites;
  deleting a roster agent removes its tool-allowlist override, so a new agent
  under the same persona no longer inherits its tool grants; finished
  agent-to-agent tasks age out after 90 days; managed-spend and plan counters
  age out (400 / 62 days); the media sweep no longer reclaims 3D mesh files.
- **A second bill, time-off request or ticket that looks like an earlier one is
  no longer dropped (#6376).** The ERP, HR and ticket steps deduplicated on
  content alone, forever. They now use the invoice, request or external id
  when given, and otherwise the run and step, and forget after 400 / 180 days.
  Replays return the original result instead of writing again.
- **The workspace directory lists only people who still share their profile
  there, and an erasure can no longer restore a withdrawn memory-extraction
  consent (#6375).**
- **Deleting a workspace ends its members' access to it (#6372).** A person
  whose empty workspace an admin deleted could still pass the membership check
  for that workspace id, because a fast membership index kept their entry.
- **Orphans cleaned up (ADR 1182, #6371).** Deleting a document removes its
  canvas mapping; purging an archived territory model clears the territory on
  its dealers; deleting a brand unlinks its child brands.

- Deleting an email topic now removes its opt-outs; deleting a conversation
  removes every user's display state for it and its messages; deleting an
  eval set or a workflow removes its online-eval daily counts. Before, these
  rows were left behind. No operator action.

- **Erasure reaches more places.** Erasing a person now also removes their user
  id where it names them as the acting user: CRM tasks, merges, deal stage
  history, segments, sender pauses and SMS sender bindings, and commerce orders,
  refunds, stock movements, quotes, subscriptions and price lists, and campaign
  change sets, jobs, versions, connector settings, send policies and every
  campaign-brief artifact. The records themselves are kept.
- **Signing in no longer fails to adopt anonymous work on a name clash (ADR
  1175).** When an anonymous session and the account both held, for example, a
  credential with the same name or usage for the same provider and day, the
  adoption rolled back on every sign-in. The account's copy now wins, and usage
  counts are added together.

- **Long merges can no longer be overwritten by a second merge (ADR 1173).** The
  per-workspace operation lock renews itself while work runs and checks it still
  holds the lock before each irreversible write.

### Data A+ plan, Wave 1 — operator notes (ADRs 1163–1165, 1167, 1168)

These ship together. They are additive and **rolling-safe**. Nothing is deleted
by the upgrade, and no default an existing install relies on changes.

- **Migrations take a lock (ADR 1163).** Schema and app migrations now run one
  step at a time, each with its own version stamp, under a cross-instance
  advisory lock. Two instances booting together no longer both run every step.
  A second instance logs `pg_schema_migration_waiting` and waits.
- **Background data conversions (ADR 1164).** Data already in your database is
  converted after boot, in small batches, on one instance, and resumes after a
  restart. Pause them with `OPENWOP_BACKFILL_PAUSED=1` or from the Data health
  page. Tune with `OPENWOP_BACKFILL_BATCH_SIZE` (default 200) and
  `OPENWOP_BACKFILL_BATCH_DELAY_MS` (default 250). This release starts:
  `audit-tenant-column` and `run-children-tenant-column`.
- **Tenant keys on the audit log and run records (ADR 1165).** Schema: postgres
  53, sqlite 55. New columns are nullable and filled in the background. The audit
  log is still kept when an account is deleted, as before. The governance audit
  view now filters by tenant in the database.
- **Media can live in object storage (ADR 1168).** This release ships the code
  that reads media from object storage, and keeps writing new media to the
  database by default (`OPENWOP_MEDIA_BYTES=inline`). The next release changes
  the default to `auto`. To start now, set `OPENWOP_MEDIA_BYTES=auto` on a host
  with `OPENWOP_SURFACE_BLOB=s3` or `gcs`; existing files then move in the
  background (`media-bytes-to-object-storage`). After opting in, do not roll back
  to a release older than this one.
- **Data health page and `scripts/doctor.mjs` (ADR 1167).** Superadmins get
  Settings → Deployment → Data health: the database, backups, object storage,
  the credential key, run retention, conversions and media, read from this
  install. Backups always show "can't check from here": run the restore drill.
- **Backup and restore (deploy packs).** `deploy/RESTORE.md` is the runbook, and
  `scripts/restore-drill.sh` restores a backup into a scratch database and times
  it. The AWS pack now keeps 7 days of backups and takes a final snapshot on
  destroy; the Azure pack exposes backup retention and high availability; the
  Compose pack has an optional backup sidecar; the Cloud SQL command in
  `DEPLOY.md` uses REGIONAL and point-in-time recovery. **These apply only when
  you re-apply your pack.**
- **Frontend build on small machines.** The frontend typecheck now sets a 4 GB
  heap, so `npm run build` completes on an 8 GB build host.

### Tests, tooling and docs

- **Gate and release tooling (ADR 1166, 1169, 1199, 1228–1234):** the
  automated review lane, the batch integrator, merge-train pack-version allocation,
  a docs-only fast lane, the heavy-slot scheduler, Tracegate entry by miss rate,
  a gate-machine pool (off), and the train's flaky verdict, adaptive batches and
  delta re-gate (ADR 1229, #6614). A read-only GCP cost sentinel
  (`scripts/cost-sentinel/`, ADR 1234, #6636). Tracegate-ci re-vendored at v0.12.0.
- **Tests:** a cross-tenant route suite (ADR 1185 ISO-10), a method-complete storage
  adapter contract suite and an opt-in real-Postgres lane (ADR 1200 SEC-6/7), and
  a round of CI flake fixes. No product change.
- **Docs:** ADRs 1185, 1194, 1197, 1201, 1203, 1205, 1211, 1214 and 1215–1227, the
  data-architecture corrections (DG-ARCH-1..10), the release-manager runbook, and
  per-session status files.

#### Upgrading from 0.23.0

> **Corrected 2026-12-07 (ADR 1235 E3):** the first version of this block named six
> conversions and left out the secret-envelope rollback note. The two media
> conversions and the note below were added; `releases.json` records both under the
> 0.24.0 entry's `corrections`. The published 0.24.0 bundle carries the earlier text.

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs 0.23.0`
  gives one step:
  1. back up the database (and object store) — rollback is a restore, not a downgrade;
  2. the schema permits 0.23.0 instances during 0.24.0 migrations; complete the
     configuration below before deploying;
  3. start 0.24.0. Migrations replay on boot: sqlite 54 → 61, postgres 52 → 59,
     app 27 → 27;
  4. check that `/readiness` reports version 0.24.0;
  5. data conversions start in the background and run until done:
     `audit-tenant-column`, `run-children-tenant-column`, `parent-tenant-columns`,
     `media-bytes-to-object-storage`, `media-legacy-asset-rows`,
     `kv-namespace-stamp`, `kv-json-copy`, `secret-envelope`. The app is fully
     usable meanwhile; progress is on the Data Health page.
- **Migrations:** all expand-only (new nullable columns, a new empty table, indexes,
  a trigger, one `DROP NOT NULL`). Each `ALTER` on a busy table waits at most 5 s
  for its lock, rolls back whole and is retried on the next boot. On a very large
  `host_ext_kv`, pre-build the two indexes without a write lock (commands in
  Postgres migration 54's comment).
- **Migration runner changed (ADR 1163).** Steps run one at a time under a
  cross-instance advisory lock with per-step stamps. A second booting instance logs
  `pg_schema_migration_waiting` and waits.
- **Secrets (one-way for old releases):** once `secret-envelope` has run, a release
  older than ADR 1183 can no longer read local secrets. If you may need that
  rollback, set `OPENWOP_BYOK_SECRET_ENVELOPE_MIGRATION=hold` on every revision
  before upgrading (ADR 1190 D6).
- **Config:** declare `OPENWOP_RECOVERY_TIER` to match your database (ADR 1201).
  Every new switch defaults off or to existing behaviour (`OPENWOP_ASSET_SCOPE`,
  `OPENWOP_ANALYTICS_OUTBOX`, `OPENWOP_BYOK_ANON_PERSIST`,
  `OPENWOP_HOSTEXT_SCHEMA_MODE`, `OPENWOP_RATELIMIT_SHARED` is on for Postgres and
  `off` restores per-instance counting).
- **Deploy packs (on re-apply only):** AWS turns on deletion protection and refuses
  `db_backup_retention_days = 0`; Azure adds a `CanNotDelete` lock; Render no
  longer generates `OPENWOP_BYOK_ENCRYPTION_KEY` for a new service.
- **In-process adopters:** pass `owner: { orgId }` to `storeMediaAsset` and
  `mediaStorage.put` (ADR 1211 P0).
- **Media in object storage:** after setting `OPENWOP_MEDIA_BYTES=auto`, do not roll
  back below 0.24.0.
- **Steps:** back up, deploy the new backend image and then the frontend, and check
  that `/readiness` reports `"version": "0.24.0"`.

## [0.23.0] — 2026-11-27

A MINOR release under ADR 0052. It brings the **client portal page** (ADR 1099 P4) and the read-only **portal section seam** adopters build on (D10), plus fixes. There is **no migration** (sqlite 54 / postgres 52, app-migration 27), and **no route, env var or config key is removed or renamed**. Behaviour changes:

> **CORRECTED 2026-11-29:** two env vars WERE removed in this release, by #6256 (RFC 0266), and the notes as published did not say so: `OPENWOP_REGISTRY_TREE` and `OPENWOP_REGISTRY_LEGACY_V1_PATHS`. A registry without a v2 tree is now refused at boot. See "Removed" and the two new items under "Upgrading from 0.22.0". `releases.json` now lists both under `breakingConfig`. The rest of this section is as published.

- a run's AI key can no longer be chosen by the caller through `metadata.aiDefault` (#6309);
- the backend no longer reads any v1 corpus file (RFC 0266, #6256).

### Security

- **Client approval links are bound to the approver (ADR 0924 P2c).** When the
  workspace can send email, each client approver link now asks for a one-time
  code sent to the approver's address before it shows the change or takes a
  decision, so the agency member who sent it, or anyone it is forwarded to,
  cannot use it. Links are emailed, and the agency sees whether each one was
  delivered. A workspace member's address can no longer be added as a client
  approver, and an expired approval link answers the same 404 as an unknown one.
  A workspace with no email transport keeps the copy-the-link fallback.
- **A caller cannot choose a run's AI key through `metadata.aiDefault` (#6309).** The run's key is resolved by the host's own rules only.
- **Stored customer quotes are fenced in the campaign brief's angle and targeting prompts (CB-UNTRUSTED-1, #6142, #6244).**

### Added

- **The client portal page (ADR 1099 P4, #6294).** A collaborator with a project grant gets a chat with the firm's project agent. It is the shared `ConversationView` in a new outsider mode: no voice, no `/` or `@` pickers, no attachments, and nothing read from the visitor's own workspace. It runs on the collaborator-turn lane. Shown only where the kind names an agent and `projects.client-portal` is on.
- **Portal sections (ADR 1099 D10, #6294).** A feature adds read-only sections to the portal page:
  - server: `registerGrantViewSection` (`host/grantViewSections.ts`);
  - frontend: `lazyExtensions.portalSections`.

  The scope comes from the grant only. The list and every read pass the per-use check and the switch. Bounds: a closed least view, 64 KB, and 120 reads/min per grant. An optional `enabledFor(tenantId)` hides a section for a firm. `PortalSectionFrame` lets adopters test a section with fixture data.
- **The host keeps a collaborator's conversation with the agent (ADR 1099 P3d, #6283);** client threads, messages a member approves before they count (P3c, #6281); a collaborator's proposal on the review card (P3b, #6280).
- **One erasure witness across every client-portal store, and `docs/client-portal-adopter-guide.md` (ADR 1099 P5, #6317).**
- **An approved held call runs on the next turn (ADR 1156 P2, #6233).**
- **Verified emailed approval links (ADR 0924 P2c, #6286).**
- **A guided step rail on the campaign page (ADR 1154 P3, #6182).**
- **An opt-in public grouped menu in the site shell (`VITE_BRAND_SITE_PUBLIC_MENU`, #6246).**
- **Adopter-declared known path collisions (ADR 0718 × ADR 1031, #6274).**
- **The superadmin canvas backfill route: dry run, then a reviewed apply (ADR 1160 D4, #6275).**
- **The machine-wide heavy-step slot as a tracked script (ADR 1166 D2, #6316).**

### Removed

> Added 2026-11-29; missing from the notes as published.

- **`OPENWOP_REGISTRY_TREE` and `OPENWOP_REGISTRY_LEGACY_V1_PATHS` (RFC 0266, #6256).** The registry installer reads only the registry's v2 tree. There is no v1 or flat fallback and no switch back to them. A registry without `endpoints.v2` is refused with `registry_v2_tree_missing`.
- **v1-signed chain packs load (RFC 0266, #6256).** A chain pack with a v1 signing block (`method`, `publicKeyRef` or `signatureRef`) is refused as `workflow_chain_pack_signing_v1`. `npm run chains:migrate-v2` strips the void block. The registry signs the v2 copy on submission.
- **The vendored flat v1 `schemas/` tree (#6256).** Every loader reads `schemas/v2`, and the CORS spec header list is derived from the v2 OpenAPI only.

### Fixed

- **Erasing a person now reaches five more workspace records, and their WhatsApp conversations when the request names their email.** A company merge, a sender resume, an SMS number binding, a deal stage move and the WhatsApp no-training attestation kept the member's id; it is now replaced and each record kept. An erased client approver's approval links are removed and their id is replaced on the decisions they made. A deletion request filed by a contact's email or id now also reaches the WhatsApp rows stored under their phone number (ADR 0464 §9, census wave E).
- **Erasing a person now reaches campaign briefs and eight more records that kept their id.** Personas & Campaign Brief had no eraser: a brief, its version snapshots, personas, hooks, ad angles, targeting packs and saved customer evidence kept the author's id. Each record is now kept and the id replaced, without creating a new version. Connector sync settings, a journey's send policy, a campaign version, the workspace API-key policy and a session-replay attestation now have the editor's id replaced too. A member's session-replay viewing grants and the CLI sign-ins they approved are deleted (ADR 0464 §9, census wave F).
- **Every feature record that names a person is now classified for erasure.** The org's email settings now replace an erased member's id and keep the record, and a subject export lists the settings the person last saved. The environments promotion ledger keeps its actor as the accountability record of production changes. Host-global operator settings (platform firewall rules, OAuth clients, heartbeat and managed-tier) are deliberately not rewritten by a workspace's erasure request, and the heartbeat and managed-tier settings now record who saved them, not their workspace (ADR 0464 §9, census wave G).

### Added

- **Both the agency and the client approve (ADR 0924 P2b).** A client can be set
  to "Require both agency and client": each change then needs one approve from
  the agency and one from the client, in either order, and is written under the
  agency approver. Client links for these clients always ask for a one-time code,
  so this mode needs email to be set up. A client's reject is now "Request
  changes" and says what to change. Changing a client's approval rules closes
  the changes in review, which are regenerated to review them under the new
  rules. Adding or removing a client approver on such a client tells the other
  admins. Erasing a client approver now erases their comments too.

### Changed

- **Share-link verification codes go out from the firm's own sender (ADR 1141 follow-up, #6267).** The code email used `OPENWOP_NOTIFY_EMAIL_FROM` for every org. It now sends from the link org's configured sender address (the one its other transactional email uses), with the org's name as the From name, and falls back to `OPENWOP_NOTIFY_EMAIL_FROM` only for an org that has none. Minting a verified link is refused (`422 share_verification_unavailable`) only when neither is set. The transport is unchanged: the workspace's email Connection.

### Fixed

- A chat stream that ends on its idle timer still settles the turn (ISS-066, #6290).
- A throwing auth-change listener no longer signs a tab out or breaks `hardSignOut` (#6291).
- Public pages load inside their own full-height box, so the layout no longer shifts (#6311).
- The transcriber's default model comes from the catalog (#6247).
- The OAuth admin panel shows the redirect URI the server sends (#6282).
- A kanban batch assignment notice is withdrawn with its last card (#6284). The due-reminder sweep slice comes from the clock (#6279).
- Deploys: a service-account key is the firebase identity, so `--account` is not passed (ADR 1166 D11, #6319).
- Desktop: electron 45.3.0 → 45.3.4 (#6168).

#### Upgrading from 0.22.0

- **Required stop:** no. **Rolling-safe:** yes. One step, no stop:
  1. back up the database (and object store);
  2. 0.22.0 instances may keep running alongside 0.23.0;
  3. start 0.23.0 (sqlite 54 → 54, postgres 52 → 52, app 27 → 27);
  4. check that `/readiness` reports version 0.23.0.
- **Migrations:** none.
- **Client portal (ADR 1099 P4).** Nothing changes while `projects.client-portal` is off, which is the default. Turn it on per tenant, starting with a test tenant. An invite creates real outside access to one project. Adopters: see `docs/client-portal-adopter-guide.md`.
- **`metadata.aiDefault` (#6309).** A client that set a run's AI key through run metadata now gets the host's resolution instead. Configure keys through BYOK or the provider settings.
- **Registry settings removed (RFC 0266, #6256).** *(Added 2026-11-29; missing from the notes as published.)* Unset `OPENWOP_REGISTRY_TREE` and `OPENWOP_REGISTRY_LEGACY_V1_PATHS` if you set either. They are now ignored, and the host always reads `endpoints.v2`. A private registry must publish a v2 tree, or every boot install from it fails with `registry_v2_tree_missing`. Pinned versions must exist in that v2 tree. The default pins moved to `core.openwop.ai@1.5.2` and `core.openwop.http@2.1.3`, because the old `1.0.0` defaults existed only in v1.
- **v1-signed chain packs (RFC 0266, #6256).** *(Added 2026-11-29.)* Install them from the registry's v2 tree. For a pack you authored, run `npm run chains:migrate-v2 -- <pack-dir> --write` in `backend/typescript` and submit it to the registry for a v2 signature.
- **Config:** nothing required, except unsetting the two removed registry settings above if you set them. `VITE_BRAND_SITE_PUBLIC_MENU` is optional.
- **Steps:** back up the database, deploy the new backend image and then the frontend, and check that `/readiness` reports `"version": "0.23.0"`.

## [0.22.0] — 2026-11-25

A MINOR release under ADR 0052, for new features (ADR 1099 P3a, ADR 1161, ADR 1160 P3's primitives). There is **no migration** (sqlite 54 / postgres 52, app-migration 27), and **no route, env var or config key is removed or renamed**. The urgent part is #6269: every OpenAI image generation or edit without an explicit model has failed since OpenAI shut down `gpt-image-1` on 2026-10-23. Read "Upgrading from 0.21.0" for two behaviour changes:

- OpenAI images default to `gpt-image-2.6-sunburst`, and a vendor refusal now answers its real error instead of `provider_unavailable` (#6269);
- the remaining canvas lanes decide in the canvas's org (ADR 1160 P2), so a few cross-org paths stop working for P0-stamped canvases.

### Security

- **The stray canvas lanes decide in the canvas's own org (ADR 1160 P2, #6265).** The collab ticket, claim-seed and upgrade now use `canvasReadAllowed`, as the REST editor does (before: the owner half only). A present-remote token's org must be the canvas's. A share link's org must be the canvas's, at mint and in the publisher re-check that keeps a public link serving. Comments on `canvas_document` / `canvas_slides` require the path org to be the canvas's, then `canvasReadAllowed`. A document's `promotedCanvasId` must be a canvas the caller may read in the document's org. An app-builder sync binding from another org no longer writes the canvas. The ui-plugin `demo-artifact` checks `artifacts:read`. `test/adr1160-canvas-raw-read-ratchet.test.ts` pins every raw canvas read per file. `ctx.canvas.invoke` is not an access lane (its id is only a causation tag), so it is unchanged.

### Added

- **Facebook Page posting adapter (ADR 0953 P1a).** Campaign Studio's social
  publishing gains its first platform strategy: text and link posts to a client's
  Facebook Page through that client's own Meta connection, never another client's.
  The Page token is read and used inside the connection broker and never leaves
  it. A repeated or concurrent publish posts once, a post whose outcome is
  unknown is never re-sent, and AI-generated posts carry a "Made with AI" caption
  label. It stays off (`unsupported`) until an operator verifies it against a
  test Page with `scripts/social-sandbox-verify.mjs` and lists `facebook-page` in
  `OPENWOP_SOCIAL_VERIFIED_PLATFORMS`. The `meta-ads` connection pack (1.3.0) gains
  a separately consented "Post to your Facebook Pages" permission group.

- **A collaborator's proposals write nothing before a member approves them (ADR 1099 P3a, #6273).** A client tool may declare `effect: 'propose'`. In a collaborator turn its `run` returns proposals, and each becomes one approval of the new host kind `collab-proposal` (audience: `workspace:write` in the project's org). Approval ids are derived from grant, tool and idempotency key, so rerunning an interview adds nothing. Limits: 10 proposals per call, 20 propose calls per grant per day (`OPENWOP_COLLAB_PROPOSE_CALLS_PER_GRANT_DAY`), payload ≤ 16 KB with scope keys dropped. Deciding goes through the shared claim and reject routes: the decider needs `workspace:write` and passes the tool's optional `mayDecide` (403 `collab_not_decider`). Approve re-checks the grant (409 `collab_grant_ended` when it has ended) and then calls the tool's `apply`; an `apply` that throws reopens the row. Reject writes nothing and redacts the summary and payload. A collaborator's erasure redacts their proposals and cancels the pending ones.
- **`onOrgDeleted` hooks (ADR 1161, #6272).** A feature can register a hook that removes its own per-org rows that carry no `orgId` (which `deleteOrg`'s refuse-while-populated guard cannot see). Hooks run after the org is deleted, each in its own try. A failure is logged, audited with ids only (`org.deleted.hook-failed`), and never blocks the delete or the other hooks. Failures are retried by the default-window sweep, which gives up after 10 attempts (`org.deleted.hook-gave-up`), and skips legal holds and an org id that exists again. No feature registers a hook in this release; this is the seam CasaVoga's per-org rows will use.
- **`claimCanvasOrg` and the canvas backfill plan (ADR 1160 P3, code only, #6266).** `claimCanvasOrg` places an unplaced, tenant-shared canvas in an org by CAS: it never re-homes a placed canvas, refuses another tenant's org and a project-owned canvas outside its project's org, leaves content, version and `updatedAt` alone, and is audited. `planCanvasOrgBackfill` is a dry run (counts and ids only) that places only what is certain: a one-org tenant's canvases and project-owned canvases. `applyCanvasOrgPlan` performs a plan. **Nothing runs the backfill in this release.**

### Fixed

- **OpenAI image generation and edits work again (#6269).** `gpt-image-1` was shut down on 2026-10-23, and the default still named it, so every call without an explicit model failed with "The model 'gpt-image-1' does not exist". The default is now `gpt-image-2.6-sunburst`; the request contract is unchanged. A vendor refusal is no longer reported as an outage: a 400, 404 or 422 that names a missing model is `model_not_supported`, another 400, 404 or 422 is `invalid_request`, and a 429 is `provider_rate_limited`. A 401, a 5xx or a network fault is still `provider_unavailable`. All three are existing codes, and the image routes map them onto existing route codes: `invalid_request` to 400 `invalid_request`, `provider_rate_limited` to 429 `rate_limited`, and `model_not_supported` to the same 502 `host_capability_missing` as before, each with the provider code in `details.providerCode`. Edits now send the documented `image[]` field.

#### Upgrading from 0.21.0

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs 0.21.0` gives one step, no stop:
  1. back up the database (and object store);
  2. 0.21.0 instances may keep running alongside 0.22.0;
  3. start 0.22.0 (sqlite 54 → 54, postgres 52 → 52, app 27 → 27);
  4. check that `/readiness` reports version 0.22.0.
- **Migrations:** none.
- **OpenAI images (#6269).** No action. A host that pins its own image model is unaffected. Every image vendor refusal used to come back as 502 `host_capability_missing` with `details.providerCode: "provider_unavailable"`. Now a bad request is 400 `invalid_request`, a rate limit is 429 `rate_limited`, and a missing model is still 502 with `providerCode: "model_not_supported"`, so a client that retried every image failure as an outage now sees the refusal. The first live edit call is the check that OpenAI accepts the `image[]` field.
- **Canvas org enforcement, the remaining lanes (ADR 1160 P2).** Only canvases stamped since P0 (#6260) are affected. For those, a share link, present-remote token, app-builder sync binding or comment thread made through another org's path stops working, and a member who could read someone else's user-owned document or deck through comments or collab (but not through the editor) loses that inconsistent access. Public links minted through the canvas's own org keep serving. P2 writes no data, so a revert is the rollback.
- **Canvas backfill (ADR 1160 P3).** Code only. Unplaced canvases stay tenant-shared until an operator runs a plan, which is a separate, approved data write.
- **Org deletion (ADR 1161).** No change yet: the hook seam ships with no hooks registered. When a feature registers one, a failed hook never blocks the delete and is retried by the sweep.
- **Collaborator proposals (ADR 1099 P3a).** Nothing changes while `projects.client-portal` is off, which is the default; leave it off in production until P4.
- **Config:** nothing to change. `OPENWOP_COLLAB_PROPOSE_CALLS_PER_GRANT_DAY` (default 20) is optional.
- **Steps:** back up the database, deploy the new backend image and then the frontend, and check that `/readiness` reports `"version": "0.22.0"`.

## [0.21.0] — 2026-11-25

A MINOR release under ADR 0052, because it adds **app-migration 27**. **No route, env var or config key is removed or renamed.** Read "Upgrading from 0.20.0" for five behaviour changes:

- roster agents with no autonomy level are stamped `auto` so they keep running, while new agents default to `review` (ADR 1159);
- e-sign invites and completion emails are now really sent (#6248);
- an unpaged kanban read above 2,000 cards is refused (ADR 1155 P5b);
- a canvas created since ADR 1160 P0 opens only in its own org (ADR 1160 P1);
- the workspace switcher left the entry bundle (#6250).

There is no schema migration (sqlite 54 / postgres 52).

### Security

- **A canvas is read and written only in its own org (ADR 1160 P0 #6260, P1 #6262).** Every canvas create now stamps the org (workspace) it was made in, with creates and retries keyed per org. `canvasReadAllowed` / `canvasWriteAllowed` check `workspace:read` / `workspace:write` in the canvas's **own** org, ahead of the owner rule, and every lane that used them inherits the check: the editor, agent tools, run lanes, sharing mint, present-remote, the ui-plugin RPC and the MCP nodes. A path naming another org answers 404, even to a member of both. Agent canvas links carry `?org=`. Canvases created before P0 are unstamped, tenant-shared and unchanged. Runs with no person (a schedule, a webhook, app-builder inbound sync) declare `orgSystemLane` and keep their reach.
- **A switched-off collaboration surface admits no signed-in invite (ADR 1099 D1, #6258).** `createCollaborator` now checks the surface's switch as well as its org rule, which is what the accept lane already checked. The HTTP route was already safe; this closes the gap for direct service callers. Link-only collaborators keep their owner-feature gate.

### Added

- **A workflow's work-item proposal can carry card facets (ADR 1155 P2b, #6252).** `core.openwop.kanban-work-items` 1.3.0 accepts `facets` on each proposal item (at most 8 lower-case keys, values of 1–64 characters with no control characters), written at create and rewritten by `refresh`. `vendor.openwop.app-builder.workflows` 1.4.4 re-pins the node. Both are image-vendored packs; no production pin names them.
- **Transactional email carries a sender name, a Reply-To and the feature's own opt-out link (#6135).** `sendTransactional` / `sendTransactionalEmail` accept optional `fromName`, `replyTo` and `listUnsubscribe: { url }`, and the brokered transport passes them to the email adapter, which writes the name in each provider's shape (SendGrid `from.name`, Postmark `"Name" <addr>`, SMTP an address object). A `fromName` or `replyTo` with a control character (CR/LF), a display name or a list is refused: `invalid_header` at the seam, `email_header_invalid` at the adapter, with no provider request. `listUnsubscribe` is now also accepted for any `https:` path on the deployment's own `OPENWOP_PUBLIC_BASE_URL` origin; any other origin is still dropped. Existing callers are unchanged.
- **A client can talk to the project's agent (ADR 1099 P2, #6261).** `POST /host/openwop-app/collab/grants/:grantId/turn` runs one turn as an outside collaborator on a `project` grant. It answers only while the grant is usable (`checkGrantUse`, re-checked before every tool call) and the `projects.client-portal` switch is on (default off). It uses the firm's model credential, and a refused credential answers 503. Turns are capped per day at 50 per grant and 500 per tenant (`OPENWOP_COLLAB_TURNS_PER_GRANT_DAY` / `OPENWOP_COLLAB_TURNS_PER_TENANT_DAY`, 429 above). The run is owned by `collab:<collaboratorId>`, the message is fenced, and only tools from the new client registry (`registerClientProjectTool`, read-only `openwop:client.<kind>.*`) resolve; scope keys are dropped from model input at every depth. Each tool decision is audited (`collab-turn.tool`). The agent is the Project Guide (`vendor.openwop-app.projects.agents`) with one tool, `openwop:client.project.overview`. A grant can carry an `audience` label (registered by features), set on the Client access tab, and the projection and every client tool receive it; a grant without one gets the most limited view. A member cannot fork a collaborator's run: `409 collab_run_not_forkable`. The default-deny turn (`host/scopedToolTurn.ts`) and the outsider credential rule (`host/outsiderTurnCredential.ts`) are now shared with the anonymous chat-widget lane, which is unchanged. There is no thread yet: one turn, no history (P3).

### Changed

- **Agents propose, humans dispose, by default (ADR 1159, #6251).** A roster agent with no autonomy level used to run heartbeat picks with no human gate, because `autonomyOf()` read absent as `auto`. Absent now reads as `review`, new agents (API, hire screen, create wizard, agent author, portability import) store an explicit level defaulting to `review`, and existing agents keep their current behaviour through app-migration 27.
- **An unpaged kanban read above 2,000 cards is refused (ADR 1155 OQ-2, P5b, #6224). This is a contract change for API callers.** `GET /host/openwop-app/kanban/boards/:boardId` with no `limit` counts the board first, and `GET …/kanban/assigned` with no `limit` counts the caller's matching cards. Above 2,000 either answers `400 validation_error` with `details: { reason: "kanban_board_page_required", total, cap: 2000 }` and no cards. It never answers a truncated `200`, which an old client would render as the whole board. At or below 2,000 the response is unchanged, and a paged read (`?limit=`) is never capped. The SPA's agent board, agent view, "Assigned to me" list and dashboard tiles now read a page at a time, and `@openwop/cli` 2.2.0 `kanban board` and `kanban assigned` follow `nextCursor`. The personal board route (`/boards/personal`) is not capped.
- **The workspace switcher and client left the entry bundle (#6250).** `Sidebar` lazy-loads `WorkspaceSwitcher` behind its own static `/orgs` link, and `runsClient` / `exampleDataClient` load `workspaceClient` on first use. The host entry goes from 129.4 kB to 126.7 kB gzip, against its 130.0 kB budget.
- **Example data starts with nothing selected (#6231).** The page adds Select all and Select none. Load selected and Clear stay disabled until something is chosen, with a visible hint. The Clear dialog names the chosen types and the workspace.
- **The Project Guide (the agent an outside collaborator talks to) is no longer listed to a firm's members or on the A2A card; it still serves the collaborator turn (ADR 1099 P2, #6268).** The member agent list leaves out any agent whose every tool is a client tool (`openwop:client.*`), because in a member's chat it would have none. `vendor.openwop-app.projects.agents` 1.0.1 sets `a2aExposed: false`. The agent stays installed and resolvable by id.
- **Conformance suite pinned to 2.49.9 (#6253).** Schemas re-vendored at `v2.49.9`. No fixtures, capabilities or declarations change.

### Fixed

- **E-sign invites and completion emails are sent (#6135).** They went to the console stub, so no invite was ever emailed and `invitesEmailed` was always `false`. They now ride the transactional seam: the org's sender address and the requester's email Connection, with a per-signer ledger key so a retry never re-sends. `invitesEmailed` is `true` only when every signer's invite was accepted, and the signer's done screen promises the certificate email only when the org can send one.
- **Direct-host feeds carry the active workspace (ADR 1158 extension, #6232).** Kanban board events, notifications, channel presence and messages, and voice transcripts go straight to the backend host. They now send the `x-openwop-workspace-selection` header, so a signed-in caller in a shared workspace streams that workspace, not their personal one.
- **A site-tier, sign-in-required route can be the app home (#6245).** `resolveAppHome` accepts a `site` route whose `auth` is `required` (or omitted), so a white-label's `VITE_BRAND_APP_HOME_PATH` can point at a signed-in desk like DeckTalk's `/app/*`.

### Tests and tooling

- **The replay-safety fixture scrubs shell provider keys instead of refusing (ADR 1002, #6249).** A developer shell with `GOOGLE_API_KEY` or a similar key exported no longer turns the four `ai-replay-safety` files red, and the keys still never reach the run.
- **`reelNeedsKey` waits for the reel button under load (ADR 1039 D2, #6263).**
- **Docs:** v2 phase-1 sweep of the current docs, skills, scripts and UI copy (#6254); ADR 1160 (#6259); the release manager files user questions in the decision queue (#6257); Campaign Studio acceptance open items tracked (#6243).

#### Upgrading from 0.20.0

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs 0.20.0` gives one step, no stop:
  1. back up the database (and object store);
  2. 0.20.0 instances may keep running during 0.21.0's migrations;
  3. start 0.21.0 (sqlite 54 → 54, postgres 52 → 52, app 26 → 27);
  4. check that `/readiness` reports version 0.21.0.
- **Migrations:** app-migration 27 (`stamp-legacy-roster-autonomy`) runs once at first boot. It writes an explicit `autonomyLevel: "auto"` onto every roster agent that has no level stored, so those agents keep running heartbeat work automatically exactly as before. It touches only rows with no level, so expect one write per legacy agent and zero on a fresh install. Rolling back is safe without a reverse migration: older code reads an explicit `auto` as auto and an explicit `review` as review. This migration makes the next release a minor.
- **New agents now default to `review` (ADR 1159).** An agent created without an autonomy level proposes each heartbeat pick for approval instead of running it. The hire and create screens default to review, and every write stores the level explicitly. API callers that want an autonomous agent must send `autonomyLevel: "auto"`.
- **E-sign invites and completion emails really go out now (#6248).** Before this release none were sent. After it, any org with a sender address, whose requester has an email Connection, emails every signer their signing link and, once all have signed, the certificate link. An org without either keeps today's behaviour: the request is created, `invitesEmailed` is `false`, and the requester shares the link by hand. Check your sender addresses before deploying if a signer should not receive mail.
- **Canvas org enforcement (ADR 1160 P1).** Only canvases created since P0 (#6260) carry an org, and these open only through their own org: another org's path answers 404. A member of a different org loses access, which is intended. An MCP principal now needs membership in the org of a UI-created canvas. Public share links are unaffected. Minting a share link or a present-remote token needs write access in the canvas's org. P1 writes no data, so a revert is the rollback.
- **Deploy the new SPA together with this backend if any board, or any member's assigned list, holds more than 2,000 cards.** An older SPA reads the agent board and "Assigned to me" unpaged, and against this backend those reads fail above 2,000. The SPA's main board view pages above 500 cards, so it is unaffected either way.
- **API and CLI callers:** a script that reads a board or `/assigned` without `limit` gets the 400 above 2,000 cards. Page with `limit` and `cursor`, or upgrade to `@openwop/cli` 2.2.0 or later.
- **Client portal turns (ADR 1099 P2).** Nothing changes while `projects.client-portal` is off, which is the default; leave it off in production until P4 ships the portal UI. Two optional knobs cap turns per day: `OPENWOP_COLLAB_TURNS_PER_GRANT_DAY` (default 50) and `OPENWOP_COLLAB_TURNS_PER_TENANT_DAY` (default 500).
- **Entry bundle (#6250).** The host entry is about 2.8 kB gzip smaller. An adopter whose entry budget was tight (casavoga's was 445 B over after 0.20.0) gets that room back with no change of its own.
- **Config:** nothing to change. The two client-portal caps above are optional.
- **Steps:** back up the database, deploy the new backend image and then the frontend, and check that `/readiness` reports `"version": "0.21.0"`.

## [0.20.0] — 2026-11-24

A MINOR release under ADR 0052. **Nothing is breaking for API callers:** no route,
env var or config key is removed or renamed. It leads with a **security fix**: the
member Sharing API could mint capability links that only the host should mint,
including an e-sign signer link. Kanban boards group by a facet and page "Assigned
to me" (ADR 1155 P5). A held tool call is approved on a card in the chat (ADR 1156
P1). Two behaviour changes are worth reading (see "Upgrading from 0.19.0"): a replay
fork now refuses an AI call it has no record for, and the app reloads after a
confirmed workspace switch or create. No schema migration (sqlite 54 / postgres 52)
and no app migration (26). It is rolling-safe, not a required stop.

### Security

- **The member Sharing API can no longer mint host-only capability links (#6225).**
  `POST /host/openwop-app/sharing/orgs/:orgId/links` refused only `campaign_approval`
  and `client_report`. It now also refuses `sign_request`, `booking_manage`,
  `collab_invite` and `commerce_order` with the uniform 404. These are minted only by
  the host's own flows (requesting a signature, a booking, an admin's collaborator
  invite, a paid order), which are unchanged. `commerce_quote` stays shareable by
  members. The app's Sharing page never offered these types; the API did. Upgrade
  promptly if you expose the Sharing API.
- **A census keeps every share type classified (#6226).**
  `test/sharing-system-mint-only.test.ts` requires every share type to be either
  host-only or member-publishable content, and every visitor-lane mint to use a
  classified type, in host and `src/adopter/` code alike. A new share type fails it
  until it is classified. **Adopters: carry this test at sync.** It is the only
  reader of the `__assertMintAccessForTests` seam, so a fork without it reds
  `test-seam-export-ratchet`. A visitor-lane `document` mint in adopter code passes.

### Added

- **Approve a held tool call on a card in the chat (ADR 1156 P1, #6210).** A card
  appears under the turn that raised the held call, in the full chat, the tab deck
  and a persisted embedded chat. One press approves exactly that call and sends the
  Continue message. The card says whether the call ran, was refused (in the tool's
  own words) or was superseded because the model asked for different arguments. It
  is the existing conversation-tools approval, not a second path. Two host-extension
  run-log events place and settle it, carrying no arguments.
- **Kanban boards group by a facet, and a board page filters by facets and counts groups (ADR 1155 D3/D7, P5 backend, #6215).** `PATCH …/kanban/boards/:boardId` accepts `groupBy`, a facet key (`null` clears it), beside `name`. The paged `GET …/boards/:boardId?limit=` accepts `facet.<key>=<value>` (repeatable across keys, all must match; an empty value matches cards without the key) and `groupBy` (`column`, `assignee` or a facet key), which adds `groupCounts`. Cards' facets ride the card index's board markers, so changing a board's `groupBy` needs no rebuild. The index declaration is now versioned (ADR 1110, `version`): an index built before this change is rebuilt on its tenant's first read, or queued above 500 cards, never trusted.
- **`GET /host/openwop-app/me/workspaces` returns a short-lived `selectionToken` for a shared active workspace (ADR 1158, #6219).** See Fixed.

### Changed

- **A replay fork refuses an AI call it has no record for (ADR 1002, #6206).** When a
  `mode: 'replay'` fork reaches a model call whose request is missing from, or
  different to, what the source run recorded (including a source deleted or erased
  since), it now fails with `replay_source_missing` instead of calling the model
  live. This covers managed and bring-your-own-key calls, plain and with tools.
  Matching records are still served. A `mode: 'branch'` fork and ordinary live
  retries call the model as before. Each refusal logs a warning, sets the
  `openwop.replay_effect_blocked` span attribute and counts
  `openwop.effect.blocked{effect_kind="network-egress"}`. One case to know: forking a
  run after a twin-recall grant was revoked now fails rather than completing without
  the owner's data (ADR 0044 correction).
- **The app reloads after a confirmed workspace switch or create (ADR 1148, #6207).**
  The workspace switcher and workspace creation reload once the server confirms the
  change, unless a newer switch is pending; trial start reloads when the switch's
  outcome is uncertain. Auth listeners now all run
  before an error is reported, and the transition is owned by one state machine. The
  frontend entry-bundle budget rises from 129 to 130 kB gzip (129.3 kB today).
- **`pubsub_listener_recycled` logs a fixed `reasonCode` (ADR 0900 D2, #6230):**
  `pubsub_listener_ping_timeout`, `pubsub_listener_error` or `pubsub_listener_end`, so
  recycles can be counted by cause. `reason` is still logged, hashed as before.
- **Chain export keeps node layout (D1a, #6206).** The chain loader carries a node's
  `position` into the definition (it is not part of the definition hash), never its
  `name`, so no workflow's revision hash moves.
- **The unpaged kanban board read uses the card index, and `GET /host/openwop-app/kanban/assigned` pages (ADR 1155, #6220).** Once a tenant's card index is built and its legacy tenant index is verified, `GET …/boards/:boardId` (no `limit`) and every display read of a board read only that board's index slice and cards, not every card in the tenant. The response is unchanged. Otherwise the read is as before, so a legacy card with no tenant still shows. `GET …/kanban/assigned?limit=` (1–100; empty means 50) returns `{ cards, total, nextCursor? }`. A bad `cursor` or `limit` is a 400 with `details.reason`, and without `limit` the response is unchanged. The assigned list is now ordered by `updatedAt`, then card id, so ties have a fixed order.

### Fixed

- **The kanban due-date sweep visits every workspace that owns a board (ADR 1138 D4,
  #6212).** It took its workspaces from the agent roster, so a workspace with boards
  and assigned cards but no roster agents never got `task.due` notices. It now adds
  every workspace that owns a board, refreshed once an hour. Such a workspace's first
  sweep may send its overdue notices at once.
- **Example data writes land in the shared workspace you have open (ADR 1158,
  #6219).** With a shared workspace active, every streamed Clear, Load and demo
  provision was refused `409 example_data_workspace_mismatch`, because those writes go
  straight to the backend host, whose cookie still named the personal workspace. The
  page now sends a 10-minute workspace selection token in
  `x-openwop-workspace-selection`, signed with `OPENWOP_SESSION_SECRET`. It only
  chooses the workspace: it never signs anyone in, the membership check still decides,
  and the cookie is not rewritten. The page's error notice now sits beside its buttons
  and is announced.
- **A run that fails on a node's stated refusal now names the cause (#6229).** A node
  that threw a host error such as `conflict` (for example "Missing input: …") used to
  fail as `internal_error`, and the run-failed notice, the dead-letter `reason` and
  `run.failed.userMessage` said only "Something went wrong. Check the server logs."
  The node's own code is now kept, and for `conflict`, `not_found` and
  `validation_error` its message is what the user reads.
- **Escape closes the command palette as soon as it opens (#6227).** An Escape pressed
  before the first paint was lost and the palette stayed open.
- **The Email feature's not-found check, a stale route-collision entry and two
  identical stale-data notices (#6218).** `isEmailNotFound` now decides by the 404
  alone; the `/leaderboard` collision allowlist entry is gone (KickTodo left the repo);
  the operations page's two stale-data notices (service levels and run admission) now
  each name their panel, so a screen reader no longer hears one sentence for both.

### Tests and tooling

- **Test-only:** the w117–w121 grade-tests case asks (#6223), a midnight-safe
  usage-by-feature route test (#6222), the ADR 0145 `/leaderboard` reachability case
  scoped to in-tree routes (#6221), and ambient types for the notebooks pack, a
  checked `shaped()` accessor, an A2UI catalog derived from its schema and a test
  census that counts `it.for` (#6234).
- **`tracegate-ci` pinned to 0.10.6 (ADR 1028 P1, #6211).** It treats tests that start
  a process as opaque. The gate's shadow package decides nothing; its first run after
  upgrade selects the whole frontend lane once.

#### Upgrading from 0.19.0

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs
  0.19.0` → one step, no stop: back up the database (and object store); the schema
  permits 0.19.0 instances during 0.20.0 migrations; start 0.20.0 (sqlite 54 → 54,
  postgres 52 → 52, app 26 → 26); check `/readiness` reports version 0.20.0.
- **Migrations:** none. Schema stays sqlite 54 / postgres 52; app migrations stay 26.
- **Config:** nothing to change. If a proxy or CDN sits in front of the backend's
  direct host, it must pass the `x-openwop-workspace-selection` request header (the
  backend's own CORS allow-list already admits it).
- **Behaviour:** a `mode: 'replay'` fork that reaches an AI call with no matching
  record now fails with `replay_source_missing` instead of calling the model; use
  `mode: 'branch'` to re-run live. The app reloads after a confirmed workspace switch
  or create. Workspaces whose boards have no roster agents start getting due-date
  notices.
- **Adopters:** carry `test/sharing-system-mint-only.test.ts` at sync (it is the only
  reader of `__assertMintAccessForTests`). If your fork changed the entry-bundle
  budget, note that it is now 130 kB gzip.
- **Steps:** back up the database, deploy the new backend image and then the
  frontend, and check that `/readiness` reports `"version": "0.20.0"`.

## [0.19.0] — 2026-11-23

A MINOR release under ADR 0052. **Nothing is breaking for API callers or operators:**
no route, env var or config key is removed or renamed. Kanban boards get ready for
thousands of cards (ADR 1155 P1–P4): due dates can be cleared, cards carry `facets`,
the board read can be paged and filtered from a new card index, "Assigned to me"
reads that index, and host code gets batch create/patch commands. The 2,000-card
cap and its contract change (ADR 1155 P5b) are **not** in this release. Firms can
give a client access to one project (ADR 1099 P1, off by default). One behaviour
change is worth reading (see "Upgrading from 0.18.0"): approving a Campaign Studio
channel draft now creates that draft in the connected tool. No schema migration
(sqlite 54 / postgres 52) and no app migration (26). It is rolling-safe, not a
required stop.

### Security

- **Internal comment threads are shown only to members, failing closed (#6180,
  issue 6109).** `visibility: 'internal'` was stored but never filtered on read. A
  reader that does not say it is a member now gets shared threads only, and an
  internal comment read by id looks like a missing one. Every current door is a
  member door, so today's readers see no change.
- **An origin-denied browser-agent URL keeps origin and path only (ADR 1136 D8,
  #6181).** The log line and the stored session error used to carry the full URL,
  whose query or fragment can hold what was typed.
- **`POST /host/openwop-app/sales-maps/orgs/:orgId/geocode`: a miss (`503 capability_not_provided`) no longer returns `details.address`.** The caller already has the address it sent; the error envelope and logs no longer carry it (ADR 0464 §9, CHAN-F19 follow-up B).

### Added

- **`PATCH /host/openwop-app/kanban/cards/:cardId` accepts `dueAt: null` to clear a card's due date (ADR 1155 D6).** Clearing or changing the date archives the assignee's open due-date notices for that card, and the sweep sends a fresh one for a new date. An assignee with only assignment access still cannot change it.
- **Kanban cards carry `facets`, a small map of grouping keys (ADR 1155 D1).** At most 8 lower-case keys, each value 1–64 characters. Set them on `POST …/kanban/boards/:boardId/cards`, `PATCH …/kanban/cards/:cardId` (`null` clears the map; a key set to `null` clears that key) and on a work-item proposal, where `refresh` keeps them in step with the source. A bad map is a 400. The DSAR eraser clears them on the subject's cards.
- **`GET /host/openwop-app/kanban/boards/:boardId` serves one filtered page when you pass `limit` (ADR 1155 D3, P3c-1).** Query: `limit` (1–100; empty means 50), `cursor`, `column` (repeatable), `sort` (`order` or `dueAt`, undated last), `dueFrom` / `dueTo` (inclusive; a plain date covers the whole day), `overdue=true`, `assignee` (a user id, `me`, `none` or `role:<key>`) and `label` (repeatable, any of). The response adds `total` (every match) and `nextCursor`; `workItems` holds only the page's. A cursor reused with another query is a 400 with `details.reason: kanban_cursor_invalid`. The page reads the card index (P3b) and point-reads only its cards; a tenant whose index is still building gets the same page from today's read. **Without `limit` the response is unchanged.**
- **Kanban gains two batch board commands for host code (ADR 1155 D4/D5, P4).** `applyBoardCommand({ type: 'cards.create-batch', … })` creates up to 200 plain cards. Each card id derives from the item's `sourceId`, so a retried or resumed batch converges with no duplicates. `onExisting: 'refresh'` updates only source-owned facts, and `notifyAssignees` defaults to false. `applyBoardCommand({ type: 'cards.patch-batch', … })` re-dates or regroups up to 500 cards (`dueAt`, `priority`, `labels`, `facets`), each under its own compare-and-swap with an optional `expectedVersion`. Every item is reported on its own (`created` / `existing` / `refreshed` / `collision` / `failed`, and `updated` / `unchanged` / `conflict` / `not_found` / `invalid` / `failed`), and each batch fires one board event. There is no HTTP route; these are service commands for an in-process adopter.
- **Project client access (ADR 1099 P1, #6194).** A `project` grant kind (`view`,
  `comment`) and a **Client access** tab on the project page let a firm invite a
  client, or another firm, to one project. Behind the new `projects.client-portal`
  sub-toggle, default **off**. A project delete revokes its live grants.
- **Computer-use trajectory viewer and Connect-a-browser card (ADR 1136 P3b,
  #6192).** `/computer-use` lists a workspace's browser sessions and shows each step
  in host words, with URLs shown without query or fragment. Hidden behind the
  computer-use toggle.
- **A reallocation plan's proposer may withdraw it (ADR 1022 CP71WF-23, #6186).**
  Through the existing reject lane, in their own interactive session; the plan ends
  `withdrawn`. Approve is unchanged.
- **Shared quorum groundwork for two-party change-set review (ADR 0924 P2a / ADR
  0942 P3b, #6177).** One vote entry for member routes and the client portal, with
  per-party minimums and live re-checks. `client_and_agency` is still refused, so
  single-party behaviour is unchanged apart from the fixes.
- **Offline `onlineOnly` declaration (ADR 0873 D6, #6183).** A feature can keep a
  network-only lazy chunk out of its offline precache. No in-tree feature uses it, so
  no build output changes.

### Changed

- **Approving a Campaign Studio channel draft creates it in the real tool (ADR 0162
  correction, CMS2WF-6, #6200).** The four non-creative channel chains are now
  generate → approve → publish. The ad-variants chain creates the campaign
  **paused** when given an ad account, else a draft ad-copy document. Publish writes
  are keyed so a `:fork` or replay no longer makes a second draft.
  `core.openwop.workflows.marketing` is re-pinned to 1.2.3.
- **`GET /host/openwop-app/kanban/assigned` reads the card index (ADR 1155 P3c-2).** It used to scan every board in the table and read every card in the tenant. It now reads the caller's assigned cards and the tenant's role-addressed cards from the index, then only the boards those cards sit on, and checks board access once per board instead of once per card. The response is unchanged. A tenant whose index is still building is read the old way.
- **Kanban cards now keep a read index on every write (ADR 1155 P3b).** Each card create, move, re-date or delete also writes its ADR 1110 index markers: one per board, due date, assignee and role. That is about 10 extra kv writes per card write, measured in ADR 1155. The paged board read and "Assigned to me" read from it (below). Each tenant's index is built once, on its first indexed read: inline up to 500 cards, otherwise queued for the background sweep while reads take the old path.
- **One sweep now keeps every declared index (ADR 1155 P3a).** Commerce and media each ran their own copy of the ADR 1110 index upkeep: unfinished index writes, queued builds, and an hourly drift check of their own types. The upkeep now runs once, from the always-on entities feature, and its hourly drift check covers every indexed type. It drains two queued builds per tick, matching what the two copies did together. Its poll is `OPENWOP_SYSTEM_INDEX_SWEEP_MS` (default 60 s, minimum 10 s); an existing `OPENWOP_MEDIA_INDEX_SWEEP_MS` is still honoured. `OPENWOP_COMMERCE_INDEX_SWEEP_MS` now sets only commerce's own hourly step, which queues builds for product indexes that were never built.
- **An indexed read no longer rescans a verified collection (#6196).** The first
  read of a verified tenant index used to list the whole collection and rewrite
  every marker (25,001 writes on one board `GET`). It now records the backfill as
  done. Responses are unchanged.
- **Chat-widget counter rows written before ADR 0467 A5 are now erased.** They carried no `updatedAt` (and no `tenantId`), so neither the 2-day age-out nor the retention purger could see them, and they were kept forever. The kv age-out lane has a new opt-in, `stampMissingTimestamp`: a row with no timestamp is stamped with the time the sweep first sees it (compare-and-swap) and ages out from then, never sooner than its real last write. The four chat-widget counter stores use it, so their legacy rows go within 2 days of the upgrade (ADR 0464 §9, CHAN-F19 follow-up).
- **The CRM bounce breaker no longer reads the legacy raw-address dedup key.** That transition read had served its 2-day window after the hashed key shipped (CHAN-F19 #1). An instance that upgrades across both changes in one step may count one same-day redelivered bounce twice, once. Erasure still deletes both key shapes.
- **Five route families send their errors through the error envelope (ADR 1147
  GUARD-3, #6179):** media assets, admin, present-remote, memory and MCP's 401. Same
  status, code and message.
- **Conformance suite pinned to 2.49.8 (#6187).** No scenario, fixture or capability
  change.

### Fixed

- **Erasing a workspace member now reaches their booking links and territory rules** (ADR 0464 §9, CHAN-F19 follow-up B). A booking link they own is disabled, de-attributed and given a neutral slug (its public URL could carry their name); a link they only created for someone else keeps running. A territory assignment rule whose filter names them keeps its place but no longer matches them. Before this, nothing erased either, and the erasure census wrongly counted booking links as covered.
- **The sales-maps geocode cache no longer stores addresses.** Rows are keyed by a hash of the address, hold no raw address, and expire 90 days after their last write (manual rows used to be kept forever). Rows written before this change still hold a raw address, in the row and in its key, and expire on the same schedule. (An instance that already ran the v26 `rekey-geocode-cache` migration, including every v0.17.0 install, does not re-run it, so those rows are not re-keyed; they age out.)
- **Erasing a sales rep now always removes them from orphaned commission deal claims.** If another write touched a claim during the erasure, the rep's id could be left in it while the erasure reported success; the rewrite now retries (ADR 0464 §9, CHAN-F19 follow-up C).
- **Erasing a person now also blanks the decision suggestions the agent drafted from their chat messages.** The suggestion's title and summary paraphrase their words, and they used to survive the erasure even though the message itself was removed. A decision someone already recorded into the team ledger is kept as the team's record (ADR 0464 §9, CHAN-F19 follow-up D).

#### Upgrading from 0.18.0

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs
  0.18.0` → one step, no stop: back up the database (and object store); the schema
  permits 0.18.0 instances during 0.19.0 migrations; start 0.19.0 (sqlite 54 → 54,
  postgres 52 → 52, app 26 → 26); check `/readiness` reports version 0.19.0.
- **Migrations:** none. Schema stays sqlite 54 / postgres 52; app migrations stay 26.
- **One-time work:** each tenant's kanban card index is built on its first indexed
  read (a paged board read or "Assigned to me"): inline up to 500 cards, otherwise
  queued for the background sweep, and reads take the old path until it finishes.
  While 0.18.0 instances still run beside 0.19.0, cards they write carry no index
  markers; the hourly drift check rebuilds that tenant.
- **Config:** nothing to change. New optional `OPENWOP_SYSTEM_INDEX_SWEEP_MS`
  (default 60 s, minimum 10 s); an existing `OPENWOP_MEDIA_INDEX_SWEEP_MS` is still
  honoured, and `OPENWOP_COMMERCE_INDEX_SWEEP_MS` now sets only commerce's hourly
  step. Project client access stays off until you turn on `projects.client-portal`.
  The kanban board read pages only when a caller passes `limit`.
- **Behaviour:** approving a Campaign Studio channel draft now creates it in the
  connected tool (ads paused). If you install packs from the registry, the
  `core.openwop.workflows.marketing` 1.2.3 pin ships vendored in the image.
- **Not in this release:** the ADR 1155 per-board card cap (P5b) and its contract
  change.
- **Steps:** back up the database, deploy the new backend image and then the
  frontend, and check that `/readiness` reports `"version": "0.19.0"`.

## [0.18.0] — 2026-11-22

A MINOR release under ADR 0052. **Nothing is breaking for API callers or operators:**
no route, env var or config key is removed or renamed, and no default changes
meaning. A white-label can choose where a signed-in visitor lands
(`VITE_BRAND_APP_HOME_PATH`, requested by DeckTalk). Campaign Studio gains the
backend records and reads its guided flow will use (ADR 1154 P1/P2, D5/D7), with no
new screen yet. Client reports can be sent to a client's contacts as a view-only
link, behind two toggles that are off by default (ADR 0957 P2 slice 1). One behaviour
change is worth reading (see "Upgrading from 0.17.0"): a node-pack import that fails
on an I/O error now reports that error instead of `409 pack_restart_required`. No
schema migration (sqlite 54 / postgres 52) and no app migration (26). It is
rolling-safe, not a required stop.

### Security

- **A scheduled client report stops when its owner lost access (ADR 0957 P1
  security review, #6165).** A report slot set by a member who no longer has
  `workspace:write` on that client now skips before it starts a run (skip reason
  `client-access-lost`, shown in the schedules panel in four locales). Before, the
  slot kept starting runs that spent budget and failed.

### Added

- **`VITE_BRAND_APP_HOME_PATH` brand key** (`brand.appHomePath`, default `/dashboard`): where a signed-in visitor lands from "Open app", the app shell's `/` and the canvas editor's exit after a delete. Only a plain in-app path is accepted (no `//`, backslash, whitespace, scheme, query or fragment), and at navigation time it must be a registered workspace route whose feature is on and unlocked for the visitor, else `/dashboard`. When set, "Open app" goes through a new, reserved `/open-app` entry that does that check (a key of `/open-app` itself falls back). Unset, nothing changes. Requested by DeckTalk (#6166).
- **Link-only client report portal (ADR 0957 P2 slice 1, #6165).** Behind the
  `campaign-ops-client-portal` toggle and the client-reports sub-toggle, both off by
  default. `POST …/reports/:reportId/links` sends a PUBLISHED report to the client's
  active contacts as one view-only grant per contact, with an email that carries the
  link and no figures. Every view re-checks the grant, the report's state, both
  toggles and the sender's authority, so revoking or withdrawing takes effect at once.
- **Campaign records for the Campaign Studio guided flow (ADR 1154 P1, #6163).**
  `POST /campaign-studio/campaigns` creates a brief and its draft campaign together,
  `POST /campaigns/for-brief` creates or returns the campaign for an existing brief,
  review requests carry `campaignId` (`GET /reviews?campaignId=`), and a campaign row
  records each channel's outcome. The existing brief route is unchanged. All
  host-extension routes; no screen yet.
- **Campaign progress and home reads (ADR 1154 P2, #6167).**
  `GET …/campaigns/:campaignId/progress` and `GET …/home` fold a campaign's place on
  Brief → Plan → Create → Review → Launch → Measure from records the existing chains,
  gates and people already write. Nothing new is stored. A read that failed reports
  `unknown`, never "not started" or "done". The status agent tool answers through the
  same fold.
- **Spend approvals carry their campaign; attribution filters by campaign (ADR 1154
  D5/D7, #6171).** A `campaign-spend` approval raised in a campaign run, or for a
  one-campaign reallocation plan, records `campaignId` as a label (never part of the
  spend key). `/attribution?campaignId=` keeps only that campaign's row, after the
  client-scoped join.

### Changed

- **A node-pack import that fails on an I/O error reports that error (ADR 1152,
  #6164).** A missing or unreadable `pack.json`, an `EACCES` or a `realpath` failure
  used to answer `409 pack_restart_required`, which a restart cannot fix. It now
  answers the generic `502` with the real cause and still refuses the load. The
  guard's own refusals (changed manifest bytes or tree digest, a retargeted root, an
  already-bound path) stay `409 pack_restart_required`.

### Fixed

- **The e2e tenant-toggle pin retries a `409`** instead of failing when two
  Playwright workers pin the same toggle at once (#6170). Test-only.

#### Upgrading from 0.17.0

- **Required stop:** no. **Rolling-safe:** yes. `node scripts/upgrade-plan.mjs
  0.17.0 0.18.0` → one step, no stop.
- **Migrations:** none. Schema stays sqlite 54 / postgres 52; app migrations stay 26.
- **Config:** nothing to change. One new optional frontend build key,
  `VITE_BRAND_APP_HOME_PATH` (default `/dashboard`); rebuild the frontend only if you
  set it. The client-report portal stays off until you turn on both toggles.
- **Behaviour:** if you alert on `pack_restart_required`, an I/O failure during a
  pack import now arrives as a `502` with its own cause instead.
- **Steps:** back up the database, deploy the new backend image and then the
  frontend, and check that `/readiness` reports `"version": "0.18.0"`.

## [0.17.0] — 2026-11-21

A MINOR release under ADR 0052. **Nothing is breaking for API callers or operators:**
no route, env var or config key is removed or renamed, and no default changes
meaning. Four behaviour changes are worth reading before you upgrade (see "Upgrading
from 0.16.0"): an unpaged media list now comes back newest first, replacing a node
pack this process has already imported answers `409 pack_restart_required`, a
reallocation proposer can no longer decide their own plan, and an erased person
leaves every feature-toggle beta cohort. Subject erasure covers seven more stores
(ADR 0464 §9). An outside agent can propose a human-gated budget change over MCP
(ADR 0962 P2), collaborator grants can be renewed (ADR 0958), and the browser agent
can hand a sign-in to the person (ADR 1136 P3a). The CMS gains split columns, linked
gallery tiles, a video hero and a CTA photo band (ADR 1150, ADR 1153). Media assets
record their pixel size and their lists can be paged. Webhook retries arrive on
schedule, and the Postgres event listener recovers from a silent socket. No schema
migration (sqlite 54 / postgres 52) and no app migration (26). It is rolling-safe,
not a required stop.

### Security

- **A refused A2A push URL no longer echoes its credential (ADR 1147 GUARD-3,
  #6118).** The 30 direct error writes in `routes/agents.ts` now go through the error
  envelope. A `?token=…` in a refused push URL used to come back verbatim in the 400.
  The same move puts the job-search, podcasts, runtime-posture and tutorials error
  writes through the credential scrub and locale (#6116, #6117).
- **A reallocation proposer cannot approve their own budget plan (ADR 1022
  CP71WF-23, #6161).** The Intelligence route, the Analyst's chat tool and the
  reallocate chain wrote the approval with no named approvers, so the decide-time
  check passed the proposer. Every lane now binds approvers from the ADR 0942 policy,
  or else the client org's owner or admin. The sole-admin exception (ADR 1131) stays.
- **Subject erasure reaches seven more stores (ADR 0464 §9, CHAN-F19 #6–#12):**
  - private-prompt import claims (#6114);
  - a lead owner's capacity pools, which routing no longer re-creates (#6123);
  - notebook source summaries, with a strict backstop behind the best-effort seam
    (#6128);
  - a contact's name in deal titles and in companies named after them; a name-less
    convert now names the company after the email domain (#6129);
  - a connection's pairing, inbound-session and settings rows, deleted strictly
    (#6134);
  - stale builder-pair room keys (#6139);
  - feature-toggle beta cohorts and their pending replay copies (#6153).
- **The undeclared-key rewrite skips revoked and expired keys (#6138).** `report`
  counts live keys only, dead ones are counted as `inactive`, and `apply` never widens
  a dead key to `['*']`.
- **Dependencies:** the two stale desktop audit exceptions are deleted, so
  `scripts/audit-exceptions.json` is empty again (#6125). Desktop's Electron moves
  45.0.0 → 45.3.0 (#5435).

### Added

- **Campaign ops:** the MCP tool `campaign_propose_budget_change` creates a proposed
  reallocation plan and one Inbox approval. Nothing applies it until a person at the
  client approves and applies it (ADR 0962 P2, #6154).
- **Collaboration:** renew a collaborator grant, 180 days per renewal with no lifetime
  cap, at `POST /host/openwop-app/orgs/:orgId/collaborators/:id/grants/:gid/extend`
  (ADR 0958 Q1, #6145).
- **Browser agent take-over (ADR 1136 P3a, #6137).** In the host-loop lane, a sign-in
  step pauses the session and asks the person who opened it to sign in themselves.
  It expires after 15 minutes, allows at most 3 per session, and no field value
  reaches the model or the record. Production still constructs no browser adapter.
- **CMS:**
  - a `split` columns layout, linked gallery tiles and a same-origin `video` hero
    with a Pause/Play control (ADR 1150, #6132);
  - a `cta` can carry a photo behind the band (`imageToken`, `alt` required) and the
    hero's queue card (ADR 1153, #6160);
  - marquee cards with only a picture are drawn, named by their alt text (#6160).
- **Consent (ADR 1153, #6160):**
  - the built-in `/privacy` page shows and changes the visitor's analytics choice,
    exported as `VisitorConsentChoices`;
  - brand options `VITE_BRAND_CONSENT_CLEARANCE=off` and
    `VITE_BRAND_CONSENT_FOOTER=link`.
- **Media:**
  - every new asset records its pixel `width` and `height`, read from the image
    header; existing assets are not backfilled (#6141);
  - org caps and lists read an index, and lists take optional `?limit=` and
    `?cursor=` (#6112).
- **Notifications:** an approval names its project for board and campaign runs too
  (ADR 1109 D4, #6122).

### Changed

- **Media:** an unpaged asset list is now newest first; it used to be in id order
  (#6112).
- **Packs:** replacing a node pack this process has already imported answers `409
  pack_restart_required`; restart the host to load the new code (ADR 1152, #6157).
- **Consent:** in the grouped footer, "Privacy choices" sits in the bottom bar beside
  the utility links (#6160).
- **Pack versions:** `feature.campaign-ops.nodes` 1.5.0,
  `core.openwop.workflows.campaign-studio-mcp` 1.1.0, `feature.computer-use.nodes`
  1.2.0 and `feature.production.nodes` 1.2.1 (#6154, #6137, #6152).
- Planning docs: the film creative ADRs 1126–1131 (#5964), the Campaign Studio guided
  flow ADR 1154 (#6159), and the ADR 0942 D10.2 sole-admin correction (#6151).
- Test and tooling only: grade-tests waves 117–121 and floors, brand-agnostic public
  tests, a 375px CTA e2e case, and `tracegate-ci` 0.10.4 (#6127, #6130, #6140, #6143,
  #6149, #6120, #5729, #6115, #6131).

### Fixed

- **Production:** a campaign run in a workspace with Production off skips the plan
  step instead of failing, and run preflight no longer refuses it (ADR 0356 P1,
  #6152).
- **Webhooks:** retries arrive on their backoff schedule, not on the next free poll
  tick (RFC 0173, #6146).
- **Host events:** the Postgres listener survives a clean end, a half-open socket and
  a failed re-listen. `/host/events` had stopped delivering hours into a revision
  (#6133, #6136).
- **Campaign reports:** metrics a source never reported show as unavailable, not as a
  measured 0 (ADR 0159, ADR 0957, #5695, #6158).
- **Mobile:** the chat pocket and tutorial hints clear the mobile navigation bar (ADR
  0768, ADR 0488, #6158).
- **Admin:** a failed access or menu read shows a retry instead of looking like a
  denial or an empty menu (ADR 0203, ADR 0139, #5693).
- **Accessibility:** a scrolling table region is focusable in the same render that
  makes it overflow (#6144).
- **CDP:** a dropped purpose label counts as a violation in `isNonWidening` (RFC 0128,
  #6121).

#### Upgrading from 0.16.0

- **Nothing breaking.** No route, env var or config key is removed or renamed, and no
  default changes meaning. These behaviours change:
  - `GET` media asset and collection lists without `?limit=`/`?cursor=` still answer
    `{ assets }` / `{ collections }`, but the asset list is now newest first (#6112);
  - replacing an already-imported node pack in a running process answers `409
    pack_restart_required`. Boot installs, cold installs, same-version no-ops and
    agent, chain and data packs are unaffected (#6157);
  - the proposer of a reallocation can neither approve nor reject it (#6161). This
    applies only to plans proposed after the upgrade. **Plans still awaiting approval
    when you upgrade were created without named approvers, so their proposer can
    still approve them.** Reject every pending reallocation plan in the Inbox and
    propose it again after the upgrade. Plans expire 7 days after they were proposed,
    so after a week none are left;
  - an erased person leaves every beta cohort on the host, not only the erasing
    tenant's, including a same-string principal from another IdP (#6153);
  - protocol-route errors in `routes/agents.ts` gain `details: {}`, which the schema
    allows (#6118).
- **Schema:** no migration. SQLite stays at 54 and Postgres at 52.
- **App migrations:** none. It stays at 26.
- **Media index (not a versioned migration):** the first request after deploy builds
  the org index inline for a tenant with up to 500 assets. A larger tenant reads the
  old way until its background build finishes (#6112).
- **New optional environment variables.** Each defaults to today's behaviour:
  - `OPENWOP_MEDIA_INDEX_SWEEP_MS`: the media index upkeep poll (unfinished index
    writes, queued builds, and the hourly counter drift check). Default: 60 s,
    minimum 10 s.
  - `OPENWOP_PUBSUB_PING_INTERVAL_MS`, `OPENWOP_PUBSUB_PING_TIMEOUT_MS`: the Postgres
    listener's self-ping. Default: 60 s and 10 s.
  - `VITE_BRAND_CONSENT_CLEARANCE` (`off`) and `VITE_BRAND_CONSENT_FOOTER` (`link`):
    frontend build options. Default: unset, which keeps the 0.16.0 behaviour.
- **Forks that run the frontend tests:** reinstall the frontend (`npm ci`). A new
  `patches/cssstyle+4.6.0.patch` is applied by `postinstall`, and nothing else
  triggers it (#6158).
- **No env var or route is removed.** A rolling upgrade needs no downtime; back up
  first, as the planner says below.

`node scripts/upgrade-plan.mjs 0.16.0`: **1 step, not a required stop, rolling-safe.**
0.16.0 instances run against the unchanged schema. Back up the database (and object
store) first, because rollback is a restore, not a downgrade. Then start 0.17.0, and
its migrations replay on boot: sqlite 54 → 54, postgres 52 → 52, app 26 → 26. Check
that `/readiness` reports `version 0.17.0`.

## [0.16.0] — 2026-11-18

A MINOR release under ADR 0052. It carries one change that is **breaking for API
callers** (allowed in a 0.x minor, ADR 0052 §D1): a person is no longer added to an
org by their user id (#5945). See "Upgrading from 0.15.0". Every error response is
now `Cache-Control: no-store` (ADR 1147). A run's approval request reaches only
people who can open the run, and a share link can verify its recipient with an
emailed code (off by default). Stored API keys with an empty scope list can be
rewritten to an explicit `['*']`, and empty can then be made to deny, behind two
switches that are off by default (#6053). The Inbox gains Needs you / Updates /
Archived with one count. Collaboration, replay (RFC 0260 recipe 2), observability
(RFC 0262), Kanban due reminders, per-org media caps and the browser agent's
groundwork land, and a broad fix batch follows. One additive schema migration
(sqlite 54 / postgres 52); app migrations are unchanged (26). It is rolling-safe,
not a required stop.

### Security

- **Error responses are never cached (ADR 1147).** One guard, mounted first, stamps
  `Cache-Control: no-store` on every 4xx/5xx however it was written. That covers the
  126 direct `res.status(...).json()` writes, `.send`/`.end` and the catch-all 404.
  A route's stricter value stays; a weaker one is overridden and logged once per route.
  Behind Firebase, a header-less error used to be cached for 10 minutes on its URL
  (#5841, #6019, #6079, #6085, #6100).
- **A person is no longer added to an org by their user id (#5945, #6003).** See
  "Upgrading from 0.15.0" above.
- **A run's approval request reaches only people who can open the run (ADR 1140,
  #6020).** A named approver who cannot open the run is no longer asked. The run's
  operators are told instead, and if nobody named can open it, the request goes to
  them. SLA reminders follow the same rule.
- **A share link can require its recipient to enter an emailed code (ADR 1141,
  #6046, #6047, #6090).** It is off by default, so existing links are unchanged.
- **No path mints a new undeclared API key (#6053, #6056).** A stored one can be
  rewritten to an explicit `['*']`, and then empty can be made to deny (#6059; the
  switches are above).
- **Dependencies (#6099):** `qs` 6.16.1 (GHSA-6pq8) and `fast-xml-parser` 5.12.0
  (GHSA-474x) in the backend. Desktop's build-time `picomatch`/`minimatch` advisories
  have time-boxed, reachability-assessed exceptions: no fix exists upstream, and none
  ships in the app (#6092).
- **The free-text secret scrub keeps declared record-id prefixes whole (#6027).**

### Added

- **Kanban:** due reminders, and Open/Done on mirrored cards (ADR 1138, #5989).
- **Collaboration (ADR 1099 P0b/P0c):** firm collaborator routes gated per grant kind
  (#6078). Per-viewer projections, and a mint-time recipient check for grant kinds
  (#6101).
- **Replay:** the RFC 0260 LLM cache key recipe 2 on the effect ledger, behind
  `OPENWOP_LLM_CACHE_KEY_RECIPE_2` (ADR 1142, #6072).
- **Observability:** the v2 telemetry family behind `OPENWOP_TELEMETRY_FAMILY`, and
  resumed runs keep their trace (#6057). genAiSemconv 1.37.0, and spans carry the wire
  run id (ADR 1146, #6080).
- **Media:** per-org media caps set per deployment (#6107).
- **Chat:**
  - chain templates in the `/` picker (ADR 1143, #6067);
  - tool display summaries on a host channel, and feature links in chat (ADR 1040,
    #5545).
- **Campaign ops:** a house client for the firm's own business (ADR 1144, #6066), and
  set-up when clients already exist (#6082).
- **Preflight:** required features checked at run admission, in shadow mode first (ADR
  1134 P1, #6075).
- **Forms:** delete a clean submission from the list; refused under a legal hold
  (#6086).
- **Inbox (ADR 1125 P3, #6062):**
  - Needs you, Updates and Archived tabs with ONE count (#5909);
  - an empty state that names the last decision;
  - deep links that follow the tabs.
- **Browser agent groundwork (ADR 1136 P2).** Production constructs no browser adapter
  yet:
  - a session stops when a page script submits without approval (`unapproved_effect`),
    and a forked run never drives the browser (#6052);
  - the companion's `browser` mode (#6055);
  - the paired-device browser executor and one-capability pairing (#6077).
- **Film rehearsals:** private silent rehearsals and timing replay (#6069).

### Changed

- The conformance suite is pinned at 2.49.7 (#6045, #6083).
- `/pricing` serves the app shell when no pricing page is published (ADR 0391 b,
  #6061).

### Fixed

- **Public pages:** the PublicShell actions and CTA no longer overflow sideways at 360px
  with long CTA labels (#6110).
- **Inbox:** the fallback for an unknown request kind is truthful and links the
  activity log (#5843, #6050).
- **Auth:**
  - a sign-out in another tab takes the old account's data off this tab (#6043,
    #6044);
  - an open tab follows a sign-in made in another tab (#5842, #6041);
  - the session probe logs no failed request for a signed-out visitor (#5991, #6035).
- **Chat:**
  - finished runs keep no open wait, and the refusal banner is plain (#6068);
  - smoke-fixture agents leave the @ picker (#5799, #6024);
  - an agent's @handle comes from its name (#5800, #6023);
  - a finished run's outputs read as fields (#5849, #6040);
  - a turn's reply owns its writes, and the safe-mode copy says what it holds (#5908,
    #6033).
- **Reviews:** a wait that resumes on its own is not a review (#6081); an approval
  artifact reads as a document (#5844, #6025).
- **Chains:** bare param names bind for deferred workflows on every seeding (#6105).
- **CRM:** the reported v0 model pointer is accepted, and restoring v0 is allowed (ADR
  0954, #6104).
- **Agents:**
  - a repeated call is answered unless something wrote since it ran (#5932, #6018);
  - an agent's own board shows its kanban.add-todo cards (#5965, #6016);
  - the drawer's lane labels are translated (#5912, #6014);
  - a person's own workflow names show, not raw ids (#5911, #6029).
- **Profiles:** the twin tab loads its namespace (#5775, #6015).
- **Brand:** the footer text is editable in Appearance (#5913, #6039).
- **Email:** a stale template link shows not-found (#5962, #6037).
- **Admin:** refused and loading states use the full width (#5890, #6030).
- **Publishing:** the SPA shell refreshes as soon as its bundle is pruned (#5840, #6036).
- **Knowledge sync:** a changed file is replaced in place (#6031).
- **Connections:** the Google account id is recorded as `externalSubject` (#5983,
  #6028).
- **Memory:** "cannot" and apostrophe-less contractions are negators (#5774, #6011).
- **Tracegate:** a slow coverage take records "no footprint" instead of failing (#6064).

#### Upgrading from 0.15.0

- **Breaking for API callers (#5945, ADR 1123 follow-up).** A person is no longer
  added to an org by typing their user id:
  - `POST /host/openwop-app/orgs/:orgId/members` with a `user:` subject now answers
    `409 use_add_existing`;
  - a `PATCH` that binds a `user:` subject answers `409 use_link`.

  Use `POST …/members/add-existing` (a `candidateId` from `GET …/member-candidates`)
  and `POST …/members/:memberId/link`. openwop-cli 2.1.0 has `orgs members
  add-existing` and `link`. Exempt:
  - service and identity-provider subjects (`oidc:`, `saml:`, `scim:` …);
  - subject-less placeholders;
  - a host superadmin and the wildcard operator key.

  A fork's test fixtures must seed members through
  `/host/openwop-app/test/orgs/:orgId/members`.
- **Schema:** one additive migration. SQLite 54 and Postgres 52 add a NULLABLE
  `invocation_log.llm_cache_key` (RFC 0260 recipe 2), with no backfill. The 0.15.0 binary
  runs against the new schema unchanged.
- **Background job (not a versioned app migration):** `api-key-undeclared-rewrite`,
  idempotent. It does nothing unless `OPENWOP_API_KEY_UNDECLARED_REWRITE` is set:
  - `report` counts stored keys with an empty scope list, per tenant;
  - `apply` rewrites them to `['*']` (the same authority, now declared).

  Run `report` first.
- **New optional environment variables.** Each defaults to today's behaviour:
  - `OPENWOP_API_KEY_EMPTY_SCOPES`: `deny` makes an empty scope declaration deny
    instead of permit. Default: permit. Set it only after `apply` has run (#6053).
  - `OPENWOP_API_KEY_UNDECLARED_REWRITE`: `report` | `apply` (above). Default: off.
  - `OPENWOP_MEDIA_ORG_MAX_ASSETS`, `OPENWOP_MEDIA_ORG_MAX_BYTES`,
    `OPENWOP_MEDIA_ORG_MAX_COLLECTIONS`: per-org media caps for this deployment.
    Default: the built-in caps.
  - `OPENWOP_LLM_CACHE_KEY_RECIPE_2`: record the RFC 0260 recipe-2 key on each LLM
    effect. Default: off.
  - `OPENWOP_TELEMETRY_FAMILY`: advertise the v2 telemetry family. Default: off.
- **No env var or route is removed.** A rolling upgrade needs no downtime; back up
  first, as the planner says below.

`node scripts/upgrade-plan.mjs 0.15.0`: **1 step, not a required stop, rolling-safe.**
The schema permits 0.15.0 instances during the 0.16.0 migrations. Back up the
database (and object store) first, because rollback is a restore, not a downgrade.
Then start 0.16.0, and its migrations replay on boot: sqlite 53 → 54, postgres
51 → 52, app 26 → 26. Check that `/readiness` reports `version 0.16.0`.

## [0.15.0] — 2026-11-16

A MINOR release under ADR 0052. Run admission now checks a chain's required
parameters before a run starts (shadow-first: it logs, it does not refuse). A
sole admin can approve their own autonomy gate. Public-asset grants cover the
storefront, share links and e-sign, and the asset serve route gains its org
floor and signed reads, all behind `OPENWOP_ASSET_ACCESS` (off by default). A
client org's workflow definitions, and a private project's runs, are read only
by that client's or project's people. Kanban work items can carry an assignee or
a project role and be refreshed. Inbox requests name who asks and why, and
an open request cannot be archived away. Campaign Studio fixes land across market
intelligence, SEO briefs, campaign launch, the Strategist and approval waits.
The one-time legacy env-key id rewrite is removed, so **0.14.0 is now a required
stop** for an install that used env keys and never ran it. No schema or app
migration (sqlite 53 / postgres 51, app 26). It is rolling-safe. **New setting:**
`OPENWOP_ASSET_SIGNING_PREVIOUS_SECRET` (optional).

### Added

- **Run admission preflight (run admission preflight P0, #6005).** Before a run starts, the host checks that the chain's required parameters are supplied. P0 is shadow-first: a missing parameter is logged and the run proceeds, so nothing is refused yet.
- **A sole admin can approve their own autonomy gate (CC-GATE-2 G1, #6022).** When the person who would approve a gate is the only admin who could, they may approve it themselves. "A person" is read from the signed-in subject only, and the escape fails closed. A refused self-approval now says why and who can approve (CC-GATE-2 G0, #5996).
- Public-asset grants now also follow the commerce storefront, share links and e-sign (ADR 1122 P1b, #5952). With `OPENWOP_ASSET_ACCESS` on, a publicly listed product grants its images (not its downloads), a live share link grants every picture it shows (including on a draft page), and an open e-sign request grants the pictures in the signer's document and, once completed, the certificate. Unlisting, deleting, revoking or voiding takes them back. Nothing changes while the switch is `off`, the default.
- Signed asset reads (ADR 1122 P2, #5966): `signedAssetUrl(token, seconds)` mints a read of one asset that needs no session and lasts at most 15 minutes, for exports, renderers and model-provider fetches. The serve route admits a valid signature for exactly that asset, caches it no longer than it lives, and answers a bad or expired one with the same 404 as an unknown asset. Rotating the session secret keeps in-flight signed URLs working while `OPENWOP_ASSET_SIGNING_PREVIOUS_SECRET` holds the old one. Email pictures use public grants, not signatures.
- The asset serve route's org floor (ADR 1122 P1c, #5956). With `OPENWOP_ASSET_ACCESS` on, a signed-in read of a media-library asset owned by a client org also needs access in that org, so a workspace member outside client org X no longer sees org X's library. Workspace admins, personal workspaces, root-owned assets and assets a public page shows are unaffected. A lookup that cannot be read is refused rather than allowed. Nothing changes while the switch is `off`, the default.
- An operator can redact an affiliate's records for that affiliate's data-subject request (ADR 0464 §9, CHAN-F19 #5, #5978).
- **Inbox requests name who asks and why (ADR 1125 P1, #5922, #5958).** A request carries the asking automation's name (never its id, and never a person) and a host-composed reason; with no gate title the host writes one per kind. Only kinds a person can answer notify: an external-event wait no longer files a request. A credential request's Connect button opens the host's own connect route, never a link a pack supplied. An unknown request kind now tells the person to ask whoever runs the workspace to update the app.
- **An Inbox card names the ask and cannot silence an open request (ADR 1125 P2, #6001).** Unread is a labelled dot, priority shows only for high and urgent, and the second line reads "from {asker}" and the reason. A "…" menu holds Mark read/unread, Archive, Delete and View activity log. An open request offers no Archive or Delete, and "Archive read" leaves open requests alone (`:archive-read` takes an optional `keep` list of up to 500 ids). Repeated news with the same type, title and asker collapses into one card that expands in place; requests never collapse.
- **Kanban work items carry an assignee and can be refreshed (ADR 1137 P1–P3, #5985, #5987, #5988).** A work-item proposal may name an assignee (`assigneeId`) or a role (`assigneeRole`), with a reason, a source label and labels, all written only when the card is created. An assignee must be a workspace member who can read the board's subject, checked before any write (`kanban_assignee_invalid`), and is notified once. On a project's own board, `project:lead` and `project:contributor` address the card to that project's people; a role routes the card to "Assigned to me" and never grants access. `refresh` updates the title, description, due date and source label of existing work, and never touches the assignee, column, order or labels, a card in a terminal column, or a card a person deleted. `core.openwop.kanban-work-items` 1.2.0 carries all of this to workflow chains (`vendor.openwop.app-builder.workflows` 1.4.3).
- Groundwork for computer-use browser executors (ADR 1136 P1, #5997, #6000): an executor protocol, a closed-world tier table built from the executor's element report (credential fields are refused, unknown elements count as commit) and a host-run loop adapter. Nothing in production constructs the new adapter, so behaviour is unchanged.

### Changed

- **Market-intelligence digests read the pages they find (ADR 1116, ADR 1135; CC-CHAIN-7 #5900, CC-CHAIN-8 #5984).** `core.openwop.workflows.market-intel` 1.3.1: both chains fetch the discovered pages (`core.web.fetch`) and extract voice-of-customer per page. Discovery (`vendor.myndhyve.market-intel-discovery` 1.1.0) runs up to two live web searches and orders the fetch list so hosts that block automated reads go last; a run with no readable source fails typed `NO_FETCHABLE_SOURCES` at discover. The chains need a host that exposes `ctx.webResearch`.
- `seo.keyword-brief` saves its brief as a draft Document and searches its topic (CC-SEO-2, #5941); `feature.documents.nodes` 1.5.0.
- `core.openwop.ai` 1.5.2: chat nodes keep upstream fields after a port-less edge (CC-SEO-3, #5979).
- `marketing.campaign-launch` launches through the governed ad step, and `openapi-call` names a missing document (CC-CHAIN-1, ADR 1111, #5947).
- The host opts out of the `family.budget` and `family.production` conformance families at major 2 (#5977).
- The Meta Marketing API pin is re-read; its next review is due 2027-02-01 (ADR 0907 D0, #5982).

### Removed

- **The one-time legacy bearer-id rewrite job is gone (ADR 1045, CHAN-F18, #6006, #6021).** The `legacy-bearer-id-rewrite` background job and `OPENWOP_LEGACY_BEARER_REWRITE` no longer exist; 0.14.0 is the last release that carries them. **If you upgrade from before 0.14.0 and have not run the rewrite, upgrade to 0.14.0 first and run it there** (`OPENWOP_LEGACY_BEARER_REWRITE=report`, read the `legacy_bearer_rewrite` log line, then `apply`), then continue. Skipping it leaves records carrying a legacy `bearer:<8>` id (delegations an env key minted, run actors, scheduled jobs, env-key-created org members) without operator standing, with no tool left to rewrite them; they fail closed and nothing moves to the wrong key. An install that already ran the rewrite, or never used env keys, has nothing to do. A leftover `OPENWOP_LEGACY_BEARER_REWRITE` setting is ignored. `releases.json` now marks 0.14.0 a required stop for this, so `node scripts/upgrade-plan.mjs <from>` lands on 0.14.0 before going past it (RELEASES.md v0.14.0, corrected 2026-11-16).

### Fixed

- Campaign Studio: the Strategist opens with the campaign named (CC-HUB-2, #5994); personas are reachable in the hub and messaging prose is never cut (CC-HUB-1, CC-BRIEF-2, #5975); the creative-briefs step skips when its feature is off (CC-CHAN-3, #5981; `feature.campaign-channels.nodes` 1.19.2).
- Chat: an agent is told which runs in its history it started (CC-STRAT-2, #5986); run digests say a run waiting on an external event continues on its own (CC-STRAT-3, #6004); an external-event wait never asks for input (CC-ORCH-3, #5976).
- Inbox: a request about a deleted run is over too (ADR 1124, #5955).
- Crawlers get the pricing page's preview at `/pricing` (ADR 0391, ADR 0384, #6026). The shipped `firebase.json` gains a rewrite for it.

### Security

- **A private project's runs are read only by its people (ADR 1133, #5970, #5971).** An org viewer outside a private project could open and list its runs, read their events, and read what they delivered in the artifact library. A run a private project is working on now needs read on that project. The project is worked out from where the run came from (a card on the project's board, a project schedule, or a campaign) and is never stamped on the run, so a fork follows the same rule. A refused run or artifact reads as not found and drops out of lists. Runs with no project, or in an org-visible project, are unchanged.
- **A client's workflow definitions are read only by that client's people (ADR 1132, #5969, #5973, #5980).** Child runs inherit the client and carry no client content, the builder's template client choice reads orgs through the shared org selection, and the model-facing lanes apply the same client floor (`mayLaunchOwned` is required, so a caller without it does not compile).
- A person's settings preferences and BYOK counters are erased with them on a data-subject request (ADR 0464 §9, CHAN-F19 #4, #5948).
- **A campaign step's requester can no longer approve it themselves through the plan exemption (CC-GATE-3).** Campaign autonomy gates fell back to a plain approval when a plan-exempt operator ran a campaign in a workspace whose plan lacks the marketing bundle. The frozen policy now applies there too, so the person who requested a kernel, creative, spend or experiment-promote step cannot approve it, unless they are the only admin (the sole-admin rule above).

#### Upgrading from 0.14.0

- **No required stop at 0.15.0; rolling-safe.** `node scripts/upgrade-plan.mjs 0.14.0`
  gives one step. No schema or app migration (sqlite 53 / postgres 51, app 26).
- **From before 0.14.0, 0.14.0 is a required stop.** An install that used env
  keys (`OPENWOP_API_KEYS`) and never ran the legacy bearer-id rewrite must land
  on 0.14.0 and run it there (`OPENWOP_LEGACY_BEARER_REWRITE=report`, read the
  `legacy_bearer_rewrite` log line, then `apply`). `upgrade-plan.mjs <from>`
  plans that stop. A leftover `OPENWOP_LEGACY_BEARER_REWRITE` is ignored on 0.15.0.
- **Deploy the backend before the frontend.**
- **Client-scoped workflows:** a member who reads workflows only through one
  client org no longer sees other clients' definitions. Grant tenant admin to
  anyone who still needs them all.
- **Private projects:** a run a private project is working on, and what it
  delivered, need read on that project.
- **Run admission:** P0 only logs a missing required parameter; nothing is
  refused in this release. Check the logs before a later release enforces it.
- **Hosting:** if you forked `firebase.json`, carry the new `/pricing` rewrite.
- **Asset access:** `OPENWOP_ASSET_ACCESS` is still `off` by default. With P1b,
  P1c and P2 present, `report` now covers every public surface; set
  `OPENWOP_ASSET_SIGNING_PREVIOUS_SECRET` when you rotate the session secret.
- **Market intelligence:** the digest chains need a web-search provider
  (`ctx.webResearch`); without one, discovery fails typed.
- **Inbox:** external-event waits no longer file Inbox requests, and
  `POST …/notifications:archive-read` accepts an optional `keep` id list
  (without it the route is unchanged). The Inbox UI no longer archives open
  requests.
- Back up the database before upgrading. After the upgrade, check that
  `/readiness` reports `version: 0.15.0`.

## [0.14.0] — 2026-11-15

A MINOR release under ADR 0052. It adds readable Inbox requests that close
when their step ends, feature wording on approval cards, hideable menu entries,
paged product and order reads with a product cap you can set, and new CMS
sections and site-nav options. Private projects now admit only their members
and the org's admins. Listed operators keep their plan exemption inside runs and
chat tools. An agent no longer denies a tool call it made after an approval.
The model catalog is refreshed. One schema migration adds an index (sqlite 53 /
postgres 51); app migrations stay at 26. It is rolling-safe, with no required
stop. **New settings:** `OPENWOP_COMMERCE_MAX_PRODUCTS_PER_ORG`,
`OPENWOP_COMMERCE_INDEX_SWEEP_MS` and `OPENWOP_CMS_OVERLAY_REALIGN`, plus two
default-off flags, `OPENWOP_BOUNDED_LOOPBACK` and `OPENWOP_INTERRUPT_RESOLVED_VIA`.

> **Corrected 2026-11-16.** Three Added entries (ADR 1122 P1b, P1c and P2) were
> filed here after the v0.14.0 tag (8a2fcb0fbb). Their PRs (#5952, #5956 and
> #5966) merged after it, so the v0.14.0 bundle does not have them; they ship in
> 0.15.0 and moved to that section. The released v0.14.0 artifact is unchanged.

### Added

- Public-asset grants follow what public surfaces show (ADR 1122 P1a). With `OPENWOP_ASSET_ACCESS` at `report` or `enforce`, a published CMS page grants anonymous read of every picture its readers can reach: its own sections, shared sections, a running experiment's variants, and its SEO image. Unpublishing, deleting or editing it revokes what it no longer shows, within a minute for these paths and within about an hour for paths without a hook. A reconcile on a two-minute tick, under a lease and in bounded slices, keeps the grants in step and backfills pages published before the switch. A failing lookup keeps existing grants rather than revoking them. Nothing changes while the switch is `off`, the default.
- `OPENWOP_ASSET_ACCESS` (`off` by default, `report` or `enforce`): the asset serve route (`GET /host/openwop-app/assets/:token`) decides who may read an asset instead of serving anyone holding the token (ADR 1122 P0, issue 5929 item 3). A read passes for an operator, a person who still belongs to the asset's workspace, or an asset a public surface has granted. `report` serves everything and logs `asset_access_would_deny`; `enforce` refuses with the same 404 an unknown token gets. Session reads are `private` and vary on Cookie, and public-grant reads are cacheable for 60 s. A stale or refused session cookie reads as no session, so public pages' images keep loading. No public surface registers grants yet (P1), so `enforce` waits for P1, P2 and seven days of `report`.
- `OPENWOP_CMS_OVERLAY_REALIGN` (`report` or `apply`, unset by default): a one-shot background job, `cms-overlay-realign`, that puts the base's item states back into stored CMS translations saved before ADR 1038 D8 and ADR 1112 D6 aligned them (DG-1112-6). Until it runs, such a translation shows its own lock weeks, lead days and states. `report` logs the counts (`app_bg_job_cms_overlay_realign`) and writes nothing; `apply` repairs each page with a compare-and-swap, keeping its version, author and translation stamps, and marks the job done. The daily `staleItemOverlays` gauge then reads 0.
- A page's `siteNav.ctaHref` sends its header and footer button (`siteNav.cta`) to an app route or a `#fragment` on that page instead of the page itself (ADR 1113 D5). It needs `cta`; an external href is refused.
- A page's `siteNav.links` adds menu entries for destinations that are not CMS pages: an app route (`/discover`) or a `#fragment` on that page (ADR 1113). Each entry has its own label, group, optional description, order and group heading, so a site with two pages can fill a four-column mega menu and its grouped footer. Up to 12 per page; an external href is refused.
- CMS AI rewrite (improve, shorten, fix, …) handles larger `scheduleSim` sections the way translation does (ADR 1112 P6): words and ids only, up to 8 parts, joined by id, under one 45 s deadline. Translate and rewrite now share one parts runner.
- CMS AI translation handles larger `scheduleSim` sections (ADR 1112 P3): the model is sent the words and ids only, and a section still too large for one reply is translated in up to 8 parts (about 340 decisions), joined by id. Larger ones are still refused, with the number of parts they would take. The submit sweep counts each part against its budget.
- CMS `scheduleSim` reads a real catalog (ADR 1112 P2, #5816): up to 1,500 decisions on 40 milestones (fewer once translated: each translation is a whole copy, so about 1,500 with one translation and about 775 with three), grouped by `phases`, `categories` and `roles` (each a `key` and a `label`; a decision names them by key). Visitors set lateness per role, per phase × category cell, or per decision. A scenario's role-only rules fill the role controls. A grid counts each cell's decisions and its late ones; an open cell or milestone lists 12 decisions, then "Show all". Crawlers get milestone dates and counts by phase. Decisions no longer need `options`.
- CMS `scheduleSim` replays its schedule and reports what was missed (ADR 1112 P1, #5816). Set how late decisions come in, then play the result: a week every 0.6 s, stopping at the finish; under reduced motion a "next missed lock" step replaces the animation. The summary adds the locks missed, each naming the decision that held it longest and its rework, and the late decisions and late orders. The section opens on the first milestone that owns a decision.
- CMS `statusTable` can sit beside its copy (ADR 1080 D17, #5765): an optional `points` list under the head, and `head: 'split'` puts the head and its points in the first column and the table in the second. Unset, a section is unchanged.
- CMS `scheduleSim` can open on the scenario controls (`startMode: 'whatIf'`) and keep its summary in view while answers change (`stickySummary: true`), below the public site's sticky header (#5779 B5, ADR 1080 D18).
- CMS hero `visual: 'queue'` can set a photo: the queue card sits over the photo's lower edge from 900px and stacks under it on a phone (#5779 B7, ADR 1080 D19).
- A page's `siteNav.groupLabel` names its nav group in the public menu and the grouped footer, in place of the stock heading (Product, Who it's for, …); the first page in the group, by order, that sets it wins (ADR 1105 D11, #5779 item 8). It needs `siteNav.group`, and like every nav label it serves in the site's base language.
- CMS `marginCalc` and `allowanceGap` sections (ADR 1105 P1): a margin worksheet (cost and markup to client price and gross margin, and the markup a target margin needs) and an allowance worksheet (an allowance beside the expected spend, line by line, with the overrun total; lines under their allowance are not netted). The authored figures are starting values the reader edits, and crawlers get the worked answer.
- CMS `partyViews` and `stageChart` sections (ADR 1105 P2): a switch between the parties on a project, showing what each needs and a sample of what each sees, and a chart of counts by stage, grouped, with totals in the legend. Every party and every count reaches crawlers; a stage's count and group follow the base layer in a locale overlay.
- **Commerce catalog index (ADR 1110 P1).** The content kernel keeps declared indexes for
  system types, written inside its own writes and repaired after a crash, and
  `commerce.product` declares one: name order, category, tag, search token and low stock.
  The per-org product cap now reads a maintained counter instead of loading the catalog on
  every create, and the kernel's at-the-cap recount counts in the database. New reads for
  the next phase: `listProductsPage` (paged, filtered, searched), `getProducts` and
  `iterateCatalog`. A catalog-index sweep repairs unfinished index writes each tick and
  checks every tenant for drift hourly (a drifted one is rebuilt in the background); the `commerce-catalog-index` integrity gauge
  reports drift and the backlog. No caller moves yet and the cap is unchanged (5,000).
- **Signed-in approval gates (ADR 1120, #5920).** `core.approvalGate` and `core.chat.approvalGate` take `decide: 'signed-in' | 'link'` (default `'link'`, unchanged). Under `'signed-in'` a token resolve is refused with 403 `interrupt_requires_session`, and the approval email carries no token, only a Review link to the person's Inbox row. `/inbox` survives sign-in (`signInReturn`). `vendor.myndhyve.chat` 1.5.0.
- **Add a person who already has an account to an org (ADR 1123, #5944).** Org admins pick from the people in orgs they can act in (`GET /orgs/:orgId/member-candidates`), and superadmins can look up one vouched email. `POST …/members/add-existing` binds the person at once, and `POST …/members/:memberId/link` binds a row added without an account. Both are audited on the security chain, and only the person added is notified. Nothing links automatically at sign-in.
- **Create forms open from a header button (#5923).** `/projects` puts "New project" in the page header and opens a shared `ui/CreateDialog`, instead of a permanent form above the list.
- Approval gates can use a feature's own wording (ADR 1040 D7 phase D, #5542). `core.approvalGate` takes `actionLabels`, `promptKey` and `declineExpected`, checked closed-world (`invalid_config`); the chat, run-page and `/reviews` cards show them, and a key missing from the catalog falls back to the standard label. `declineExpected` swaps the red reject confirm for a neutral "Decline this?". A feature can register a result card for finished runs with `registerRunResultRenderer`.
- Inbox requests are readable (ADR 1109, #5797, #5832): a request shows the gate's own title and prompt under the chain's name, with a chip linking its project. The Needs-you banner no longer says "all clear" above waiting requests.
- An Inbox request is marked done once its step ends anywhere: chat, email link, API, CLI, a timeout or the run ending (ADR 1114, #5868, #5870). "Archive finished requests" (`POST /host/openwop-app/notifications:archive-resolved`) clears rows left over from before this release. The schema migration adds a partial index on `notifications` for it.
- Menu settings can hide any menu entry, not only feature-gated ones (ADR 1106 P1, #5903). Settings and Menu settings stay visible so a menu can always be fixed; they can still be moved. Hiding changes the menu only: the page still opens for whoever may open it.
- Campaign Operations can add a client's CMS page as a campaign asset from the Operations page (`GET /host/openwop-app/campaign-ops/clients/:orgId/asset-candidates`, CC-OPS-1, #5852). A 400 for an unknown editable field lists the valid field paths in `details.valid`.
- The builder shows config forms for the in-tree `core.email.draft` and `core.email.send` nodes (CC-SEO-1, #5862).
- Bounded refine loopback from an approval gate back to the node it reviews (ADR 1058, RFC 0258, #5583, #5850, #5886). Off by default behind `OPENWOP_BOUNDED_LOOPBACK`; with it off, a definition with a `loopback` edge is refused `capability_required`.
- Token resolutions can record `interrupt.resolved.resolvedVia` (ADR 1059, RFC 0259, #5585, #5848). Off by default behind `OPENWOP_INTERRUPT_RESOLVED_VIA=true`; with it on, a token resolution of an interrupt that has an approver list and no signed voter is refused `403 resolved_via_unbound`.

### Changed

- **Nav words have one source (ADR 0874 P3).** A menu entry carries a `nav` catalog key, or an English literal when it has no key (an adopter's feature), never both. Every menu surface reads it through `chrome/navText.ts`. The 198 duplicate literals were a second copy of the catalog's English in the entry chunk: 129.0 → 126.6 kB gzip. The entry ceiling stays at 129 kB by the user's decision, leaving about 2.4 kB of headroom. `FeatureNav.label` and `hint` are now optional: an adopter entry that sets `labelKey` drops its literal, and one without a key keeps it.
- CMS `scheduleSim` (ADR 1112 P1): the live "answer against the clock" mode is removed; it could not be played and never ended. `startMode` and the decisions' `choices` are no longer stored. A lead time is counted back from a lock only when the decision sets `back: true`; otherwise the lock is the decide-by date, so decisions on existing pages that set a lead time now fall due later. A decision with an unknown lead time is dated to its lock and can be late. Two milestones or two decisions sharing an id are now refused (400): the model keys both by id.
- CMS `scheduleSim` locale overlays change words only (ADR 1112 P2): a translation is matched to the base by id (an item the base lacks is dropped, one it lacks is the base's copy, so every language has the same decisions and finish), then ids, keys, references, numbers and flags (`back`, `leadUnknown`, `dependsOn`, …) follow the base. A decision's `decider` stays translatable, and a scenario rule that names one takes its translated name. Every saved decision gets an id. `startDate` is base-only; an impossible one is dropped. A section whose base and translations together pass 850 kB is refused with its size (a page saves as one 1 MB request, and each translation carries a whole copy of the decisions). A translation that leaves the milestones out, or was written before the base grew, now saves.
- CMS pages whose sections pass 975 kB are refused with their size (a page saves as one 1 MB request). AI translation and rewriting refuse a section over 12,000 characters up front, instead of failing after two full-size model calls; the publish-time auto-translate skips such a section and goes on. (About 40 scheduleSim decisions fit; a larger catalog is translated by hand for now.)

- A locale overlay can no longer change a number in a list item (ADR 1105 D5). A columns stat tile's `count` (ADR 1063) now follows the base layer like an item's `state`, as do the new worksheet figures; an overlay that set a different count is corrected on its next write.
- **Product lists are paged (ADR 1110 P2).** The admin product list, the public storefront,
  the UCP catalog, the Store Assistant's `list-products` tool and the commerce workflow
  surface return one page instead of the whole catalog. The admin list and storefront take
  `limit` and `cursor` and return `nextCursor`; the UCP catalog uses UCP's
  `pagination: {has_next_page, cursor}`; the tool returns 50 and a `nextCursor`; the
  workflow node returns the first 200 matches. The Products tab searches and filters on the
  server, says "Showing X of Y" and loads more on request; product pickers search as you
  type (a new shared `Combobox`).
- **Product search matches names, tags, categories and variant names, not descriptions**
  (ADR 1110 D3). Storefront search still finds products by description where semantic
  recall runs. Discovery search reads at most 1,000 candidates and says when a count is a
  floor.

- **No whole-catalog read remains (ADR 1110 P3).** `listProducts` is deleted. The
  data export pages products with a cursor (the export door accepts a paged exporter and
  the download follows `nextCursor`); the public product feed streams in batches; the
  feed settings count up to 10,000 items; a catalog push sends at most 10,000 changes per
  approved push and reports how many remain; product embeddings rebuild in batches, and a
  catalog over 5,000 products is re-embedded by a background sweep instead of inside a
  search; demo seeders and entities erasure read a page at a time.

- **The product cap is a setting (ADR 1110 P4).** `OPENWOP_COMMERCE_MAX_PRODUCTS_PER_ORG`
  sets how many products a workspace may hold: default 5,000, up to 500,000. An invalid
  value is logged and the default stays; the cap error names the setting.

- **Legacy env-key ids no longer match (ADR 1045, CHAN-F14).** An issuer id in the
  old `bearer:<first 8 key characters>` form now matches no configured key, even when
  only one key has that prefix. Records still carrying one (delegations an env key
  minted, run actors, scheduled jobs, env-key-created org members) lose operator
  standing until rewritten. **If you have not run the rewrite:** set
  `OPENWOP_LEGACY_BEARER_REWRITE=report`, read the `legacy_bearer_rewrite` log line,
  then set `apply`, before or after upgrading. The job is kept for this.

- **Order lists are paged (ADR 1110 P5).** The order cap counts live orders from a
  maintained index instead of loading them. The admin order list returns one page, newest
  first (`cursor`, `limit`, `total`), and filters by status on the server; the Store
  Assistant's `list-orders` tool returns 50 with a `nextCursor`; the workflow surface
  returns the newest 200; the data export pages orders. The Orders tab loads more on
  request and finds a full order id directly.
- A person added to an org through the older free-text `subject` lane of `POST`/`PATCH /orgs/:orgId/members` is now audited and notified like the new lanes (ADR 1123 interim, #5949). Service and IdP subjects are not notified.
- Project membership and visibility changes are recorded on the security audit chain (ADR 1118, #5914).
- Conformance suite and spec artifacts pinned to 2.49.1 (#5927).
- **Private projects admit only their members and the org's admins and owners (ADR 1118, #5904).** Before, every org editor could read and write every private project. A non-member editor now gets 404, documents the project owns included; a member still needs `workspace:write` to write. Making a project private adds the person who did it as a lead. Org-visible projects are unchanged.
- **Listed operators keep their plan exemption in chat tools and inside runs (ADR 1108; #5796, #5805, #5813, #5817, #5819, #5837, #5867, #5879, #5880).** `POST /runs` and `:fork` record it for a listed superadmin, and it is re-checked at each use; scheduled, triggered, heartbeat and sub-workflow runs never get it. A plan refusal from the campaign tools reads `not_entitled`, not `feature_disabled`.
- **The model catalog is refreshed (November 2026, #5760).** Added `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`, `gemini-4-argon` and `gemini-4-carbon`; the Anthropic `quick` default is `claude-haiku-5-5`. Removed as deprecated: `gemini-3.7-flash`, `gemini-3.5-flash`, `gemini-2.5-flash` and `gemini-2.5-pro`. A stored setting or agent that pins one of those needs a new model.
- **A pack can no longer replace a node the host registers itself (#5808, #5810).** `core.web.search` always runs the host's node (SSRF-guarded, BYOK `web-search` key), even once the web-search pack has loaded.
- **Adopter hook renamed (ADR 1099 P0, #5773):** `registerCollaborationOrgGate` is now `registerDefaultCollaborationSurface`, taking a collaboration surface. Only an adopter feature that called the old hook needs a change.
- `POST /runs` refuses a run input that contradicts a parameter the chain bound when it was instantiated: `400 validation_error`, `reason: bound_param_conflict` (ADR 0237, CC-CHAIN-5, #5818).
- Retired chain aliases are hidden from the chain gallery, and `from-chain` refuses them with 410 (`reason: retired_alias`). A background job, `retired-alias-seed-retract`, removes copies already seeded in /builder and the `/` picker, keeping any a user edited or scheduled (CC-CHAIN-4, #5826, #5834).
- Podcasts use one access rule on every lane (ADR 1115, #5895). A run with no person is refused. A run writes only to the episode it claimed, while that episode is unpublished. Publishing needs audio and no live run. A non-member gets 404 at a private notebook's episode write routes.
- Funnel steps refuse a stale messaging kernel with `kernel_stale`, as channel generators already did (ADR 1020 D8, CC-KERNEL-1, #5807).
- The Campaign Strategist reports a run's steps when it starts the run, then ends its turn instead of polling. Campaign Studio's strategist buttons open the chat with the brief already named (CC-AGENT-1, CC-AGENT-2, CC-UX-2, #5828, #5853, #5860).
- Each nav group gives its entries distinct icons, and Settings sorts last in Workspace. The Needs-you tile names a run's workflow instead of showing its id (#5786, #5788, #5791).
- Every native single-line `<select>` draws its arrow inside the field, mirrored for right-to-left; forced-colors mode keeps the system arrow (#5883, #5884, #5894). The base CSS now sets `appearance: none`, so a brand rule using `background` or `padding` shorthands on a select erases the arrow; a brand-CSS patch for this can be dropped.
- The Google font hosts are preconnected only when `VITE_BRAND_FONTS_HREF` points at Google Fonts, so a self-hosted font setup no longer contacts Google (#5762). `index.html` gains a `{{BRAND_FONTS_PRECONNECT}}` slot the build fills: a fork of `index.html` should take it and drop the hard-coded Google preconnect lines.
- `OPENWOP_COMMERCE_INDEX_SWEEP_MS` sets how often the catalog and order index sweep runs (default 60000 ms, at least 10000; ADR 1110).

### Fixed

- The media library's "used by" list now includes pages whose hero hub shows a picture, so deleting that picture warns that the page uses it (ADR 1122 P1a). It used to break the page without a warning.
- A CMS page or shared-section edit (`PATCH`) that names no editable field, an unknown field, or a non-string title, slug or name is refused with 400 `validation_error` naming the field, and writes nothing (issue 5937). It used to return 200 and still record a new version, `updatedAt` and `updatedBy`, so a typo such as `{"section": …}` for `{"data": …}` read as a successful edit and skipped the approval gate's check. The SPA and the CLI send only known fields.
- `GET /host/openwop-app/orgs` lists only the organizations the caller can act in (issue 5929 item 2). It listed every org in the workspace, so in a workspace holding several clients every member saw every client's name in each org picker. Operators and workspace admins (`host:members:manage` on the workspace root) still see every org. The Access hub's organization and endpoint counts follow the same list (ADR 0864 D2 correction).
- A workflow step that names a model but no provider now runs on the provider that offers that model, instead of quietly running the workspace's default model (ADR 1117 correction). Found live: a run that chose MiniMax M3.1 Flash ran on the free tier. If the workspace has no key for that provider, the step says so and names it. The "needs an API key" message also no longer says the provider is fixed when the workflow is created, since a deferred copy chooses it per run.
- A deferred workflow copy now runs with the AI provider and model chosen when the run starts, not the ones frozen when the copy was made (ADR 1117, #5897). Run `a7ee7b9a` asked for haiku and was billed sonnet. The run form also stops offering a copy's inputs that nothing reads (a frozen `orgId`, or the model of a copy made before this fix), and the builder shows a run-bound provider or model as "Set when the run starts". A fork keeps its source run's choice.
- **Spanish, French and Portuguese visitors saw the app's frame in English.** With one of those languages saved, the nav, the rail, the admin menu and the shell's notices were English while feature pages were translated. The lazy catalog backend answers a lazy locale's frame catalogs with an empty set, and boot took that empty set as "already loaded", so the real catalogs were never fetched (reproduced on app.openwop.dev). Boot now checks the catalog has content.
- A wide table no longer widens the whole page on a phone. Text kept for screen readers inside a table cell was positioned against the card rather than the table's scroller, so it escaped the scroller's clip: `/capabilities` measured 543 px wide on a 380 px screen and arrow keys scrolled the page instead of the table. The scroller is now the containing block.
- A CMS page's size limit (975 kB with its shared sections resolved) now also holds when content reaches readers outside a publish: approving a review (refused before the review is consumed), starting or promoting a page experiment, and editing a shared section that a published page uses (the refusal names that page, in the editor's language). ADR 1112 residue, DG-1112-13.
- The CMS editor's History list no longer downloads every saved version's content. A version can hold up to ~975 kB since ADR 1112, so a page at the 50-version cap could send ~48 MB to open its History. The list now asks `GET …/pages/:pageId/versions?summary=1` (title, slug, who and when) and Compare reads one version through the new `GET …/pages/:pageId/versions/:versionId`, with a busy button and a localized error toast. The list without `?summary=1` is unchanged, so an editor loaded before the deploy keeps working (ADR 1112 residue, DG-1112-12).
- CMS page history no longer reads every workspace's saved versions to show, cap or record one page's (ADR 1112 data residue, DG-1112-11). Version rows now have a per-workspace index carrying only what the list sorts on; reads switch to it once the hourly reconcile has verified it. A saved version can be up to about 975 kB since ADR 1112, and a publish read all of them three times.
- **Nine menu entries were English in every language** (`/webinars`, `/ai-video`, `/campaign-studio` and six `/job-search/*`). They now have `nav` catalog keys in all four locales, and every host menu entry must carry a key (`navCopyRatchet`). **Seven wide tables could not be scrolled from the keyboard** (sales map ×2, commission statements, territories, WhatsApp failures, CAD bill of materials, slide-deck tables, analytics nav report): they now render through `<TableScroll>`, and a `u-overflow-auto` div around a `<table>` is refused by `tableScrollRatchet` (grade residue NAV-1, A11Y-TS-3).
- A CMS page holding a `scheduleSim` saved before ADR 1112's id rules (two decisions or milestones sharing an id, a reference to a milestone, decision or group that no longer exists) can be published, scheduled, unpublished and erased again (ADR 1112 P4). The author's next save still names the problem.
- CMS `scheduleSim` grade residue (ADR 1112): a page whose shared sections resolve past the 975 kB page limit is refused at publish (`publish_blocked`, rule `too_large`); the section and page size refusals carry `details.reason` and the editor shows them, and the AI too-large and timeout failures, in its own language; a section may set `currency` (ISO 4217) for the cost of delay, which no longer hard-codes "$"; a decision in an open cell names its milestone; a page-lane save measures a section's bytes once, not twice.
- CMS submit with `autoTranslateOnPublish` no longer runs past the hosting proxy's 60 s (ADR 1112 P5): the auto-translate sweep stops at 40 s, keeps what it drafted, and the editor says the time limit was reached.
- CMS `scheduleSim` month axis no longer draws the month and year on top of each other at the year change (#5779 B6): the year sits on its own line under January, and a long plan labels every other month (at most about 12 labels), counted from January.
- **Catalog index hardening (ADR 1110 round fixes).** A workspace whose catalog was read or
  emptied can be deleted again (index rows no longer count as its data). A large existing
  catalog is indexed in the background after deploy instead of inside the first request,
  and is served by the previous read path meanwhile. An index is checked before it is
  trusted, so merging an anonymous sandbox into a signed-in workspace re-indexes it.
  Account deletion purges the index a page at a time. Discovery, recommendations and the
  feed settings stop after a page budget; a push of a catalog over 20,000 products points
  to the feed URL instead; the feed stream respects slow fetchers. Product pickers say
  "20+ matches", open on typing, can be cleared and retry a failed list; product and order
  filters no longer drop keyboard focus; a failed "Load more" keeps the list.
- **Products created in an anonymous sandbox are readable after sign-in.** The sign-in
  fold rewrites a stored row's top-level tenant only, so a folded product kept the
  anonymous tenant inside its stored copy and `getProduct` refused it. The product read
  now takes the tenant and org from the row (ADR 1110).
- A reopened agent conversation answers as the agent that answered last, not the default agent (CC-CHAT-4, #5938).
- The builder no longer offers "Fill with AI" on a field bound to a run value (ADR 1117 D4, #5907).
- The CMS approval-gate refusal reaches a non-English editor in their language (CMS-UX-1, #5917).
- **Every open chat filed an "Input needed" Inbox item nobody could answer or clear (#5922, #5943).** A chat between turns waits on a `conversation` step, and that step notified like a request. It no longer does, and a one-time background job (`retire-conversation-requests`) marks the items already sent as read and "No longer waiting" on the first boot after the upgrade. It never archives or deletes, and touches nothing else.
- **An agent denied a tool call it had just made.** A model round that called tools and wrote no text left no trace of the calls, so the next round read the result as if the person had pasted it; after an approved gated call the agent said it had made no call. Each round that calls tools now records an assistant turn naming each tool (`Called <tool>.`, never its arguments) before the results (ADR 1119, #5905). A replay fork of a run recorded before this release may call the model live from that agent's second tool round on; it can change the reply's text, never repeat a side effect.
- A turn that runs out of tool rounds mid-plan ends `tool_rounds_exhausted` instead of passing the model's preamble off as a reply (ADR 0975 D6, CC-CHAT-1, #5806). Any identical repeat of a read since the last write is answered from the earlier result, so two reads called in turn no longer use up the rounds (CC-AGENT-3, #5885).
- A rejected gate's decision record in chat reads Rejected, not Approved (CC-CHAT-2, #5809). The chat review strip drops a card once its gate is resolved anywhere; its buttons used to stay live and answer 409 (CC-CHAT-3, #5830). An agent opened with `?agent=` becomes a member of the conversation, so it is still there when the conversation reopens (CC-CHAT-4, #5831).
- `chatCompletion` never sends a request with no user turn: the system prompt becomes the user turn, and with neither it fails `invalid_inputs`. 19 shipped chains were affected; the market-intel digests now pass their topic through (CC-CHAIN-6, CC-CHAIN-3, #5822). An HTTP fetch with no URL fails with a typed `INVALID_URL` (CC-CHAIN-2, #5823).
- An approval gate shows the drafted deliverable, not a stray scalar such as "ItemsKey: emails"; gates already pending keep their stored data (CC-UI-3, #5824).
- Text cut through an emoji (a lone UTF-16 surrogate) no longer fails Postgres `jsonb` writes for run events, run inputs and metadata, annotations or vector metadata (CC-SEARCH-1, #5825, #5833).
- The run page shows a timer wait with its resume time, and a walkthrough step with a link to Guided walkthroughs, instead of "can't be shown here" (CC-UI-2, #5829).
- The builder no longer labels a pack node's undeclared outputs "Missing output" (CC-BLD-1, #5861).
- A wide table scrolls inside its own region, which keyboard users can focus and its caption names; every `DataTable` has a caption (#5863, #5865).
- `Notice` puts its dismiss control after the message and shows one status icon (CC-UI-1, #5795). Button and badge contrast holds under a light brand accent; at 380 px `/inbox` no longer scrolls sideways, and small close and remove controls have 24 px tap targets (#5845, #5851, #5859).
- The Campaign Intel budget planner gives a partial last week its share by days, not a full week's (CC-PERF-1, #5794).
- CMS public lists: Safari VoiceOver announces all 30 as lists, engines without alt-text CSS show the counter digits, and a hero flow can't drop below two steps (#5758). After ADR 1105: pressed pickers show on the accent band, the dateCalc preview follows edits, and a target margin of 100% or more explains itself (#5790).

### Security

- **A client's runs are read only by that client's people (ADR 1121, #5929 item 1, #5931 and #5935).** `runs:read` held in one client org used to read every client's runs in the workspace. A run stamped with a client org now needs the scope in that org, checked live, unless the caller holds a tenant-level grant. A refused run reads as `run_not_found` and drops out of lists. This also covers the workforce dashboards, trace search and agent-eval promote/history.
- Change requests (campaign-ops) and queued suggester text (team ledger) record their author and are erased with that person (ADR 0464 §9, CHAN-F19, #5940 and #5898).
- Notebook runs act for the person who started them, with the route's own access (ADR 1103, NBK92-1, #5768). A run with no person reads only org-visible notebooks and writes nothing, so a run can no longer read or write another org's notebooks. A node that writes nothing now fails with a code instead of reporting success.
- CRM sender-health bounce dedup rows (`crm:sender-health-seen`) were keyed by the raw email address and never expired. New rows are keyed by a hash of the address and age out after 2 days, and subject erasure deletes both key shapes (ADR 0464 §9, CHAN-F19, #5889). No migration.
- The legacy bearer-id rewrite (`OPENWOP_LEGACY_BEARER_REWRITE=apply`) no longer touches the hash-chained `cdp:audit-chain` log, which an earlier `apply` would have broken for `verifyChain`; its report logs `valueCount` unmasked (ADR 1045 CHAN-F14, #5761). Run `report` again before `apply`.

#### Upgrading from 0.13.0

- **No required stop; rolling-safe.** `node scripts/upgrade-plan.mjs 0.13.0`
  gives one step. One schema migration adds a partial index on `notifications`
  (sqlite 53 / postgres 51); no new app migration.
- **Inbox clean-up runs once on its own.** The first boot after the upgrade
  runs the background job `retire-conversation-requests`: open idle-chat
  "Input needed" items become read and "No longer waiting". It does not gate
  readiness, archives and deletes nothing, and a re-run changes nothing.
- **Deploy the backend before the frontend.** The SPA reads the new paged
  product and order responses and the new Inbox fields.
- **Private projects:** non-member editors lose access to a private project and
  its documents. Before upgrading, add as members anyone who still needs one.
- **Models:** a stored setting or agent pinning `gemini-2.5-flash`,
  `gemini-2.5-pro`, `gemini-3.5-flash` or `gemini-3.7-flash` needs a model that
  is still in the catalog.
- **Legacy env-key ids:** if you have not run the rewrite, set
  `OPENWOP_LEGACY_BEARER_REWRITE=report`, read the `legacy_bearer_rewrite` log
  line, then `apply`. Run `report` again first if you ran `apply` before this
  release.
- **Client-scoped runs:** a member who reads runs only through one client org
  no longer sees other clients' runs. Grant tenant admin to anyone who still
  needs every client's runs.
- **Asset access:** `OPENWOP_ASSET_ACCESS` is `off` by default. `report` logs
  what `enforce` would refuse; leave `enforce` until the public-grant phases ship.
- **New settings:** `OPENWOP_COMMERCE_MAX_PRODUCTS_PER_ORG` (default 5000, up to
  500000) and `OPENWOP_COMMERCE_INDEX_SWEEP_MS` (default 60000). Optional:
  `OPENWOP_CMS_OVERLAY_REALIGN=report`, then `apply`, repairs CMS translations
  saved before ADR 1112. The two new flags stay off unless set. Unset is fine
  for all of them.
- **API callers:**
  - campaign tools answer a plan refusal `not_entitled`;
  - a turn that runs out of rounds is an error, not a reply;
  - `POST /runs` may answer `400 bound_param_conflict`;
  - `from-chain` answers 410 for a retired alias;
  - a private notebook's podcast episode routes answer a non-member 404;
  - product and order lists are paged (`cursor`, `limit`, `nextCursor`).
- **Adopter code:** rename `registerCollaborationOrgGate` to
  `registerDefaultCollaborationSurface`. A fork of `index.html` takes the
  `{{BRAND_FONTS_PRECONNECT}}` slot. A brand rule styling `<select>` with
  `background` or `padding` shorthands should use the longhands.
- **Replay:** a fork of a run recorded before this release may call the model
  live from an agent's second tool round on.
- Back up the database before upgrading. After the upgrade, check that
  `/readiness` reports `version: 0.14.0`.

## [0.13.0] — 2026-11-11

A MINOR release under ADR 0052. It adds a public trial entry, unlisted
(quote-only) products, project health and read tools, a per-channel relay kill
switch, WhatsApp settings inside Connections, and three CMS sections and nav
options. It tightens who may write creative briefs, alt text, job-search
authority objects and WhatsApp sends, makes tool approvals cover one exact call
by default, and fixes WhatsApp double sends, knowledge-sync passes, crawlable
`/docs`, a BYOK run-default bug and knowledge-base replaces. There is no schema change and no new app
migration; schema stays at sqlite 52 / postgres 50 and app migrations at 26.
It is rolling-safe. **Two new settings:** `OPENWOP_CHANNEL_APPROVAL_TTL_MIN`
(default 1440, i.e. 24 hours) and `OPENWOP_INTEGRITY_GAUGES` (on unless
`false`). **Hosting changes:** `firebase.json` gains
`/docs` and `/docs/**` rewrites to the backend; see "Upgrading from 0.12.0".

### Added

- **Public trial entry (ADR 1097).** `/start-trial?plan=<pro|team|enterprise>`
  or `?bundle=<id>` (optional `&cadence=year`) signs the visitor in and sends
  them into the existing Stripe trial checkout. A new read,
  `GET …/billing/trial-offer`, has checkout's gates (billing toggle, then
  billing-manage) and never calls Stripe. No new env var, Stripe config or
  webhook (#5732).
- **Unlisted (quote-only) products (ADR 1098).** `Product.unlisted: true` hides
  a product from the public store, checkout, UCP, the ad catalog feed,
  discovery and recommendations. Funnel offers, campaign product links and ad
  variant sets refuse it with `400 product_unlisted`. Quotes and operator lanes
  keep it. Absent means listed (#5743).
- **Project health, read tools, portfolio and tab roles (ADRs 1091–1095).**
  `registerProjectHealthProvider`, `GET /projects/:id/health`,
  `GET /projects/portfolio`, memory proposals an agent can raise and a person
  approves on the Memory tab, the `openwop:projects.get`,
  `openwop:projects.knowledge.search`, `openwop:projects.portfolio` and
  `openwop:projects.memory.propose` tools (allowlisted for the chief-of-staff
  assistant), and `ProjectTab.forRoles` (#5728).
- **Relay channel kill switch (ADR 1043, CHAN-F11).** A workspace admin can
  switch WhatsApp, Signal, iMessage or Discord relay off without revoking
  devices. `GET …/messaging/relay/channels` (any member) and
  `PUT …/messaging/relay/channels/:channel` (admin; `403 relay_admin_required`).
  While off, inbound is dropped, the pull returns `paused: 'channel_disabled'`
  and enqueue is refused with `409 relay_channel_disabled` (#5725).
- **WhatsApp settings inside Connections (ADR 1053 D10).** Attestation,
  connected numbers and recent delivery failures, at
  `/access?tab=connections&view=whatsapp`, shown when the `whatsapp` toggle is
  on (#5749, #5750).
- **Revoke approvals; channel asks expire (CHAN-F17).**
  `DELETE …/conversation-tools/sessions/:id/approvals/:toolName?resolvedAt=…`
  revokes a given approval (`409 approval_changed` / `409 no_approval`). A
  pending or approved-but-unused approval from a messaging channel expires
  after `OPENWOP_CHANNEL_APPROVAL_TTL_MIN` minutes (default 1440); deciding it
  after that returns `409 approval_expired`. In-app asks do not expire (#5744).
- **CMS (ADR 1049, ADR 1069, ADR 1082).** A `resources` site-nav group (the
  auto Blog entry moves there only when a published page uses it) (#5735);
  named tier lists with status pills on plan cards (#5736); authored, price-less
  `pricing.plans` (up to 8) that skip the billing fetch (#5742); and a `films`
  section, a filterable gallery of click-to-play films with `VideoObject`
  JSON-LD (#5737).
- **Creative Director reads a brief (ADR 1039 P3).** A new
  `openwop:creative-briefs.get` tool, "Ask the Creative Director" on a brief's
  page (a deep link into the one chat), and readable version diffs (#5535).
- **A2A 1.0 push configs (ADR 1045 D6, CHAN-F7).** A 1.0 registration gets a
  1.0 `StreamResponse` body as `application/a2a+json`, and
  `Get`/`List`/`DeleteTaskPushNotificationConfig` are served. 0.3
  registrations are unchanged (#5726).

- **Daily integrity gauges (ADR 1104).** Once per UTC day, under one lease,
  the retention tick runs each feature's read-only data gauge and logs one
  `integrity_gauge` line of counts (CMS overlay and hero-flow probes, tutorial
  seed staleness). A failing gauge logs `integrity_gauge_failed` and the rest
  still run. `OPENWOP_INTEGRITY_GAUGES=false` turns it off (#5759).
- **Conformance suite 2.46.44.** The vendored schemas and fixtures move to
  `@openwop/openwop-conformance` 2.46.44 (RFC 0258 bounded loopback, RFC 0259
  `interrupt.resolved.resolvedVia`). The loopback fixtures are not advertised
  yet (#5757).

### Changed

- **Tool approvals (ADR 0834 FW2-D1, CHAN-F2).** An approval now covers the
  exact call shown, once (`grain: 'call'`, the default). "Allow for this
  conversation" (`grain: 'conversation'`) is a separate, in-app-only choice;
  asking for it on a channel request returns `400 grain_not_allowed`.
  Approvals given before this release read as conversation-wide in-app and are
  asked again on a channel turn (#5734).
- **Capability firewall (ADR 0135, CHAN-F16).**
  `openwop:core.openwop.http.fetch` is classified `read` / `safe-fetch` instead
  of the risky fallback. A tenant rule keyed on `host-mediated` egress no longer
  fires on it; one keyed on `safe-fetch` now does. Safe mode still asks for it
  by name (#5731).
- **WhatsApp (ADR 1053).** A message is paid for once (a concurrent duplicate
  fails `send_in_flight`); the send uses the bound connection's credential;
  delivery status comes only from verified provider callbacks; inbound is
  replay-proof, and START applies only through an org or workspace
  connection. `send` needs `workspace:write`. WhatsApp settings routes answer
  only at the workspace root (`404 not_workspace_root` otherwise). New reads:
  `…/whatsapp/orgs/:orgId/connections` and `…/delivery-failures` (admins).
  Verified provider ingest for a connection with an enabled WhatsApp inbound
  config no longer spends the per-IP write budget. Every WhatsApp store now
  ages out (#5746).
- **Knowledge sync (ADR 1101).** A pause made during a pass survives it, every
  call pins the bound connection, and org-shared connections are refused for
  new sources. **Removing a source now deletes the documents it synced**
  (resumable, `202` batches, honours legal hold). A pass whose person lost
  write on the org pauses (`creator-no-access`). The chain pack is `internal`
  (#5752).
- **Creative briefs (ADR 1039).** Surface writes need `workspace:write`.
  `POST …/reel` picks a Replicate key before creating a run and returns
  `422 credential_required` without one. The cap is checked before the paid
  call and the aspect ratio reaches the provider (#5532). `deleteBrief` owns
  every cascade; a failed child cascade now returns an error and keeps the
  brief, where it used to return `204`. A DSAR eraser re-attributes brief rows
  (#5533).
- **Accessibility (ADR 1100).** `generateAltText` needs `workspace:write`. A
  CMS picture with an empty alt takes the media library's description; the
  checker looks at every image placement and warns (does not block) on a
  file-name alt. The Accessibility Reviewer gets read tools, and the alt-text
  node is side-effectful, so a replay fork does not pay again (#5748).
- **Job search (ADR 1036).** A campaign pass acts for one person, deal ids and
  steering are per person, attestations and grants are revoked only by their
  issuer or subject, a grant unit is spent before the send, and subject erasure
  deletes the person's application deals (#5526).
- **Funnels (ADR 1023).** Revenue counts only paid orders, conversion is
  cohort-based and cannot pass 100%, bad offers are refused before any draft,
  and `PATCH` accepts `expectedUpdatedAt`. `funnels.generate` refuses
  `provider`/`model` with `400 invalid_params` (#5453).
- **Insights & Drafting (ADR 1102).** The recognition draft is checked and
  approved, with its text shown at the gate, before it reaches the mailbox. A
  talent review keeps only the subject's HR rows (`core.workday.query` with
  `requireWorkerId` refuses a missing id with `worker_id_required`). The suite's
  acting identity and schedule come from the caller, not the request body
  (#5754).
- **Docs KB (ADR 1057 P1).** Removal of a withdrawn page is no longer gated by
  the `docs` toggle, and chat citations for the site org
  (`OPENWOP_PUBLIC_SITE_ORG_ID`) carry a `/docs/<slug>` URL (#5580).

### Fixed

- A run started without `configurable.ai.credentialRef` uses the workspace
  BYOK binding's key, instead of failing its AI step with `byok_required`. This
  hit schedules, events, agent-offered chains and campaign stages (#5769).
- `/docs` and `/docs/:slug` serve crawlers a prerender, a `301` or a real
  `404`, the sitemap lists docs, and case and trailing-slash variants share one
  canonical URL (ADR 1057 P2) (#5581).
- A replace on a subject-bound knowledge collection no longer loses the prior
  document when the new one is refused or fails; media-collection ingest
  forwards its caller (#5771).
- The docs KB backfill route reaches the system site's docs for a superadmin,
  instead of answering `404 Organization not found` (ADR 1057) (#5767).
- The hero underline sits under the baseline, clear of the next line (#5740).
- Tests, grade waves, steward docs and CI tooling changed internally and are not
  itemized.

#### Upgrading from 0.12.0

- **No required stop; rolling-safe.** `node scripts/upgrade-plan.mjs 0.12.0`
  gives one step. No schema change and no new app migration.
- **Deploy the backend before the frontend.** Several SPA changes read new
  backend fields and codes.
- **Hosting:** if you keep your own `firebase.json`, add the `/docs` and
  `/docs/**` rewrites to the backend service. After the deploy, `/docs` shares
  `/`'s brief stale-shell window.
- **New settings:** `OPENWOP_CHANNEL_APPROVAL_TTL_MIN` (minutes, default 1440)
  sets how long a channel tool approval stays usable. `OPENWOP_INTEGRITY_GAUGES`
  runs the daily data gauges; set `false` to turn them off. Unset is fine for
  both.
- **Tool approvals** are now one call by default; existing approvals are asked
  again on channel turns.
- **Capability firewall rules** keyed on `host-mediated` egress no longer match
  `openwop:core.openwop.http.fetch`; rekey them on `safe-fetch` if you relied on
  that.
- **Knowledge sync:** removing a source deletes its synced documents.
  Org-shared connections are refused for new sources.
- **WhatsApp:** address settings routes at the workspace root. A send through
  another member's personal Twilio connection now fails `wa_not_connected`.
- **Creative briefs and alt text** writes need `workspace:write`; reels need a
  stored Replicate key.
- **API callers:** `funnels.generate` refuses `provider`/`model`, and a funnel
  offer, campaign link or ad variant set naming an unlisted product gets
  `400 product_unlisted`.
- **Optional:** a superadmin's `POST …/docs/orgs/<site org>/backfill` adds headings and
  `/docs` URLs to docs indexed before this release. It is not run at boot.
- Back up the database before upgrading. After the upgrade, check that
  `/readiness` reports `version: 0.13.0`.

## [0.12.0] — 2026-11-10

A MINOR release under ADR 0052. It adds public-site style tokens for white-label
sites, a seam for features to add project tabs and an Operations delivery panel.
It tightens who may write CDP events, merchandising rules and paid video, and
fixes channel races and the CMS. There is no schema change and no new app
migration; schema stays at sqlite 52 / postgres 50 and app migrations at 26.
It is rolling-safe. **One setting changes meaning:** `OPENWOP_MEDIA_DAILY_VIDEO_JOBS=0`
now disables paid video instead of lifting the cap; see "Upgrading from 0.11.0".

### Added

- **Public-site style tokens (ADR 1096).** The CMS site's surfaces read `--site-*`
  tokens an adopter sets in `brand.css`: content width, section spacing, card
  surfaces, media corners and the hero photo fade. Unset, the stock look is
  unchanged. The tokens are documented in `WHITE-LABEL.md` §2 (#5715).
- **Feature project tabs (ADR 1090).** A first-party or adopter feature can add a
  tab to the project detail page through `FrontendFeature.projectTabs`, with
  `?tab=<key>` deep links (#5721).
- **Operations: Kanban delivery (ADR 1081).** A superadmin-only delivery panel
  and summary built on a durable Kanban work-item projection (#5727).
- **Legacy env-key id rewrite (ADR 1045, CHAN-F14).** A one-time background job
  rewrites stored `bearer:<8>` ids to the id the same key presents today. It is
  off unless `OPENWOP_LEGACY_BEARER_REWRITE` is `report` (counts only) or
  `apply` (#5724).
- A `openwop.tutorials.stale_seed_served` metric (#5717).

### Changed

- **CDP collect (ADR 1024 P3).** `POST /cdp/collect`, `/collect/batch` and
  `/collect/import` need `workspace:write` (a Viewer could write before), and
  registering an event schema needs `host:org:manage`. Event types starting
  `funnel.`, `kicktodo.` or `forms.` are refused over HTTP with
  `422 reserved_event_type`. An identified event needs consent for its stated
  purpose (#5576).
- **Creative video (ADR 1051).** Generating video needs `workspace:write`, a
  person behind the run and `OPENWOP_CREATIVE_VIDEO_ENABLED` not `false`. The
  Runway contract is current (host, model, ratio, duration, CloudFront results),
  the daily cap is reserved before submit and defaults to 10 units, avatar
  likeness consent is recorded, and a retried submit is not paid twice (#5556).
- **Merchandising (ADR 1025).** Writes need `workspace:write`. An agent's rule
  lands as a proposal, rules can be edited, activated and paused, and a
  denominated promotion with no currency applies to no order (the console offers
  a fix). Write nodes are side-effecting, so a replay fork does not repeat them
  (#5469).
- **Document editor (ADR 1055).** The document schema is closed, DOCX import is
  budgeted by counting inflated bytes (shared with Slides), and the AI rewrite
  runs without tools (#5579).
- **Channels (ADR 1042, ADR 1043).** Approvals are claimed per turn so two
  instances cannot both spend one, a failed detached turn retries twice, and
  narrow channel turns get eleven reviewed read tools (#5722). Near-miss
  spellings of the untrusted-content fence are defanged, and undelivered relay
  egress older than 30 days is deleted (#5719).
- Tutorials serve the shipped text over a stale, un-customized workspace copy
  (#5712).
- Film captions are on by default (#5590).

### Fixed

- A public page's 404 is `no-store`, so a page is visible as soon as it is
  published instead of after the CDN's 10 minutes (#5720).
- Timeline badges are legible in dark bands (#5730), and the footer lockup
  follows the light/dark switch (#5711).
- The BYOK wizard no longer takes focus when it mounts in a development build
  (#5704).
- Tests, grade waves, steward docs and CI tooling changed internally and are not
  itemized.

#### Upgrading from 0.11.0

- **No required stop; rolling-safe.** `node scripts/upgrade-plan.mjs 0.11.0`
  gives one step. No schema change and no new app migration.
- **`OPENWOP_MEDIA_DAILY_VIDEO_JOBS` changes meaning.** Unset now means a
  default of 10 units per org per day (was 50). `0` now **disables** paid video
  (it used to mean uncapped); set `unlimited` for no cap.
- **CDP API callers** need `workspace:write` to collect, `host:org:manage` to
  register a schema, consent for identified events, and must not send the
  reserved `funnel.` / `kicktodo.` / `forms.` event types over HTTP.
- **Merchandising and creative video** writes need `workspace:write`. Check any
  promotion with an amount but no currency; it now applies to no order.
- **Optional:** set `OPENWOP_LEGACY_BEARER_REWRITE=report`, read the
  `legacy_bearer_rewrite` counts, then `apply` to retire legacy env-key ids.
- **White-label sites** can now set `--site-*` tokens in `brand.css`; the shipped
  `brand.css` is unchanged, so brand-seam hashes do not move.
- Back up the database before upgrading. After the upgrade, check that
  `/readiness` reports `version: 0.12.0`.

## [0.11.0] — 2026-11-09

A MINOR release under ADR 0052. KickTodo leaves openwop-app: its feature
packages, packs and chains are removed, and the new adopter feature seam is how a
downstream ships its own features. It adds channels into the main chat, SKILL.md
import, animated films, designed custom-domain pages and a large set of CMS
section options. Runs whose every final step was skipped now complete. It closes
several cross-tenant and cross-client paths in A2A, connections, ads and BYOK.
There is one schema migration (sqlite 51 → 52, postgres 49 → 50, an index) and
two app migrations (24 → 26). **This release is not rolling-safe** when the
dealers partner portal is in use; see "Upgrading from 0.10.0".

### Added

- **Adopter feature seam (ADR 1031, ADR 1048).** A white-label downstream
  registers its own feature packages from `src/adopter/features/<id>/` in the
  backend and frontend, and its pack pins from `src/adopter/packPins.ts`.
  `gen-adopter-features` writes the gitignored composition modules at build,
  test and dev time. A duplicate feature id, an id that does not match its
  directory, or an adopter re-pin of an upstream pack fails at boot. Features
  can declare daemons, demo seeders, dashboard tiles, review renderers, nav
  groups, approval kinds, KB namespaces and managed sources, and projected
  compute nodes. Adopter packs are attested in `packs/.adopter-manifest.json`
  under a new `adopter` trust tier, and any violation rejects the whole file.
  With no adopter directories, upstream composition is unchanged (#5495, #5502,
  #5547, #5550).
- **Channels into chat (ADR 1041, ADR 1042, ADR 1043).** Messages from
  connected Telegram, Discord, Slack and WhatsApp accounts, and from a user's
  own devices through the messaging relay, land in the paired owner's main-chat
  conversation, and replies go back to the chat they came from. Unknown senders
  are recorded as pending and never answered. Channel turns run in `safe`
  permission mode, so side-effect tools wait for the owner's in-app approval.
  Relay peers are approved per device by the device's owner. A "Chat channels"
  tab in the Access console manages connections, senders and relay devices.
  The device relay gets tenant-checked activation, rotating device tokens,
  presence and owner-or-admin revoke. A per-connection and per-device inbound
  limit defaults to 600/min (`OPENWOP_RATELIMIT_CHANNEL_INBOUND_PER_MIN`).
  Everything is behind the `channel-ingress` toggle, which stays **off** by
  default (#5543, #5558, #5567, #5573).
- **SKILL.md import (ADR 1044).** A workspace owner or admin can preview and
  import an Anthropic / agentskills.io or OpenClaw SKILL.md (text, a folder map
  or a zip) as an unverified, tenant-owned `user.<name>` agent. Nothing in an
  import is run; scripts, shell and file tools and known lure patterns are
  refused, and install must send back the previewed `sourceSha256`. API only
  for now. The `marketplace.skill-import` sub-toggle stays **off** by default
  (#5530).
- **Agent packs from proposals (ADR 1033 P2, RFC 0253).** A reviewed proposal
  can install an agent pack per tenant. Its agents register as tenant-owned
  agents with the same limits as a member-authored agent, and a tenant chain's
  sub-chain refs resolve in the same installed pack or at an exact pinned
  version (#5516).
- **Animated films (ADR 1075).** A shared HTML film platform: a validated film
  timeline with grouped cues, keyboard control and reduced motion, private
  presenter notes and timer, and a paired audience view. Create one from
  Documents. The `films` toggle stays **off** by default (#5677).
- **Designed pages on custom domains (ADR 1030).** A bound custom domain can
  serve a styled page instead of the unstyled prerender, and use one of the
  workspace's own brands (a Site brand card on the domains page). The
  `custom-domains.designed-pages` sub-toggle stays **off** by default (#5484,
  #5486).
- **CMS sections and the public site.** New optional section fields; a section
  that sets none renders as before:
  - scroll motion per section and a brand motion preset in Appearance (ADR 1029,
    #5481, #5482, #5483), and a wider motion vocabulary: hero emphasis, count-up
    stats, progress fills, slide and zoom motions, and a `flow` process visual
    (ADR 1038, #5524, #5553, #5555, #5582). Only cards that are links lift on
    hover (#5582);
  - canvas layouts: a film pair, a framed screenshot, bento inset cards and
    try-it switches (ADR 1032, #5507); pictures and highlights on columns items
    (ADR 1037, #5523); feature cards and a hub hero (ADR 1047, #5536, #5650);
    seven illustrated hero visuals (ADR 1060, #5584);
  - grouped site navigation and a branded grouped footer from per-page
    `siteNav` (ADR 1049, ADR 1056, #5551, #5574), set through the API for now;
  - layouts and pieces for the public-site redesign (ADR 1062–1074, #5598,
    #5601, #5602, #5605, #5606, #5608, #5611, #5637, #5656, #5657, #5659, #5660,
    #5661, #5663, #5665, #5666, #5670, #5671, #5674, #5676, #5680, #5682), and
    "partly there" and "Not yet" states in columns lists (#5597, #5599);
  - design-led sections (ADR 1080, #5707): `statusTable`, `dateCalc`,
    `conversation`, `featureIndex`, `decisionTree` and `scheduleSim`, a live and
    what-if decision simulator. Also hero `placement` (band, card, panel) and a
    `queue` visual, a richText card and start side, gallery bleed and per-card
    tags, a 16-column cap, and a form card photo and `submitLabel`.
- **Forms.** A field can be marked `payment`, `health` or `credential`, which
  keeps the page out of session recording (ADR 0951 D2, #5501).
- **Campaign Ops.** Agency admins can register an existing organization as a
  client (#5629).
- **Embedded chat (ADR 1040).** An `EmbeddedChatPanel` can persist and reopen
  its conversation and is stamped with its agent, and the sessions list takes
  `?agentId=` (#5537). Features can register their own conversation focus
  kinds, authorized at bind and on every tool read (#5538).

### Changed

- **A run whose every final step was skipped completes (RFC 0257, ADR 1027).**
  0.10.0 failed these runs as `all_terminals_skipped`. They now end `completed`
  with `run.completed.skippedTerminals`, are not dead-lettered, send no failure
  notification and no longer fail a sub-workflow parent. A run with a failed
  node still fails. Chat and run detail show "Completed: no final step ran"
  (#5466, #5492, #5500).
- **Keyless workspaces run workflow AI steps on the managed tier** when the
  host's managed tier is ready, instead of failing `byok_required`. A
  structured-output step there now fails `host_capability_missing` (ADR 0903,
  #5477).
- **A streamed model reply that ends without its finish reason is a retryable
  `provider_unavailable` failure** (`reason: stream_incomplete`), not a complete
  reply. The OpenAI-compatible black-box lane only warns (ADR 1026, #5465).
- Three public reads (`docs`, consent posture, billing entitlements) answer
  `200` with an empty value when the feature is off, instead of `404` (#5493).
- Hosted media (`mp4`, `webm`, `vtt`, `m4a`, `mp3`) is cached for an hour and
  served with range support, so videos can seek (#5514).
- A production frontend build behind the `sign-in` gate refuses to build
  without its three `VITE_FIREBASE_*` variables (#5651).
- Signed-out visitors to several bare paths on a sign-in-gated deployment are
  forwarded to the published `/p/<slug>` page (#5648).
- The conformance pin moves to suite 2.46.42 (#5492, #5516).
- **Business intelligence (ADR 1052).** The metric catalog is per org. A stale
  metric (removed or retyped field, removed option, deleted type) is refused
  with `422 metric_stale` instead of returning a number, and capped, undated
  or truncated results say so. Edits are versioned (`409` on a stale
  `expectedUpdatedAt`). Metrics from 0.10.0 stay listed and read-only in every
  org until a manager adopts them into one (#5570).
- CAD `get-design` answers `validation_error` instead of `not_found` when the
  caller can no longer read the focused canvas (#5538).
- In an adopter repo, the default-distribution budget build measures host code
  only; the adopter's named-distribution build is still budgeted (#5703).

### Removed

- **KickTodo (ADR 1031 P3).** The `kicktodo*` and `challenge-outline` feature
  packages, `feature.kicktodo.nodes`, `vendor.openwop-app.kicktodo.agents`, the
  `kicktodo-*` chain examples and `distributions/kicktodo.json` are removed from
  openwop-app. KickTodo now ships them from its own `src/adopter/features/`.
  With them, openwop-app no longer reads `OPENWOP_CALENDAR_MCP_ENABLED`,
  `OPENWOP_CALENDAR_PROVIDER`, `OPENWOP_CALENDAR_PROVIDER_ENABLED`,
  `OPENWOP_CALENDAR_PROVIDER_ENDPOINT`, `OPENWOP_WEARABLE_PROVIDER_ENABLED`,
  `OPENWOP_WEARABLE_STALE_HOURS` or `OPENWOP_KICKTODO_VERIFIER_SAMPLING_ENABLED`
  (#5512).
- The four A2A workflow stubs (`publishAgentCard`, `emitStatus`,
  `emitArtifact`, `pushSend`) are withdrawn. Their pack nodes fail with
  `host_capability_missing`, and card routes serve only the host card (ADR 1045,
  #5531).

### Fixed

- **Sales ops (ADR 1034).** Commissions are computed in integer minor units and
  a deal pays at most once per plan. The dealer-approval and model-activation
  workflow nodes submit a review card instead of deciding. Active-model quota,
  territory and rule writes need `host:territories:manage`. Partner links are
  hashed at rest, expire after 180 days, can be revoked and stop working for a
  suspended dealer. App migrations 25 and 26 re-key the stored partner tokens
  and the geocode cache. All four features stay off by default (#5518).
- **Campaign Studio.** Approvals stay tied to their versions and stale
  finalization is refused, budgets use the currency's minor units, and client
  bindings, scopes and context survive reloads. A stored AI key can be chosen
  at launch. An event-triggered journey starts only for an event about its own
  client (#5562, #5609, #5610, #5612, #5613, #5622, #5623, #5624, #5626, #5628,
  #5636, #5658, #5664, #5687). Embedded-font compilation is bounded (#5621).
- **Customer data platform (ADR 1024).** Destination sync needs
  `workspace:read`/`workspace:write`, drops records whose labels permit nothing,
  and sends only to its stored URL. Warehouse-load approvals are bound to a rows
  digest and can be decided from the inbox. A person's own state ends a journey
  through a named no-op step instead of failing the run (#5473). A DSAR now
  reaches contacts merged into the subject, and erasing after an unmerge no
  longer erases another contact's data (#5575).
- **Webinars (ADR 1054).** A Zoom webinar belongs to one client, surface writes
  need `workspace:write`, an unconfirmed registration push is queued and
  retried, and only tracked webinars are ingested (#5571).
- **Promotions (ADR 1025).** The loss budget is reserved with holds, so
  concurrent checkouts can no longer spend past it (#5470).
- **Approvals.** `/inbox` approves an email send against the review digest it
  shows, every surface disables Approve when the digest is missing, and
  `/approvals` redirects to `/inbox` (ADR 0905, #5504, #5513).
- **Sign-in.** The page reloads out of the anonymous shell after an in-page or
  redirect sign-in, the tenant handshake runs once, and `/` no longer hangs on
  its splash when the auth SDK never answers (#5488, #5521, #5603). The
  anonymous-to-user tenant fold reads only rows that mention the source tenant
  (ADR 0003, #5522).
- **Builder.** Parallel port edges no longer read as a cycle, optional template
  inputs may be omitted, source-output bindings and launch defaults persist, and
  a run launch can declare a saved AI key (#5616, #5617, #5618, #5619, #5620,
  #5672).
- **Chat.** Saved agent membership is restored after the catalog loads, role
  context shows beside participant names, submitted turns survive reply gaps,
  labelled stored keys are adopted in setup, and feature assistant controls stay
  in the viewport (#5614, #5630, #5675, #5685, #5688).
- **Custom domains and SEO.** Custom-domain pages name their own address in
  canonical, `og:url` and JSON-LD (#5525). VideoObject `uploadDate` is kept for
  a second film and emitted as a zoned datetime (#5604, #5648).
- **Agents and packs.** An agent revision is numbered from the stored record
  under concurrent edits (#5559), and an archive fetch never sweeps its own temp
  dir (#5560).
- Channel ingress works with PostgreSQL compound keys (#5631).
- Page and feed watch reports reach the inbox message (#5644).
- Also fixed: email template creation (#5686), per-user undo in the document
  editor (COLLAB-UNDO-1, #5689), stopped-stream recovery guidance and refresh
  warnings in runs (#5641, #5681), CRM report and KB organization switching
  (#5646, #5668), CMS empty-org reads and Hero autosave (#5662), mobile drawer
  focus (#5667), walkthrough and tutorial launch (#5639, #5642), example-data
  workspace binding (#5640), canvas zoom controls (#5638), funnel detail
  (#5627), the desktop runtime selftest (#5497), and public-site layout fixes
  (#5494, #5499, #5510, #5546, #5654).
- **Public site.** The Blog link shows only when the site has a published post,
  and a photo hero keeps its picture on phones (ADR 1080, #5707).
- **Channel ingress.** Erasing a thread's owner or a DM writer now also deletes
  the other writers' sender-thread index rows for the deleted thread (CHAN-F5,
  #5697).
- Tests, grade waves, steward docs, Tracegate (ADR 1028) and CI tooling,
  including remote-gate work behind `OPENWOP_REMOTE_GATE` (off by default,
  ADR 0863 D9), changed internally and are not itemized.

### Security

- **A2A server (ADR 1045).** Callers must be authenticated, the tenant comes
  from the principal, derived task ids are per tenant, a foreign task reads as
  missing, and each method takes its HTTP route's scope. Run-starting methods
  get a per-principal limit (`OPENWOP_A2A_PRINCIPAL_REQS_PER_MIN`, default 60).
  MCP refusal audit rows use the resolved tenant (#5531). A2A push sends the
  registered credential, stores it sealed and never follows a redirect (#5552).
- **Operator env-key principal (ADR 1045).** The principal id is derived from
  a hash of the full key, not its first 8 characters, so two env keys that
  share a prefix are no longer one principal (#5593).
- **Connections (ADR 1035, CHAN-F1).** A credential for an instance-scoped
  provider (ServiceNow, Workday, NetSuite, Zendesk, Salesforce) is attached only
  to its connection's own instance (#5517). A client run's instance-scoped
  connector calls use only that client's connection (#5541). A member who left
  a shared or declared default workspace no longer has their connections used
  (#5649, #5679).
- **BYOK (ADR 0779).** A run can no longer name a system-owned credential ref,
  such as another user's `connection:` ref (#5515).
- **Ads (ADR 1022).** Budget, delivery and metrics calls check that the run's
  org owns the campaign, at the adapter seam (#5467, #5491, #5577).
- **Approval gates (ADR 0773, ADR 0582).** A pack node with `role: "gate"` is
  an approval gate for Builder Pair and the MCP campaign lane (#5549).
- **Replay (ADR 1048).** A pack node no build classified is held on a replay
  fork unless its manifest says it is pure (#5547).
- **Messaging delivery log (ADR 1043).** Rows older than
  `OPENWOP_RELAY_DELIVERY_LOG_RETENTION_DAYS` (default 7) are deleted hourly,
  and erasure and device revoke delete their rows (#5589). Relay activation now
  checks the caller's tenant and registration (#5567).

#### Upgrading from 0.10.0

- **No required stop; NOT rolling-safe.** `node scripts/upgrade-plan.mjs 0.10.0`
  gives one step, 0.10.0 → 0.11.0. A 0.10.0 instance looks up a partner-portal
  token by its raw value. After app migration 25, and for any token 0.11.0
  issues, partner links return `404` on 0.10.0 instances. **If the dealers
  partner portal is in use, stop every 0.10.0 instance before starting 0.11.0.**
  The geocode re-key only costs cache misses on an old instance.
- **Migrations run on boot.** Schema sqlite 51 → 52 and postgres 49 → 50 add an
  index on `messaging_delivery_log(at)` (ADR 1043). On Postgres the index build
  blocks writes to that one table while it runs. App migrations 24 → 26:
  25 `rekey-partner-tokens-hashed` stores each partner token as
  `ptokh:<sha256>` with a 180-day expiry, and existing links keep working until
  then; 26 `rekey-geocode-cache` re-keys the sales-maps geocode cache. Both are
  idempotent and safe when two instances run them at once (ADR 1034).
- **KickTodo adopters.** The KickTodo packages, packs, chains and
  `distributions/kicktodo.json` are gone from this tree. In the same sync that
  takes 0.11.0, adopt the KickTodo packages under your own
  `src/adopter/features/`, pin your packs in `src/adopter/packPins.ts`, and
  generate `packs/.adopter-manifest.json`
  (`node scripts/gen-steward-manifest.mjs --adopter`). Without the manifest,
  the KickTodo packs are refused at boot. openwop-app no longer reads the
  calendar, wearable and verifier env vars listed under Removed; they belonged
  to the KickTodo packages and move with them.
- **The delivery log is pruned.** On the first hourly sweep, delivery-log rows
  older than 7 days are deleted. To keep them for now, set
  `OPENWOP_RELAY_DELIVERY_LOG_RETENTION_DAYS` to a large value before upgrading.
- **Env-key principals change once.** Old delegations, run actors and
  scheduled jobs keep working through a legacy rule, unless two configured keys
  share the old 8-character prefix. Owner and member rows recorded under the old
  id stop matching, the same as a key rotation.
- **Instance-scoped connectors need a data source.** ServiceNow, Workday,
  NetSuite, Zendesk and Salesforce connections without one fail
  `connector_instance_unbound`; set the data source on the connection.
- **A2A clients** must authenticate and hold the matching scope (`runs:create`,
  `runs:read`, `runs:cancel` or `webhooks:manage`).
- **Runs whose every final step was skipped now complete.** Anything that
  counted `all_terminals_skipped` failures will see `completed` instead.
- **Sign-in-gated frontend builds** need `VITE_FIREBASE_*` set, or the build
  fails.
- **BI metrics** created on 0.10.0 are read-only until a manager adopts each one
  into an org (`POST …/metrics/:id/adopt`). No data migration runs.
- **Self-hosted Firebase front ends.** `firebase.json` adds rewrites for
  `/installed-packs` and `/installed-packs/**`. Like every rewrite, they name
  `openwop-app-backend`, so map them to your own service id as you did the
  others. The SPA catch-all now also excludes media (`mp4`, `webm`, `vtt`,
  `m4a`, `mp3`), which get their own cache headers (#5514). Merge both changes
  into a customised `firebase.json`.
- Back up the database (and object store) before upgrading. Expect a short
  migration window on first boot.
- No other configuration changes are required. New behaviour behind flags and
  toggles stays off unless noted above.
- After the upgrade, check that `/readiness` reports `version: 0.11.0`.

## [0.10.0] — 2026-11-02

A MINOR release under ADR 0052. It removes the AI Envelope from the host, adds
versioned agent deployments, and adds the model router, a public chat-widget
conversation lane, agent clarification questions and session replay. Run
admission now fails closed under `auth`, and model text can no longer become an
executed tool. It also fixes Campaign Studio's approval and org-ownership paths.
There are no schema or
app migrations: schema stays at sqlite 51 / postgres 49 and app migrations stay
at 24.

### Added

- **Agent deployments and versions (RFC 0082, ADR 1005, ADR 1014).** Each agent
  version has a deployment record with a lifecycle, channel pins, an eval gate
  and an operator promotion policy with a 202 approval. Prior agent-pack
  versions are kept and resolve as `agentId@version`, a pinned version is the
  version that runs, and user-written agents get revisions. The agent workspace
  gains a deployment console. Both flags default off: `OPENWOP_AGENT_DEPLOYMENT`
  and `OPENWOP_AGENT_VERSIONS` (#5399, #5415, #5417, #5444).
- **Model router (ADR 1016).** One routing config per workspace, decided for
  each chat message. A rule can only target a callable model (#5427).
- **Chat widget conversations (ADR 1018).** Visitor threads, operator
  conversations and an absolute embed snippet, with a ceiling of 100 visitor
  turns per session. The managed key answers widgets for superadmin tenants only
  (#5430, #5432, #5437).
- **Agent clarification questions (ADR 1001, ADR 1006).** An agent missing
  information only a person has asks through `openwop:ask-user` in a run, or
  `openwop:chat.ask-user` in chat, and shows one question card on both lanes.
  The `agent-clarification` and `agent-clarification-chat` toggles stay **off**
  by default (#5372, #5379, #5413).
- **Session replay (ADR 0951 P2).** A geometry-only recorder, audited playback,
  a 10% sample and retention, with consent generations that fence withdrawal.
  `analytics.session-replay` stays **off** by default (#5398).
- **Tenant site visitor runtime (ADR 1015).** Custom-domain pages can load one
  same-origin script behind the `custom-domains.visitor-runtime` sub-toggle,
  which stays **off** by default. This is what lets a customer site show the
  consent banner (#5438).
- **Chat.** A chat turn shows the artifacts its tools saved (ADR 1017, #5428), a
  new chat's AI title reaches the rail and other tabs (ADR 1019, #5433), and a
  reply says when the assistant saw only the most recent messages (ADR 1003,
  #5424).
- **Campaign Studio.** The brief, Strategist and Channel Generator explain a
  waiting or stale kernel and say what approving does (ADR 1020, #5434, #5436,
  #5447). Connectors show the last successful sync, and a failed sync says so
  (ADR 1022, #5449).
- **KickTodo.** A live operator can remove a participant, a participant can leave
  a challenge, and a participant's new chat opens on KickBot (ADR 0910, ADR 0975,
  #5408, #5420, #5426).
- Sign-in re-authenticates in place on `requires-recent-login`, then retries
  (#5392).

### Changed

- **Run admission is shared across instances and fails closed under `auth`
  (ADR 0987).** Concurrency is counted inside the run insert on every creation
  lane (#5388), and the per-minute and per-day run windows now live in the
  shared counter, so a deploy or a second instance no longer resets them
  (#5403). Under the strict profile (`OPENWOP_DEPLOY_POSTURE=auth`), the run
  windows and the monthly plan limit **fail closed**: when their counter cannot
  answer, a run start gets a `503` instead of being let through (#5391, #5403).
  The evaluation profiles keep failing open. The admission transaction also
  holds its lock for less time (#5402).
- **Operations shows run admission (ADR 0987 D6).** A superadmin panel on
  `/operations` lists each limit's cap, its failure posture, the refusals since
  the instance started, and the number of runs holding a concurrency slot
  (#5462).
- **Interrupt forms (ADR 1013, RFC 0255 §E).** Forms are raised under `data.form`
  and checked (#5442).
- **Context economy (ADR 1003).** Adds a stepped transcript window and a
  tool-loop conversation cache. All levers stay off by default (#5384, #5424).
- The conformance pin moves to suite 2.46.38.

### Removed

- **The AI Envelope (RFC 0255, ADR 1007).** The host no longer accepts model
  envelopes or runs the fenced `schema.request` loop. Capabilities drop
  `envelopes`, `supportedEnvelopes`, `limits.schemaRounds` and
  `limits.envelopesPerTurn`. The `vendor.myndhyve.ai` pack is deleted, so a
  stored workflow naming one of its nodes fails with `host_capability_missing`
  (#5414, #5416).
- `OPENWOP_A2UI_DELTA_TRANSPORT` and `OPENWOP_CAMPAIGN_FANOUT_PARALLEL` are no
  longer read.

### Fixed

- **Campaign Studio approvals (ADR 1020).** The orchestration reaches its
  channels, a kernel is saved only after its approval, and creative briefs are
  created only after approval (#5434, #5436, #5447).
- **Campaign org ownership (ADR 1022).** Sync, budget changes and attribution are
  scoped to the org, and every budget change checks caps (#5449).
- A run whose every terminal was condition-skipped now fails as
  `all_terminals_skipped` (#5443).
- Gallery copies of a chain with sub-chains now pass the parent's mapped inputs
  to each child. Children used to run with those inputs missing (ADR 1023 D2,
  #5452).
- Service-worker install can no longer stall on HTTP/2 (OFF-PROD-1, ADR 0873 D6,
  #5459).
- Custom domains rate-limit per client, so one scanner can't take a site offline.
  New per-IP limits apply to served requests (default 120/min), misses (60/min)
  and beacons (240/min) (ADR 0295, #5446).
- Date-only strings render as their calendar date in every zone (#5406), mobile
  tab labels fit at 320px (#5460), and `<Trans>` slots render (#5396).
- Two packs that routed the wrong way now route correctly:
  `marketing.ad-optimization` and `support.sentiment-escalation` (#5386).
- KickTodo: a live operator can decide their own publication on `/reviews`,
  circles clients call the mounted prefix, and a participant may chat with KickBot
  under enforcement (#5390, #5405, #5421).
- The email send-blocked banner names the providers from provider status, and
  SMTP failures log a closed-world class (ADR 0994, #5394, #5395).
- An in-flight duplicate chat exchange returns `409 conflict` (ADR 1001, #5383).
- CI tooling: remote-gate groundwork (ADR 0863 D9), batch and gate-age fixes, and
  the entry bundle budget now ignores chunk-hash noise (#5376, #5418, #5429, #5445,
  #5450, #5451, #5454, #5461).

### Security

- **OAuth seam (DV-SEC-1).** Authorize-start refuses a provider it did not
  create, so a signed-in caller can't re-point a built-in provider where the test
  seam is enabled (#5458).
- **Job-search apply grants (DG-SEC-1).** An apply grant is self-consent at both
  the route and the lookup (#5412).
- **Approvals over untrusted content (ADR 1009).** An approval in a run that read
  untrusted content is decided in the app (#5409).
- **Replay (ADR 1012).** Provider-executed search is suppressed at dispatch on a
  replay fork (#5409).
- **UI plugins (ADR 1021).** The plugin frame's egress is measured and tightened,
  and the app `frame-src` drops `https://*.firebaseapp.com` (#5440).
- **Model text never becomes an executed tool (ADR 1010, RFC 0256).** The inline
  tool-call parser is deleted, so an `<invoke>` block a model repeats from an
  email or a web page can't run. Tool calls now come only from the provider's
  structured field (#5464).
- **Tool-turn admission (ADR 1011 P1, RFC 0256).** A round cut off by the output
  limit runs no calls, gets one repair, then fails
  `envelope_truncation_unrecoverable`. A provider refusal fails `envelope_refusal`
  without a retry. Arguments that aren't a JSON object are refused, and arguments
  are validated before the approval, permission and firewall gates (#5464).
- **Erasure (ADR 1014 D8).** Erasing a person reaches the agent text they wrote.
  A revision a deployment pins during the erasure is kept, redacted (#5457,
  #5468).

#### Upgrading from 0.9.0

- **No required stop; rolling-safe.** `node scripts/upgrade-plan.mjs 0.9.0`
  gives one step, 0.9.0 → 0.10.0: back up the database (and object store); the
  schema permits 0.9.0 instances during the upgrade; remove the two env vars
  below; start 0.10.0 (sqlite 51 → 51, postgres 49 → 49, app 24 → 24, so no
  migrations run); check `/readiness`.
- **`auth` operators, including KickTodo and Book AI: run starts now fail closed.**
  If the shared counter store is unavailable, starting a run returns
  `503 service_unavailable` (`plan_run_limit_unavailable` for the monthly plan)
  rather than proceeding uncounted. This is intended: the limits are contractual
  under the strict profile. Watch the Operations panel's "window counter could
  not answer" line after upgrading; it should stay at 0.
- **Check for the removed pack.** Find stored workflows that use
  `vendor.myndhyve.ai` nodes before you upgrade. They fail with
  `host_capability_missing` afterwards.
- **Check for envelope clients.** Anything reading `envelopes`,
  `supportedEnvelopes`, `limits.schemaRounds` or `limits.envelopesPerTurn` from
  capabilities must stop. Unset `OPENWOP_A2UI_DELTA_TRANSPORT` and
  `OPENWOP_CAMPAIGN_FANOUT_PARALLEL`; both are now ignored.
- **Check custom-domain traffic.** If many visitors share one IP, raise
  `OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN` (default 120).
- No other configuration changes are required. New behaviour behind flags and
  toggles stays off unless noted above.
- After the upgrade, check that `/readiness` reports `version: 0.10.0`.

## [0.9.0] — 2026-10-29

A MINOR release under ADR 0052. It adds tool-output compaction for child runs
(off by default), client-report review and whole-workspace Connections, along
with model-call replay coverage and fixes to how tool errors are fenced. There
are no schema or app migrations: schema stays at sqlite 51 / postgres 49 and app
migrations stay at 24.

### Added

- **Tool-output compaction: child runs and editing (ADR 0999).** A sub-workflow
  child run now keeps the compaction decision its root run fixed. The output of
  a workflow called as a tool is fenced before it reaches a model. Read-before-write
  tool outputs are never compacted, and the panel gains a lossy-compaction
  editor. The `tool-output-compaction` feature stays **off** by default (#5356).
- **Client reports go through review (ADR 0957 P1b).** Scheduled and on-demand
  client reports run through the compute → review → publish workflow chain. The
  client, the report definition and its version, and the calendar period are all
  fixed when the run starts. Publishing a report requires the computed snapshot's
  digest to match, an explicit approval, and the client's fixed policy. Reports
  are not sent to clients automatically (#5364).
- **Whole-workspace Connections (ADR 0994).** Admins can share a Connection with
  the whole workspace, for sends that have no acting user, such as approval
  notices and campaigns (#5368).

### Changed

- **Model calls replay from the invocation log (ADR 1002).** Managed-tier
  `callAI` calls and tool-calling rounds (managed and BYOK) are now recorded in
  the invocation log, the same way BYOK `callAI` already was. A replay fork is
  served from the log rather than making live, paid model calls. If the log has
  no matching entry, the replayed node fails (#5362).
- Provider error codes are read from the whole response body, not from the
  shortened message, so a quota error now reports its code (ADR 0945 P2, #5369).
- DEPLOY.md now states that production in-process WASI code execution needs
  `OPENWOP_CODE_EXEC_RUNTIME=wasi` (ADR 0995 D8, #5366).

### Fixed

- KickTodo Challenge Factory reviews no longer show raw JSON. The outline
  approval and the final result are shown as readable fields, the plan's
  alternatives are listed, and a submitted request reads as awaiting review, not
  as published (#5365).
- Client-report notices name the report, not the engine that produced it
  (ADR 0926 D1, #5364).
- The creative-fidelity judge no longer sends unbranded products to review for
  no reason. An attribute missing from both the source and the edited image
  (for example, no logo on either) now counts as `match`. `not_visible` now
  means the source has the attribute and the edit hides it, and an attribute
  added in the edit is a `mismatch` (ADR 0945 P2, #5375).
- CI tooling:
  - Tracegate now invalidates on changed, added or removed value imports, and
    rejects observations from interrupted runs.
  - Shutdown probes keep each boot's log, and serial mode now sequences the
    frontend lanes.
  - The release-bus INT self-test now passes when the gate runs it as a
    background job (#5360, #5361, #5363, #5367, #5371).

### Security

- **Tool errors are fenced by where they came from (ADR 1000, TOC2CD-11/14).**
  Every thrown tool error is fenced before it reaches a model, on every lane:
  the chat tool loop, the built-in executor, the realtime voice bridge and the
  provider dispatchers. A returned error from an untrusted tool is shown
  unfenced only when a host helper vouched for its message. The refusals of the
  nine default-on trusted tools are unchanged (#5358, #5359).
- **Replay egress guards (ADR 0531).** On replay forks, `workflows.compose-and-run`
  / `workflows.propose`, `ai.research.web` and native web search are all refused
  at the existing effect guard. A refused replay no longer leaves a stray draft
  behind, falls back to example data, or makes a live model call (#5373).

#### Upgrading from 0.8.0

- **No required stop; rolling-safe.** `node scripts/upgrade-plan.mjs 0.8.0`
  gives one step, 0.8.0 → 0.9.0: back up the database (and object store); the
  schema permits 0.8.0 instances during the upgrade; start 0.9.0 (sqlite
  51 → 51, postgres 49 → 49, app 24 → 24, so no migrations run); check
  `/readiness`.
- **No configuration changes are required.** `tool-output-compaction` stays
  off by default.
- After the upgrade, check that `/readiness` reports `version: 0.9.0`.

## [0.8.0] — 2026-10-28

A MINOR release under ADR 0052, including breaking startup requirements under
its pre-1.0 policy. Configure the two security decisions below before deploying
to an `auth` posture. This release adds schema migrations sqlite 51 / postgres
49 for durable run admission; app migrations remain at 24.

### Added

- **Durable run admission, first phase (ADR 0987).** Main and evaluation run
  creation count pending/running runs inside the storage transaction, preserving
  concurrency limits across instances and beyond the old 60-second window
  (#5327). Existing rows keep a null admission key and drain without counting
  toward the new cap. Other creation lanes and load qualification remain later
  phases; this is not complete coverage of every run-creation path.
- **Production security profile (ADR 0981).** Startup reports missing controls
  together; readiness reports `strict` or `evaluation`. A superadmin-only census
  reports callers the membership and MFA rules would refuse (#5262, #5265,
  #5272). Missing decisions now refuse an `auth` deployment before its build.
- **Durable host-event replay (ADR 0973, RFC 0250).** Replay uses the durable
  event log across instances. Legacy `Last-Event-ID` resumes from that log when
  the current process lacks the cursor (#5182, #5187, #5322). Failed appends
  retry, oversized events are retained as dead letters, and operators can
  inspect dead-letter counts without exposing event payloads (#5323).
- **Proposal operations and eval evidence.** RFC 0249 proposal operations
  (#5168, #5173), RFC 0244 eval counters and isolated memory (#5225, #5291),
  RFC 0251 regression-baseline selection (#5256), and RFC 0252 fixtures from
  recorded runs (#5261). Conformance is pinned to 2.46.33 (#5313).
- **Eval leaderboard and arena (ADR 0986).** Server-attributed results and
  run-bound, credential-bound comparisons replace client-supplied claims (#5282).
- **Chat and agent tools.** Per-workspace multi-tab chat with protected busy
  tabs (#5231, #5237), scoped agent knowledge (#5234), personal chat-memory
  extraction (#5250), and scheduled chats using the job's real state (#5270).
- **Campaign collaboration (ADR 0958).** Client approver grants, vendor asset
  intake, a ClamAV upload scanner, and collaborator erasure that anonymizes
  accepted files while respecting legal holds (#5268, #5276, #5303, #5309).
- **Funnels and experiments (ADRs 0948–0949).** Lead-magnet and tripwire
  blueprints, post-purchase offers, campaign-bound publishing, persisted step
  experiment pointers, and journey splits (#5255, #5293, #5296, #5307,
  #5254, #5253, #5257, #5288).
- **Managed tier selection (ADR 0990).** The site owner can select its provider
  and model in the managed-tier administration surface (#5285, #5305).
- **Creative fidelity judge check (ADR 0945 P2).** Workspace admins can test
  their chosen BYOK vision model against four synthetic product edits and see
  which changes it detected. The check uses the production judge, bounds provider
  calls and stops on provider failure (#5316). This does not certify a model's
  accuracy on the workspace's own product images. Provider failures now report a
  bounded diagnostic code (#5340).
- **Chat export and import (ADR 0992).** Exports preserve message roles and
  content, imports are visibly identified and cannot impersonate native system
  messages, and archive selection uses the current conversation's permissions
  (#5312).
- **Team prompt library (ADR 0993).** Workspace members can manage library
  entries; private entries remain owner-only, tenant templates survive restarts,
  and `/p-<slug>` inserts text into the invoking composer for review before sending
  (#5329). Portability exports and erasure respect private ownership.
- **Collaborator operations (ADR 0958).** The client Collaborators panel,
  activity review, expiration notices and archive-time suspension share the live
  grant rules (#5331–#5336, #5341, #5343). The collaboration feature remains
  behind its existing toggle; upgrading does not enable it.
- **Email routing and SES feedback (ADR 0994).** Operators can prefer separate
  providers for transactional and marketing messages. SES uses the existing SMTP
  Connection; signed SNS bounce/complaint notifications update suppression
  (#5339). Existing single-provider connections continue to work.
- **Bounded code execution (ADR 0995).** Workflow reviews show the submitted
  program and can complete their gate; sandbox memory, scratch space, output and
  concurrency have explicit limits, and execution reserves budget before running
  (#5346). Production WASI execution requires explicit operator opt-in.
- **Operator and CI tooling.** Upgrade planning, portable adopter-owned browser
  baselines, adaptive CI width, batch branches, Tracegate red-reader packets,
  and the advisory cross-machine release bus (#5185, #5279, #5326, #5181,
  #5214, #5274, #5295, #5302). Deploys, configuration updates and certification
  cuts now queue only when their configured targets overlap; waits are bounded
  and fail open, while gates and releases to different targets proceed (#5319).

### Fixed

- Vector/search workflow calls accept the published pack argument names before
  applying the reserved workflow namespace; canonical arguments take precedence
  and conflicting aliases are removed (#5354).
- CI tooling isolates its fixture processes, avoids accidental dependency installs
  from a progress banner, and reports advisory browser failures separately.
  Configured merge trains retain gate evidence for the exact candidate tree
  (#5292). Tracegate records import-time work separately in its boot shadow
  measurements (#5320). Live CI claims survive an unreadable process-start
  timestamp, and preflight fixtures use an isolated marker store. Tracegate
  checks global invalidations before per-file inputs (#5330).
- Merge trains reject PR heads that changed after gating. Required and advisory
  browser runs preserve separate failure artifacts, and deployment diagnostics
  distinguish historical job activity from measured revision drain (#5337, #5342).
- The desktop client uses Electron 45 and electron-builder 26.18 (#5183).
- Upgrade plans put required configuration before starting the new version,
  so operators can satisfy the startup checks before the backend boots.
- A malformed chat import returns `400 validation_error` instead of 500 (#5301).
- `/privacy` redirects to the brand's configured privacy policy (#5314).
- Stream and SPA run IDs use the run's tenant, preventing request-scope tenant
  mismatches (#5299, #5236). Node outputs containing NUL can be stored, and a
  starter-dispatch exception marks its run failed (#5300).
- KickTodo's operator can use the Challenge Author chat; Factory plans must
  cite evidence before building lessons (#5289, #5235).
- Public author bylines omit unidentified authors and the system site's byline
  uses the host operator (#5277, #5278).
- White-label deployment checks preserve the adopter's hosting target and
  branding defaults (#5224, #5238). The registry's connection-pack revisions
  are synchronized (#5241).

### Security

- **OpenSearch physical names.** Tenant and index segments use separate encoded
  components instead of lossy lowercase replacement, separating the previously
  colliding ASCII names and preserving the workflow boundary (#5355). Existing
  OpenSearch deployments need a reviewed rebuild; see the upgrade warning below.
- **Workflow storage isolation (ADR 0998).** Workflow nodes use a reserved `wf:`
  namespace for vector, search, NoSQL and blob storage. Host features cannot use
  that namespace, and workflows cannot address host-owned data through these
  surfaces (#5351). Existing workflow-written data needs an operator-reviewed
  transition; see the upgrade warning below.
- **Conversation search privacy (ADR 0997).** Search reads messages from the
  durable conversation store after checking current conversation visibility,
  then applies the same message projection as chat. It removes the derived
  tenant-wide search index and purges its legacy rows (#5349). Results identify
  when the bounded candidate scan was truncated; SQLite's case-insensitive
  matching remains limited to its native `LIKE` behavior.
- **Chat artifact visibility (ADR 0996).** Artifacts created by chat tools follow
  the originating conversation's current visibility. Outputs without a
  conversation are readable only by their bound user; anonymous outputs remain
  unreadable. Code results and interactive artifacts no longer inherit a wider
  workspace audience (#5347).
- **Prompt-template tenancy (ADR 0993).** User templates belong to one tenant
  and persist in storage; reads preserve existing `Vary` headers (#5324).
- **Superadmin MFA and enrollment.** A required second factor, QR enrollment,
  correct otpauth encoding, and a single-factor backup guard (#5158, #5156,
  #5157, #5159, #5171).
- Authorization, erasure and reference checks are tightened across campaign
  collaboration, agent memory, commerce account ownership and run approvals
  (#5248, #5234, #5255, #5090). The DSAR matcher covers the doubled legacy
  subject spelling (#5306).
- Dependency advisory fixes include body-parser, undici and Azure MSAL
  (#5164, #5165, #5192, #5233).

#### Upgrading from 0.7.x

- **No required stop; rolling-safe schema.** Back up the database before an
  upgrade. Schema sqlite 51 / postgres 49 adds a nullable `runs.admission_key`
  column and its `(admission_key, status)` index, without a backfill. App
  migrations remain at 24. A breaking configuration decision can be made before the
  deploy and does not require stopping on this version before later upgrades.
- **Plan the index build.** PostgreSQL's normal boot migration uses a plain
  `CREATE INDEX`, which blocks writes to `runs` while scanning it. Measure the
  table and active transactions first. For a large database, arrange the nullable
  column addition and a concurrent index build before starting the new binary;
  verify the index is valid, not merely present. Keep the schema-version marker
  managed by the migration runner. Measure old-revision drain before claiming
  fleet-wide admission behavior.
- **Preserve rollback consistency.** Follow the forward-only backup/recovery
  policy in RELEASES.md. Dropping the new column/index alone leaves schema
  51/49 recorded and prevents a subsequent boot from recreating them. Do not
  manually decrement the marker or run that incomplete rollback snippet.
- **Breaking startup requirements apply to `OPENWOP_DEPLOY_POSTURE=auth` and
  legacy `OPENWOP_AUTH_ENFORCE_BEARER=true`.** Cookie-per-visitor and
  bearer-shared deployments are unaffected. Only the exact value `true` counts.
- Set `OPENWOP_AUTHORIZATION_ENFORCEMENT=true`, or explicitly accept the
  temporary risk with `OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION=true`.
- If `OPENWOP_SUPERADMIN_TENANTS` is set, require enrolled superadmins' MFA with
  `OPENWOP_SUPERADMIN_REQUIRE_MFA=true`, or explicitly accept the temporary
  risk with `OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA=true`. Enroll every listed
  superadmin and sign in with the factor before requiring it. Break-glass
  remains the recovery path.
- Set these plain environment flags **before deploying**; older releases
  ignore them. Preflight Gate 5c refuses a missing or unmeasurable decision.
  Use incremental `scripts/update-env.sh` updates to preserve other settings.
- To stage membership enforcement, deploy with the explicit override, allow
  real traffic, then read the superadmin
  `GET /host/openwop-app/operations/profile-census`. Grant the reported callers
  the roles they need before enabling enforcement and removing the override.
- **Postmark campaign stream:** marketing and unlabelled mail now uses
  Postmark's Broadcast stream (default `broadcast`). Confirm that stream exists
  on the connected server, or set `OPENWOP_POSTMARK_BROADCAST_STREAM` to its
  existing Broadcast stream name, before upgrading. Missing streams refuse with
  `email_stream_missing`; transactional mail remains on `outbound`. Purpose
  preferences use `OPENWOP_EMAIL_TRANSACTIONAL_PROVIDER` and
  `OPENWOP_EMAIL_MARKETING_PROVIDER`; unset preferences preserve the current
  default provider. No provider Connection is created automatically.
- **Production WASI is opt-in:** deployments that relied on the bundled runtime
  must explicitly select `OPENWOP_CODE_EXEC_RUNTIME=wasi` to retain it. Review
  instance memory and the documented concurrency/resource limits before enabling
  it; merely including the WASM asset no longer activates production execution.
- **Breaking workflow storage boundary (ADR 0998):** vector namespaces, search
  indexes, NoSQL datasources and blob keys used by workflow nodes now resolve
  under `wf:` internally. Node inputs and returned names remain unprefixed.
  Previously stored, unprefixed data is not automatically moved and is no longer
  accessible through those nodes. Before upgrading, inventory affected workflows
  and their data, back up the relevant stores, and arrange an operator-reviewed
  transition for data proven to belong to those workflows. Never bulk-copy host
  feature data into `wf:`: that would expose private data to workflow runs.
  Quiesce affected workflows during the transition; mixed old/new instances
  address different stores. The rolling-safe declaration above covers the schema,
  not this workflow data transition. Deployments without affected workflows need
  no data move. No migration command is supplied or run automatically.
- **Existing OpenSearch indexes require a rebuild (#5355).** This applies only
  when the search adapter is OpenSearch. The new binary uses different physical
  index names and does not read the old indexes. Inventory affected tenant/index
  pairs, back up their data and mapping/settings, and arrange a reviewed rebuild
  from authoritative tenant-scoped source data before switching traffic. Old
  physical indexes may contain data from multiple logical tenant/index pairs
  because of the previous naming collisions: do not copy an entire old index
  into one tenant without proving every document belongs there. Quiesce affected
  writers while transitioning and verify tenant isolation, counts and queries
  before resuming. Preserve backups and old indexes until the reviewed rollback
  window ends. Apply the workflow `wf:` transition as well where relevant. This
  release supplies no automatic data migration; the rolling-safe schema claim
  does not cover mixed-version OpenSearch reads and writes.
- After the upgrade, verify both deployed build stamps and `/readiness`
  reporting `version: "0.8.0"`.

## [0.7.0] — 2026-10-23

PRs since v0.6.0. No schema or app migrations, rolling-safe, no required stop.
A MINOR release under ADR 0052 §D1: it adds features (callAI attempt
accounting and retry policy, the operator-access panel and sweep, an animated
journey hero). It also carries two security fixes: a patched Node.js runtime and a
sub-workflow interrupt guard.

### Added

- **callAI attempt accounting and a per-call retry policy (ADR 0966, RFC 0248).**
  `ctx.callAI` reports every provider attempt it made (count, output tokens, usage
  completeness, whether a reply was replayed) and honours a per-call `retry`
  policy, capped (#5139). Advertised as `aiProviders.callAccounting` with the
  conformance suite pinned to 2.46.19 (#5142). Certified in production: major-2
  cut `f98d673d761f`, 468/0/11/372.
- **`OPENWOP_CONFORMANCE_CALLAI_FIXTURE` (ADR 0967).** An operator opt-in, off by
  default and ignored in the `auth` posture, that registers the one conformance
  node witnessing RFC 0248. Without it, the advertised behaviour is real but
  unwitnessed. Its mock scripts are scoped to the run, and a replay reads the
  recorded attempts (#5147).
- **Operator access for KickTodo (ADR 0910 P2–P3).** A boot and hourly
  operator-access sweep with a readiness check (#4995), and an Operator access
  panel with step-up re-authentication, MFA and a countdown (#4994).
- **CMS journey hero animation.** The journey visual draws in, days pop and one
  goal pulses; reduced motion is respected (#4993).

### Fixed

- **Secret redaction** keeps readable word slugs out of the opaque-blob rule, so
  public URLs (such as blog canonical URLs) are no longer replaced with a
  placeholder (#4992).
- An adopter bundle's default frontend build is budgeted without its
  `.env.production` (#5140).
- Tracegate's daemon re-runs its own misses alone and keeps its logs (#5138).

### Security

- **Node.js 22.23.4 base image.** The backend image's digest-pinned `node:22-slim`
  moves to the 2026-10-21 security release: CVE-2026-111497 (Brotli decoder
  out-of-bounds write), CVE-2026-105482 and CVE-2026-106069 (TLS/DNS hostname
  bypasses), four medium/low CVEs, and the CA store update for the compromised
  eMudhra intermediate (#5146).
- **Sub-workflow interrupts.** A child workflow's mirrored gate can no longer be
  resolved through the parent run (#5127).
- **Dependencies.** dompurify 3.4.17 (GHSA-cg2g-xh64-v4q7, critical; plus two
  more) (#5143); markdown-it denial of service (#5130).

#### Upgrading from 0.6.0

- **No required stop.** Schema (sqlite 50 / postgres 48) and app migrations (24)
  are unchanged, so a rolling deploy is safe.
- **Rebuild your image.** The Node.js fix only reaches you when the backend image
  is rebuilt from this release's `Dockerfile`. A running 0.6.0 image keeps the old
  base. If you build from your own base image, move it to Node 22.23.4 or later
  (or 24.22.1 / 26.12.1).
- **No breaking config.** `OPENWOP_CONFORMANCE_CALLAI_FIXTURE` is new and off by
  default. Leave it unset unless you publish conformance evidence.
- After the upgrade, `/readiness` reports `version: "0.7.0"`.

## [0.6.0] — 2026-10-20

PRs since v0.5.1. No schema or app migrations, rolling-safe, no required stop.
A MINOR release under ADR 0052 §D1: it adds features (campaign operations, ads
conversions, email approvals, per-deployment custom-domain edges, knowledge-base
retrieval). One setting was removed (see Upgrading).

### Added

- **Campaign operations, P0 (ADRs 0921–0927).** Client accounts, an asset
  registry and a CMS page adapter (#5015); change sets with version-bound
  approval, verified execution, an operator inbox and a demo agency (#5022).
- **A rate limit shared across instances for public token surfaces (ADR 0934
  P0).** Hashed keys in a compare-and-set fixed window (#5026).
- **Email approvals and versioned templates (ADR 0905).** Immutable template
  versions with history, diff and restore (#4922); an `email-campaign-send`
  approval kind and an email approval gate (#4928).
- **Ads (ADR 0907).** Account-wide metrics with conversions, a 7-day look-back
  and backfill (#4935); TikTok and LinkedIn metric readers, off until verified
  against a sandbox (#4936); Google conversion uploads and relay match quality
  (#4937); hourly conversions delivery, off by default, with consent re-checked
  at send (#4938).
- **Knowledge base retrieval (ADR 0904).** Fair cross-collection fusion,
  calibrated relevance and a retrieval eval (#4926); query-aware embeddings on
  BYOK providers (#4976); structure-preserving DOCX/PDF parsing with page
  numbers and chunker v3 (#4978).
- **Per-deployment custom-domain edge (ADR 0906).** An edge-certificate provider
  port and adapters with ordered release (#4930); edge lifecycle,
  notifications and an HTTPS UI (#4931); an operator script for the one-time
  edge (#4921); the adapter impersonates a dedicated service account (#4985).
- **System site profiles (ADR 0931).** A per-distribution site profile and
  optional seeds (#5000).
- **Ambient work graph (ADR 0930).** Patterns belong to the person who did the
  work (#5011).
- **Just-in-time kicktodo-operator activation (ADR 0910 P1)** with use-time
  expiry and audited self-approval (#4969).
- **CMS section styles (ADR 0920).** Tones, split heads, new column layouts,
  plan and chat visuals (#4968).
- `VITE_BRAND_PRIVACY_URL` for the app's Privacy links (#5003).
- `OPENWOP_RETENTION_SWEEP_DRY_RUN` previews the retention sweep (#5002).
- A build-time legacy cache purge for a replaced service worker (ADR 0873 D13,
  #4999).
- RFC 0245: a recorded tool error replays as an error; conformance pin 2.46.18
  (ADR 0929, #4989).

### Changed

- Pack pins live in one table and resolve lazily (ADR 0919, #4971); `createApp`
  resolves a pin only for a pack it installs (#4990).
- One GCP metadata-server client (#4977); the approvals separation-of-duties
  core moved to `host/approvalSelfCheck.ts` (#4941).
- The frontend ships react-router's production build (−433 B entry gzip, #5024).
- `bump-version` writes the lockfiles' root version, and the lockstep check
  reads it (#4988).

### Fixed

- **Custom domains fail closed on lookup errors**, with one canonical host and a
  leased sweep (ADR 0906 P0, #4919).
- **Ads:** API versions un-retired, TikTok conversions fixed, relay rows erased,
  sandbox harness (ADR 0907 P0/P1, #4920).
- **Proposals apply honestly (ADR 0938).** A transition table with CAS, apply
  bound to what the reviewer saw, and authorized reads. With no installer
  registered, every apply is refused rather than reported as installed (#5019).
- **Goals:** who may act on a goal, and what the judge may read (ADR 0908,
  #4939).
- The builder's workflow menu paints above other cards and is no longer clipped
  in list view (#5034).
- **Deleting your own account cancels its Stripe subscriptions first**, revokes
  what it delegated in other workspaces (API keys, CLI logins, pairings) and
  emits `host.users.user.erased`. If the cancel fails, nothing is deleted
  (503) (#5001).
- **A superadmin can decide reviews on the reserved system site.** That org has
  no members, so its content reviews were undecidable (403). Every real org
  still needs `host:members:manage` (ADR 0027, #5042).
- Call-to-action, form, product-grid and entity section headings carry the same
  anchor id as other headings, so in-page links to them work (#5045).

### Docs

- ADRs 0906 (decisions), 0921–0928, 0933–0934, 0938, 0939, 0940, and the
  Campaign Studio program (ADRs 0941–0962).

#### Upgrading from 0.5.1

- **Required stop:** no. No schema or app migrations (sqlite 50 / postgres 48,
  app 24, as 0.5.1). Back up, deploy, check `/readiness` reports
  `version: "0.6.0"`.
- **Removed:** `OPENWOP_PROPOSALS_ACTIVATION` (ADR 0938 D2). Its
  `approval-gate` value only ever minted orphan approvals. If you set it, it now
  has no effect; remove it.
- **New optional settings**, all off or unset by default:
  - `VITE_BRAND_PRIVACY_URL` (frontend build);
  - `OPENWOP_RETENTION_SWEEP_DRY_RUN`;
  - `OPENWOP_SYSTEM_SITE_PROFILE`, `OPENWOP_SYSTEM_SITE_SEEDS_DISABLED`;
  - the custom-domain edge: `OPENWOP_CUSTOM_DOMAIN_EDGE`,
    `OPENWOP_CUSTOM_DOMAIN_EDGE_PROJECT`, `OPENWOP_CUSTOM_DOMAIN_EDGE_SA`,
    `OPENWOP_CUSTOM_DOMAIN_EDGE_HOSTNAME`, `OPENWOP_CUSTOM_DOMAIN_CERT_MAP`,
    `OPENWOP_CUSTOM_DOMAIN_LB_IP`, `OPENWOP_CUSTOM_DOMAIN_EDGE_POLL_MS`
    (see ADR 0906);
  - ads: `OPENWOP_ADS_VERIFIED_READERS`, `OPENWOP_ADS_VERIFIED_SENDERS`, and the
    `OPENWOP_ADS_SANDBOX` / `OPENWOP_SANDBOX_*` harness (ADR 0907).

## [0.5.1] — 2026-10-18

Ten PRs since v0.5.0. No migrations, rolling-safe, no required stop, no breaking
config. **Versioning note:** this release carries new features, which ADR 0052
§D1 would make a MINOR bump (0.6.0); it is labelled 0.5.1 by the maintainer's
decision. Nothing in it changes a migration or a contract.

### Added

- **White-label adoption seams (ADR 0916).** Two brand tokens with unchanged
  defaults: `--rule-control` (a text field's border) and `--ink-muted-recess`
  (muted text on the recess fill), both lifted in More-contrast mode. A frontend
  feature may ship its own nav-label translations (`navMessages`, keys under its
  own id). The Keys page recognises a key pasted under the wrong vendor's card
  and offers to move it. The deploy scripts take `OPENWOP_DEPLOY_BRANCH`
  (default `main`) for a distribution whose release branch has another name.
- **Feature-surface requirements in the node catalog (ADR 0917).** A pack node
  may declare `x-requiresFeatureSurfaces`; the per-tenant node catalog marks it
  missing while that feature is off, so the palette stops offering what a run
  would refuse.
- **A declared entry share for white-label distributions (ADR 0874
  amendment).** `distributions/<name>.json` may declare `entryShareBytes`
  (gzip, at most 1024) with an `entryShareReason`; that distribution's entry
  budget is the host's 129 kB plus the share, reported separately. The default
  build keeps 129 kB.

### Changed

- **Chain expansion ids fold nested parameter values (ADR 0917).** Two
  expansions that differ only in a nested value no longer share an id. Ids for
  flat parameters are unchanged; stored workflows and their runs keep theirs.
- **Default workspaces are rooted in membership for authority (ADR 0910 P0).**
- The frontend CI lane enters Tracegate early (ADR 0918).

### Fixed

- **An email campaign sends the content it started with (ADR 0905 P0).** A send
  now pins the template's subject and body when it starts, so editing the
  template while the campaign is sending no longer changes the rest of that send;
  a resend re-pins. Deleting a template that a campaign not yet sent still
  references is refused with `409 template_in_use` (naming the campaigns).
- **Revoked v2 chain packs no longer load (ADR 0713 A-04).** The keyring's
  revocation list now applies to v2 chain packs as it did to v1; a zero-install
  boot names the error.
- **`check-wire-claims` fails closed** when it cannot build its expected
  document, instead of passing a 1.x host with the field missing.
- A webhook delivery test no longer collides on a port (WHD-19).

### Docs

- ADRs 0904–0907: the MyndHyve port slate (RAG, email approval, custom-domain
  certificates, ads).

#### Upgrading from 0.5.0

- **Required stop:** no. No schema or app migrations (sqlite 50 / postgres 48,
  app 24, as 0.5.0). Back up, deploy, check `/readiness` reports
  `version: "0.5.1"`.
- New optional settings: `OPENWOP_DEPLOY_BRANCH` (deploy scripts), and the
  distribution manifest keys `entryShareBytes` / `entryShareReason`.

## [0.5.0] — 2026-10-18

Eight days since v0.4.0 (255 merged PRs; ADRs up to 0915). Rolling-safe, no
required stop, no breaking config.

### Added

- **Turning a bundle on is a workspace action, and buying one turns it on (ADR 0892
  Phase B).** On the feature store, a workspace owner or admin can enable an
  entitled bundle for their own workspace, or turn it off, from the bundle's card.
  Enabling also turns on what the bundle depends on. It is refused when the plan
  does not cover the bundle (the card offers the purchase) or when the host has
  switched part of it off. A verified bundle purchase now turns the bundle on for
  the buyer's workspace. Before this, a buyer received an entitlement and the
  features stayed hidden. Global toggle state stays super-admin only.
- **No hard-coded AI vendor (ADR 0903).** A run's AI provider and model come from
  the run's own choice, then the workspace's AI setting, then the catalog default,
  fixed once at run start so replay stays deterministic. Feature packs and the
  bundled chain packs no longer default to Anthropic; `core.openwop.ai` 1.5.0 makes
  `provider`/`model` optional. A sub-workflow child inherits the parent's choice
  and the host's provider policy.
- **Provider failures say what they are, and structured output is native where
  the vendor supports it (ADR 0911, ADR 0912).** A rejected key, model or request
  fails at once with its own code; a rate limit is not retried a second time; a
  5xx or timeout backs off and retries, and a run that ends on one fails with
  that code instead of "did not emit valid JSON". Gemini calls ask for JSON with
  a response schema and OpenAI calls use `json_schema`; a retry names what was
  wrong; an unescaped quote is repaired when the result then parses; an
  unparsable reply leaves a short, scrubbed excerpt on the retry event. New knob:
  `OPENWOP_PROVIDER_RETRY_BACKOFF_MS` (default 1000, 0 disables).
- **Seams for white-label features (ADRs 0913–0915).** `from-chain` takes an
  optional `subject` label, and `eraseWorkflowSubject` deletes exactly that
  subject's workflows and their runs (through the workflow index, refusing under
  a legal hold). A feature can register a document kind that is deleted, not
  anonymized, on its owner's erasure. `baseVersionId: null` makes a document's
  first save a checked one. The Markdown editor takes a content `lang`; the EPUB
  and DOCX writers take `language`/`direction`, and DOCX images carry alt text. A
  backend feature can declare public paths strictly inside its own namespace.
- **Agent evaluations (ADR 0889).** `mode:"eval"` runs, an eval-suite store,
  RFC 0244 graders (trajectory, trials, regression, efficiency, output) and an
  Agent Evals tab with capture-to-case.
- **Approval and session authority (ADRs 0894, 0896).** Approvers approve what
  they saw, with one decider per approval and a per-approval expiry; sessions bind
  to their opener and org, and one-shot approvals are verified.
- **Commerce (ADRs 0877, 0890).** Checkout tax, promotion codes and no-card
  trials. A storefront takes live money only on the operator's own account or the
  tenant's own Stripe Connect account; every other tenant is demo.
- **Support desk (ADR 0878)**, per-slide comments (ADR 0886), comment mentions and
  edit-own (ADR 0881), the team-ledger GitHub check (ADR 0855), and the offline
  service-worker engine (ADR 0873).
- **Table storage conforms to its declared schema (ADR 0909, RFC 0228 G4)**, and
  streams are bounded server-side with readers resuming (ADR 0897).

### Changed

- **CRM is an opt-in bundle (ADR 0892).** The `crm` toggle now defaults **off**,
  so a fresh white-label install no longer shows the CRM group. Analytics stays
  on and its nav item moved to the Marketing group. Enable CRM in Admin → Feature
  toggles (globally or per workspace).
- **Strategy, Priority matrix and Advisory board are opt-in too (ADR 0892,
  superseding ADR 0229).** They now default **off**. Enable them in Admin →
  Feature toggles.
- **KicktoDo surfaces bind to the run's person (ADR 0901)**, and a coach turn can
  only create work for that person.
- The display face is Bricolage Grotesque (ADR 0883).

#### Upgrading from 0.4.0

- **Required stop:** no. Rolling-safe: back up, deploy, check `/readiness`
  reports `version: "0.5.0"`.
- **Schema migrations:** Postgres 48 / SQLite 50 delete webhook subscriptions
  registered under the retired OpenWOP major 1 (and their pending deliveries).
  Those already received nothing; delivered history stays.
- **App migration 23** (`grandfather-crm-on-for-existing-users`) keeps CRM **on**
  for an install that already uses it: it writes an enabled `crm` toggle row when
  none exists and the database has CRM contacts or an enabled CRM dependent
  (commerce, csm, email, territories, job-search, …). An install with a saved
  `crm` row, or with no CRM data, is unchanged.
- **App migration 24** (`grandfather-planning-on-for-existing-users`) does the same
  per feature for `strategy`, `priority-matrix` and `advisory-board`: an install with
  data for one of them and no saved row keeps that one on.
- New optional env: `OPENWOP_PROVIDER_RETRY_BACKOFF_MS`.

## [0.4.0] — 2026-10-10

One day since v0.3.0 (2026-10-09): 80 commits and four new architecture decision
records (ADRs 0869–0872). A MINOR release: new capabilities, no schema or app
migrations, no required stop, and nothing an operator must change.

#### Upgrading from 0.3.0

- **Required stop:** no (`releases.json`).
- **Migrations:** none. Postgres schema stays **47**, SQLite **49**, app
  migrations **22**.
- **Rolling-safe:** yes. A 0.3.0 process may share the database during a rolling
  deploy. Kanban cards a 0.3.0 process writes during the overlap are stamped with
  their tenant on the next hourly tick (ADR 0872). Take a backup first as usual.
- **New optional settings (ADR 0871), all with working defaults:**
  `OPENWOP_STORAGE_GROWTH_GAUGE` (`false` turns the hourly gauge off; on by
  default), `OPENWOP_SURFACE_ROW_TRIGGER` (default `100000` rows per tenant per
  family), `OPENWOP_VECTOR_NAMESPACE_TRIGGER` (default `50000` vectors per
  namespace), `OPENWOP_VECTOR_PG_STATEMENT_TIMEOUT_MS` (default `30000`) and
  `OPENWOP_VECTOR_QUERY_WARN_MS` (default `200`).
- **Discovery advertises `multiAgent` only when you switch it on.** It appears
  when `OPENWOP_MULTI_AGENT_EXECUTION_MODEL` is set, and its
  `executionModel.version` is the highest phase N with every
  `…_PHASE_2`..`…_PHASE_N` flag also set; with phase 1 off the block is absent.
  The `agents` family now carries `dispatch: true`. Check these flags if a client
  relies on the `multiAgent` block.
- **Image-mode deploys build no certification bundle** (ADR 0869). `deploy.sh`
  without `OPENWOP_CERT_BUNDLE_ORIGIN` no longer refuses to ship for want of a
  stamp; it still runs the major-2 ratchet. To serve evidence, set the origin and
  run `publish-evidence.sh`.
- **After upgrading:** `GET /readiness` → `200` and its `version` reads `0.4.0`.
  Within an hour, the logs carry `surface_rows_gauge` lines; about three hours
  after the first hourly tick, `tenant_index_verified collection=kanban:card`.

### Added

- **An hourly storage-growth gauge** (ADR 0871). Once per UTC hour, across all
  instances, the host logs `surface_rows_gauge` (per durable surface family:
  tenants, the largest tenant's rows, the total, tenants over the trigger) and,
  with pgvector, `vector_rows_gauge` (namespaces, the largest, the total, the
  pgvector version). No line carries a tenant id or a namespace. A pgvector
  query of 200 ms or more logs `vector_query_slow`, and the vector pool now has
  a 30 s `statement_timeout` (it had none). `scripts/measure-storage-growth.mjs`
  reads the lines back and reports each trigger as CLEAR, TRIGGERED or
  UNMEASURED.
- **Work-Twin portfolio cards say which workflows are demos** (ADR 0870). A
  workflow built on the demo AI node shows a "Demo" chip and a one-line
  explanation, and Run now is disabled, with the reason, on a deployment that
  cannot run it (sign-in posture). New non-normative route:
  `GET /host/openwop-app/workflows/availability?ids=…`. ADR 0870 also plans
  real-AI Work-Twin workflows; those decisions are still Proposed.
- **Approved sends check Google permissions first.** An approved email or
  calendar action now checks that the approver's Google connection is present,
  current and allowed to write before it starts a run. If not, nothing runs and
  the notice gives numbered steps to reconnect with write access. A send Google
  refuses with `401`/`403` gives the same steps.

### Changed

- **Kanban card reads use a tenant index** (ADR 0872). Every card now records
  its board's tenant, and once the hourly check has verified the index, board
  views, the dashboard, "assigned to me" and card create/move read one tenant's
  cards instead of every card. Creating a card on a board that does not exist
  answers `kanban_board_not_found`. Cards whose board is gone are logged
  (`kanban_card_unstamped_orphans`), never deleted, and keep reads on the full
  scan.
- **Authorization reads use the members index** (ADR 0866 D4). Access checks
  read one tenant's members once the index is verified. A member the index lacks
  is confirmed against the full scan before any deny, self-approval exemption or
  demo-mode owner bypass, so the index can only say yes.
- **The 44 Work-Twin `tmpl.*` templates are a chain pack** (ADR 0775 P2a–c).
  They load from `vendor.openwop-app.workflows.work-twin-templates@1.0.0` under
  their original ids, byte-identical, so past runs replay unchanged. They stay
  hidden from `/builder` and the `/` picker. A host with
  `OPENWOP_WORKFLOW_CHAIN_EXAMPLES=0` no longer has these ids.
- **`scripts/preflight-deploy.sh` refuses a deploy while a Cloud Run revision is
  tagged** (Gate 5b), and prints the `--remove-tags` command. `--allow-tagged`
  keeps a deliberate tag.
- **Image-mode `deploy.sh` builds no certification bundle** (ADR 0869); see
  Upgrading.
- **The desktop shell runs Electron 41** (was 39), closing the Electron
  advisories.

### Removed

- **The v1 discovery builder** (ADR 0812 P4). `/.well-known/openwop` serves only
  the v2 root, and the `Capabilities-Etag` header, which only the v1 response
  set, is gone. The in-tree `tmpl.*` workflow catalog is deleted (see Changed).

### Fixed

- **Attestation verification reported `discovery_drift` on every v2 host.** It
  re-digested the v1 document instead of the root actually served. The certify
  stamp also pointed at the retired `/v1` bundle path.
- v2 discovery advertises `scheduling` again (`cron`, `delayed`,
  `maxFutureHorizon: P366D`). It had been missing from the v2 root since v1
  retired, so the horizon the 0.3.0 notes announced was stated nowhere.
  `workspace` is still not advertised: it is missing a required event (ADR
  0858).
- v2 discovery advertises `multiAgent` again. `executionModel.version` is now
  the highest phase N with every phase 1..N switched on, so a gap in the phase
  flags caps the claim. v1 could claim 5 with phases 2 to 4 off. The verifier
  level (6) is not claimed. The escalation interrupt kind is `clarification`,
  which is what the host emits; v1 named an `x-host-…` kind it never sent. The
  phase-3 gate (getRunAncestry) now honours `…_PHASE_5`.
- v2 discovery advertises `agents.dispatch: true`. `core.dispatch` runs
  workers as child runs and never changes the parent's workflow graph. The v1
  fan-out descriptor has no v2 seat, so it is withheld.
- v2 discovery states `auth.subjectLinkKey` only when both the `saml` and
  `scim` lanes are advertised. A host with one lane forms no links, so it
  no longer claims a link key (spec-steward ruling 2026-10-10; matches v1).
- **Reconnecting a Google connection left a dead duplicate "Needs reconnecting"
  row.** A successful consent now retires the same person's inactive twin rows
  for that provider. An active twin is left alone.
- **A document that does not exist showed "Couldn't load" with a retry** instead
  of "not found". The page now reads the error's status.
- **In a collaborative document, one user's undo could undo another user's
  edits** (ADR 0335). The editor's own undo history is now actually off, so only
  the collaborative undo runs.
- **`npm run selftest` in `clients/desktop` hung** instead of exiting 0 or 1
  (a relative self-test directory). It now runs.

### Security

- **A refused registry pack deleted the good install it was replacing** (ADR
  0660 D3). The installer re-checked `pack.json` only after removing the old
  install and copying the new one, so a tampered tarball was refused with its
  files already on disk. The check now runs on the staged bytes first.
- **The three audit exceptions are closed, not renewed.** Knowledge-base PDF
  parsing uses the patched `pdfjs-dist` 6.2.108 instead of unpdf's vendored
  pdf.js (GHSA-hq66-cqwq-w95j). The SPA depends on `@firebase/app` and
  `@firebase/auth` directly, which drops Firestore's `@grpc/grpc-js`
  (GHSA-m9gg-hp2v-232j, GHSA-f596-whhp-79r4). `scripts/audit-exceptions.json` is
  empty.
- **Dependency updates close 17 of 20 open backend and frontend Dependabot
  alerts** (lockfile only, every bump within its existing range): `fast-uri`,
  `markdown-it`, `moment`, `source-map-js`, `mammoth`, `brace-expansion`,
  `browserslist` and others. Three stay open: `vitest`/`@vitest/mocker`
  (dev-only) and `katex` (low; the bundled copies are pinned by `mermaid` and
  the math plugins).

## [0.3.0] — 2026-10-09

Two weeks since v0.2.0 (2026-09-27): 1,549 commits and **108 architecture decision
records (ADRs 0759–0867)**, each in `docs/adr/`. The headline: **OpenWOP v1 is
retired** — this host now speaks only the v2 protocol. `0.x` caveat applies: this
MINOR bump carries breaking changes (listed under **Upgrading**), as SemVer §4
permits before 1.0.

#### Upgrading from 0.2.0

- **Required stop:** no (`releases.json`). There is no intermediate version.
- **Migrations (replay forward on boot, no manual step):** Postgres schema
  **46 → 47**, SQLite **48 → 49** (one nullable `invocation_log.presented_key`
  column, no backfill, no table rewrite), app migrations **21 → 22** (a no-op
  marker; its cleanup runs in the background after the server listens and records
  `app_bg_job:internal-seed-retract` = `done`).
- **Rolling-safe:** the schema changes are additive, so a 0.2.0 process may share
  the upgraded database during a rolling deploy. Take a backup first as usual.
- **Breaking — OpenWOP v1 is removed (ADR 0669, ADR 0812).** Discovery advertises
  only `protocolVersions ["2.0"]`; every `/v1/*` request (WebSocket upgrades
  included) answers `410`, public read twins answer a bodiless `308` to their
  unversioned address, and a `1.x` client is refused with `426`.
  `OPENWOP_V1_RETIRED` no longer exists — there is no switch to serve v1 again.
  Move every integration (SDKs, webhook subscribers, scripts, the CDP collection
  snippet) to the unversioned v2 paths before upgrading. Stored run links and
  asset addresses keep working.
- **Breaking — chain packs must pin nodes exactly (ADR 0766).**
  - **Operator-supplied chain packs** (`OPENWOP_WORKFLOW_CHAIN_PACKS_DIR`, or a
    registry-installed chain pack) that reference nodes without an exact version now
    fail to load. Run `( cd backend/typescript && npm run chains:pin -- --write )`
    against your packs (or pin by hand as `typeId@x.y.z`), then bump each pack and
    each changed chain one patch. Watch `checks.chainPacks.refused` on `/readiness`.
  - Packs you publish to a registry for this host must be signed for the **v2
    tree** (`ed25519-canonical-json`) with `engines` admitting `<3.0.0`.
- **Trusted proxies (ADR 0851):** if a load balancer or CDN with a public address
  (other than Google's front end) sits in front of the backend, set
  `OPENWOP_TRUSTED_PROXY_CIDRS` to its ranges, or every user shares one rate-limit
  bucket.
- **SAML deployments (ADR 0815):** after the bootstrap org, only an `owner` of an
  existing org in the shared SAML tenant can create orgs — grant `owner` before
  upgrading if others need to.
- **Public-site analytics consent (ADR 0860):** with no geo header configured every
  visitor is asked before analytics counts; set `OPENWOP_GEO_COUNTRY_HEADER` behind
  an edge that overwrites it to default "on" outside regulated regions.
- **Scale-out hosts (ADR 0867):** a host running more than one instance (Cloud Run
  and similar are detected; `OPENWOP_INSTANCE_TOPOLOGY` overrides) no longer
  advertises a storage family backed by process memory, and logs
  `storage_families_withheld_process_local`. Select a shared backend
  (`OPENWOP_SURFACE_BACKEND=durable` on Postgres Storage, `OPENWOP_SURFACE_VECTOR=pgvector`,
  `OPENWOP_SURFACE_BLOB=gcs|s3`); a selected engine must pass its boot check or the
  process exits.
- **Defaults that moved:** `builder-pair` is ON (the Create-with-AI drawer is gone);
  the managed free tier is 150,000 tokens per member per day unless
  `OPENWOP_MANAGED_DAILY_TOKEN_CAP` is set; major-2 host-event webhooks use the
  `openwop-app.<feature>.<entity>-<verb>` spelling (RFC 0236 delivery stays behind
  `OPENWOP_HOST_EVENTS_V2`, default off).
- **After upgrading:** `GET /readiness` → `200`, its `version` reads `0.3.0`, and
  `checks.chainPacks.refused` / `checks.registryPacks.failed` are empty.

### Removed
- **OpenWOP major 1 (ADR 0812 P3c).** The served-v1 shim, the `/v1` route
  registrations' rewrite path, the v1 deprecation headers and the
  `OPENWOP_V1_RETIRED` switch are gone; `/v1/*` answers `410` and the ADR 0806 public
  twins `308`. The SPA reads discovery at major 2 only and no longer depends on
  `@openwop/openwop-v1`.

### Added

- **Visitors choose analytics on the public site** (ADR 0860). The front page, docs and funnel pages now ask visitors in the EEA, the UK and California, and any visitor whose region is unknown, before counting anything, with "Accept analytics" and "Reject analytics" side by side. Everywhere else analytics is on by default, and a "Privacy choices" control in the footer turns it off. The choice is recorded on the existing public consent lane. **Upgrading:** with no geo header configured, every visitor's region is unknown, so everyone is asked — including on a tenant whose consent policy says opt-out. To default to "on" outside regulated regions, put an edge that overwrites a country header in front and set `OPENWOP_GEO_COUNTRY_HEADER` (see `.env.example`).
- **The visitor key is stored only after consent** (ADR 0860). The public pages used to write `owp:vk` to the browser on every visit. The key is now written only when the visitor's choice (or their region's default) allows it, is removed when they refuse or withdraw, and is per site (`owp:vk:<orgId>`). The old key is deleted.
- **Workspace settings say that feature usage is counted** (ADR 0860). The Privacy panel now states that the product counts which features members use, in aggregate.

- **CMS prose blocks** (ADR 0813). A `richText` section now renders `### ` subheadings, `- ` and `1. ` lists, and `> ` quotes, in the app and in the crawler HTML. Plain paragraphs render as before, and there is still no raw-HTML path.
- **Blog post settings in the CMS editor** (ADR 0813). Mark a page as a blog post, set its category, and set yourself as the byline. The page routes accept `authorId: "me"`, resolved to the caller.
- **The launch blog post, as a draft** (ADR 0813). "10x Your Company = Your Team + AI Agents" is seeded on the system site with its two diagrams. It is never auto-published: finish its `[TODO]` markers and publish it from the CMS.
- **A Media library for the public site** (ADR 0817). A super admin can upload and pick images for the "Front page (public site)" scope, in the CMS editor's image picker and on the Media Library page. Before, that scope had no library, so changing a public-site image needed a code change.
- **Seeded updates after you edit** (ADR 0817). When the code that created a page has newer content but you have already edited or published the page, the update now appears in the page's History as a "Seeded update". Compare it, then Restore to use it. Your edits are never overwritten.
- Pack node entries may declare `"x-ports": "single"` (ADR 0782): the builder keeps one input port whatever the input schema's `required` says, so a schema can state its real contract without re-routing saved edges. The 17 `feature.kicktodo.nodes` input schemas get their `required` fields back (pack 1.30.3). The agent-orchestration nodes group under AI in the palette (`vendor.myndhyve.agent-orchestration` 1.0.3).
- `scripts/write-build-commit.mjs` stamps `build-meta/deployer.json` on the deploy path only (the checkout's directory name and a session slug: `OPENWOP_DEPLOY_SESSION`, else the agent's `CLAUDE_CODE_SESSION_ID`), so a production build can be traced to the session that made it. It ships in the source upload and the image, and is never served. The workflow-author model is told about single-port nodes, and `validate`/`persist` reject a `targetInput` edge into one.

- `/readiness` `checks.registryPacks` (boot-time registry install: attempted,
  installed, failed with a `code`, skipped with a reason, `bootAt`) and
  `checks.chainPacks` (chain packs loaded / refused). `scripts/verify-deploy.sh`
  fails a revision reporting either kind of failure; the named waivers are
  `--allow-registry-failures` and `--allow-chain-pack-failures`.
- A run whose definition pins a node version the host runs differently is
  stamped `metadata.nodePinMismatches` and logged `run_node_pin_mismatch`.
- A directly submitted workflow definition may pin nodes (`typeId@x.y.z`). The
  pin is kept in `metadata.nodePins`; ranges are refused.
- `scripts/check-registry-parity.sh` reports a **version collision**, a
  `name@version` already published with different content.

### Fixed

- **A form submit could attach a stranger's browsing to an existing contact** (ADR 0860). A submission whose email matched an existing contact linked the submitter's session to that contact, so anyone who typed Bob's email could add their page views to Bob's lead score. A submission now links its session only to a contact it created. A match to an existing contact adds one "Submitted the form" note to that contact's timeline per form per day. A signed email-click link still re-identifies an existing contact.

- **A new CMS section lost its selection a moment after it was added.** Its first save gives it a permanent id, and the editor now follows the section to it.
- **Publish or Submit dropped unsaved edits in the CMS.** A workflow action ran on the last saved version and then replaced the editor with it, so edits made since the last Save were lost without a warning. The editor now saves first, and stops if the save fails.
- **The CMS "Public" preview was blank in Chrome, and covered the editor.** A frame with no `src` finishes loading before React listens, so the preview never filled. Its hidden stage was also still shown on the Editor and Outline tabs, so the empty frame sat above the section editor. Both are fixed.
- **Prompt templates revalidate to `304`.** `GET /prompts/{templateId}` compared `If-None-Match` with a bare string match, so a `W/`-weakened echo from a compressing front door, or a list, answered `200`. It now uses the shared matcher the discovery and run routes use, and the `304` carries the `ETag`.

- **Blog posts are articles to crawlers** (ADR 0813). The prerendered post now has its title as `<h1>` and `Article` JSON-LD with `datePublished`. The public page read carries `kind` and `publishedAt` for posts.

- **Host events are v2-conformant on the wire** (ADR 0792). A major-2 webhook subscriber now receives `openwop-app.<feature>.<entity>-<verb>` (for example `openwop-app.crm.contact-created`) in place of `host.<feature>.<entity>.<verb>`, in the body `type`, both event-type headers and the `hostext:` run marker. Major-1 subscribers are unchanged. A subscription or host-event binding may use either spelling. The run event `host.webhook.response` now reads on major 2 as `openwop-app.webhook-response` (it returned `500`).

- **Upgrading no longer hangs at boot on the ADR 0789 seeded-workflow cleanup.**
  App migration 22 retracted stale seeded-workflow listings inside startup, and
  on a large install it outlasted the platform's startup probe, so the new
  revision never became ready. Migration 22 is now a no-op marker. The cleanup
  runs in the background once the server is listening, resumes where it stopped
  after a restart, and records `app_bg_job:internal-seed-retract` = `done` when
  it finishes. It also scans the scheduler once rather than once per row.

- **Builder: on a node with several input or output ports, each connection handle now sits beside its own port label** (it drifted up to a row away, which could wire an edge into the wrong input field). Single-port nodes are unchanged.

### Security

- **Per-IP rate limits could be bypassed by sending `X-Forwarded-For`** (ADR 0851, #4516). The limiter keyed on the leftmost entry, which the client writes, so a new header value per request got a new budget. The client address is now read from the right, skipping known proxy hops, at every place the app uses it: rate limits, SSE stream caps, break-glass login, analytics visitor hashing, and the e-signature audit record, which had recorded the front end's address instead of the signer's. **Upgrading:** if a load balancer or CDN with a public address sits in front of the backend (other than Google's front end), set `OPENWOP_TRUSTED_PROXY_CIDRS` to its ranges, or all users will share one rate-limit bucket.

- **Organizations: a sub-org is no longer a door to workspace authority, and removal takes down what the member delegated** (ADR 0815).
  - In a shared workspace, workspace-wide authority now comes from the member's workspace (root) membership only. A role in a sub-org is authority inside that sub-org.
  - Creating an org in a tenant shared by several people is owner-tier. Before this, any signed-in member could create a sub-org, become its owner, and manage the workspace.
  - Owner rows are judged per person: a group-derived owner, or an owner reached through a duplicate row, counts as an owner.
  - A member's identity can no longer be re-pointed in place.
  - Removing or demoting an admin cancels the invites they sent. Leaving a workspace pauses the schedules that ran as that person; resuming one re-owns it.
  - New host events: `host.orgs.member.added`, `host.orgs.member.roles-changed` and `host.orgs.member.removed`.

  **Operator action (SAML deployments):** every SAML user signs into ONE shared tenant (`OPENWOP_SAML_TENANT`, default `default`). The first org created there is still the bootstrap. After that, a user can create orgs only if they are an `owner` of an existing org in that tenant. Grant it from Organizations → Members ("Transfer ownership" or the `owner` role), or add the user to a group that carries `owner`.

  OIDC sign-in, the anonymous demo and personal workspaces are unaffected: each user has their own tenant there. No migration and no new env var.


### Changed
- **Pair Canvas is on by default** (ADR 0773 G-10e). The builder's AI pairing (ghost suggestions you keep or drop) replaces the Create-with-AI drawer, which is removed. Turn the `builder-pair` toggle off to hide AI pairing in the builder.
- **The managed free tier's default daily allowance is 150,000 tokens per member** (was 50,000, smaller than one Pair Canvas first draft). It is the free portion spent before plan credits and paid balance (ADR 0821), so operators who sell AI credits may want it lower. An explicit `OPENWOP_MANAGED_DAILY_TOKEN_CAP` still wins. On a login-free public demo, also set `OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP`.

- **Edit sections right on the page** (ADR 0828). The CMS editor has Edit, Preview and Page tabs. On Edit, point at a section for its toolbar, click Edit to open it in place, drag its handle (or use the keyboard) to move it, and use "+" between sections to add one there. Page settings, History and experiments live on the Page tab. The side panels are gone.
- **A calmer CMS header** (ADR 0828). Publish (or Approve, for a page in review) is the one primary button, last in the row; "Check accessibility" and the assistant links move under More, and the in-place editor shows one card instead of two.
- **The CMS page editor is one screen** (ADR 0828). The section list, the live page and a settings panel sit side by side; selecting a section anywhere selects it everywhere. Drafts save themselves; a published page still saves only when you press Save. The Public, Outline and Editor views are gone.
- **Edit a page's address, search description and social image in the CMS** (ADR 0828). They sit on the editor's Page tab and save with the page. A published page's old address keeps redirecting.
- **Drag sections to reorder them, and undo** (ADR 0828). In the CMS section list, drag a section by its handle (or use the keyboard). Undo and Redo, or ⌘Z and ⇧⌘Z, step back and forward through your edits.
- **A visual section picker in the CMS** (ADR 0828). "Add section" shows every section type with a sketch of its layout and a line on what it is for. Filter by category or search; your shared sections are there too.
- **A checklist before you publish** (ADR 0828). Publish, Approve and Submit first show what still blocks the page (an empty title, a to-do left in the text), what is worth fixing (no author, description or social image, accessibility issues, untranslated sections) and what passed. "Show me" takes you to the spot.
- **Take single sections from History** (ADR 0828). Compare shows a past version, or a seeded update, beside your draft section by section; "Use this version" copies just that section into your draft, and Undo takes it back.
- **Rewrite a section with AI** (ADR 0828). On the CMS Section tab: Improve, Shorten, Expand, change the tone, fix spelling, or say what you want. You see the proposal beside the current text and apply it or discard it; links and images are never changed, and Undo takes it back.
- **Workflow-chain packs must pin every node reference exactly** (ADR 0766,
  RFC 0177 §E.1). The loader now REFUSES a chain whose node `typeId` (or
  compensation `nodeTypeId`) carries no version or a range. Every in-tree chain
  is pinned. `/readiness` reports refusals under `checks.chainPacks`.
- **Pack manifests are v2** (ADR 0767): `kind`, `engines` admitting major 2, an
  honest spec `category` with the palette group in `x-paletteCategory`, and node
  inputs as real schema files. Palette groups are unchanged except 62 nodes that
  previously fell to a default group.
- The template pre-flight and "Use template" name a node that is installed at a
  version other than the one the template pinned (`pinMismatches`), separately
  from a node that is not installed.

- **Schedules fire once, fenced in the job row, not a pruned claim** (ADR 0787).
  After winning a slot, the daemon re-reads the job and advances it by
  compare-and-swap, and only while the job is still enabled, still bound and
  still due at that exact slot. Consequences:
  - a pass that stalled past the claim prune fires nothing;
  - so does a job disabled, deleted or erased mid-pass;
  - each fire gets a deterministic run id per (tenant, job, slot), so a
    re-fired slot collapses to one run.
  Every job write is now a compare-and-swap, so a daemon write can no longer
  resurrect a deleted job or undo a disable or an erasure.
- **The scheduler door requires `workspace:write`** to create, edit, run or
  delete a schedule in a shared workspace. Viewers get `403`.
  - PATCH `metadata` merges, and can never set `actingUserId`.
  - Changing a job's `workflowId` makes it act as the person who changed it.
  - A feature-managed job cannot be retargeted there (`409`).
  - An erased job cannot be re-enabled (`409`).
- **Run now fires exactly what the schedule fires**: the job's inputs, its
  credentials and actor, and its feature gate. It never moves the next
  scheduled fire. When no run starts, the response carries `skipped: <reason>`.
- **`capabilities.scheduling.maxFutureHorizon` is now `P366D`** (was `P30D`),
  and the host honours it:
  - yearly, quarterly and 31st-of-month cadences fire;
  - an enabled schedule with an unparseable cron, an unknown time zone or no
    fire inside the horizon is refused with `400` (it used to be stored and
    never fire, or throw a `500`);
  - a cadence with no further slot records `lastSkipReason: 'no-next-fire'`.
- **Erasing a user also disables their schedules that carry their legacy
  `oidc:` principal.** This applies only in the user's home tenant, only when the
  principal comes from their own User row, and never when another User row there
  claims the same principal.
- **Schedules the old 30-day search stranded come back to life.** For example, a
  monthly `0 9 3 * *` whose next fire had been deleted. The daemon recomputes
  their next fire.
- `/readiness` for KickTodo lists `schedulerFleet`: every instance running the
  fenced daemon, with its Cloud Run revision and commit.

## [0.2.0] — 2026-09-27

The first versioned release since the inaugural `v0.1.0` (2026-06-30): three months
of work — 3,364 commits and **593 architecture decision records (ADRs 0172–0757)**,
each in `docs/adr/`. `0.x` caveat applies: this MINOR bump carries breaking changes
(listed under **Upgrading**), as SemVer §4 permits before 1.0.

### Highlights

The ADR titles, bucketed by keyword (approximate — an ADR is counted once, in the
first bucket its title matches; 161 fit no bucket):

- **OpenWOP v2 wire, RFC adoption & conformance** (~57 ADRs) — this host now speaks
  **both majors**: v2 identity (tenant-bound ids, the Subject as owner, the `ow2.`
  token scheme), the era key and codemap read path, the closed v2 snapshot, signed
  certification bundles published after every deploy, and host witnesses for
  RFCs 0199 (outbound OAuth client + credential interrupt), 0200/0201/0205/0206/
  0209/0210, 0173 (effect identity) and 0176 (persistence migration rows).
- **Workflows, chains, builder & execution** (~94) — chain packs and the builder
  gallery replace every in-tree built-in workflow; durable dispatch outbox, Layer-2
  effect ledger and atomic claim, replay/fork safety, webhook delivery isolation.
- **Agents, chat & AI exchange** (~47) — one embeddable chat, agent packs + node
  packs as the drivability pattern, standing roster, heartbeat/work loop, MCP + A2A.
- **Canvas, docs, slides & app builder** (~45) — shared canvas chassis with
  collaboration, slides, documents, drawings, app builder.
- **CRM, commerce, billing & marketing** (~97) — one content kernel, Stripe billing
  and Connect commerce, paid feature bundles, campaigns, CDP.
- **CMS, publishing & site** (~27), **Security, identity, orgs & BYOK** (~35),
  **Platform, deploy & operations** (~30).

The detailed entries below were recorded as the work landed (they cover the most
recent part of the window in depth; the ADRs are the complete record).

#### Upgrading from 0.1.0

- **Required stop:** no (`releases.json`). There is no intermediate version.
- **Migrations (replay forward on boot, no manual step):** Postgres schema
  **29 → 46**, SQLite **32 → 48**, app migrations **1 → 21**. All are forward-only;
  several are additive columns with no backfill.
- **Not rolling-safe — stop the 0.1.0 binary before starting 0.2.0.** Postgres
  migration 37 / SQLite 39 **renames** `invocation_log.provider_key` →
  `invocation_id`; a 0.1.0 process sharing the upgraded database fails on that
  table. Take a backup first; downtime is the boot-time migration window.
- **Breaking wire/config changes:**
  - **Webhook headers:** the pre-spec combined `openwop-signature: t=…,v1=…`
    encoding and the `openwop-subscription-id` header are **removed**. Verify with
    the `OpenWOP-*` (or `X-openwop-*`) family — same `${timestamp}.${rawBody}`
    recipe; the OpenWOP SDK helpers (TS 1.9.0 / Py 1.7.0 / Go v1.6.0) read both.
  - **Rate limiting split into two tiers (ADR 0640):**
    `OPENWOP_RATELIMIT_IP_REQS_PER_MIN` is now the **write** budget (default 60);
    reads use the new `OPENWOP_RATELIMIT_IP_READ_REQS_PER_MIN` (default 600, floored
    at the write budget, so an old raised value still lifts reads).
  - **Interrupt resume tokens change shape** (`ow2.hs256.<kid>.…`). Tokens issued
    by 0.1.0 keep resolving. Set **`OPENWOP_INTERRUPT_TOKEN_SECRET`** (new) — it
    falls back to a built-in value that is not a secret.
  - **`/v1` is unchanged for v1 clients.** v2 behaviour applies only to a request
    that negotiates `OpenWOP-Version: 2`.
- **After upgrading:** `GET /readiness` → `200` and its `version` reads `0.2.0`.

### Added
- **RFC 0209 — A2UI v0.9 surfaces at major 2 (ADR 0749).** The v2 root now advertises the envelope-kind catalog (`supportedEnvelopes` `["ui.a2ui-surface"]`, `schemaVersions` `{"ui.a2ui-surface": 2}`, `envelopeStrictness: warn`), printed from the same constant the new admission path enforces: the schema version selects ONE payload branch (never the union), the RFC's cross-field rules and the surface-fold guard are checked at record time, and an approval bound to a surface any untrusted envelope touched cannot be resolved (`untrusted_content_blocks_approval`). The `emitA2uiSurface` v2 seam drives it. The chat's A2UI card renders the ten-component v0.9 profile — and nothing of a surface until its fold holds `root` — beside the unchanged 0.9.1 renderer. No v2 `deltaTransport`. v1 unchanged.
- **v2 charter Phase 4 (P4-D) — v2 identity: the Subject is the owner, ids have a grammar, tokens have a scheme (ADR 0629).** Under **major 2 only**, `RunSnapshot.owner` is the closed `{ tenant, workspace?, subject }` block with `subject` REQUIRED and `principal`/`principalKind` removed (`spec/v2/core/identity.md` §1.1); `run.started` echoes the same block, projected by the same function so the two cannot disagree. A run this host recorded no principal for reads with the §1.2 legacy subject (`urn:openwop:legacy`) instead of omitting a required field, and the two v2 lanes (`session`, `anonymous`) are read back from the issuer the subject was attested under — a READ projection over the same persisted stamp, so nothing is re-minted and nothing is rewritten (migration row `openwop.migration.C3.4`).
- **RFC 0207 — the outbound trace carrier: this host's cross-host calls now continue the caller's trace.** An MCP request or A2A message this host sends carries the W3C trace context the RUN was created under, in BOTH carriers: `params._meta.traceparent` (MCP, unprefixed — the mapping `mcp-integration.md` §D names) and `Message.metadata.openwop.traceparent` (A2A), plus the HTTP `traceparent` header on each. Either carrier conforms alone; sending both satisfies the SHOULD. **The trace is read off the run row, not the ambient context** (`run.metadata.traceContext`, a new RESERVED key stamped host-side from the creating request's own header): a run is dispatched on `setImmediate` and, on the durable path, redelivered from the `dispatch_outbox` by a timer daemon with no request context at all, so an outbound call made mid-run cannot read the caller's trace any other way. Each outbound request gets a fresh CHILD span of it, so two concurrent calls stay distinguishable while joining one trace. Nothing is invented: a run started with no inbound `traceparent`, or with a malformed one, sends no carrier. **Correlation only — never read as tenant, principal or scope.** The §22 A2A and §23 MCP invoke seams thread the seam request's own `traceparent` for the same reason they drive the real clients.
- **The tenant-bound run id (`identity.md` §5, ADR 0629 Decision 1).** A major-2 caller sees `<tenantId>/<opaque>` and a `runId` whose tenant segment is not the caller's is refused with `403 id_tenant_mismatch` before the store is touched. **Run ids are NOT re-minted and no row is rewritten** — the store keeps the bare UUID and the `/v1` wire keeps returning it; the tenant-bound form is a reversible projection at the major-2 boundary (`host/v2Ids.ts`), applied by both JSON senders (`res.json` and `sendNegotiatedRunJson`, which bypasses it).
- **`Idempotency-Key` grammar (`idempotency.md` §Layer 1).** Under major 2 a key outside `^[A-Za-z0-9._~-]{22,128}$` is `400 idempotency_key_invalid`, refused before a claim is taken (the code MUST NOT be cached). The v1 wire's free-form key is untouched.
- **The `ow2.` resume-token scheme (`identity.md` §4, `interrupt.md` §Tokens).** Interrupt tokens are now minted as `ow2.hs256.<kid>.<payload>.<mac>`, with `kid` derived from `OPENWOP_INTERRUPT_TOKEN_SECRET` so a secret rotates without orphaning outstanding tokens. Under major 2 an unadvertised `alg`, an unheld `kid`, a bad MAC or a malformed token are one refusal: `401 interrupt_token_invalid`.
- **`schemaVersion` on the v2 event envelope (`events.md` §"The envelope").** Supplied at the ADR 0628 storage seat on a major-2 read (`1` — this host has never versioned an event payload, so a column would hold one constant); absent from the v1 read, which is unchanged.
- **v2 charter Phase 4 (P4-C) — the era key and the codemap read path (ADR 0628).** Every run this host creates is now stamped `eventLogSchemaVersion: 3` (`spec/v2/core/persistence.md` §"The era key"), and the v2 discovery root advertises that same one constant. The stamp lives on `Storage.insertRun`, the single interface method all **23** run-creation call sites funnel into, so persistence.md's "MUST begin stamping `3` on ALL of them in the same change" holds by construction rather than by inspection. Additive nullable column, **no backfill**: sqlite migration 44, Postgres migration 41, no `UPDATE`. A run that predates the cut keeps its absent era, reads as `2`, and its rows are never rewritten; the snapshot's REQUIRED `eventLogSchemaVersion` is synthesized as `2` for those runs at read time, because a missing stored era is not a read error.
- **The storage seat (ADR 0628 §2).** `Storage.listEvents` — the storage interface's event-list method, which every one of the backend's 35 event reads passes through (poll, SSE, fork, replay divergence, debug bundle, the analytics folds) — translates an era-`2` log through the vendored `schemas/v2/event-codemap.json` for a major-2 reader, with `sequence` preserved verbatim; an unmapped type with no vendor prefix fails the read with `500 event_type_unmapped`. Its writers `appendEvent`/`appendEventsBatch` hold each log to its era's vocabulary and refuse a v2 name an era-`2` log cannot express. The adapter is installed by decorating the Storage object in `openStorage()`, the one place a Storage is constructed, so no call site can bypass it and the two backends cannot drift.
- **RFC 0165 host leg (ADR 0625, 2026-09-02)** — root `protocolVersions: ["1.1"]` on discovery; `RunSnapshot.owner` for EVERY run with a principal (was anonymous-actor-only), now carrying the RFC 0165 `subject` record minted at creation from the caller's lane and persisted on the reserved `metadata.owner` key, with the `urn:openwop:legacy` synthesis for runs that predate it; `run.started` echoes the owner block; `:fork` copies the owner (principal + subject) verbatim while `actingUserId` keeps its ADR 0024 re-stamp; `GET /.well-known/openwop` sends a standard `ETag` and honors `If-None-Match` → `304` (`ETag` added to the CORS expose list). Suite pin `^1.152.0 → ^1.159.0` (1.157.0 and 1.159.0 fix two defects in the suite's `owner-subject-echo` leg that this leg surfaced: an async-start race and a `lastSequence=0` read that skips a 0-numbered first event); vendored schemas re-synced at `openwop-conformance/v1.159.0`.

### Changed
- **The v2 run snapshot is CLOSED (`runs.md` §Snapshot, ADR 0629 Decision 5).** Under major 2 the snapshot is filtered against the `properties` of the vendored `schemas/v2/run-snapshot.schema.json` — read from the artifact, never retyped — which drops eleven fields the v1 wire carries and v2 declares no seat for: `parentRunId`, `parentSeq`, `forkMode`, `parentNodeId`, `inputs`, `removalAt`, `pinned`, `costUsd`, `costByNode`, `childRuns`, `interrupt`. `parentRunId` and `inputs` are not host extensions in spirit and their loss is reported upstream rather than smuggled through `metadata`. **The `/v1` snapshot still carries all of them.**
- **Interrupt resume tokens change shape on BOTH wires** (43 characters/one segment → 105/five). The token is an opaque capability with no v1 grammar and every consumer treats it as opaque, but the bytes differ; tokens outstanding across the deploy keep resolving unchanged.
- **v2 charter Phase 4 (P4-A) — the corpus pin moves to the v2 line.** `schemas/CORPUS_TAG` is now `v2.0.0-rc.3` and the vendored set is re-copied from that tag (182 schemas, including `schemas/v2/` for the first time). The suite and its new peer are pinned EXACTLY — `@openwop/openwop-conformance@2.0.0-rc.3` and `@openwop/spec-artifacts@2.0.0-rc.3`, not a caret range: a host measuring itself against a moving suite is not evidence.
- **`check-vendored-schemas.mjs` learns both corpus release lines and reads the pinned tag.** The pin regex accepted only `openwop-conformance/vX.Y.Z` with a three-part version, so it could not express the v2 coordinated release (`vX.Y.Z[-rc.N]`, which publishes the suite AND `@openwop/spec-artifacts` together). It now accepts both. Separately, the drift comparison read whatever the sibling checkout happened to be on rather than the tag the pin names — so it could report agreement with a corpus nobody released. It now reads `git show <CORPUS_TAG>:<path>`, the same rule `sync-schemas.sh` already applies on the copying side, and the source label says which tag it compared against.
- **Webhook `OpenWOP-*` header family now carries the spec's values (RFC 0165 §C.1; closes ADR 0538 Phase 2).** `OpenWOP-Webhook-Id`, `OpenWOP-Event-Type`, `OpenWOP-Timestamp`, `OpenWOP-Signature: sha256=…`, `OpenWOP-Signature-Algorithm: v1` are emitted value-identical to their `X-openwop-*` twins. The pre-spec combined `openwop-signature: t=…,v1=…` encoding and the `openwop-subscription-id` header are removed. A subscriber may verify from either family with the same `${timestamp}.${rawBody}` recipe; the openwop-sdks helpers (TS 1.9.0 / Py 1.7.0 / Go v1.6.0) read both.
- **Vendored schemas are pinned to a corpus tag** (v2 charter Phase 0, 2026-09-02). `scripts/sync-schemas.sh` now requires `--tag openwop-conformance/vX.Y.Z` (or `OPENWOP_CORPUS_TAG`), refuses to copy unless the sibling corpus checkout is exactly at that tag with a clean `schemas/`, and records the tag in `schemas/CORPUS_TAG`. `scripts/check-vendored-schemas.mjs` (in `npm run ci`) fails when that tag's version differs from the installed `@openwop/openwop-conformance`. Why: the corpus is about to grow `schemas/v2/`, and an unpinned sync from whatever HEAD `../openwop` is on would ship v2 schemas into a v1 image (the H34 drift class, one major up). Suite pin `^1.151.0` → `^1.152.0`; schemas re-vendored from `openwop-conformance/v1.152.0` (only the bundle-v1 schema's deprecation note and `schemas/README.md` changed).

### Fixed
- **`GET /v1/agents/roster` is served (RFC 0086 §B, #4163).** Discovery advertised `agents.roster.supported`, but the route was never registered and `/agents/roster` fell into `/agents/:agentId` (`404 "agent 'roster' is not installed"`). It now returns the closed `agent-roster-response` projection of the tenant's standing roster, registered ahead of the id route.
- **RFC 0176 pinned-run disposition fires for every caller (#4159).** A run pinned to an unimplemented change id was cancelled only when read by the wildcard operator; a configured tenant key read it back as `running` indefinitely.
- **`sync-fixtures.sh` vendors a named corpus TAG, and the guard's remediation line now works.** The script took no tag and copied the sibling corpus clone's WORKING TREE, so with the clone ahead of the pin (found by an adopter: clone 2.36.1, pin 2.36.0) a failing `check-vendored-fixtures` printed "run `sync-fixtures.sh`" and that run vendored the wrong release — failing the same guard for the opposite reason, with a throwaway detached worktree as the only way out. It now requires `--tag` (the same contract `sync-schemas.sh` has) and `git archive`s that tag, never touching the shared clone's HEAD, index or working tree; the guard prints the tag matching the installed suite, reads the corpus AT that tag for its which-side-is-stale call, and no longer tells you to reconcile a working tree. `sync-schemas.sh` gets the same read-at-the-tag treatment: it demanded the clone already be checked out at the tag — an instruction that mutates a checkout shared with other sessions — and its three `spec/v2/*.json` copies came from the working tree, which its clean-`schemas` check never covered. `check-vendored-schemas.mjs`'s remedy no longer tells you to build a throwaway detached worktree at the tag and point `OPENWOP_CORPUS_DIR` at it — the sync reads the tag itself, so `git -C ../openwop fetch --tags` is the whole preparation. `deploy/gcp/up.sh` passes both tags (its untagged `sync-schemas.sh` call had aborted every confirmed deploy since 2026-09-02).
- **`GET /v1/runs/{id}/events/poll?lastSequence=0` dropped the first event (ADR 0625).** The route added 1 to the cursor on top of storage's already strictly-after `listEvents`; with this host's first event at sequence 1, `run.started` was never returned through the spec-canonical cursor. Caught by the RFC 0165 echo scenario; fixed 1:1.

## [0.1.0] — 2026-06-30

Inaugural versioned white-label release (ADR 0052) — replaces the rolling `whitelabel`
tag with an immutable `v0.1.0` + a moving `latest` alias. Captures the pre-1.0 app:
the OpenWOP workflow-engine backend + React SPA, the feature-package suite (CRM, CMS,
KB, Campaign Studio, publishing, notifications, RBAC/orgs, connections/BYOK), the
runtime white-label brand + generative theming (ADR 0170/0171), and the real-time
voice + ads-dispatch host arms. Fresh install — no prior version to upgrade from.

### Fixed
- **Campaign Strategist prompt — honest ad-dispatch guidance (ADR 0167).** The Strategist's
  instructions still said "there is no live ad/social posting in-app yet… nothing is posted to a
  platform" — stale after the ADR 0167 Phases 1–3 made Meta/Google/TikTok dispatch real. Corrected:
  the agent now distinguishes a **real PAUSED ad campaign** (when an ad account + platform connection
  are configured) from a **document handoff**, always tells the human which happened, and gets an
  explicit go-ahead before any real dispatch (campaigns are created PAUSED — they never auto-spend).
  Added an "Operator setup — enabling real dispatch" section to ADR 0167 (per-platform connection,
  the Google `OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN`, the test-only API-base overrides, the PAUSED-safety).

### Added
- **Customizable token-based theming (ADR 0171, extends ADR 0170).** The Appearance editor is now
  **generative**, not preset-picking: a super-admin sets a brand color (+ optional background tint,
  contrast level, corner radius, fonts) and the host deterministically generates the full **light + dark**
  design-token set — the accent kept exact for fidelity, on-colors **solved for WCAG-AA**, and the stock
  theme reproduced byte-identically so unedited installs never shift. Built on a dependency-free OKLCH
  engine (`src/brand/theme/`); the inputs persist in `Brand.identity.theme` (replay-safe) and apply at
  runtime via the ADR 0170 `:root` injection (generator lazy-loaded; pre-paint reads cached tokens → no
  flash). The rebuilt editor adds a sticky live light/dark preview (with the real logo), a **ContrastChecker**
  (WCAG ratio + APCA advisory), an **advanced per-token JSON override** tier (allowlisted tokens only,
  server-sanitized), and named seed-set starters. Host-extension — no new wire, no RFC. (#1019)
- **Runtime white-label brand identity (ADR 0170 — `brand` graduates to core).** ONE `brand` feature now
  owns both the app's own white-label identity AND tenant marketing brands (the CMS-owns-homepage pattern).
  A super-admin sets the app logo, colors, fonts, instance name, favicon, title, and default theme at
  **runtime** via an Admin **Appearance** panel — a reserved `brand:host-app` brand served pre-auth on
  `/v1/host/openwop-app/public-brand`, applied by injecting `:root` CSS vars (no rebuild). Supersedes the
  build-time `VITE_BRAND_*` baking (now the boot seed). All identity values are CSS-grammar-sanitized
  host-side; asset URLs scheme-validated. Host-extension — no new RFC. (#1016)
- **Campaign Studio: real outbound TikTok Ads dispatch (ADR 0167 Phase 3 — completes Meta/Google/TikTok).**
  A `tiktokStrategy` creates the campaign→adgroup→ad pipeline (all **DISABLE**/paused) against the hardcoded
  `business-api.tiktok.com/open_api/v1.3`, authenticating with a **raw `Access-Token` header** (not
  `Authorization: Bearer`) and the public `advertiser_id` in the request body. To support this the broker gained
  `authScheme:'raw'` + a `brokeredPost` `authHeaderName` option (the broker writes its secret under the named
  header; the `extraHeaders` strip now protects whatever that header is named — a caller can't override the
  broker's `Access-Token`). Adds a new RFC 0095 `tiktok-ads` connection pack. Fork-stable idempotent; no rollback
  (DISABLE objects don't spend). Also hardened the publish node's platform routing to an explicit allow-set (a
  bad `platform` input can no longer silently dispatch to the wrong platform). Rides Accepted RFC 0045/0046/0047/0079.
- **Campaign Studio: real outbound Google Ads dispatch (ADR 0167 Phase 2).** `host/adsAdapter.ts` is
  refactored to a `PlatformStrategy` (shared idempotency/provenance spine + Meta + a new Google strategy);
  `publish-ad-variants` gains a `platform` input (`meta` default). Google creates the budget→campaign→adGroup→ad
  `:mutate` pipeline (all **PAUSED**) against the hardcoded `googleads.googleapis.com/v18`, with the per-user
  OAuth Bearer token (broker-resolved) **and** the app-level `developer-token` — the latter as **operator host-side
  config** (`OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN`, not a Connection secret), carried by a new additive
  `brokeredPost` `extraHeaders` param that **case-insensitively strips any `authorization` override** (the broker
  stays the sole credential authority — existing slack/email/sms/Meta callers unaffected). Fork-stable idempotent
  on the `google` key; fails closed if the developer-token is unset (and the node then degrades to the ADR 0166
  document handoff). Also fixes a Phase-1 bug (a reused record reported `platform:'meta'` instead of its own).
  (Phase 3, TikTok, to follow.)
- **Campaign Studio: real outbound Meta ad dispatch (ADR 0167 Phase 1).** A new `host/adsAdapter.ts`
  (`ctx.ads.publishAd`, the slack/sms/email adapter pattern) turns an approved `ad_variants` draft into a
  real **PAUSED** Meta campaign→adset→ad through the Connections broker — composing `brokeredPost` (OAuth
  token host-resolved, never on the wire), **created-PAUSED** (no auto-spend), **hardcoded `graph.facebook.com`
  host** (never input-derived), an **adapter-owned fork-stable idempotency map** (keyed on
  `tenant:briefId:platform:adHash`, NOT runId → a `:fork` reuses the recorded platform ids, no duplicate paid
  campaign), explicit RFC 0079 `stampConnectionUse`, and best-effort PAUSED-safe cleanup on partial failure.
  `publish-ad-variants` dispatches when an `adAccountId` is targeted + a Meta connection exists; otherwise it
  falls back to the ADR 0166 document handoff. Rides the already-Accepted RFC 0045/0046/0047/0079 — **no new
  wire, no new RFC.** (Phases 2–3, Google/TikTok, to follow.)
- **Campaign Studio publish: ad / creative / social → document handoffs (ADR 0166).** Completes the
  five-channel publish path. Three `role:"action"` nodes in `feature.campaign-channels.nodes` —
  **`publish-ad-variants`**, **`publish-creative-briefs`**, **`publish-social-posts`** — map a draft to
  Markdown and write it as a **draft `documents` document** (ad-copy / creative-briefs / social-calendar)
  via a new `ctx.features.documents.createDraftDocument` (content-guarded + the deterministic
  `createDocument` short-circuit + idempotency-keyed `addVersion`, all in one owned method). These three
  channels have **no first-party platform target in-app** (a MyndHyve evaluation confirmed real outbound
  ad dispatch is a large, RFC-gated effort; organic social posting exists nowhere), so the honest target
  is a reviewable, exportable handoff packet — **nothing is dispatched to a platform**. Tenant-isolated,
  replay-idempotent (deterministic `runId:nodeId` ids), wired into the Campaign Strategist allowlist.
- **Campaign Studio publish last-mile (ADR 0162).** Generated channel drafts now become real
  entities: two `role:"action"` nodes in `feature.campaign-channels.nodes` —
  **`publish-landing-page`** (a landing_page draft → a **draft** CMS page via a new
  `ctx.features.cms.createDraftPage`) and **`publish-email-sequence`** (an email_sequence draft →
  one **draft** email template + campaign **per step** via a new `ctx.features.email.createDraftCampaign`).
  Both delegate to the existing cms/email services (single source of truth), are draft/unsent-only
  (a human gates publish/send), tenant-isolated (tenant from the run scope), and replay-idempotent
  (deterministic `runId:nodeId` ids — `createTemplate`/`createCampaign` gained optional id
  short-circuits). Wired into the Campaign Strategist tool-allowlist (ADR 0058). No new UI, no new wire.
- **Connection packs: Google Ads, Meta Ads, Oracle NetSuite (RFC 0095).** Three new
  `examples/connection-packs/` provider definitions loaded by the existing `connectionPackLoader`:
  **Google Ads** + **Meta Ads** (`marketing`) and **Oracle NetSuite** (`finance`, per-account
  `instanceUrlTemplate`) — each an OAuth2 `reach:openapi` provider carrying no secret, mirroring the
  shipped `workday`/`salesforce` packs. They fit the existing RFC 0095 manifest (no spec amendment)
  and become resolvable providers operators can connect. (ADR 0149.)
- **ADR 0149 — Real-Work Workflow Library (decision record).** Catalogs 20 real-work corporate
  workflows (exec/CoS, marketing/ads, people, finance, sales/CS, IT) and records that their correct,
  protocol-aligned home is a **workflow(-chain) pack** loaded like node/agent/connection packs
  (`schemas/workflow-chain-pack-manifest.schema.json`, RFC 0013) — a loader this host does **not** yet
  implement. An initial implementation that introduced a parallel pinned `lib.*` catalog + a bespoke
  discovery route was **reverted** as an architecture deviation (the established homes —
  `workflowTemplates.ts` and the builder registry — and a future workflow-pack loader are the right
  locations). Net code landed: the three connection packs above; the workflow-pack loader is tracked
  as the next architecture step.
- **Real-time voice host arm (ADR 0109, RFC 0106).** The reference-host arm for the OpenWOP real-time voice profile (RFC 0106, `Active`): `ctx.callTranscriber` (streaming STT — a deterministic stub + real finite-audio transcription via the managed multimodal `callAI` audio path on a host media-asset url, the `streamRef → mediaRef` finalize seam; a live `streamRef` is an honest `transcription_unsupported` because live media transport is host-internal per RFC 0106 §E), the streaming arm of `ctx.callSpeechSynthesizer({stream:true})` (emits `voice.synthesis_chunk` metadata-only run-events), and the `voice.barge_in → voice.cancelled` lifecycle (no partial leak, §F). Advertises the full `aiProviders.realtimeVoice` surface (`transcription`/`synthesis`: `"streaming"`, `turnDetection: "semantic"`, `bargeIn: "supported"`), derived from what's wired (advertise+accept-in-lockstep). **Always-on host plumbing — no toggle**; the chat's voice UX is the pre-existing `ChatInput` MediaRecorder mic (RFC 0091 implicit transcription), so no duplicate mic was built. Host work riding RFC 0106 — no new RFC. (#683, #689, #691, #693, #694)
- **Tool-output compaction (ADR 0099).** A toggle-gated platform feature (`tool-output-compaction`,
  OFF by default, tenant-bucketed) that compacts verbose JSON tool outputs at the typed tool-result
  boundary before they re-enter the model context — cutting BYOK token spend. Structure-preserving by
  default (minify + drop empty fields); opt-in per-agent lossy array-elision and per-tool exemptions
  via `agentProfile.configParameters.compaction`. The decision is frozen per-run in `run.metadata` and
  read verbatim on replay/`:fork` (deterministic); fail-open (a disabled/erroring path never breaks a
  run). Also exposes an explicit `ctx.features['tool-output-compaction'].compact` workflow surface +
  `feature.tool-output-compaction.nodes.compact` node. Savings are reported as observability telemetry
  (no parallel counter store). Host-internal — no wire change, no new RFC.
- **Strategy create-form templates (ADR 0080 Phase E).** Four presets — OKR, annual operating
  plan, portfolio bet, and working-backwards — offered as a "Start from" picker in the New Strategy
  modal. A template is a pure client preset (i18n-keyed objective/key-result/initiative scaffolds +
  horizon defaults) that **pre-fills** the existing create flow; the backend re-validates everything
  (a template is a suggestion, never an authority). No new entity, store, or schema. en +
  native-reviewed pt-BR. (Completes ADR 0080 — marked `implemented`.)
- **Strategy Analyst agent pack `feature.strategy.agents` (ADR 0080 Phase C).** A manifest agent
  (RESEARCH persona, research model class) that **audits alignment gaps** across the strategy
  portfolio (reasoning over `get-health`'s signals + `get-strategy`) and **drafts board-ready memos**
  — tool-allowlisted to the five `feature.strategy.nodes` only. Chat-drivable through the existing
  AI chat (ADR 0058 — no bespoke panel; deep-link the agent). It **recommends and drafts; the human
  authors strategy** — the agent has **no strategy-mutation tool** (its only write is a board-memo
  Document), preserving the read-only-strategy invariant, and its prompt forbids fabricating strategy
  facts. Rides RFC 0003 + ADR 0058; **no new RFC**.
- **Strategy node pack `feature.strategy.nodes` + `board-update` document kind (ADR 0080 Phase B).**
  A signed node pack over the read-only `ctx.features.strategy` surface — `list-strategies`,
  `get-strategy`, `get-context`, `get-health` (the new 4th read surface method) — plus a
  `create-board-memo` **write** node that persists an agent-authored memo as a Document of the new
  open-vocabulary `board-update` kind (`ctx.features.documents`), degrading to inline markdown when
  `documents` is OFF. The strategy surface stays **read-only**: the memo write lands in Documents,
  never in Strategy. All nodes are `role:action` (replay-safe recorded output; the memo
  `addVersion` is idempotency-keyed). Host-extension, **no new RFC** (rides RFC 0076).
- **Strategy health rollup (ADR 0080 Phase A).** A live, RBAC-bounded health signal
  (`on-track`/`at-risk`/`off-track`) rolled up per strategy from its linked execution — project
  charter health + milestone completion % + linked priority ideas — surfaced as a chip on the
  Strategy Portfolio and exposed via `GET /v1/host/openwop-app/strategy/health`. The verdict is a
  **computed projection** (never stored — same live-resolve discipline as the context packet), and
  it carries the component `signals` verbatim so the *why* is honest (no invented precision). Rides
  the existing `strategy` toggle; host-extension, **no new RFC**.
- **Strategy (Strategic Planning) — backend feature-package (ADR 0079, Phase 1).** A toggle-gated
  (`strategy`, OFF, `tenant`, "Business Tools") executive **strategy portfolio**: narrative
  rationale + OKR-compatible objectives/key-results + initiatives + planning horizon
  (quarter/half-year/annual/multi-year/custom) + owner/accountable-exec + status/confidence/risk,
  with **canonical alignment links** out to projects, Priority Matrix lists/ideas, advisory boards,
  and documents. Host-extension under `/v1/host/openwop-app/strategy/*` (CRUD · `PUT /:id/links` ·
  `GET /context`); **no new RFC**. Scope is a visibility modifier (`user`/`workspace`/`org`) over a
  mandatory owning `orgId` (ADR 0079 §Correction): fail-closed RBAC, tenant/org IDOR (uniform 404),
  cross-entity link read-gate (403 on an unreadable target; context silently omits it), soft-archive
  on delete (hard-delete only user-scoped drafts). Links are read **back** into consumer surfaces —
  no denormalized `strategyIds[]`, no `Project.charter` overload, not a reuse of `goals`.
  **Phase 2 (frontend):** a `/strategy` "Strategy" workspace page (nav-gated on the toggle) — a
  Portfolio of strategy cards (filter by scope/status/horizon; status/risk/confidence chips) + a
  per-strategy detail editor (Overview · Objectives/key-results · Initiatives · Alignment link
  picker), composing the shared `ui/` cohesion layer; en + native-reviewed pt-BR catalogs.
  **Phase 3 (Priority Matrix alignment):** a ranked idea row shows the strategies it's aligned to
  (chips) + an "Align to strategy" control, via a strategy-OWNED embeddable component the Priority
  Matrix page renders — composed entirely over the existing `GET /strategy/context` +
  `PUT /strategy/:id/links`, **no priority-matrix backend coupling** (avoids a feature import cycle,
  ADR 0079 §Correction).
  **Phase 4 (Projects alignment):** the Project Overview tab shows the strategies a project is
  aligned to (chips, via the existing context endpoint, toggle-gated), and the strategy Alignment tab
  shows each linked project's status/health — both FE-composition, no projects backend coupling.
  **Phase 5 (Board of Advisors context):** a board carries selected strategies as `contextRefs`
  (validated readable by the author, RBAC'd); a board context-preview endpoint
  (`GET /advisors/boards/:id/strategy-context`) powers a setup picker + preview. At `@@` summon, the
  board's strategy context is resolved (RBAC-filtered for the convener) and **snapshotted onto the
  boardroom conversation**, then injected into each advisor's system prompt — via a new **core
  board-context resolver seam** (`host/boardContextResolver.ts`, the ADR 0075 resolver-registry
  pattern) so core never imports a feature, and `composeAgentSystemPrompt` gains an optional
  `strategyContext` block.
  **Phase 6 (workflow surface):** a read-only `ctx.features.strategy` (`list`/`get`/`context`),
  auto-advertised at `/.well-known/openwop`. A run is tenant-trusted (no caller subject), so the
  surface exposes **shared** strategies only — `user`-scoped private drafts are excluded (no leak
  to a subjectless run). ADR 0079 marked `implemented` (Phases 1–6); node/agent packs deferred.

### Fixed
- **Accessibility & i18n polish across Strategy and Chat (`/grade-ux` — `STRAT-1..6`, `CHAT-10/11/14`).**
  Strategy: a confirm guard before the irreversible delete/archive, an `<h2>` entity heading in the
  detail view, key-result rows grouped as a labelled `role="group"`, modal headings `<h3>`→`<h2>`, the
  template-applied hint as an `aria-live` status, and static `flex` inline styles → utility classes.
  Chat: `StepList` rows announce their state to screen readers (with a dedicated `stepStatusPending`
  label distinct from the run-level "Starting…"), the `WorkflowProgressPanel` empty state uses the
  shared `<StateCard>`, and the two async streaming-error strings are i18n-keyed. Also **defines the
  previously-undefined `.sr-only`/`.visually-hidden` utility** — it was referenced by `Modal` +
  `ReviewCard` but a no-op, so those labels were painting visible (latent a11y bug, now fixed). All
  new strings en + pt-BR + fr.
- **Strategy context resolution memoizes its priority-list reads per call (ADR 0080 follow-on, perf).**
  `resolveStrategyContext` now reads + ranks each linked priority list at most once per resolve
  instead of once per priority-idea link — a portfolio-wide read like `GET /strategy/health` no longer
  re-ranks the same list repeatedly. Behaviour is identical (transparent optimization); a call-count
  regression test locks it in. Surfaced by a post-merge `/architect` review of the full Strategy feature.
- **Strategy context no longer leaks `private` projects to non-member org readers (ADR 0054).** The
  context packet's linked-project enrichment now gates on the project's own `resolveProjectAccess`
  (member-scoped visibility) instead of plain org-read, so a `private` project linked to a
  workspace-visible strategy is omitted for a read-only org member who isn't a project member.
- **Strategy link/owner identifiers are no longer secret-scrubbed.** `StrategyLink` target ids
  (card/list/project/board/document), `ownerUserId`, and `linkedProjectIds` are opaque references,
  not free text — they now validate through a non-scrubbing bounded check (`reqId`/`optId`) instead
  of `cleanString`, which would redact a uuid-shaped id (e.g. a `host.kanban` card id) to
  `[REDACTED:secret-shaped]` and silently break the link. Free-text fields (title/summary/rationale)
  keep secret-scrubbing.
- **Advisor chat — attribution, roster sidebar, and a live "thinking" indicator.** A reply
  from a named agent now carries a sender header (avatar + name, persona tagline beneath), so a
  council turn is never an unattributed blob — the identity rides the wire (`agent.agentId`),
  resolved to the `@handle` + tagline. The chat "in this conversation" rail goes from a
  radio-button list to a roster of people (avatar-anchored, name as the hero, active voice on the
  clay avatar ring). While the synchronous conversation `exchange` runs, an optimistic
  attributed "thinking" bubble shows in the feed and the addressed advisor's rail row pulses with
  a live "Thinking…" line (`thinkingAgentId`), instead of a frozen UI. Frontend-only; the
  attribution data was already on the message. A2UI is not involved (it renders agent-authored
  interactive forms, not attribution/progress).
- **Live cross-surface review-status sync (ADR 0074).** A decision on any human-review
  surface — the chat Reviews tab, the in-chat approval card, the Runs screen, or the inbox —
  now updates every other surface in real time, cross-client, instead of leaving stale
  still-approvable copies. The decision owners (`resolveAndResume`, `claimApproval`/
  `rejectApproval`) broadcast a non-persisted `review.updated` cache hint over the existing
  tenant-scoped notifications SSE stream (the emitter's new `signal()` path — never an inbox
  row, no second connection); a shared client `reviewStatusStore` (single source of truth)
  patches/evicts the affected review and drives every surface + the pending-count badge.
  Host-internal, no RFC (reuses the `interrupt.resolved` event; adds no wire surface).
- **CMS content localization — real localized delivery + Phase-3 workflow surface (ADR 0064 / RFC 0103).**
  `GET /v1/content/pages/{slug}` now negotiates over the **host-advertised** content set
  (`OPENWOP_I18N_LOCALES` / `capabilities.content`) instead of the system-site's empty per-org
  settings, so a supported locale returns an honest `Content-Language`; the seeded system-site
  home (`SEED_VERSION` 5) carries es + pt-BR overlays for real translated delivery, and a
  supported-but-unauthored locale falls back to base per-section. Adds the `ctx.features.cms`
  read surface (`listPages` + locale-resolved `getPage`), the `feature.cms.nodes` pack (`get-page`
  + `translate-section`), and the `feature.cms.agents.localizer` agent (tool-allowlisted to those
  nodes — the chat-drivable path; no separate envelope seam). Host-internal, no RFC (rides
  Accepted RFC 0103). En route this also **fixes a latent surface-gate bug** (ADR 0014
  correction): always-on features (no toggle — `cms`, `assistant`, `agent-knowledge`) had their
  `ctx.features.<id>` workflow surface refused on every call (`host_capability_disabled`), so the
  shipped `feature.{assistant,agent-knowledge}.nodes` packs were dead through the real runtime
  path. The gate now treats a feature with no toggle default as always-on substrate.
- **Priority Matrix federation — fan-out cache (ADR 0061 #3).** `GET /portfolio/federated`
  now fetches each peer through a process-local **single-flight + short-TTL (30s default,
  `OPENWOP_PM_FED_CACHE_TTL_MS`) + bounded + jittered** cache, cutting duplicate outbound peer
  calls at scale. Correctness over speed: because a peer's slice depends on the resolved
  credential (ADR 0062 per-user bearers), the cache key carries the **credential identity**
  (`resolvePeerCredential` reports `u:<userId>` / `shared` / `env` / `none`) so a per-user
  slice is never served to another caller. Only successful fetches are cached; failures stay
  fail-soft. Host-internal, no RFC.
- **Priority Matrix — weighted voters (ADR 0059).** A multi-voter list can give a stakeholder's
  vote more pull via an optional `voterWeights` map on `PriorityList` (voterId → integer 1..10;
  absent/uniform = equal weight, exactly as before). When weights differ, `aggregateVotes` uses
  the **weighted arithmetic mean** (`mean` mode) or a **lower weighted median** (`median` mode) —
  weights are never silently dropped. Config-authority-gated (list creator or `host:org:manage`),
  validated (1..10, capped), and re-ranked on a live read (no recompute / run-stamp; replay
  unaffected). FE: a per-voter weight selector in the owner/admin vote-breakdown Modal.
  Host-internal, no RFC. Follows the Limited Weighted Votes (LWV) governance pattern.
- **Priority Matrix federation — enterprise credentials + per-user authorization (ADR 0062).**
  Peer bearers move from the deploy-time env token to the **BYOK envelope** (`secretResolver`,
  KMS-sealed/rotatable), keyed per-`(peer)` and per-`(peer,user)`. `resolvePeerToken` resolves
  per-user → tenant-shared → env (deprecated). The **per-user** credential makes a peer
  authorize on the caller's own token, so its slice is filtered to their access — **closing the
  read-authorization asymmetry** (ADR 0061). `PUT /priority-matrix/peers/:id/credential` (tenant
  scope = superadmin; user scope = self) + a per-peer FE credential form. Host-internal, no RFC;
  cross-host SSO/OBO delegation (RFC 8693) is escalated to a tracked openwop RFC.

### Fixed
- **Chatting with a reasoning advisor no longer fails with `request_timeout`.** The synchronous
  conversation `exchange` generates the reply in-request, and a reasoning model legitimately
  exceeds the global 30s server backstop (especially mid-council). The interrupt-resolve routes
  now get a longer budget (`OPENWOP_LLM_REQUEST_TIMEOUT_MS`, default 120s); every other route
  keeps the tight 30s.
- **Chatting with an `@agent` no longer fails the first message with `interrupt_not_found`.**
  `POST /v1/runs` dispatches in the background and returns before the conversation gate suspends,
  so the immediate `exchange` raced the suspend; the client now waits for the gate to open
  before sending the first turn.
- **Button icons align with their labels and primary buttons drop the inverted-ink slab.** The
  shared `button` rule is now a flex container (icon centers on the text) and fills the brand
  clay (`--clay-strong`) instead of `--ink`, which rendered as a harsh near-white-on-dark /
  near-black-on-cream block.
- **Chat composer placeholder is vertically centered** in the input bar (the single-line
  textarea now matches the 36px action buttons).
- **Provider/model avatar badges use one theme color** (`--clay-strong`) instead of four
  unrelated per-brand colors (the "Try it free" / Anthropic / OpenAI / Google tiles).

### Security
- **Backend `undici` bumped 7.27.2 → 7.28.0 (Dependabot).** Closes 7 alerts (3 high, 2 moderate, 2
  low) on the default branch — `undici` is a direct backend runtime dependency for host-side
  `fetch`/`Agent` egress. Patch release within `^7` (satisfies `testcontainers`' `^7.25.0`); no API
  change. `npm ci` reports 0 vulnerabilities.
- **Priority Matrix federation — bounded peer-response reads (ADR 0061).** The peer fetch now
  sends `accept-encoding: identity` (removes the decompression-bomb vector) and reads via a
  streaming `readCapped()` hard byte cap instead of buffering `res.text()` (undici has no
  built-in max-response-size; Content-Length is untrusted) — OWASP SSRF response-size control.

### Added
- **Priority Matrix — app↔app federated portfolio (ADR 0061).** A per-tenant registry of
  peer openwop-app origins + `GET /priority-matrix/portfolio/federated` that merges the
  local portfolio with each peer's, tagging every item with its `source`. Security: peer
  config is **non-secret** (the bearer is a deploy-time env secret, never persisted),
  egress is **SSRF-guarded** (reuses the webhook egress guard — host validated at
  registration, pinned DNS at connect), peer management is **superadmin-gated**, and a
  failing peer is **fail-soft** (reported, never fatal). This is **Option A** (both ends
  run this host → the non-normative host-extension route) — host-extension, **no RFC**.
  Cross-*vendor* prioritization (Option B) stays parked behind a future RFC.
- **Priority Matrix follow-ons (ADR 0059/0060).** Three host-internal additions:
  (1) **opt-in portfolio normalization** — `?normalize=list-relative|percentile` on
  `GET /priority-matrix/portfolio` + a "Compare" selector, a labeled comparability aid
  (raw stays the default); (2) **per-voter vote breakdown** — `GET .../ideas/:cardId/votes`,
  config-authority gated (list owner / org admin), surfaced via a Modal on the Votes count;
  (3) **single→multi-voter vote seeding** — switching `votingMode` seeds the creator's vote
  from each existing shared score so priorities survive the switch. Additive; no new RFC.
- **Priority Matrix — cross-list portfolio rollup (ADR 0060).** A read-only
  workspace **Portfolio** view aggregating + ranking ideas across all the priority
  lists the caller can read (`GET /priority-matrix/portfolio`, per-org readability
  filter; `ctx.features.priority-matrix.listPortfolio`). Each row shows its source
  list, in-list rank, and scoring model — priorities aren't strictly comparable
  across lists with different criteria, so the view is explicit about it.
  Host-extension, no new RFC. (Cross-*host* federation stays parked behind a future RFC.)
- **Priority Matrix (ADR 0058).** A toggle-gated feature-package (`priority-matrix`,
  OFF, tenant-bucketed) to capture ideas/requests into named priority lists, score
  them against a configurable weighted criteria set (1–10 slider weights; a
  Weighted-Scoring engine with WSJF/RICE/ICE/Value-Effort presets), rank them, and
  run a planning session that turns a selection into a meeting agenda. An idea is a
  `host.kanban` card (statuses = columns, terminal lanes + assignment via ADR 0049 —
  no parallel board); lists are workspace-scoped, or project-scoped when a `projectId`
  is set (board `ownerSubject`, ADR 0046). The agenda composes the Documents
  `board-agenda` kind (ADR 0053) when enabled, inline markdown otherwise. Adds the
  `ctx.features.priority-matrix` workflow surface + the `feature.priority-matrix
  .{nodes,agents}` packs (a Prioritization Analyst agent drivable from the AI chat).
  Host-extension, no new RFC.
- **Priority Matrix — multi-voter scoring (ADR 0059).** A list can opt into
  `votingMode: 'multi-voter'` (default `single`) with `voteAggregation: 'mean' | 'median'`:
  each member casts an independent per-criterion `IdeaVote` and ideas rank by the
  aggregate, so one member can't overwrite another. Switching mode is config-authority
  gated; single-mode lists are unchanged (no migration). Host-extension, no new RFC.
- **Versioned app releases + built-in migrations (ADR 0052).** An app-version
  single-source-of-truth (`/VERSION` → `src/version.ts`), surfaced at `/readiness`
  (`version`, deploy-verifiable) and recorded in `__app_meta` (fresh-install vs.
  upgrade-from-prior detection). A boot-time **app-migration runner** (§D5) for
  non-schema one-shots, forward-only + idempotent, sibling to the existing
  `__schema_version` DDL runner. This changelog + the `RELEASES.md` manifest.
- **Kanban card assignment to people (ADR 0049)** — assign a card to a person or
  role; addressed inbox notification + a `/my-work` "assigned to me" live mirror;
  `terminal`-lane completion; card-scoped access.
- **Per-recipient notification targeting (ADR 0050)** — `NotificationRecord
  .recipientUserId` (addressed vs. tenant-broadcast) + per-user Web-Push.

### Changed
- **Boards and Knowledge Base moved from the workspace rail to the Admin console.**
  `/boards` now lives under Admin → **Operations** (with Mission Control + Runs) and
  `/kb` under Admin → **Access & data** (with Organizations + Keys). The admin surface
  is ungated, so every user still reaches both via the Admin entry; each keeps its own
  RBAC (and KB its `kb` toggle). Nav-placement only — no route, auth, or wire change.
- **"My Work" folded into the personal board (ADR 0049 correction #3).** The
  standalone `/my-work` page + top-level nav item are removed; the "assigned to me"
  mirror is now a collapsible **"Assigned to me"** rail rendered as the leftmost
  column of your personal board, showing your open (non-terminal) assigned cards and
  collapsing away when empty. Same derived-view records (no copies); `/my-work`
  redirects to `/boards` (query-preserving) and assignment-notification deep-links
  now target `/boards?card=`. No wire/RFC change.
- **Per-agent knowledge & memory and collaborative projects are now always-on**
  (ADR 0038 / ADR 0054 §Correction). The `agent-knowledge` and `project-collab`
  feature toggles are retired (added to `RETIRED_TOGGLE_IDS`, so any stale per-tenant
  override is cleared at boot). The Agent **Knowledge** + **Memory** tabs and the
  project **Members** + **Chat** tabs now render unconditionally. Authority is
  unchanged — per-agent knowledge still enforces IDOR + RBAC + profile policy, and
  collaborative project writes stay org-scoped (`private` projects read-gated to
  members via the `subjectAccess` seam). No wire/RFC change.
- **In-app Network inspector enabled on the deployed app** (`VITE_ENABLE_NETWORK_RECORDER=1`
  in `.env.production`). The recorder previously ran liveness-only in prod, so the
  panel showed "0 calls". Full capture now records to the tab-scoped sessionStorage
  mirror; request **and** response bodies are credential-redacted (BYOK routes dropped,
  `token`/`password`/`apikey`/`secret` fields scrubbed) and truncated.
- White-label distribution moves from the rolling `whitelabel` tag to immutable
  `vX.Y.Z` releases; `latest` (aliasing `whitelabel`) becomes a moving pointer to
  the newest stable so the `/install/` URL stays stable (ADR 0052 §D7). The
  `/publish-whitelabel` skill is renamed/reworked to **`/cut-app-release`**.

### Changed
- **Project write controls are pre-gated on the caller's write access** (ADR 0063).
  The project read now projects `canWrite` (the caller's `workspace:write` in the
  project's org, from the same `resolveProjectAccess` the gate uses), so a read-only
  member / org viewer no longer sees Delete, Edit charter, Add/Remove member, the
  visibility toggle, Open chat / Save cadence, Assign workflow, the embedded
  memory/knowledge/schedule write controls, or the projects-list **Create project**
  form when they hold no `workspace:write` — all previously 403'd on use; they see a
  "read-only access" notice instead. The shared `MemoryBrowser` /
  `SubjectKnowledgePanel` / `SubjectSchedulesPanel` gained an opt-in `readOnly` prop
  (agent + profile surfaces unchanged). UX only — `requireProject('workspace:write')`
  remains the authority on every write route. No wire change.

### Fixed
- **Kanban columns hold a firm minimum width and the board scrolls horizontally.**
  Columns are now ≥280px and no longer shrink to cram many lanes into view; the
  board scrolls within the page (`min-width:0` on the content column keeps wide
  content from forcing a page-level scrollbar), so a 20-column board is fully
  reachable. The "Assigned to me" rail stays pinned at 240px.
- **Duplicate personal board / owner on multiple auth channels** (ADR 0003 §Correction).
  The personal-workspace owner member + personal kanban board were provisioned under
  the raw request subject, which falls back to the volatile channel principal
  (`oidc:<sub>` bearer / `session:<sid>`) before the session is bound — so a single
  human accrued a second "My Board" + a duplicate owner per auth channel. Both
  provisioning choke points (`GET /me/workspaces`, `GET /kanban/boards/personal`) now
  key on the caller's one canonical durable user (`resolveCallerUser`), matching the
  read side. Backend-only; no wire change.

#### Upgrading from a rolling `whitelabel` install
- **No required stop.** DB schema migrations (`__schema_version`) and app
  migrations (`__app_meta`) apply automatically on boot, forward-only and
  idempotently — an instance on any prior schema/app version catches up in one
  start.
- **Back up your database first.** Rollback is forward-only: redeploy the prior
  image and restore the snapshot (ADR 0052 §D3 — there are no down-migrations).
- **Verify:** `GET /readiness` returns `200` with the new `version`; smoke the
  changed surface.

<!--
Released sections (newest first) are appended below this line by /cut-app-release.
Each carries: ## [X.Y.Z] — YYYY-MM-DD, the Added/Changed/Deprecated/Removed/Fixed/
Security subsections, and a #### Upgrading from <prev> block when an operator action
or a required stop applies.
-->

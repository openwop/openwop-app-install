# ADR 1378 — Tutorials: an adopter's own library, finer hint placement, and phase deep links

Status: implemented (one PR; see "As built"). Host-internal, frontend only: no route,
storage or wire change, so no RFC.

Builds on **ADR 0490** (user-facing tutorials: the data model and the reader), ADR 0488
(D7, the contextual "Teach me this" hint, and D4, server progress), **ADR 1031** (the
adopter feature seam: packages under `src/adopter/features/<id>/`, and with ADR 0874 D4
the host-only budget build), **ADR 1048** (adopter packs: a tutorial step's
`run.chainId` may name a walkthrough chain an adopter pack ships, and nothing here
changes how such a pack is trusted) and **ADR 1236** (adopter shell seams: a
declaration instead of an integration edit).

## Context

An adopter distribution wrote tutorials for its own product and wanted them in the stock
reader, offered on the page each part teaches. Three things in the tutorials feature
stood in the way. Each had been worked around downstream with an edit to an
upstream-owned file, which is the cost ADR 1031 and ADR 1236 exist to remove.

1. **The library is closed.** `registry.ts` is a fixed list of the stock tutorials, which
   teach stock features an adopter may not ship. There was no way to supply another.
2. **The hint places by route prefix only.** `TutorialData.surfaces` is a list of paths,
   matched exactly or as a parent (`/funnels` teaches `/funnels/abc`). That cannot name a
   page with a param in the middle (`/things/:id/budget`), one tab of a tabbed page
   (`?tab=money`), or one phase of a long tutorial, and a page can have only one offer.
3. **The reader cannot be linked into.** Phase headings have `id="phase-N"`, but the
   detail renders after an async read, so the browser's own fragment scroll has nothing
   to land on, and nothing moves focus.

Measured in the tree at `87775a5c11`:

- `TutorialHint` is mounted on every signed-in page (`features/tutorials/routes.tsx`,
  `globalOverlays`) and imports `registry.ts`, which imports all seven stock tutorials'
  text. It is a lazy chunk, not the entry, but it loads on every page.
- `scripts/hostOnlyBuild.mjs` rewrites `import.meta.glob` literals only when they start
  with `/src/adopter/features/`, `/src/adopter/chrome/` or are exactly
  `/src/adopter/menu.ts`. Any other adopter path reaches the host-only build and fails
  its leak check.
- The backend's tutorial rows hold `surfaces` as `string[]`
  (`backend/typescript/src/features/tutorials/seedTutorials.ts`), and the stock hint
  tests read `surfaces[0]` as a path.
- None of the four tutorial routes checks a role: each calls only
  `requireFeatureEnabled` (`backend/typescript/src/features/tutorials/routes.ts`), and
  the progress write needs a signed-in subject.

## Decisions

### D1 — The adopter tutorials seam: a small config and a lazily loaded library

An adopter declares two modules in one of its feature packages:

| Module | Export | Loaded by | Holds |
|---|---|---|---|
| `src/adopter/features/<id>/tutorialsConfig.ts` | `ADOPTER_TUTORIALS_CONFIG: AdopterTutorialsConfig \| null` | the hint (every page) and the reader | `indexPath?`, `readerPath?`, `surfaces?` |
| `src/adopter/features/<id>/tutorialsLibrary.ts` | `ADOPTER_TUTORIALS: readonly TutorialData[]` | the reader only | the tutorials |

**The config is the switch.** With a config declared:

- the reader shows the adopter's library **in place of** the stock tutorials. A stock
  tutorial's address answers "not found";
- the reader does not read tutorial CONTENT from the server (the catalog and the
  one-tutorial read). The backend does not know an adopter's tutorials, so those reads
  could only lay stock metadata over an adopter tutorial that shares an id, or bring a
  replaced stock tutorial back. Progress is still read and saved: the progress routes
  take any tutorial id;
- "All tutorials" in the reader leads to `indexPath`, and the stock list route
  (`/tutorials`) redirects there. The redirect does not fire when the reader is itself
  mounted at `indexPath`;
- the hint and the list link to `<readerPath>/:tutorialId` (default `/tutorials`);
- the hint places by the config's `surfaces` **alone** (D2), and stays silent on
  `/tutorials`, `indexPath`, `readerPath` and everything under them.

A library with no config is ignored. With no file at all (openwop-app itself) every
value is the stock one.

**Why two files.** The hint must not load tutorial text, so what it reads has to be
separate from the library. The library's glob lives in `adopterLibrary.ts`, which only
`TutorialsPage` imports; the config's glob lives in `adopterTutorials.ts`, which imports
no content. A declared surface therefore carries what the hint needs by itself: `title`
(the hint's wording) and, optionally, `stepIds` (to stop offering a part the learner
finished) and `key` (what a dismissal remembers).

**Where the files live.** Under `/src/adopter/features/*/`, because that is the one
adopter path with both properties needed: ADR 1031 lets an adopter write there, and the
host-only build already points globs there away. A new top-level `src/adopter/tutorials.ts`
was rejected: it would need a new arm in `hostOnlyBuild.mjs`'s literal pattern, and a
miss there fails an adopter's gate, not ours. `hostOnlyBuild.test.ts` now reads both real
modules and fails if either literal moves.

**Under the test runner the adopter's config is null**, by the adopter's own doing, the
same way its `src/adopter/menu.ts` layer is empty there: the stock tutorial tests pin
the stock library and hint, and they run in the adopter's tree too. The adopter exports
the real value under another name for its own tests.

**The loaders check nothing at runtime** (the ADR 1106 D2 menu precedent: this code is
on every page's path). `adopterTutorialsProblems(config, library)` is the check, for the
adopter to run in its own test: duplicate ids, a malformed path, a surface naming a
tutorial, phase or step the library lacks. If two packages declare a config, the first
by path is used.

### D2 — Hint placement: patterns, tabs, phases, several per page

`TutorialData.surfaces` is unchanged, in type and in meaning. A new optional field sits
beside it, and an adopter's declared surfaces use the same shape:

```ts
interface TutorialPlacement {
  path: string;                    // a react-router pattern: '/things/:id/budget'
  query?: Record<string, string>;  // every param must match: { tab: 'money' }
  phase?: number;                  // the hint opens the tutorial at this phase
  children?: boolean;              // also match pages under `path`
}
```

`surfaces` was not widened to `(string | TutorialPlacement)[]` because the backend's
rows and the stock hint tests read it as `string[]`; a second field changes nothing for them.
The server's tutorial rows do not carry `placements`. The hint reads the in-tree copy,
so this costs nothing today (see Follow-ups).

Matching is in `placement.ts`, pure, using react-router's `matchPath`:

- **Most specific wins:** exact path > pattern with a query > pattern > a page under a
  path. A query match outranks the same kind of match without one. Ties go to the path
  with more fixed segments, then to declaration order.
- **One primary, the rest quiet.** The best match is the hint as it always was. Other
  matches are listed, up to four, in a closed `<details>` labelled "More for this page".
  It never opens by itself. The same tutorial phase reached through two entries is
  offered once.
- **A phase entry** shows the phase's title and links to `<reader>/<id>#phase-N` (D3).
- **Dismissal is per entry** for placements and declared surfaces (`p:<key>` in the
  same `localStorage` list), so waving off the offer on one page does not silence the
  tutorial's other pages. "Dismiss" covers everything shown, the listed entries included.
- **Finished work is not offered.** A phase entry is finished when that phase's steps
  are done; a declared surface, when its `stepIds` are.

**Stock `surfaces` strings behave exactly as before:** matched by the ADR 0488 D7 rule
(the route or a child of it, never a raw string prefix), dismissed per tutorial, finished
by the step count, and never listed under "more", so two stock tutorials that teach one
route still show one at a time. A test compares the new matcher with the D7 rule over
every stock surface and a child of each.

**A section opened by the fragment (2026-12-28).** Some pages open one section at a
time by the address's fragment (`/settings/:orgId#billing`); the path and query are the
same for every section. A placement can name that section with `hash` (the fragment
without its `#`, compared whole after decoding). It counts like a query: it outranks the
same match without one, and a query and a fragment together still rank below the next
kind of match (the scores are three apart). The hint now reads the fragment as well as
the path and query. A white-label adopter's settings page with some forty sections, each
taught by its own tutorial phase, needed this: without it every section showed the
settings page's own help. `adopterTutorialsProblems` reports a `hash` that is empty or
starts with `#`.

Accessibility is kept: the hint is still one `role="complementary"` region with its
label, one primary link and one dismiss button. The disclosure is a native
`<details>`/`<summary>` (keyboard-operable, state announced), each link in it has a 24px
minimum block size (WCAG 2.5.8), and the hint's measured height still feeds the chat
launcher's clearance (`useTutorialHintClearance`), so an opened list moves the launcher
out of its way.

### D3 — The reader opens at a phase named in the address

With `#phase-N` in the address, `TutorialsPage` scrolls to that phase's heading and
moves focus to it (`tabIndex={-1}`), which is what carries a keyboard or screen-reader
user there. It does so:

- after the detail has rendered, in a zero-delay timer, because the shell moves focus
  to `<main>` on every route change and would otherwise take it straight back;
- once per address. The detail renders from the in-tree copy and again when the
  server's copy arrives; an address already honoured is remembered, so no later render
  (a ticked step, a progress merge) pulls focus back. A phase only the later copy has is
  still found, because an address is remembered only once its heading existed.

### D4 — Who may read

**The stock reader route stays on the admin tier** (`/tutorials`, `/tutorials/:id`;
product ruling 2026-07-06). This ADR does not change it.

**An adopter may mount `<TutorialsPage />` under its own route at another tier**, for
example the workspace tier, and name that route in `readerPath`. The page reads
`:tutorialId` from the route it is mounted on, and the server routes it calls check
the `tutorials` toggle and nothing else.

The page had one admin-only assumption that broke for a workspace-tier member, and this
ADR fixes it: **its links were hard-coded to `/tutorials`** ("All tutorials", the
not-found state's link, and each card of the list). From a workspace-tier mount they
led a member to an admin-tier address. They now follow `indexPath` and `readerPath`.

One admin-tier link is left, on purpose: when the stock campaign sample walkthrough is
missing, the reader offers "Open guided walkthrough setup" (`/walkthroughs`, admin
tier). It is shown only for that one stock chain id, which an adopter library does not
reference unless its author binds a step to it.

## Alternatives weighed

- **One adopter file holding both the config and the library.** Rejected: the hint
  would import the tutorials' text on every page, which is the cost the split removes.
- **Make the stock registry itself a glob.** Rejected: it would add an adopter's
  tutorials to the stock ones. The request is to replace them, and the stock tutorials
  teach features a narrowed distribution does not have.
- **Derive an adopter's surfaces from its library at runtime.** Rejected for the same
  reason as the first: deriving needs the text. The adopter generates or hand-writes the
  small table, and `adopterTutorialsProblems` holds it to the library.
- **Leave placement to each adopter's own hint component.** That is what the downstream
  workaround did. Rejected: patterns, tabs and phases are needed by stock tutorials too,
  and two hints would fight over one corner of the page.
- **Dismiss a placement by tutorial id, as `surfaces` does.** Rejected: a tutorial that
  teaches twelve pages would be silenced everywhere by one dismissal on the first.

## As built

| Decision | Code | Tests (cases added to existing files) |
|---|---|---|
| D1 config + library | `features/tutorials/adopterTutorials.ts`, `adopterLibrary.ts`, `TutorialsPage.tsx` | `__tests__/TutorialsPage.serverContent.test.tsx` ("an adopter's library replaces the stock one"), `__tests__/TutorialHint.test.tsx` ("an adopter's declared surfaces"), `scripts/__tests__/hostOnlyBuild.test.ts` |
| D2 placement | `features/tutorials/placement.ts`, `TutorialHint.tsx`, `tutorialTypes.ts`, `styles/global.css` (`.tutorial-hint--more`), `i18n/*` (`hintMore`, four locales) | `__tests__/TutorialHint.test.tsx` ("the most specific place wins", "placements in the hint") |
| D2 fragment (2026-12-28) | `placement.ts` (`hash`, `fragment`), `TutorialHint.tsx`, `tutorialTypes.ts`, `adopterLibrary.ts` | `__tests__/TutorialHint.test.tsx` ("a section a page opens by its fragment…", "offers a section by the fragment…"), `__tests__/TutorialsPage.serverContent.test.tsx` (the adopter's check) |
| D3 phase deep link | `TutorialsPage.tsx` (`usePhaseDeepLink`) | `__tests__/TutorialsPage.serverContent.test.tsx` ("a phase deep link") |
| D4 links follow the mount | `TutorialsPage.tsx` | same file, the adopter cases |

No test file was added. Each new case was run red against a deliberate break of the
line it covers (twenty breaks; the list is in the PR).

## Follow-ups (out of scope here)

- **Lazy per-tutorial loading.** The reader still loads a whole library at once. A
  large adopter library wants one chunk per tutorial.
- **The stock tutorials' text still loads with the hint**, as it did before this ADR,
  including in an adopter build where the config replaces them. Moving the stock
  `surfaces` into a small table of their own (the shape D1 gives an adopter) fixes both.
- **Bold in callouts.** `**bold**` renders in instructions and prose but not in a
  callout's body.
- **Backend awareness of adopter tutorials.** The tutorial catalog, the kernel rows and
  the Tutor agent know only the stock seeds. Until they know an adopter's, an adopter
  library is frontend-only: not editable per workspace, not answerable by the Tutor,
  and `placements` are not stored on a row.

## Open questions

- [ ] Should a config with no library be an error instead of "stock library, declared
      surfaces"? Today it is allowed and `adopterTutorialsProblems` reports surfaces that
      name a missing tutorial.
- [ ] Is four the right cap for "More for this page"?

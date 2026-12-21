# ADR 1272 — Start a campaign brief from a chat request, a web page or a document

Status: implemented (P1; Campaign Studio CMP-03)

Host-extension only: no wire change, no RFC.

## Context

CMP-03 asks that a campaign can start "from a chat request, a URL, a document, a
template or a past campaign". The gap analysis found two of the five done (a past
campaign: `POST …/briefs/:briefId/duplicate`; "New campaign" creates a brief and its
draft campaign together, ADR 1154 D3) and three missing:

- **Chat.** No agent tool creates a brief. The Brief Strategist can read, validate,
  research, write the kernel and the copy bank of a brief that exists, but a person
  who says "start a campaign for our spring sale" gets nothing it can save.
- **A web page or a document.** `extract-seeds` (ADR 0356 P3) already proposes
  personas, a product summary and competitors from a knowledge collection, with
  sources. It is in no chain and on no screen, so nothing can run it.

The knowledge base already stores a web page (`url`) or an uploaded file
(`contentBase64`) as a document (`POST …/kb/…/collections/:id/documents`), and `kb`
is a core feature, so `campaign-brief` may use it directly.

## Decision

### D1. A chat tool creates a draft brief

`openwop:campaign-brief.create-brief` takes the org and the brief's own fields (name
required; objective, product name and description, industry, buyer stage, channels
optional). It calls the same create as `POST …/briefs`, through one helper that
checks the toggle and `workspace:write` on the org, so the route and the tool cannot
drift. It creates a **draft** only: nothing is sent, scheduled or published, and the
brief's validation (ADR 0356) still gates every later step. Allowlisted for the Brief
Strategist only; not added to the default-on tool baseline.

### D2. A web page or a document seeds the brief

On the brief page, **Start from a source** takes a web address or a file. The server:

1. ensures the brief's own **sources collection** exists: one per brief, in the
   brief's org ("Sources: <brief name>"), found by a fixed id
   (`brief-sources-<briefId>`, the ADR 0100 in-process id). It does NOT change the
   brief: binding a collection is a protected edit that would mark an approved
   kernel stale and demote a validated brief, so it waits for the apply (D3);
2. adds the page or file to it as a document (the KB's own ingest, with its own
   fetch, size and type checks). The duplicate-start claim is taken first, so a
   double click stores the source once; a refused source releases it;
3. starts the `campaign-studio.brief-seeds` chain (one node, `extract-seeds`) on that
   collection, tagged to the brief. One seeds run per brief at a time (the ignition
   guard, as for the copy bank).

The same start is offered to the Strategist as `openwop:campaign-brief.seeds.run`, so
chat and page share one start (the ADR 1270 pattern). The chat passes a web address
only; a document is uploaded on the brief page. Because it fetches an address the
model chose, `seeds.run` declares `safeModeApproval` (ADR 0834 D4), like
`http.fetch`: in `safe` mode it asks first. `create-brief` writes a draft inside the
workspace and does not ask.

### D3. A person applies the proposals

The page reads the brief's latest seeds run and lists its proposals: personas (name,
role, buyer stage, pain points, objections), the product summary and competitors,
each with its sources. A person ticks what to keep and presses **Apply**. The server
re-reads the proposals **from that run's stored output**, never from the browser, and:

- creates each chosen persona in the brief's org and attaches it to the brief;
- sets the product description from the summary, if chosen;
- adds the chosen competitors (deduplicated without regard to case, within the
  brief's limit of 10);
- binds the brief's sources collection as its knowledge, if it has none of its own.

The apply is one write of the brief (`workspace:write`), at the brief's version (a
stale version is a 409 `brief_changed`; a run that is not the brief's latest is a 409
`seeds_superseded`), audited as `campaign.brief.seeds-applied` with counts only. If
the brief write fails, the personas created for it are deleted again.

The editor's form is seeded once from the brief, so the page re-opens the editor with
the applied brief, and Apply is blocked while the form has unsaved changes (they
would otherwise be lost, or written back over the applied fields by a later Save). The agent never applies: proposals reach the
brief only through this human gate (the CLAUDE.md non-negotiable).

### D4. What the page says

A page or file that is still being indexed makes the run fail `grounding_insufficient`.
The page says "the source is still being read; try again in a minute", not a generic
error. An empty proposal set is the node's typed failure (ADR 1020 D12), shown as
"nothing usable was found in this source".

## Alternatives weighed

- **The agent writes the proposals straight onto the brief.** Rejected: model output
  would reach durable state with no human gate.
- **A separate "import" store for proposals.** Rejected: the run's stored output is
  already the record, and the apply re-reads it.
- **Fetch the page inside the seeds node.** Rejected: the KB's ingest already owns
  fetching, the firewall and its checks; a second fetcher would drift.

## Phases

| Phase | What | Gate |
|---|---|---|
| P1 | D1 chat tool; D2 chain and start (route and tool); D3 read and apply; D4 messages; the page section; four languages | tool and route tests; apply re-reads the run; sabotage breaks |

## Open questions

- None that need the user. The collection is created per brief, in the brief's org,
  so a client's sources stay with that client (ADR 1256's per-client rule).

## Implementation record

| Phase | What landed | Witness |
|---|---|---|
| P1 | `briefSeeds.ts` (start, last run, apply); `campaign-studio.brief-seeds` chain (campaign-brief chain pack 1.4.0); routes `GET/POST …/briefs/:id/seeds`, `POST …/seeds/apply`; tools `create-brief`, `seeds.run` (agent pack 1.5.0, `safeModeApproval` on `seeds.run`); `SeedsSection` in the brief editor; four languages | `campaign-brief-agent-tools.test.ts` (D1–D3 cases), `campaign-brief-brief.test.ts` (HTTP start, apply-from-run, isolation), `briefEditor.test.tsx` (positions only, remount, unsaved-edit block, start), ISO-10 rows; sabotage breaks in the PR |

# ADR 1270 — Campaign copy bank (GEN-01)

Status: implemented (P1–P2)

## Context

The Campaign Studio gap analysis item **GEN-01** asks for "20+ headlines, 10+
subheads and 10+ CTAs per brief, from source material". Its gap: *a requested
count per type, enforced by code, with duplicates replaced or the shortfall
reported.*

Before this ADR, the only bulk source of short lines was the market-intel
pipeline. Its angles carry hook variants, which project into the org **hook
bank** (`campaign-brief:hook`, ADR 0403 P2) as `candidate` lines. The number of
those lines is whatever the model returned. Nothing asked for a number of
headlines, subheads or calls to action, and nothing checked one.

The hook bank already has the properties a copy bank needs:

- lines are org-scoped and outlive the brief (ADR 0403);
- ids derive from the normalized text, so a line written twice is one entry;
- a line is a `candidate` until a **person** promotes it to `tested`, and only
  `tested` lines feed back into generation (architect ruling (e) in ADR 0403).

## Decision

### D1 — The copy bank is the hook bank, with three formats

The bank gains no new store. A copy-bank line is a hook whose `format` is
`headline`, `subhead` or `cta`, and which points back at its brief
(`Hook.briefId`, advisory, like `angleId`). The host owns the three formats and
the longest line each may be (`COPY_BANK_MAX_CHARS`: 90, 160 and 40 characters).
A line over its limit is **refused, never cut**, because a cut headline is a
different line.

Rejected alternatives:

- **A sixth campaign channel.** A channel joins the orchestration fan-out, the
  publish step and about a dozen exhaustive per-channel maps. A copy bank is raw
  material that people and channels pick from, not an asset that is published.
- **A new store.** It would duplicate the bank's dedupe, promotion lattice,
  erasure and export.

### D2 — The counts are enforced in code

The node `feature.campaign-brief.nodes.generate-copy-bank` takes `headlines`,
`subheads` and `ctas`:

- **Defaults and range.** The defaults are 20, 10 and 10. Each count is a whole
  number from 0 to 50, and at least one line must be asked for. A count out of
  range is a typed `invalid_input` before any model call.
- **What counts.** A line counts only if it is non-empty, within its format's
  limit, and not a duplicate. Two lines are duplicates when they match on
  letters and digits alone (case, spacing and punctuation never make a new
  line). This applies within the batch and across formats.
- **The top-up.** After the first call, **one** top-up call asks for exactly
  what is still missing. The lines already kept go in as data to avoid, inside
  the host's untrusted fence.
- **The shortfall.** Whatever is still short is reported per format
  (`requested`, `got`, and the count dropped as duplicate, too long, empty or
  refused). Nothing is padded.
- **Nothing usable.** No usable line at all is a typed `copy_bank_empty`
  failure, never a success with nothing.

### D3 — One validated write

The node writes through the surface op `persistCopyBank`, which:

- reads the brief with `workspace:write` in its org;
- re-checks each line's format and length, refusing a line by index;
- caps a write at 150 lines.

A line already in the bank (in any format, at any status) is reported back as
`alreadyInBank` with the format this write asked for. It is never re-added and
never demoted.

### D4 — A line already in the bank counts toward the request

`have = added + alreadyInBank`. Two reasons:

- **The person's view.** The line is available in the bank whoever wrote it, so
  it meets the request.
- **Replay.** The node is `role:"side-effect"` and is held on the AI invocation
  log, like `generate-angles`. A replay fork re-runs it with the model calls
  answered from the log. Its write then finds every line already present. If
  those lines did not count, the fork would see a full shortfall and make a
  top-up call the source run never made: a divergence the log cannot answer.
  Counting them makes the fork reach the same totals with the same calls.

The output reports `added` and `alreadyInBank` separately, so the difference is
visible.

### D5 — Started from chat, as a chain

- **The chain.** `campaign-studio.copy-bank` is one node in the
  `core.openwop.workflows.campaign-brief` chain pack (1.3.0). It is registered
  under that stable id by the feature itself (`chainBackedWorkflows`,
  ADR 1031 P2), not by the host's legacy list in `features/index.ts`. It has no
  approval gate: it writes only candidates, which a person promotes, the same as
  the market-intel angles.
- **The chat tool.** The Brief Strategist starts it with
  `openwop:campaign-brief.copy-bank`, allowlisted in
  `vendor.openwop-app.campaign-brief.agents` 1.4.0. The tool refuses bad counts
  and a missing or stale kernel before a run starts. It shares the ignition
  dedup and the claim release on a failed start with `research.run`.
- **The action class.** `creative.generate`.

## Phases

| Phase | What | State |
| --- | --- | --- |
| P1 | D1–D5: hook `briefId`, `emitCopyBankLines`, `persistCopyBank`, the node, the chain, the chat tool, pins, floor, served set, data catalog | implemented (this PR) |
| P2 | The brief page: a "Copy bank" panel that lists the brief's lines by format with their status, starts a run with chosen counts through a route that shares the tool's checks, and shows the last run's shortfall | implemented (see below) |

### P2 record (2026-12-19)

- **One start, two doors.** `copyBankStart.ts` holds `startCopyBankRun`: the counts,
  the kernel checks, the ignition dedup and the claim release on a failed start. The
  chat tool and `POST /campaign-brief/briefs/:briefId/copy-bank` both call it. The
  route maps a refusal to 400 (`validation_error`, with `field`) or 409
  (`kernel_required`, `kernel_stale`). A plan, budget or quota refusal from the run
  starter keeps its own status. An identical start moments ago answers 202 with
  `reused: true` and that run's id. It is its own module because `agentTools.ts`
  imports `routes.ts`, so the route importing the tool back would make a cycle.
- **The read.** `GET /campaign-brief/briefs/:briefId/copy-bank` (`workspace:read` on
  the brief's client) answers the brief's lines, the last run, the kernel state and
  the per-format cap.
  - **The lines** are the client's hook bank narrowed to the brief. They are narrowed
    from the uncapped read, because the UI list's 200-line cap is over the whole
    client's bank and would hide this brief's lines in a busy bank.
  - **The last run** is the newest run among the workspace's 50 newest copy-bank runs
    whose tag names this brief. Its requested counts, `complete` and `shortfall` come
    from the latest `node.completed` of the copy-bank step, the same event-log read
    the campaign page's channel checks use. No new store was added: copy-bank runs
    are few per workspace, so the bounded read finds it. A brief whose last run is
    older than the 50 newest shows none.
- **The panel** (`CopyBankSection.tsx`, in the brief's Intel view, above the hook bank):
  - one count per format, 0 to the cap;
  - "Write lines", off without an approved, current kernel and while a run works;
  - the last run's state, a link to it, and each format it did not fill, with how
    many lines were left out and why (duplicates, too long, empty, refused);
  - the brief's lines grouped by format, with their status.
  - While a run works the panel re-reads every 4 s for up to about ten minutes. When
    new lines land it re-reads the hook bank and the angle matrix. Promotion stays in
    the hook bank list, the human gate.
- **Cross-tenant:** both routes are cases in the ADR 1185 ISO-10 ratchet.

## Consequences

- The side-effect floor grows by one (402). The node is served from the
  invocation log, so the undischarged count in `SERVED-SET-BASELINE.json` does
  not move.
- The hook artifact type (`feature.campaign-brief.artifact-types`) already
  allows extra properties, so `briefId` needs no schema change there.
- A model that keeps returning near-duplicates produces an honest shortfall, not
  a full bank. That is the requirement's "or the shortfall reported".

## Open questions

- None that need the user. Whether the copy bank should also accept a persona or
  funnel stage belongs to GEN-04 (versions by persona, stage, pain and tone).

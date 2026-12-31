# ADR 1274 — The shared messaging core (Campaign Studio CMP-06)

Status: implemented (P1; Campaign Studio CMP-06)

## Context

Campaign Studio requirement **CMP-06** (R1): "Shared messaging core (headline, value,
proof, objections, CTA) that every channel inherits". The brief's **messaging kernel**
(ADR 0156, approved under ADR 1020) is that core: every channel generator
(`feature.campaign-channels.nodes`) is given it, and a stale one is refused. The gap
analysis graded it C for three reasons:

1. **No objections.** The kernel had a headline, a supporting statement, proof points,
   CTAs and a tone. What a buyer doubts, and the one answer every channel gives, was
   left to each channel's model to invent, so a landing page and an email could answer
   the same doubt differently.
2. **No hand editing.** The kernel could only be regenerated. A person who wanted to
   change one word had to re-run the Strategist and approve whatever came back.
3. **Nothing went out of date.** When the kernel changed, the drafts already made from
   the old one (a page, an ad set, an email sequence) carried no mark, so a campaign
   could launch with channels saying two different things.

## Decision

### D1 — objections are part of the kernel

`MessagingKernel.objections?: Array<{ objection, response }>`
(`backend/typescript/src/features/campaign-brief/types.ts`).

- **The generator asks for them.** The kernel node's response schema (`packs/feature.campaign-brief.nodes`,
  1.9.0) gains `objections`: an array of `{ objection, response }`, both required,
  no other keys. The system prompt asks for up to six. The node keeps complete pairs,
  trimmed, at most six (`objectionPairs`).
- **The write bounds them again.** `cleanKernel` (`briefService.ts`) keeps a pair only
  when both halves are non-empty, caps an objection at 300 characters and a response
  at the kernel's text cap, and keeps at most `KERNEL_OBJECTIONS_MAX` = 6. No pairs
  means the field is absent, never `[]`.
- **Every channel inherits them** without a channel change: the channel prompt
  already embeds the whole kernel (`MESSAGING KERNEL: <json>`).
- **One schema.** The host held a second copy of the kernel's response schema
  (`KERNEL_RESPONSE_SCHEMA` in `briefContext.ts`) that nothing imported. It could only
  drift from the pack's, which is the one the model sees, so it is deleted.

### D2 — a person can write the kernel

`PUT /host/openwop-app/campaign-brief/briefs/:briefId/kernel`, body
`{ kernel, expectedVersion, expectedKernelAt }`.

- **Access:** `workspace:write` in the brief's org (`loadBriefScoped`), the same as a
  brief edit. A co-tenant without membership gets the uniform 404; a viewer, who can read the brief, is refused (403 or 404).
  Row in the ISO-10 cross-tenant suite.
- **The same closed-world write** as a generated kernel (`setKernel` → `cleanKernel`):
  an incomplete kernel is the existing typed 422.
- **Host-set fields:** `generatedAt` (now), `editedBy` (the acting user),
  `channelTones` and `sourceDocIds` (kept from the kernel being edited, since the hand
  edit is made from that grounding). A body cannot set any of them.
- **Two preconditions**, both required: `expectedVersion` (the brief revision the
  person edited against; a brief edit in between is a 409) and `expectedKernelAt` (the
  kernel they edited, or `null` for none; a new kernel in between, generated or
  hand-written, is a 409). So two editors, or an editor and a kernel approval, cannot
  overwrite each other.
- **A hand edit is its own approval.** `setKernel` clears `kernelStale`, as the
  approval of a generated kernel does. The person who writes the kernel is the person
  who would approve it, and the ADR 1020 gate exists to stop *model* output reaching
  the brief unreviewed.
- **Frontend:** `CoreMessageCard` (`frontend/react/src/features/campaign-brief/`)
  replaces the read-only card in `BriefEditor`. It shows the objections and "Written by
  hand", and opens a form (Edit, or "Write it yourself" when there is no kernel). Save
  is disabled until the five required fields are filled, and the missing ones are named.
  A 409 (`KernelConflictError`) says the brief or kernel changed and keeps the typed
  text; any other failure says it could not be saved. The kernel's proof-points field
  is labelled "Kernel proof points" so it is not a second field with the same name as
  the brief's own proof points.

### D3 — a channel made from an older kernel is out of date

- **Record.** `ChannelOutcome.kernelAt?` (`campaign-orchestration/types.ts`). When a
  channel run records its outcome (`surface.ts` → `recordChannelOutcome`), the surface
  reads the brief's current kernel. A channel run generates only from a current kernel
  (a stale one is refused upstream), so at the run's **first** record this is the
  kernel the draft was made from. Later records of the **same run** keep the first value
  (`campaignService.ts`), so approving a draft after the kernel moved on does not
  relabel it. A stale kernel, no kernel, or a brief of another org records nothing.
- **Fold.** `channelOutOfDate(kernelAt, brief)` (`progress.ts`): out of date when the
  brief now holds a different kernel, none, or a stale one. **Unknown is never out of
  date:** no recorded `kernelAt` (a record written before this ADR) or an unreadable
  brief gives no mark, because claiming a draft is out of date without evidence is as
  wrong as missing one. The Create step's channel entry carries `outOfDate: true`.
- **Frontend:** the Create step's channel card shows an "Out of date" chip and one line
  saying the draft was made from an earlier kernel and should be drafted again before
  launch.

> **CORRECTED 2026-12-20 (review of #7235, before merge).** "Later records of the same
> run keep the first value" was implemented as "keep it *if there is one*". A run whose
> first record had no value (the kernel was stale or missing, or the run was already
> waiting when this shipped) then took the kernel the brief held at its NEXT record. That
> labelled a draft made from an old kernel as current, and the chip never showed.
> The rule is now exact:
> - `kernelAt: null` means the run recorded it and it was unknown. Like a value, it is
>   kept for every later record of the run.
> - A record with no `kernelAt` at all was made before this shipped. It resolves to
>   unknown, never to today's kernel.
> - The retry and start claims (AGT-03, ADR 1246) write an entry for a run that has not
>   recorded yet. They mark it `claimed: true`, so that run's own first record still
>   counts as its first and records its kernel.
>
> **Known limit, not fixed here.** The kernel is read when the run records (after the
> model call), not when it generates. A hand edit in that window is recorded as the
> kernel the draft was made from. Closing it means the generate node passes on the
> `generatedAt` it read, a change to every channel chain. Left as a follow-up.

> **CORRECTED 2026-12-28 (live walkthrough).** The card told people to draft an approved,
> out-of-date channel again, and nothing let them: the retry route refused every approved
> channel, the page showed no button, and "Next" still said to launch. Now:
> - `needsRedraft` (`progress.ts`): the campaign is still a draft, the channel is
>   `approved` (not `published`), and the brief holds a **current** kernel the draft was not
>   made from. With a stale kernel or none, the Brief step comes first.
> - The Create step stays `in-progress` (`create_out_of_date`) and "Next" is
>   `redraft-out-of-date`. The launch checklist does not change: launching is not blocked.
> - `channelRedraft` adds that the approved run is over, because a run past its approval may
>   still write its page or document. The progress read lists those channels
>   (`redraftable`) and the retry route acts on the same predicate. It is the AGT-03 route,
>   permission checks and compare-and-swap; the new draft waits for review again.
> - What the first approval created stays (a page, a document, a paused ad campaign), and
>   the dialog says so. "More like this" still works only from a draft that was not approved.

### D4 — what a model reads of the kernel

`kernelForModel` (`briefContext.ts`) is used by the channel context (`surface.ts`
`assembleContext`) and the Strategist's `get-brief` tool. It drops `editedBy`, a user
id a model has no use for, and says `writtenByHand: true` instead, so the Strategist
knows a person wrote this kernel and should not regenerate over it lightly.

## Alternatives weighed

- **Objections as a brief field, beside the value proposition.** Rejected: the brief's
  messaging fields are the person's raw input; the kernel is the approved, shared
  wording every channel uses. An objection's *answer* is wording, so it belongs in the
  kernel, where it is approved together with the headline it supports.
- **A hand edit goes through the ADR 1020 approval like a generated one.** Rejected:
  the person approving would be the person who wrote it. The approval exists to put a
  human between model output and the brief, and a hand edit already has one.
- **Mark drafts out of date by comparing their text with the kernel.** Rejected:
  fuzzy, and wrong both ways (a draft can paraphrase a kernel, or quote an old one
  that happens to match). The kernel a draft was made from is a recorded fact.
- **Regenerate out-of-date channels automatically.** Rejected: it spends model cost
  and replaces drafts a person may have reviewed. The card says so and the person
  decides; a one-click "draft again" for an approved channel is a follow-up (AGT-04).

## Implementation record

| Phase | Commit | Tests |
|---|---|---|
| D1, D2, D3 backend | `c378b44df` | `campaign-brief-kernel` (objections from the node and bounded by the write), `campaign-brief-brief` (the route: both 409s, 422, 400, editedBy and grounding host-set, viewer and stranger refused), `adr1154-p2-campaign-progress` (the fold, the record keeping its first kernel), `adr1154-p1-campaign-records` (the surface records the current kernel, none when stale), `adr1185-iso10-cross-tenant-routes` (the new route) |
| D2, D3 frontend | `c80b3adf8` | `briefEditor` (the sent preconditions, a real 409 through the client, a plain failure, required fields, objections and "Written by hand", a first kernel), `createWorkspace` (the chip on one card only) |
| D4 | `533b6ef39` | `campaign-brief-agent-tools` (get-brief and the channel context: objections and `writtenByHand`, never the editor's id) |

Sabotage: 11 backend breaks, 10 frontend breaks and 3 D4 breaks, each red against the
tests above. A test that first stayed green under the pack's half-pair break was
corrected (the half pair now comes first, so the cap of six cannot hide it).

Not witnessed: the 409 message text from `setKernel` still says "Generate the kernel
again", which reads oddly for a hand edit. The frontend shows its own words for a 409,
so only an API caller sees it.

## Open questions

None for the user. The "draft again" action on an out-of-date channel shipped with the
2026-12-28 correction under D3.

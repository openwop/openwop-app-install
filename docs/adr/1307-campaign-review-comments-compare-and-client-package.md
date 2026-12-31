# ADR 1307 — Review a campaign: comments everywhere, one compare view, and a client package

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: GOV-04 (comments, change requests and visual comparison, R2), GOV-06
(expiring external review without an account, R2), and the part of GOV-02 (approval of an
exact version, R1) that ads, social posts and whole campaigns still lack.

Extends: ADR 0881 and 0947 (comments, pins), ADR 0924 (version-bound approval and the
client portal), ADR 0958 (outside collaborators), ADR 1154 (Review step), ADR 1125
(inbox). Owners: `comments` (targets), `campaign-ops` (package and portal),
`campaign-orchestration` (screens).

## Context

Backend paths are under `backend/typescript/src/`, measured on `origin/main` @
`f3d6e28813`.

- **Comments** cover eight kinds (`RESOURCE_TYPES`, `features/comments/
  commentsService.ts`), each one entry in the `TARGETS` map. Email templates, funnels,
  ad and social drafts and the campaign itself are missing.
- **Compare** is a text diff (`frontend/react/src/features/campaign-ops/ChangeDiff.tsx`).
  Nothing shows two versions side by side as they look.
- **Client links** decide one thing: a change set, which edits a page or an email
  template (`DestinationKind`, `features/campaign-ops/types.ts`). A client can be granted
  a *view* of a campaign (the `campaign` grant kind, `features/campaign-orchestration/
  feature.ts`), but it shows name, objective, channels and status, and takes no decision.
- **Exact version** is held for pages, email templates, email sends (`emailSend.
  contentHash`) and funnels (`funnelPublish.digest`). A channel draft is approved inside
  its run, so nothing outside that run can say "the client approved this".
- **Client requests** reach the home through `host/campaignAttention.ts:55` and are
  missing from `/inbox`, which reads approvals and board blockers only
  (`frontend/react/src/notifications/NeedsYouInbox.tsx`).

### Boundaries audit

| Need | Existing owner, reused |
|---|---|
| Threads, pins, change requests, client-visible flag | `features/comments`; delete cleanup `pruneThreadsForDeletedResources` (`commentsService.ts:819`) |
| Versions of a page, a template, a brief, an ad set | cms `…/pages/:id/versions/:versionId` (`routes.ts:218`), `getTemplateVersion` (`emailService.ts:721`), `listBriefVersions` (`briefService.ts:135`), `getVariantSet` (`variants/variantSetService.ts:404`) |
| A decision by someone with no account | `sendApprovalLinks`, `decideFromPortal` (`features/campaign-ops/portal.ts:436`, `:617`), grants, one-time codes |
| One vote path and ledger | `castApprovalVote`, `registerApprovalVoteHooks` with `acceptsClientVotes` and `voteCheck` (`host/approvalDecision.ts:736`, `:167`) |
| A feature's own approval kind | `registerFeatureApprovalKind` (`host/approvalKindRegistry.ts:47`) |
| A channel's recorded draft | `readChannelOutputs` (`channelChecks.ts:198`) |

**Conflicts found:** the path `/compare` belongs to the run comparison
(`frontend/react/src/chrome/features.tsx`). **Overlaps avoided:** a version store, a
second portal, a second inbox, a second comment system.

## Decision

### D1 — Four more comment targets

`campaign`, `email_template`, `funnel` and `campaign_channel` (id
`<campaignId>#<channel>`). Each is one `TARGETS` entry whose `validate` uses the owner's
own read and org check, with the owner's toggle as `featureId`. A campaign brief needs no
target: its comments belong to the campaign.

> **CORRECTED 2026-12-25:** these four are not entries in the `TARGETS` map. That map
> lives in `comments`, which a core-only build compiles, so each entry pulled its owner's
> package into core (ADR 1241 D6 refuses that). Each owner registers its target instead.
>
> **CORRECTED 2026-12-27:** they register through `registerCommentTarget` (ADR 0881 D11,
> #7861), so the names follow its `<featureId>.<name>` rule:
> `campaign-orchestration.campaign`, `campaign-orchestration.channel`, `email.template`
> and `funnels.funnel`. Read the short names below as these. Each owner deletes its
> threads with its row. The Comments page lists the four (`FEATURE_RESOURCE_TYPES`), so a
> notification opens there. The checks, pins and toggles are as decided here.

`email_template` takes `element` pins on `subject` and `body` at its current version.
`campaign_channel` takes `element` pins on a draft field, with the run id as
`subjectVersion`: a new draft makes old pins "on an earlier draft", never moved.

Deleting an owner row prunes its threads through the existing function. The type list is
repeated in the client (`commentsClient.ts`), the comments node pack and the reviewer
agent's prompt; all change together, and the existing tests that walk every type prove it.

### D2 — One compare view over versions that already exist

`frontend/react/src/ui/VersionCompare.tsx` is a view, not a store. It takes two loaded
versions and one renderer:

```ts
interface VersionCompareProps<T> {
  left: { label: string; at?: string; by?: string; value: T };
  right: { label: string; at?: string; by?: string; value: T };
  render: (v: T) => ReactNode;             // the owner's own preview
  fields: (v: T) => Record<string, string>; // for the text view
}
```

It has two modes: side by side (stacked under 720 px) and text changes. The marking
function `splitChange` moves from `ChangeDiff.tsx` to `ui/` and both use it. Rendered
page and email previews keep their existing sandboxed frames. There is no overlay slider:
two different layouts laid on each other show noise.

It opens as a dialog from the Review step, page history, template history, the ad set
and the brief history. A version that cannot be read shows its own failure on its side.

Where a decision is possible, the dialog shows it for the right-hand version, and sends
that version's hash. A stale hash is refused by the server, as today.

### D3 — A review package: one approval over the exact campaign

`campaign-ops:review-package`, owned by campaign-ops:

```ts
interface ReviewPackage {
  tenantId: string; orgId: string; packageId: string; campaignId: string;
  items: Array<{ kind: 'page' | 'email' | 'funnel' | 'ads' | 'social'; ref: string;
                 label: string; version: string; contentHash: string }>;
  hash: string;              // sha256 of the canonical items
  snapshotRef: string;       // the frozen, presentable content
  status: 'in_review' | 'approved' | 'changes_requested' | 'stale' | 'withdrawn';
  approvalId: string;
  createdBy: string; createdAt: string; decidedAt?: string;
}
```

**Why a new store:** a change set is a list of *edits* to one or more assets, and
approving it *writes* them. A package is a list of *finished versions*, and approving it
writes nothing. Putting items with no edits into the change-set row would make its
execution, conflict and rollback code handle rows they must never run.

It opens one approval of a new feature kind, `campaign-review`, through
`registerFeatureApprovalKind`, with `changeSetRowPolicy` supplying the approvers for the
client's own `approvalPolicy`. Its vote hooks accept client votes and check link, hash
and currency on every vote.

**Any later change makes it stale.** Currency is checked by re-reading each item's hash
when the package is viewed, when a vote is cast and when a launch is checked. A changed
item closes the review as `stale` and names what changed. It is never carried over.

### D4 — What approval does, and does not do

- It records that this client approved this exact content. It publishes, sends and spends
  nothing. Every existing gate still applies.
- `runPreflight` gains `client-review`. When the client's `approvalPolicy` is `client` or
  `client_and_agency`: a package that is open, stale, or has changes requested fails the
  check, and so does no package at all, because the client's rule says they decide.
  Under `agency` the item is not applicable unless a package was sent; then its state
  decides.
- An unreadable package fails the check. It is never read as approved.

### D5 — The outside reviewer's page

The same `/shared/:token` page and the same rules as a change set: a personal link, 7
days, revocable, one-time code when the client's links are verified, rate limits that
close on failure. The portal functions take the approval's kind instead of assuming a
change set; the change-set path keeps its behaviour and its tests.

The page shows each item as it will look, with "Approve this version" and "Ask for
changes" (a note is required). It shows `shared` comments only, and a note becomes a
`change-request` comment on the item. It never shows budget, targeting, internal
comments, other clients or a person's address. Legal reviewers are approvers of the same
kind: the agency adds them in the same list.

### D6 — Client requests in the one inbox

`GET /host/openwop-app/campaign-orchestration/attention` returns `readCampaignAttention`
for the caller, the same section the home reads. `NeedsYouInbox` shows its items as cards
in the same list, labelled "Client request", with a link to the request. They count in
the tab. A failed read is said. There is no second list, tab or store, and with
campaign-ops off nothing is drawn.

### D7 — An approval from a chat-started run reaches its campaign

Added 2026-12-22, from the PAG-03 build. A review finds its campaign only from the run's own tag (`campaignIdOfRun`,
`host/reviewProjection.ts`). The Generate button always sets it. The chat tool can start a run without it: when the brief
has no campaign yet, or when the lookup throws, because `campaign-channels/agentTools.ts` catches the error and starts
anyway. That approval then shows only in the inbox, for all five channels.

- A lookup that **fails** refuses the start and says so. A brief with **no campaign** may still start.
- The projection falls back to `campaignForRun` (`host/campaignRefs.ts`), which finds the campaign from the run's brief, so
  an approval joins a campaign that is made later. No second queue and no rewrite of the run.

This is its own phase, PR first in the order below, because it needs none of the others. Extend
`adr1154-p2-campaign-progress.test.ts`: an untagged run's open gate shows under the brief's campaign. Sabotage: drop the
fallback, red. A reader who may not see that campaign still gets nothing.

### D8 — Approval access follows the run's own rule

Added 2026-12-22. The people who are told about an approval, and the people who may decide it, follow the same access rule as
the run it belongs to. The requirements, tests and details land with P5. No wire change, and no switch.

## Feature evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `comments`, `campaign-ops`, `campaign-orchestration`. No new package. |
| 2 | Toggle | Existing: comments, campaign-ops, `campaign-ops-client-portal`. |
| 3 | Workflow surface | None. A package is made by a person. |
| 4 | Node pack | `feature.comments.nodes`: the type list only. |
| 5 | AI exchange | The comment tools gain the new types. No model reads a client's decision as an instruction. |
| 6 | Agent pack | The comments reviewer prompt's type list. No agent may send a package or vote. |
| 7 | Public surface | The existing shared page, one more kind. |
| 8 | RBAC | Comment: `host:comments:write`. Send a package: `workspace:write` on the client. Vote: named approvers, or the link. |
| 9 | Replay / fork | A package is made outside a run. A fork makes a new draft, so its hash differs and the approval does not carry over. |
| 10 | Frontend | Review step, history screens, inbox, shared page; four locales; keyboard and screen-reader labels for the two sides. |

## RFC verdict

None. Host-extension routes, a feature approval kind and a shared-page kind.

## Authorization, tenancy, consent, erasure and replay

The package is keyed tenant then org. Its frozen content is a copy of client content, so
it goes with the campaign, with the client and with the tenant, and it is declared in the
data catalog. `createdBy` is re-attributed on erasure; votes are covered by the review
ledger's eraser. Images are referenced by asset, not copied; an erased asset shows as
"removed" and makes the package stale.

## Alternatives weighed

- **Add ads, social and funnels as change-set destinations.** Rejected for review: each
  would need an edit adapter to be able to say yes to something already finished.
- **Let a client approve inside the running workflow.** Rejected: ADR 0942 refuses client
  voters on an in-run gate, and a run would wait for days on a mailbox.
- **A `/campaigns/compare` page.** Rejected: a dialog keeps the person in the review.

## Phases

| Phase | Scope and files | Acceptance | Tests and sabotage |
|---|---|---|---|
| **P1** | D1, D6 | A thread on another client's email is a 404; deleting a template removes its threads; a client request appears once in the inbox | Extend `comments-adr0881.test.ts`, `comments-delete-cascade.test.ts`, `commentsDeepLink.test.tsx`, `liveTruthAndKinds.test.tsx`. Sabotage: drop the org check on `email_template` (red) |
| **P2** | D2 in the five places | Two page versions render side by side; one failed side does not blank the other | Extend `operationsPage.test.tsx`, `campaignVariantsSection.test.tsx`. Sabotage: swap left and right in the decision payload (red) |
| **P3** | D3, D4 backend: `campaign-ops/reviewPackage.ts`, kind, hooks, preflight item | Editing one ad after approval makes the package stale and the launch fails; a client vote on another package is refused | Extend `campaign-ops-approval-execution.test.ts`, `adr0924-p2b-client-and-agency.test.ts`, `adr1246-p2-preflight-checks.test.ts`. Sabotage: skip the re-hash at vote time (red) |
| **P4** | D5: portal by kind, the shared page, "Send for review" on the Review step | The page holds no budget, address or internal comment; an expired or revoked link is the same 404 | Extend `campaign-ops-client-portal.test.ts`, `publicApprovalView.test.tsx`. Sabotage: serve all comments instead of `shared` (red) |
| **P5** | D8. After #7318 | Set out in its own PR | In that PR |

## Dependencies and overlaps

- P2 and P4 edit the Review step: after #7284.
- ADR 1347 reviews single lines before a draft is
  approved. This ADR reviews finished assets. The line verdict is not an approval here.
- #7280 (core message wording) touches the same copy files.
- P3 needs nothing from the ADR 0942 addition. When its ordered steps land, a package uses them
  through the same policy.

## Open questions, with defaults

1. Does "no package sent" block a launch for a client who decides? **Default: yes**, as
   D4 says. It closes on the safe side, and the fix is one button.
2. May a reviewer approve some items and not others? **Default: no in v1.** One decision
   over one hash; "Ask for changes" names the item.
3. How long is a decided package kept? **Default: with the campaign.**

## Found while building (2026-12-22, PR #7318)

A review of a run made for a client follows the rule the run already follows (ADR 1121, `host/runClientAccess.ts`). PR #7324
and ADR-1292's PR carry the same rule further, and P5 follows.
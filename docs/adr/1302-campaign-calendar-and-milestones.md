# ADR 1302 — Campaign calendar and milestones: every date read from its owner

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: CMP-11 (Campaign Studio, R2): calendar, milestones, dependencies and
launch checklist. The checklist exists; this ADR builds the other three.

Extends: ADR 0941 (campaign), ADR 0852 (campaign project), ADR 0054 (project charter),
ADR 1246 (guided flow). Owner: `campaign-orchestration`.

## Context

Paths are under `backend/typescript/src/`, measured on `origin/main` @ `f3d6e28813`.

The launch checklist is built (`features/campaign-orchestration/preflight.ts`, the
registered checks of `host/campaignPreflight.ts:62`). There is no calendar, and a
campaign's milestones exist only in its linked project, where no campaign screen shows
them. Nothing records that one milestone waits for another.

### Boundaries audit

Every date a calendar would show already has one owner. None of them moves.

| Date | Owner and field | How a person changes it today |
|---|---|---|
| Campaign start and end | `MarketingCampaign.schedule` (`features/campaign-orchestration/types.ts`) | `PATCH …/campaigns/:id` (`routes.ts:295`) |
| Goal date | `CampaignGoal.outcome.by` (same file) | the same PATCH |
| Scheduled launch | `readScheduledLaunch` (`features/campaign-autopilot/scheduledLaunch.ts:56`) | `scheduleLaunch` (`:83`), `cancelScheduledLaunch` (`:137`) |
| Email send | `schedulesForOrg` (`features/email/scheduledSends.ts:189`) | `cancelSchedule`, then `scheduleCampaign` (`:314`); a live schedule cannot be edited in place |
| Social post | `SocialPost.scheduledFor` (`features/social-publishing/types.ts:37`), `listPosts` (`postService.ts:119`) | `updatePost` (`postService.ts:177`) |
| Page publish and unpublish | `Page.scheduledPublishAt`, `scheduledUnpublishAt` (`features/cms/cmsService.ts:503`, `:513`) | `setScheduledPublish` (`:4079`), `setScheduledUnpublish` |
| Client review due | the change-set review due time (`features/campaign-ops/approval.ts`) | when the review is sent |
| Production deliverable | `ProductionPlan.timeline.milestones` (`features/production/productionService.ts:362`) | the plan editor |
| Milestone | `ProjectCharter.milestones` (`features/projects/projectsService.ts:49`) | `updateProject` (`:349`) |

The pattern for one read over several owners exists three times:
`host/campaignAttention.ts:55`, `host/campaignPreflight.ts:62`,
`host/campaignResults.ts:58`. Each is a keyed registry with a time limit per key and an
`ok | unavailable | failed` answer per key.

A campaign already gets a project on demand, race-safe, with the client's own access
rules: `ensureCampaignProject` (`features/campaign-orchestration/campaignProject.ts:49`).

**Conflicts found:** none. **Overlaps avoided:** an event store, a second milestone
list on the campaign, a second scheduler.

## Decision

### D1 — `host/campaignCalendar.ts`, the fourth keyed read

The same shape as `campaignAttention.ts`: `registerCampaignCalendar(key, { featureId,
read })`, `readCampaignCalendar(ctx, isEnabled)`, 5 s per key, never throws. `ctx` is
`{ req, tenantId, orgId?, campaignId?, from, to }`. Items:

```ts
interface CalendarItem {
  id: string;                 // `<key>:<owner row id>[:<field>]`
  kind: 'campaign-start' | 'campaign-end' | 'goal' | 'launch' | 'email' | 'post'
      | 'page-publish' | 'page-unpublish' | 'review-due' | 'deliverable' | 'milestone';
  title: string;
  at: string;                 // ISO date or instant
  allDay: boolean;
  orgId: string; campaignId?: string;
  state: 'planned' | 'done' | 'held' | 'overdue' | 'cancelled';
  href: string;               // the owner's own screen
  move?: 'campaign' | 'launch' | 'email' | 'post' | 'page' | 'milestone'; // absent: cannot be moved here
}
```

The owner decides access with its own predicate, as `clientScopeChecker` does for client
requests. A source that fails is named on the screen ("Email sends could not be read"),
never drawn as an empty day. Each key returns at most 200 items for the window and says
when it cut the list. The window is at most 92 days.

A page with no campaign link is included only in the all-campaigns view, without a
campaign name. A campaign link is taken from the `CampaignAsset.campaignId` row of
campaign-ops when there is one; it is never guessed.

### D2 — Milestones stay on the campaign's project, and gain dependencies

`ProjectMilestone` gains two optional fields: `dependsOn?: string[]` (ids in the same
charter, at most 10) and `ownerUserId?: string` (a member of the project's org).
`parseCharter`'s milestone mapper rebuilds each row from a fixed field list
(`projectsService.ts:200-207`), so **it must be extended in the same PR** or both fields
vanish on the next save. So must the erasure rewrite at `:910`, which clears
`ownerUserId` for an erased person.

An unknown id or a cycle in `dependsOn` is a typed 400 (`milestone_dependency_unknown`,
`milestone_dependency_cycle`). Deleting a milestone removes it from the others' lists.

"Add milestone" on a campaign calls `ensureCampaignProject`, then writes the charter
through the existing `updateProject`. A person who may edit the campaign but not a
private project gets the project's own refusal; the calendar does not write around it.

### D3 — At risk is computed

`atRisk` is a pure fold over the items: a milestone that is overdue, one whose
prerequisite is unfinished within 2 days of its own date, and an item dated after the
campaign's end or a launch dated before an unfinished milestone. Each carries a reason
code; the screen owns the words. Nothing is stored and nothing is notified in v1.

The launch gains one advisory check, `milestones`, registered through
`registerCampaignPreflightCheck`: unfinished milestones dated on or before the launch.
It warns and never blocks.

### D4 — Moving a date calls its owner

The calendar has no write route of its own. "Move" opens a date dialog and calls the
owner's existing route in the table above. So an email is
cancelled and scheduled again, and keeps its lead time, test-send and approved-version rules.
If the second call is refused, the screen says the email is no longer scheduled. In the same way, a live launch keeps its gate, and a change to a post still voids
its approval. An owner's refusal is shown as it was given. Dragging is an optional extra
to the dialog, never the only way.

### D5 — Where it is

- `GET /host/openwop-app/campaign-orchestration/calendar?from&to&orgId&campaignId`.
- `/campaigns?view=calendar` on the home (month, week, list), and a "Calendar" section on
  the campaign's Plan step filtered to that campaign. List is the default under 640 px.
- Built from the `ui/` layer with a semantic table for month and week. No calendar library.

## Feature evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `campaign-orchestration`; one keyed host seam copied from `campaignAttention.ts`. Owners register from their own packages. |
| 2 | Toggle | The existing campaign-orchestration toggle. Each key honours its owner's toggle and reads `unavailable` when off. |
| 3 | Workflow surface | None. A calendar runs nothing. |
| 4 | Node pack | None. |
| 5 | AI exchange | The existing campaign read tool gains the next 14 days of items, through the same access predicate. No new tool. |
| 6 | Agent pack | None. |
| 7 | Public surface | None. |
| 8 | RBAC | `workspace:read` on each item's org, decided by the owner; moves use the owner's own scope. |
| 9 | Replay / fork | Not read or written inside a run. |
| 10 | Frontend | `features/campaign-orchestration` and `features/campaigns`; four locales; dark mode; keyboard use. |

## RFC verdict

None. One host-extension read; no run event, capability or endpoint contract.

## Authorization, tenancy, erasure and replay

Every registrant filters by tenant and by the caller's scope before it returns. No new
store, so nothing new to tear down or export. `ownerUserId` on a milestone is a person:
add it to the `pii` list of the `projects` collection, and to its eraser and exporter.

## Alternatives weighed

- **An event store fed by each feature.** Rejected: a second copy of every date, wrong
  after the first missed update, and one more thing to erase.
- **Milestones on `MarketingCampaign`.** Rejected: the campaign's project already has
  them, with done state, health and a portfolio read (`features/projects/portfolio.ts`).
- **A generic `PATCH /calendar/:item`.** Rejected: it would restate every owner's rules.

## Phases

| Phase | Scope and files | Acceptance | Tests and sabotage |
|---|---|---|---|
| **P1** | D1 and the read route: `host/campaignCalendar.ts`; registrants in campaign-orchestration, campaign-autopilot, email, social-publishing, cms, campaign-ops, production, projects | One campaign with a start, a send, a post and a launch returns all four in order. A thrown source is `failed` and the rest still answer. Another client's item is absent | Extend `campaign-schedule.test.ts`. Sabotage: drop the org filter in one registrant, and the other client's send appears (red) |
| **P2** | D2: `projectsService.ts`, `projects/routes.ts`, the milestone eraser; the `milestones` advisory check | A saved dependency survives an unrelated charter edit; a cycle is a 400; erasure clears the owner | Extend `adr0852-campaign-project.test.ts`. Sabotage: remove `dependsOn` from the mapper, and the round trip is red |
| **P3** | D3 to D5 frontend: calendar view, Plan section, Add milestone, Move dialog, At risk | A failed source is named; a refused move shows the owner's reason and leaves the date | Extend `campaignScheduleSection.test.tsx` and `campaignStudioHome.test.tsx`. Sabotage: map `failed` to an empty list, and the notice test is red |

## Dependencies and overlaps

- P3 edits `CampaignStudioHome.tsx` and the campaign page: land after #7284 (Studio shell).
- P1 adds one registration line to `features/email` (LIF area) and `features/cms` (PAG
  area). Both are new files plus one boot call.

## Open questions, with defaults

1. Notify an owner when a milestone is at risk? **Default: no in v1**; it shows on the
   calendar and in the ranked next actions (ADR 1303).
2. Subscribe from an outside calendar (ICS)? **Default: no.** A feed link is a public
   token over client data and needs its own decision.
3. Time zone: **default the viewer's**, with the client's zone shown on an email that
   sends in each recipient's local time.

## Corrections from building P1 (2026-12-22, PR #7306)

- A link is optional. Social posts have no screen yet, so those items carry none.
- CMS and projects have no toggle, so both sources are always on. Their campaign links come through a small resolver in
  `host/campaignCalendar.ts`, because importing the owning features would make import cycles.
- Production dates are free text. One that is not a real date is counted as `undated`, never dropped silently.
- A source takes a reader (tenant, person, access), not a web request, so a chat tool can use the same rule as the route.
- **The campaign read tool's "next 14 days" had no phase. It is part of P2**, with an empty answer when no person is acting.
- **Follow-up: a releases source.** Site releases (ADR 1366) came after this ADR and can have their own time
  (`SiteRelease.scheduledAt`). Their pages carry no publish time of their own, so the calendar does not show
  them yet. A small PR after #7306 adds the source.

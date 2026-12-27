# ADR 1299 — Campaign activity on the audit chain, and how long decisions take

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: GOV-07 (tamper-evident history of people's and agents' actions, R2) and
GOV-09 (approval time and reason analysis, R3).

Extends: ADR 0301 (audit chain), ADR 0416 (export), ADR 0942 D8 (policy decisions), ADR
0070 (review ledger). Owners: the host audit chain, `campaign-orchestration`, the inbox.

## Context

Backend paths are under `backend/typescript/src/`, measured on `origin/main` @
`f3d6e28813`.

There are two logs. The **chain** (`host/auditChainService.ts`) is hash-linked, can be
verified and exported, and holds review and policy decisions. The **plain log**
(`storage.appendAudit`) holds the rest, and that includes every ad launch, pause and
budget change (`recordAdsAction`, `host/adsAdapter.ts`), campaign and brief edits, page
publishing and ad-set changes. It is not hash-linked.

This ADR also says what happens when a chain entry cannot be written.

`/audit-log` (`frontend/react/src/settings/AuditLogPage.tsx`) reads the plain log for
superadmins, with a prefix filter. A client's admin can export the chain but not read it.

Nothing measures how long decisions take. Resolved approvals are pruned to the newest 100
per tenant (`pruneResolved`), so they cannot answer it later. Votes stay in the
`review:decision` ledger, but without the time the request was made.

### Boundaries audit

| Need | Existing owner, reused |
|---|---|
| Append, verify, read the tail | `appendAudit` (`auditChainService.ts:191`), `verifyChain` (`:243`), `listChainTail` (`:286`) |
| Tenant-admin authority for the chain | the export route, `requireTenantScope(req, 'host:members:manage')` (`routes/governance.ts:549`) |
| The screen | `/audit-log`; no second activity page |
| Decision outcome, note and person | the `governance.decision` entry `resolveApproval` writes |
| Old and new values of an ad change | `listCampaignAdChanges` (`adChangeHistory.ts`) |

**Conflicts found:** none. **Overlaps avoided:** a campaign history store, a third log,
an analytics table of approvals.

## Decision

### D1 — Actions that matter go on the chain, once each

`appendAuditDurable(tenantId, kind, payload)` in `auditChainService.ts`:

1. write an owed row `{ owedId, tenantId, kind, payload, at }` to `cdp:audit-owed`;
2. append to the chain with `payload.owedId`;
3. delete the owed row.

A crash or a failure at any point leaves the owed row. It is retried at boot, before the
tenant's next durable append, and when the protected history is read. It does not ride
`host/retentionSweepDaemon.ts`, which is off by default. The late entry carries
`occurredAt` beside the chain's own time. If a crash falls between 2 and 3 the entry is appended twice with one
`owedId`; readers count it once and the chain stays valid.

**Why a new collection:** the queue must exist before the append is tried, and the chain
itself cannot hold "not yet written". It belongs to the chain's owner, is normally empty,
and is torn down with the tenant.

If step 1 fails, the action's behaviour depends on what it is:

- **Turning an ad on or raising a budget** is refused with `audit_unavailable`, before
  the platform is called. Money is not spent without a record.
- **Pausing, lowering, rejecting and stopping** always go ahead. A stop never waits for a
  log. The failure is logged as an error and counted.
- Everything else goes ahead, and the failure is counted.

### D2 — What is recorded

One writer per event, at the place that already writes the plain row:

| Kind | Where |
|---|---|
| `campaign.ads.*` | `recordAdsAction` |
| `campaign.campaign.*` | `recordCampaignAction` in `campaignService.ts`, and deletion with running ads |
| `campaign.brief.*` | `briefService.ts` |
| `campaign.variant-set.*` | `variantSetService.ts` |
| `cms.published`, `cms.unpublished`, `cms.rolled-back` | the cms action writer |
| `email.campaign.*`, `funnels.funnel.*` decisions | the approval dispatcher's audit call |

The plain row stays, because existing readers use it. The chain payload is ids, amounts,
status before and after, `campaignId`, `orgId`, `runId` and an actor:

```ts
actor: { kind: 'person' | 'agent' | 'system'; id: string; onBehalfOf?: string }
```

An agent's action names the agent and the person whose run it was. No creative text,
address, token or audience goes on the chain, because it cannot be removed. Free text a
reviewer wrote is already there for governance decisions; D4 stops adding more.

A replay appends nothing: the writers already sit behind the effect guard, and the
durable append refuses when `currentEffectContext()` is replaying.

### D3 — `/audit-log` reads the chain, by campaign and by actor

`GET /host/openwop-app/governance/audit/chain?campaignId&orgId&actorKind&group&before`:
tenant admin, the caller's tenant only. It reads the tail in pages of 200, scans at most
2,000 entries per request, and returns `more` with a cursor. `group` is one of `money`,
`published`, `approvals`, `settings`.

The page gains a source switch: "Protected history" (the chain, the default for a tenant
admin) and "All system events" (today's list, for superadmins). Filters are Everyone,
People, Agents; Money, Published, Approvals; and campaign. A row shows who, what, before
and after, and opens the campaign or the run. Names are resolved when the page is read,
so an erased person reads as "Removed person".

"Check this history" runs `verifyChain` and says "Unchanged" or names the first broken
entry. A partial list is never called verified. A count of owed rows shows as "3 recent
actions are still being added".

The campaign page links to this view with its campaign chosen, for admins. Others keep
the ad-change list they already have.

### D4 — Decision times, from the chain

The `governance.decision` entry gains `requestedAt`, `orgId`, `campaignId` (when the row
has them), `party` and an optional `reasonCode`. No new store: the chain is permanent and
already has one entry per decision.

`GET /host/openwop-app/approvals/decision-times?days=30|90&orgId`: scope
`approvals:respond` on the org, or tenant admin for all clients. Returned per approval
kind and per client: how many, the median and the 90th percentile time to decide, share
rejected, reasons by count, and how many are waiting now with the oldest age.

- Under 5 decisions a group shows its count and "Too few to compare", not a median.
- Entries from before this change have no `requestedAt`. They are counted as "time not
  recorded", never as zero.
- Superseded and expired reviews are counted apart. They are not decisions.
- When the scan limit is reached the answer says from which date it is complete.

`/inbox` shows it as a collapsed section, "How long decisions take". There is no ranking
of named people: waiting time by approver is shown as agency or client. A person sees
their own median only.

A rejection may name a reason: `price`, `claim`, `brand`, `legal`, `design`, `timing`,
`other`. It is optional, sits beside the note, and is stored on the approval row and the
chain. The client's page offers the same list.

## Feature evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | Host audit chain; writers stay in their owners; the inbox. |
| 2 | Toggle | None. An audit record is not optional. |
| 3 | Workflow surface | None. |
| 4 | Node pack | None. |
| 5 | AI exchange | None. No tool reads the chain. |
| 6 | Agent pack | None. |
| 7 | Public surface | The reason list on the client's review page. |
| 8 | RBAC | Chain: tenant admin. Times: `approvals:respond` on the org. |
| 9 | Replay / fork | A replay writes nothing. A fork's real actions are its own entries with its run id. |
| 10 | Frontend | `/audit-log`, `/inbox`; four locales. |

## RFC verdict

None. RFC-defined run events are unchanged; the chain is a host store.

## Authorization, tenancy, erasure and export

The chain is keyed by tenant. It holds ids, not names, so erasure is met by the name no
longer resolving, as for existing entries. `cdp:audit-owed` holds the same ids for
seconds and is declared `not-subject-keyed` with tenant teardown. Export
(`/governance/audit/export`) includes the new kinds with no change.

## Alternatives weighed

- **Hash-link the plain log.** Rejected: every feature writes it, at volumes the
  one-at-a-time chain append is not made for.
- **Store decision times in an analytics table.** Rejected: a copy that could disagree
  with the record.
- **Block every action when the log is down.** Rejected: it would stop a pause.

## Phases

| Phase | Scope and files | Acceptance | Tests and sabotage |
|---|---|---|---|
| **P1** | D1, D2: `auditChainService.ts`, the retry, the writers | A failed append is retried and lands once; a budget raise with no owed row is refused; a pause is not | Extend `audit-chain.test.ts`, `ads-campaign-budget.test.ts`, `campaign-pause-stops-everything.test.ts`. Sabotage: swallow the failure without an owed row (red); gate the pause (red) |
| **P2** | D3: route and page | Another tenant's entries never appear; a tampered entry is named; a partial read is not called verified | Extend `adr0416-trust-center.test.ts`, `AuditLogPage.test.tsx`. Sabotage: drop the campaign filter (red) |
| **P3** | D4: chain fields, read, inbox section, reason list | An entry with no request time is not a zero; under five shows no median | Extend `approvals.test.ts`, `campaign-ops-client-portal.test.ts`, `adr1125InboxTabs.test.tsx`. Sabotage: treat a missing time as now (red) |

## Dependencies and overlaps

- P1 edits `host/adsAdapter.ts`, which the ads area (ADR 1310)
  also edits. The change is inside `recordAdsAction` and one check before a raise.
- P3 and ADR 1307 both edit the client's
  review page. Land this one second.

## Open questions, with defaults

1. Copy the old plain rows onto the chain? **Default: no.** A record added later cannot
   prove what happened then. The page says when protected history began.
2. Let editors read campaign history? **Default: no**; it shows other people's actions.

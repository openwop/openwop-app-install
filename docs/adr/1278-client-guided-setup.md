# ADR 1278 — client guided setup (Campaign Studio PLT-01)

Status: implemented

## Context

Campaign Studio PLT-01 asks for "guided setup for domain, brand, tracking, sender and
integrations". The gap analysis: "One guided setup per client for domain, brand,
tracking, sender and integrations, with a live check of each. The checklist ignores
domain, sender and tracking."

The only checklist was the campaign launch preflight (ADR 0961 D7, ADR 1246 D5),
keyed by campaign, and the workspace "Get started" tile (ADR 0844). Each of the five
areas already had an owner and its own page, and most already had a check:

| Area | Owner | What existed |
| --- | --- | --- |
| domain | `host/customDomains` (custom-domains toggle) | `listDomains`, `isServingDomain`, `verifyDomain` (live DNS), `domainStatus` (TLS refresh) |
| brand | brand | `listBrands(tenant, org)`; no completeness check |
| tracking | analytics | `trackingCheck` (ANL-06), from stored events |
| sender | email | `getEmailSettings`, `checkSenderDomain` (SPF + DMARC), used only at send time |
| integrations | connections | `listConnections`, `probeConnection` (the page's `/test`) |

## Decision

### D1 — a per-client check seam, owned checks

`host/clientSetup.ts` is the sibling of `host/campaignPreflight.ts`, keyed by client
(org). The five areas are a closed, ordered set. Each owning feature registers its
own check at boot (`features/<owner>/clientSetupCheck.ts`). So Campaign Ops imports
none of them, and the feature dependency map does not change. Rules:

- A feature that is off for the caller reads `off`. It is shown, and it is not
  counted as done or missing.
- An area that no loaded feature registered reads `off` the same way.
- A check that throws or runs past 8 s reads `warn` with `read_failed`. It is never
  passed.
- `done` and `total` count only areas that are not `off`. `next` is the first area,
  in order, that is not `ok`.

Considered: one Campaign Ops module that imports all five features. That adds five
soft-read edges and puts the meaning of "set up" outside the owners. The preflight
precedent already chose the seam.

### D2 — what each area counts as done

- **domain:** a custom domain is serving. A pending or failed domain is a warning, and
  no domain is missing.
- **brand:** an active brand with a voice, plus a tagline or a pitch. A brand without
  them is a warning (`no_voice`, `no_positioning`). No brand is missing.
- **tracking:** a page view in the last 7 days. One seen earlier is a warning
  (`pageview_stale`); none at all is missing. Tracking is proven by what arrived, not
  by what was installed.
- **sender:** a sender address and the postal address marketing email requires. A
  missing postal address is a warning, because such a send is refused.
- **integrations:** at least one of the client's own connections is active and none
  needs attention. Org-scoped connections only; a person's own connection does not
  count.

### D3 — stored read and live check

- `GET …/campaign-ops/clients/:orgId/setup` (`workspace:read`) reads stored state
  only, with no outside call.
- `POST …/setup/check` (`workspace:write`) is "check now". It is spaced 30 s per
  client on each instance (a 429 with `Retry-After`). Each check does what its own
  page's "check again" does:
  - **domain:** a pending or failed domain is re-verified by DNS, at most 3 per check.
    A **live** domain only has its TLS state refreshed and is never re-verified:
    `verifyDomain` can demote a live domain on a clean DNS answer, and a setup screen
    must not be what takes a site down.
  - **sender:** the sender domain's SPF and DMARC are looked up. A DNS outage reads
    `dns_unverifiable` and is never passed. DKIM is not checked, as the send-time
    guard does not check it either.
  - **integrations:** each connection is probed, at most 5. A probe that returns no
    usable credential reads `no_credential` and is never read as active.

### D4 — the live check never widens what a caller may do

Probing a connection is an admin act on the connections page: `authorizeManage`, which
requires `host:connections:manage` held **at** the client's org. The live context
carries the request, and the integrations check runs that same check before each probe.
A caller who would be refused there gets the stored status and a `probeSkipped` fact.
That fact is not a finding, so a healthy client does not turn into a warning. Domain
re-verification needs `workspace:write` on its own route, which the POST already
requires.

### D5 — the screen

A **Setup** section on the client's Operations page, above Reports. It shows:

- the five areas in order, with a status chip and the next step marked
  (`aria-current="step"`);
- each finding in words, in four languages (an unknown code still reads "needs
  attention");
- what was found (hostname, brand, last page view, sender, connection count);
- **Fix**, which sets the shell org to this client and opens the owning page, since
  each of those pages prefers the shell org;
- **Check now**, which shows the live answer, or says why it could not run (spacing,
  no edit access, failure) while keeping the last answer.

A failed read is said with a retry, and Campaign Ops off hides the section.

## Not done here

- **A live fetch of the client's site for the tracking snippet.** Arrived events are
  the stronger proof; a page that has the tag but no traffic is not "tracking".
- **DKIM.** Out of scope for the sender guard too; it needs the provider's own
  verification API per provider.
- **Setting things up inside the section.** Each area keeps one place where it is set
  up; the section links there.
- **Cross-instance spacing.** The 30 s spacing is per instance. A burst across
  instances costs a few extra DNS lookups and probes, each rate-limited at its own
  owner.

## Implementation record

| Phase | What | Where |
| --- | --- | --- |
| P1 | Seam, five owned checks, two routes, 30 s spacing, probe gate | `host/clientSetup.ts`, `features/{custom-domains,brand,analytics,email,connections}/clientSetupCheck.ts`, `features/campaign-ops/routes.ts` |
| P1 | Seam and check cases (order, all missing, all ok, partial, stale, off, throw, timeout, probe mapping) | `test/adr1246-p2-preflight-checks.test.ts` |
| P1 | Route cases (reader / writer / other org, spacing, probe gate) | `test/adr0943-team-tab.test.ts` |
| P1 | Cross-tenant rows for both routes | `test/adr1185-iso10-cross-tenant-routes.test.ts` |
| P2 | Setup section, mounted per client | `frontend/react/src/features/campaign-ops/ClientSetupSection.tsx`, `OperationsPage.tsx` |
| P2 | UI cases | `frontend/react/src/features/campaign-ops/__tests__/operationsPage.test.tsx` |

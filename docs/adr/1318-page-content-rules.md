# ADR 1318 — Page content rules: the right version for the right visitor

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: RTE-01 (R2), RTE-09 (R3), RTE-10 (R2). Supplies the signal list RTE-04 uses.
RTE-07 and RTE-08 are done and are reused.

## Context

The design's "Personalise" page wants ordered rules, first match wins: visitors from a named account
see a page with matching proof, phone visitors from emergency ads see the call button first, and
"everyone else, or data missing" gets the normal page. One in ten always gets the normal page so the
effect can be measured. Page content does not change by visitor today.

### Boundaries audit (`origin/main` at `f3d6e28813`, paths under `backend/typescript/src/`)

| Need | Existing owner | Verdict |
|---|---|---|
| Decide a version for a visitor and serve it | `features/publishing/publishingService.ts:262` `publicPageBySlug` | Extend. The one public page read |
| Time limit, failure and no-consent fallback | `publishingService.ts:54`, `:60`, `:300` | Reuse |
| Return to default at once | `host/experiments/serveDefaults.ts:72` | Reuse |
| Sticky share, exposure stamp, conversions, results | `host/experiments/`, `features/cms/experimentConversions.ts:55` | Reuse: see D1 |
| The alternative content | page versions, `features/cms/cmsService.ts:3167` `getVersion`; one-change versions (ADR-1290, #7282) | Reuse |
| Review of that content | `assertVariantSnapshotReviewed` in `features/cms/pageExperimentsService.ts` | Reuse |
| Visitor to contact | `features/analytics/identityLinkService.ts` `contactForSession` | Reuse |
| Segment rules | `features/crm/segmentsService.ts:262` `matchesFilter`, private | Export one single-contact function |
| Companies | `features/crm/entities/companies.ts` | Reuse |
| Next funnel step by tag | `features/funnels/funnelRouting.ts` | Stays. It chooses a step, not content |
| When an overlay opens | ADR 1324 D2, in the browser | Stays. It chooses a moment, not content |

**No new package, store, toggle or route family.** A content rule is a permanent, uneven, two-arm
split with an audience. The engine already stores, assigns, stamps, measures, audits and erases that.

## Decision

### D1 — A rule is an experiment row with `mode: 'route'`

```ts
Experiment.mode: 'decide' | 'optimize' | 'route'
Experiment.audience?: { all: Condition[] }   // 1 to 4, all must hold; route only
Experiment.order?: number                    // unique among a page's running rules
```

- Surface `cms.page` only. Two arms: `normal` (`ref: null`) and `rule` (a page version id).
- Weights are `keepPct` and `100 − keepPct`. `keepPct` is 5 to 50, default 10, and **cannot be 0**.
- The hypothesis and rationale fields are required as for any test: why this group needs other content.
- A `route` row has no plan, no epochs after launch and no verdict. It is refused by the promotion
  gates, `lockPlan` and `optimizeEpoch` with a typed 409. The experiments list excludes it unless
  `mode=route` is asked for.
- At most 10 running rules per page. "One running test per page" still holds for the other modes;
  `findRunningExperiment` ignores `route` rows.
- A running rule is not edited. Changing its audience, content or share stops it and starts a
  replacement, so results never mix two definitions. Only `order` changes in place, and it is audited.

### D2 — Serving

Inside `publicPageBySlug`, in the same time limit and `try`, after `servingDefaults` and consent:

1. Read this page's running rules in order. None: exactly today's path.
2. Evaluate conditions with `host/experiments/audience.ts`, a pure function over a context object. A
   signal that is missing, unknown or not permitted makes its condition **false**, never true.
3. First match: assign with the engine, serve, stamp with the experiment id. Stop.
4. No match: continue to the page's running test, else the published page.

- A match in the `normal` arm also stops. Letting it fall to the next rule would ruin the comparison.
- Rules come before the test, so the test covers "everyone else". Starting a rule while a Decide test
  runs on the page, or changing the order, is refused (409 `test_running`), because it changes who is
  in the test. A visitor who later matches a rule stays counted in the test arm they first saw.
- No visitor key or no analytics consent: published page, no rule. That includes device and source
  rules. They would be lawful without a profile, but could not be held steady or measured.
- Responses with a visitor key are already `private, no-store`.
- Search engines and link previews get the published page: the prerender path passes no visitor key.
  The canonical address does not change.
- Rules are read through a short in-process cache (10 s) that is skipped when `servingDefaults`
  turns on, since that is read first on every request.

### D3 — The closed list of signals

| Signal | Values | From | Consent |
|---|---|---|---|
| `source`, `medium`, `campaign` | exact text, up to 10 | `utm` tags of the visit, sent with the page request | analytics |
| `sourceType` | ad, email, search, social, other | derived from the tags on the server | analytics |
| `device` | mobile, tablet, desktop | `deviceClassOf`, server-read | analytics |
| `country`, `subdivision` | ISO codes | `visitorRegionOf`; unknown without the operator's header | analytics |
| `visitorType` | new, returning | the visitor key's earlier events | analytics |
| `accountLink` | a company | a code in the link, D5 | analytics |
| `account` | up to 50 companies | the linked contact's company, D5 | personalization |
| `segment` | one CRM segment | the linked contact, D4 | personalization |

- No city, postcode, coordinates, IP address, browser language, name, age, gender or free text.
- A new signal needs a change to this table and to the test that pins it.
- Tags come from the visitor's browser and can be forged. The worst outcome is seeing approved, public
  content, so a rule must never reveal private content. The editor says so.
- `ConsentPort` (`host/consentSeam.ts`) gains `visitorPurposeAllowed(tenantId, visitorKey, purpose, ctx)`.
  `personalization` maps to `marketing` in the consent feature. With no port registered it is false.
  It honours the token subject, the region default and erasure tombstones, as the analytics check does.

### D4 — Segments

`contactInSegment(tenantId, segment, contact)` is exported from `segmentsService.ts` and shares
`matchesFilter`; there is no full scan. The contact must belong to this client (`contact.orgId`), not be
merged away and not be erased. An unassigned contact never matches.

Only segments whose filters are all on the routing list may be used: `stage`, `company`,
`daysSinceCreated`, `daysSinceUpdated`, `emailClicks`, and custom fields an admin has marked "may choose
content". `propensity` and `lastTriageVariant` are refused, because they are guesses about a person.
A segment edited later is checked again at serve time and fails to the normal page; its rules show
"This segment now uses a field that can't choose content".

### D5 — Accounts and proof (RTE-09)

- **Account link.** A rule can mint one code per company: 128 random bits, stored hashed on the row,
  shown once, revocable. The link is `…?acct=<code>`. It names a company, not a person. The browser
  removes it from the address after reading it and keeps it with the visit's source.
- **Known contact.** The linked contact's company, resolved the way `convertService.ts` does: business
  email domain first, never a webmail domain, then exact name. Two candidates mean no match.
- Company lookup from an IP address is **not built**. It needs an outside data provider, a contract
  and a privacy review.
- Proof points are ordinary page content. They come from ADR 1308, so an unapproved
  or expired claim blocks the version as it blocks a page. A customer's name or logo needs that
  library's permission record.
- Account content must not state that the visitor was recognised. The editor warns; a person decides.

### D6 — No sensitive traits (RTE-10)

**First defence:** the list in D3 is closed, so there is no field to put a trait in.
**Second defence:** a check on free text an operator controls. `host/experiments/sensitiveTraits.ts`
holds names for health, disability, religion, ethnicity, nationality, politics, union membership, sex
life, orientation, gender identity, pregnancy, criminal record, financial hardship, age under 18, and
"guessed" scores. It runs over tag values, segment and custom-field names, and rule names, and refuses
with 400 `sensitive_signal`, naming the category.

- Applied on save to content rules, to the "may choose content" mark, and to **funnel rules**
  (`StepRule.when.utm`), which today accept any tag name. Funnel tag keys narrow to source, medium,
  campaign, term and content. A stored rule outside that keeps its row, stops matching, and is shown
  as needing attention.
- Word lists miss things and hit innocent words ("cancer research charity" as a client's campaign).
  An owner may record an exception with a reason. It is audited. There is no exception for a segment
  or custom field.
- The words ship in the four UI languages.

**Regular outcome check.** The hourly sweep, once a day per rule, compares the rule arm with the normal
arm inside each allowed group with at least 200 visitors per arm: device, country, new or returning. If
the always-valid range shows harm beyond 2 points in a group, the owner is notified and the rule is
marked. It does not stop by itself unless the client chose "stop" for broken splits.

**What this cannot show.** We hold no sensitive data, so we cannot measure outcomes by those traits.
The screen says "Checked by device, country and new or returning", and never "Fair" or "No bias".
Country can stand in for ethnicity; a country rule shows that caution and needs its reason filled in.

### D7 — What people see

`/campaign-studio/experiments?view=rules`: ordered rules with "Everyone else: normal page. Always."
fixed last. For each rule: matched visitors, share kept, conversion against the normal page with its
range, last check. "See as this audience" opens `PublicPreviewFrame` with a chosen context through an
authenticated preview; it writes no exposure. "Everyone back to normal" is the existing switch.

An explanation is available for any match (RTE-05): `GET …/experiments/:id/explain?…context` returns
each rule in order with matched, not matched or signal missing. It takes a context, never a person.

## Matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Package | `host/experiments/` (audience, traits), `features/experiments`, `features/cms`, `features/publishing`. None new |
| 2 | Toggle | Sub-toggle `experiments.content-rules`, OFF, in `extraToggleDefaults`. Needed so a client on experiments does not get audience-based content without choosing it |
| 3 | Workflow surface | `ctx.features.experiments.createDraft` accepts `mode: 'route'`. Launch stays a person's act |
| 4 | Node pack | `create-draft` input is additive. No new node |
| 5 | Model exchange | No model decides at serve time |
| 6 | Agent pack | The CRO Analyst may propose a rule as a draft, through the ADR 0949 addition (surfaces api and ai ideas) |
| 7 | Public surface | The existing page read, with visit tags added to its query |
| 8 | RBAC | Read `workspace:read`; draft and stop `workspace:write`; start and reorder `host:members:manage`, the page-publish tier. Uniform 404 |
| 9 | Replay and fork | Serving is not a run. Assignment is pure over the row and the visitor key. A fork never starts a rule |
| 10 | Frontend | Rules view, editor, preview by audience, result line, explanation |

**RFC verdict:** none. Host-extension routes only; no event, capability or endpoint on the wire.

**Tenancy, erasure, export, audit.** Every lookup carries tenant and org. Rules name companies and
segments, never people. Exposures ride analytics events, already erased and exported by visitor key. An
erased contact loses its link, so the visitor gets the normal page at once. Start, stop, reorder and
exceptions go to the audit chain. The catalog entry of `experiments:experiment` is regenerated for the
new fields; deleting a segment or company with a running rule is refused, naming it.

## Alternatives weighed

- **A new `personalization` feature with its own rule store.** It would need its own assignment, share,
  exposure, results and rollback: a second engine. Rejected.
- **Rules inside the page document.** They would be versioned and reviewed with copy, and an emergency
  stop would need a page publish. Rejected.
- **Choosing in the browser.** All versions would be sent to everyone, and content would flicker.
- **Widening `funnelRouting.ts`.** It is deliberately stateless and picks steps.

## Phases, one PR each

| Phase | Scope and files | Accept when | Test to extend, and the break it must catch |
|---|---|---|---|
| P1 | D1 to D3 for `source` to `visitorType`, D6 first two defences, funnel keys. `types.ts`, `audience.ts`, `sensitiveTraits.ts`, `experimentsService.ts`, `pageExperimentsService.ts`, `publishingService.ts`, `funnelsService.ts`, `siteClient.ts` | First match wins; every missing signal, timeout, refusal of consent and the default switch give the published page; 10% stay normal | `cms-page-experiments`, `publishing-route`, `funnels-phase2`. Break: treat a missing signal as a match |
| P2 | D7 screen, preview, explanation | Order can be changed by keyboard; preview writes no exposure | FE `experimentsCreate`, `adr1185-iso10-cross-tenant-routes`. Break: stamp a preview |
| P3 | D4, D5, consent method | No personalization consent, another client's contact, a merged or erased contact and an ambiguous company all give the normal page | `crm-segments`, `core-shrink-consent-seam`, `adr0860-visitor-consent`. Break: drop the `orgId` check |
| P4 | D6 regular check, notices | Seeded harm in one group notifies once; small groups say "too few" | `adr0949-p2b-surface`. Break: remove the 200 minimum |

**Dependencies and overlaps.** #7282 for one-change versions. adr-pages and adr-forms edit
`publishingService.ts`, `funnelsService.ts` and `site/`. adr-crm owns segments. On a client's own domain
rules need the serving path in the ADR 0949 addition (surfaces api and ai ideas) D24.

## Open questions, with the default taken

1. **Trait list.** Default: the categories in D6. A lawyer should review them; the closed signal list
   holds until then, so building does not wait.
2. Country rules. Default: allowed, with the caution and a required reason.
3. Kept share. Default 10%, never below 5%.
4. Should device rules work without consent? Default no, until legal review says otherwise.

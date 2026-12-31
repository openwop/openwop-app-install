# ADR 1315 — Redirect management and a public address for every workspace

Status: Accepted (2026-12-22, user direction: build all planned work). P3 will be built dark; turning it
on needs a domain only the user can buy.

Requirements: PAG-08 (R2), the address part of PAG-07 (R1).

## Context

- **Certificates are done.** ADR 0906 is implemented and live: a verified domain gets its
  certificate from the provider port (`host/edgeCertificates/config.ts:35`). The plan's "automatic
  certificates" gap is stale for this deployment; another deployment sets the same variables.
- **Forms, sitemap and robots on a domain are done** (`middleware/customDomain.ts` `documentRewrite`,
  `formPostRewrite`).
- **Funnels on a domain are not.** That is ADR 0948 P6b, blocked on 0906 when written and no longer
  blocked. The funnels area owns it.
- **Redirects** exist only as a side effect of renaming a live page (`cmsService.ts:2951`
  `Redirect`). The old address answers 200 with the new page's content
  (`cmsService.ts:4202` `getPublishedBySlug`), not a redirect.
- **A workspace with no domain** has only a JSON address (`publishingService.ts:909`
  `publicPageUrl`). ADR 1015 rejected serving tenant pages on the platform origin: an escaping bug
  there is an account takeover, and tenants could phish on our name. That stands.

### Boundaries audit

| Need | Existing owner, reused | Verdict |
|---|---|---|
| Redirect rows | `features/cms/cmsService.ts:3029` store `cms:redirect` | Extend. No new store |
| Serving on a bound host | `middleware/customDomain.ts`, `host/boundSite.ts` | Extend by a port |
| Host to org | `host/customDomains.ts:519` `resolveCustomHost`, `:37` `CustomDomain` | Extend the row |
| Page address on a domain | `publishing/publishingService.ts:901` `customDomainPageUrl` | As is |
| Audit | `cmsService.ts:3436` `recordCmsAction` | As is |

## Decision

### D1 — One redirect store, two kinds

```ts
interface Redirect {
  redirectId; tenantId; orgId; createdAt;
  fromSlug: string; toSlug: string;          // kind 'slug' (absent kind = slug, every existing row)
  kind?: 'slug' | 'path';
  fromPath?: string;                         // '/contracts', normalised, no query or fragment
  target?: { page: string } | { path: string } | { url: string };
  status?: 301 | 302;                        // default 301
  createdBy?: string;
}
```

A page target stores the page id, so a later rename cannot break it. At most 500 rows an org. The
store gains its tenant index, because today a miss scans every tenant's rows.

### D2 — Rules on write

- `fromPath` may not be a path a live page or a reserved document serves (`/`, `/robots.txt`,
  `/sitemap.xml`, the asset and host prefixes).
- A chain is flattened when saved, and a loop is refused. Serving therefore follows one hop.
- `url` must be `https`, with no credentials. Adding one to another host needs
  `host:members:manage`, and is refused while the approval gate is on, because it moves visitors
  off the client's site with no review. A live domain of the same org is not "another host".

### D3 — Real redirects on a customer host

On a bound host, a renamed page's old address and a matching `fromPath` answer 301 or 302 with
`Location`, keeping the visitor's query string so campaign tags survive. A path redirect is looked
up only when no document matched. Core cannot import `cms`, so `cms` registers a resolver in
`host/siteRedirects.ts` (the `host/publicFormPort.ts` shape). Results are cached 60 s per org with a
bounded map. A redirect is charged as a served request and a miss as a miss, so the existing prober
limit still holds. If the lookup fails, the answer is today's 404.

`Cache-Control` is `public, max-age=300` for both, so a mistaken 301 can be corrected.
The JSON read keeps `redirectedFrom`, which the SPA uses.

### D4 — A shared sites domain, off until configured

`OPENWOP_SITES_DOMAIN` names a **separate registrable domain** used for nothing else. When set, an
org may claim `<label>.<sites domain>` as a `CustomDomain` row with `source: 'sites'`. It is live
without a TXT record because the operator owns the zone, and everything after that is the existing
bound-host path: org pinning, prerender, forms, runtime, consent, limits.

Boot refuses the setting when its registrable domain equals the platform origin's or a CORS
origin's. That comparison is the platform-sibling rule of ADR 1046 D7; it lives once, in
`host/customDomains.ts`.

- Labels: 3 to 40 characters, unique, a reserved list (brand, login, pay, support, admin, mail and
  similar), no punycode. One per org; changing it frees the old one after 90 days.
- Anonymous tenants are refused, as `addDomain` refuses them now.
- Pages there are `noindex` until the org has a real domain, or an operator lifts it.
- Custom code (ADR 1046 P4) is refused there.
- An operator can suspend a label at once (superadmin, audited), and each page carries a "Report
  this page" link that notifies operators through the existing notification service.
- No response on a bound host may set a cookie. P3 proves this with a test over every path the host
  serves (`authMiddleware` still runs after the domain guard, so it is not assumed here).

`publicPageUrl` then prefers a live custom domain, then the sites address, then the JSON read.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `features/cms` (rows, routes), `features/custom-domains` (label claim), two host seams |
| 2 | Toggle | None new. `custom-domains` gates labels; redirects are part of always-on CMS |
| 3–6 | Surface, nodes, chat, agents | None. Address changes are a person's action |
| 7 | Public surface | Bound hosts only. Org comes from the host. Uniform 404 |
| 8 | RBAC | Read `workspace:read`; every write `host:members:manage`; org-checked ids |
| 9 | Replay | No run reads or writes these |
| 10 | Frontend | Pages screen "Addresses" panel and the existing Domains page; four locales |

**RFC verdict:** none. The version header is already stripped on customer hosts.

**Privacy and erasure.** `createdBy` on a redirect is new personal data: add it to the data catalog
entry, `eraseCmsSubject` and `exportCmsSubject`. `cms:redirect` moves from "not subject keyed" to
"eraser" (`subject-erasure-feature-stores.test.ts`). Missed paths are not logged, because an old
link can hold a personal token.

## Alternatives

- **A platform route such as `/site/:org/:slug`.** Rejected by ADR 1015; unchanged.
- **Redirects in the domain row.** Rejected: they belong to the content, and one org has many hosts.
- **Pattern redirects with wildcards.** Not built. Add when someone needs more than 500.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | Row, index, service rules, routes `GET/POST/PATCH/DELETE …/cms/orgs/:org/redirects`, erasure | Loop, reserved path and gated outside target refused | `cms-route.test.ts`, `cms-erasure.test.ts`, `custom-domains.test.ts`. Drop the loop check: red |
| P2 | `host/siteRedirects.ts`, 301 on bound hosts, Addresses panel, offer a redirect when a live page is deleted or unpublished | An old address answers 301 with its query kept; another org's rule never applies | `custom-domains.test.ts`, `custom-domain-rate-buckets.test.ts`, `CmsPage.test.tsx`. Look up without the org: red |
| P3 | Sites domain: setting, boot refusal, labels, suspend, report, `publicPageUrl` order | Off: byte-identical. On: a page serves at its label; a sibling domain stops boot; no `Set-Cookie` on any served path | `custom-domains.test.ts`, `custom-domain-fail-closed.test.ts`, `custom-domain-canonical.test.ts`. Allow a sibling: red |

## Dependencies and overlaps

- ADR 0948 P6b (funnels area) and the ADR 0653 addition edit `documentRewrite`: land the 0653 prefix table first
  if both are open, then P2 after it.
- the ADR 1046 addition reuses the sibling-domain rule from P3; whichever lands first writes it.

## Open questions (defaults chosen)

1. **User decision:** buy a separate domain for shared sites, add its wildcard DNS record and
   certificate, and submit it to the Public Suffix List. **Default: leave the setting unset**; a
   workspace without a domain keeps using preview links and is told to connect one.
2. Live provider test for certificates (outside account)? **Already observed under ADR 0906 P4.**

## Corrections from building P1 (2026-12-22, PR #7305)

- `recordCmsAction` needs a page, so it cannot be reused as is. A redirect writes its own audit row in the same form.
- `/pricing` and `/p/<slug>` can be redirected when no live page is there. So P2 looks a redirect up after the page lookup
  finds nothing, not only when the path is unknown.
- Two admins adding opposite redirects at the same moment can each pass the loop check. P2 never redirects a request to its
  own address, and stops after one hop.

## Record: P2, the serving half (2026-12-25)

Built: `host/siteRedirects.ts` (the port), `redirectService.ts` `siteRedirectOf` (the stored rules, one read per
org a minute), the 301 for a renamed page and the lookup after "no page here" in `publishing/routes.ts`, and the
lookup for addresses the host does not serve in `middleware/customDomain.ts`. The query a visitor came with is
kept; a target with a query of its own keeps that one where both name the same key.

Choices made while building:

- A renamed page's old address is read from the page lookup itself (`redirectedFrom`), so it costs nothing extra.
- The rule is matched from the cached list, the request is charged, and only then is the target page read, so an
  over-limit visitor costs no page read. A failed read of the rules is kept for five seconds.
- A rule to another site is ignored when that address has since become this one (the domain was added here later).
- An address with a rule is charged as served even when the target turns out not to be live. D3 says a miss
  is charged as a miss; the rule is known before the charge and the page only after it. It costs that visitor's
  own share and the site's total, never another visitor's.
- **Known limit:** the same-address check covers one rule. Two rules that lead to each other after a domain is
  added here later still loop. Checking the saved rules when a domain is claimed would close it.
- With an address for each language (ADR 1370 D5), a renamed page answers with its address in the reader's
  language. A saved rule covers every language and leads to the page's own address, which every page has.
- A redirect to a page that is no longer live answers 404 at the old address, not a hop to another 404.
- A form posted to a renamed page's old address is still taken there: a redirect would lose the answers.
- A rule changed in the editor is seen by visitors within a minute on each server.

Still open in P2: the Addresses panel, and the offer to redirect when a live page is deleted or unpublished.

## Record: P2, the screen half (2026-12-25, ADR 1377 item 6)

Built: a Redirects screen at `/cms/redirects` (list, search, add, change, remove, download, load from a file) over
the same stored rules, and the offer to redirect when a live page is deleted or unpublished. The code is
`redirectService.ts`, `redirectImport.ts`, `redirectRoutes.ts` and `RedirectsPage.tsx`.

- A file is loaded in two steps. The first answers what each line would do and a `plan`; the second applies it only
  with that `plan`, so a list that changed in between is refused instead of half applied.
- Loops are refused when a rule is saved. A rule that leads to another rule is saved straight to the end of the chain.
- *Correction of the known limit above:* two rules that lead to each other after a domain is added here later are now
  shown on the screen as a loop. They are not removed by themselves.
- *Correction (2026-12-26):* a saved redirect from an address the shared pages host does not serve (`/team`,
  `/prices.html`) answered 404 there, while a custom domain sent the visitor on. A run in the real app found it.
  `pagesHostRedirect` in `middleware/customDomain.ts` now answers it.
- *Added (2026-12-27):* there it spends the page limit of that one organization, as on a custom domain, before the page
  it leads to is read. Over the limit the visitor gets the short "very busy" page (ADR 0295).
- *Decided (2026-12-27):* on the shared address only a page address (`/p/x`, `/blog/x`) may lead to another website, as
  before `pagesHostRedirect`. From any path, a free workspace could send visitors anywhere under the operator's name.
  Leading to the organization's own live domain is allowed. The guard decides (`leavesSharedHost`); saving and the file
  preview refuse it with a reason when the site has no live domain of its own, and a stored one is marked in the list.
  With a domain that is still being set up they are saved and marked: a site that moves loads its old addresses first.
- *Correction (2026-12-26, second review):* a site also serves `/p/x` at `/es/p/x`, so a redirect between the two went
  round for ever. Saving and serving now ask one lookup (`ruleAt`): the address as written, then without its language,
  then either whatever its capital letters. Two rules two people save at the same moment are both kept, shown as a loop
  and not served.
- A file's first line that names columns is shown as skipped, and a quote that is never closed is refused by its line.
- *Added (2026-12-26, third review):* "Works" is said only while an address serves the site (`siteServing.ts`: a live
  domain with its certificate, or the shared pages host). Otherwise the screen names the missing step.
- An address of a live page in another language of the site (`/es/p/about`) is refused like the page's own, and a saved
  one is marked as not used. Without that language, or for a page that holds it back, it can be redirected.
- In a file, a blank type keeps what a saved redirect has. The preview shows each type and what changes. The separator
  is the one that fits most lines. A file that is not UTF-8 is read as Windows-1252, or by its UTF-16 mark, and one
  with lost letters (U+FFFD) is refused by its line.
- `/Old` and `/old` are one address, so only one can be saved, by two people at once too.
- Capital letters do not matter in a saved old address. They still do in the old address of a renamed page, which the
  page lookup answers.
- *Added (2026-12-26, fifth review):* a whole address pasted into the form is cut to its path only when it is one of
  this site's own addresses, in use or not. Any other is named and left as pasted, and as a target the form offers
  "Another website". A file already worked this way for old addresses.

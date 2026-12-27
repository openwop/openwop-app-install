# ADR 1349 — the pages host: a page address for a workspace with no domain

Status: implemented (host code; not yet switched on — see "Turning it on")

Campaign Studio requirement **PAG-07** ("a public page address for ordinary
workspaces"). Builds on ADR 0295 / 0391 (custom domains), ADR 0384 (prerender),
ADR 1015 (visitor runtime) and ADR 1280 (PAG-07's version and rollback half).

## Context

A published page of an ordinary workspace had no address a visitor could open.
`publicPageUrl` (`features/publishing/publishingService.ts`) returns the JSON read
`/host/openwop-app/public/<orgId>/pages/<slug>` for every workspace except the
deployment's own site org, and the Publishing page's "Copy public URL" copied
exactly that. Only a workspace with a verified custom domain had real pages.

Serving every workspace's pages as HTML on the app's own origin would host
customer content under the platform's name, next to the signed-in app. That is a
phishing route, the same reason both paid storefront listing lanes need approval
(ADR 0385 / 0877).

## Decision (user, 2026-12-22)

The user chose **a separate pages host, with guards**, over a path on the app's
origin and over "custom domain only".

- **D1 — a host of its own.** `OPENWOP_PAGES_HOST` (e.g. `pages.openwop.dev`)
  serves `https://<host>/<orgId>/…` with the same document paths a custom domain
  serves (`/`, `/p/:slug`, `/pricing`, `/blog`, `/blog/:slug`) and the same form
  posts, pinned to the org in the first path segment. The session cookie is
  host-only (`middleware/cookieSession.ts` sets no `Domain`), so customer content
  there never receives or rides a signed-in user's session. The app, sign-in, the
  API and every non-public path answer 404 on this host — the guard runs before
  auth, in `middleware/customDomain.ts`, before the custom-domain lookup, so even a
  store fault cannot open the app on it.
- **D2 — signed-up workspaces only.** An org whose tenant is an anonymous trial
  (`anon:`) is never served (`pagesHostTenantFor`). An owner whose public runtime
  lapsed (ADR 0820, off unless configured) is not served either.
- **D3 — hidden from search engines.** Every answer on the host, 404s included,
  carries `X-Robots-Tag: noindex, nofollow`. Sitemaps and robots files are not
  served there. A workspace that connects a live custom domain is **redirected**
  (308, query kept) to that domain for every page, so its pages are indexed under
  its own name and never on the shared host.
- **D4 — a report link on every page.** Each page gets a "Report this page" link
  (en/fr/es/pt) to `OPENWOP_PAGES_HOST_REPORT` (an `https:` URL, given `?page=<url>`,
  or a `mailto:` address, given a subject naming the page). **The host serves
  nothing without a report address**: a configured host with no valid report
  address answers 404 everywhere, so no page can go out without the link.
- **D5 — no workspace can own the host.** `addDomain` refuses the pages host and
  any name under it.
- **D6 — the address the app shows.** The SEO read
  (`GET …/publishing/orgs/:orgId/pages/:pageId/seo`) now also returns `address`:
  the live custom domain's URL when there is one, else the pages-host URL when the
  host is on and the workspace may use it, else `null`. The Publishing page copies
  that address ("Copy page address") or says "No page address yet. Connect a domain
  to get one." It never copies the JSON read again.

## How a page is served under a prefix

The renderer was written for a site root. Under `/<orgId>`:

- `boundSiteOrigin(res)` includes the prefix (`BoundSite.pathPrefix`), so the
  canonical, `og:url`, JSON-LD site URLs, breadcrumbs and the blog index canonical
  all name `https://<host>/<orgId>/…` with no change to their builders.
- `finishPagesHostHtml` (`host/pagesHost.ts`) adds the prefix to root-relative
  `href` and `data-owp-privacy` attributes (author links such as `/p/pricing`, the
  blog index's post links, the privacy link) — never to `//…` or to the vendor API
  paths — and puts the report link before `</body>`. It runs in
  `sendPrerenderHtml`, the one sender of page and blog documents.
- The visitor runtime reads `data-owp-base` from its own tag and strips the prefix
  before it names a page (heat maps) or reports a path (pageviews), so analytics
  see `/p/offer`, not `/<orgId>/p/offer`.
- Rate limits are the custom-domain ones, charged per `(host, org)`, so one busy
  workspace cannot spend the others' budget.

## Review follow-up (2026-12-22, independent security review)

No path reached the signed-in app or another org's private data. Three defects
were fixed in the same PR:

- **R1 — the runtime lane admitted too much.** The `/host/…` arm admitted every
  org-pinned public route, so `…/public/<org>/prerender/<slug>` served a page with
  no redirect to the org's live domain, and sitemaps, robots files, podcast pages
  and the storefront were served too. It now admits only the visitor runtime's own
  calls: its files (`…/public/<org>/_rt/<file>`) and the consent and analytics
  lanes.
- **R2 — no operator takedown.** `OPENWOP_PAGES_HOST_BLOCKED` (comma-separated org
  or tenant ids) stops a workspace's pages on the next request, with no write as
  the tenant. "Disabling the workspace" did not exist as a mechanism.
- **R3 — `noindex` was missing on answers made before the guard** (a malformed
  body's 400, a preflight, a retired `/v1` path). `pagesHostRobotsHeader` is
  mounted right after the first `app.use`.
- **R4 (risk, acted on) — third-party script on a shared origin.** A workspace's
  advertising tag origins are never added to the CSP on the pages host, and the
  pixel lane is not admitted there, so one workspace's Google tag cannot run on the
  origin all workspaces share.

## Alternatives weighed

- **A path on the app's origin** (`app.openwop.dev/s/<org>/…`): no DNS work, but
  customer content shares the app's origin, so a future gap in content cleaning
  (or PAG-11's custom code block) could reach signed-in users' sessions. Rejected
  by the user.
- **Custom domain only:** safest and least work, but a workspace must buy and
  verify a domain before any page can be visited. Rejected by the user.
- **A subdomain per workspace** (`<org>.pages.openwop.dev`): the strongest
  isolation (separate origins, so visitor storage cannot be shared), but it needs
  a wildcard certificate and wildcard DNS. Kept as the upgrade path; the path
  prefix needs one certificate and one record.

## Limits (recorded, not hidden)

- All workspaces share one origin on the pages host, so browser storage (consent
  choices, visitor keys) is keyed by org but lives in one origin, and a link from
  one workspace's page to another's reads as an internal referrer. The per-workspace
  subdomain above removes both.
- Podcast pages are not served on the pages host (their builders write links
  without the prefix). A workspace with a podcast still needs a custom domain.
- The report link sends reports to the operator's address; there is no in-app
  report queue or takedown screen yet. Takedown today is unpublishing the page or
  disabling the workspace.
- The page itself keeps its `<meta name="robots" content="index, follow">`; the
  header `X-Robots-Tag: noindex` overrides it (crawlers apply the most restrictive).

## Turning it on (a production change — ask the user first)

Not done by this ADR. On `openwop-dev` it needs, with the user's yes:

1. **A host on a separate registrable domain** (e.g. `openwop-pages.dev`, not
   `pages.openwop.dev`). A page on a subdomain of the app's domain can set cookies
   for the parent domain (cookie tossing) if script ever runs there. The CSP blocks
   inline and third-party script today, but the separation should not rest on it.
2. A DNS record and a Cloud Run domain mapping (or the existing custom-domain load
   balancer) that passes the real `Host` header. **Never Firebase Hosting:** it
   forwards `Host: *.run.app`, the guard would never see the pages host, and the
   full app would answer under its name.
3. `scripts/update-env.sh OPENWOP_PAGES_HOST=<host> OPENWOP_PAGES_HOST_REPORT=<https URL or mailto:>`.
4. The host must NOT be added to `OPENWOP_CORS_ORIGINS` (it would gain credentialed
   CORS to the app).

Takedown: `scripts/update-env.sh OPENWOP_PAGES_HOST_BLOCKED=<org or tenant ids>`.
After a workspace's custom domain stops serving, the pages host keeps redirecting
to it for up to a minute (the domain read is cached).

## Verification

| What | Where | Witness (break → red) |
|---|---|---|
| D1 prefix, address, report link, prefixed links | `test/custom-domain-canonical.test.ts` "the pages host" case 1 | no prefix on origin, no link rewrite, no footer, no noindex |
| D1/D3 only published pages; no sitemap; report address required; D2 anon refused | case 2 | sitemap admitted, no report check, no anon refusal |
| D3 redirect to a live domain; D6 address | case 3 | no redirect, address is JSON, address ignores domain |
| D5 host cannot be bound | case 4 | bind allowed |
| Runtime strips the prefix | `frontend/react/src/site-runtime/__tests__/siteRuntime.test.tsx` | raw path in beacon or heat, base not set or not read |
| App copies the address, or says there is none | `frontend/react/src/features/publishing/__tests__/systemSiteScope.test.tsx` case 4 | copies the slug, no empty state |

| R1–R3 runtime lane, block list, early `noindex` | `test/custom-domain-canonical.test.ts` case 2 | runtime lane open, no block list, robots header unmounted |

20 breaks, all red; each restored and re-checked. Not witnessed: the block list
by TENANT id (only by org id), and R4's CSP branch (it needs the runtime bundle,
which the test image does not build).

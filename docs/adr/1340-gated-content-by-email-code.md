# ADR 1340 — Members-only pages and files, opened with an email code

Status: Accepted (2026-12-22, user direction: build all planned work)
Requirement: ENG-06 (R3)
Extends: ADR 0177 and 0875 (commerce orders), ADR 0279 (product subscriptions), ADR 1141 (email codes)
Paths are under `backend/typescript/src/` unless they start with another top folder.

## Context

Everything published is public. A digital product delivers a file with a use limit, but no
page can be kept for buyers, and a refund does not take access away. The requirement was
marked as needing a decision about visitor accounts. This ADR takes the smallest one.

| Need | Existing owner | Use |
|---|---|---|
| Proof that a visitor owns an address | One-time codes, `issueCode` and `checkCode` (`features/sharing/verificationStore.ts:96`) with `CODE_TTL_MS`, `MAX_ATTEMPTS` | Reuse the mechanism |
| Code email | `shareCodeMail.ts` and `sendTransactional` | New kind |
| Who bought | `registerOrderPaidObserver`, `registerOrderRefundObserver` (`features/commerce/commerceService.ts:1918`). Neither has a consumer today | First consumer |
| Recurring payment | `ProductSubscription`, `cancelSubscription`, `runSubscriptionCycle` (`features/commerce/subscriptions.ts`) | Read its state |
| Page delivery | `publicPageBySlug` (`features/publishing/publishingService.ts:262`) and its Markdown, no-script, sitemap, feed and search outputs | One access check |
| Files | Media assets with signed addresses (ADR 1122) | Short-lived address |

## Decision

### D1. Access levels and grants live in commerce

A new store, `commerce:access-grant`. No existing store can hold it. An order is a money
record that must not change after payment. A subscription covers only repeat purchases. A
share link is one secret for one item and cannot say "this person may read these pages".

```ts
interface AccessGrant {
  grantId; tenantId; orgId; levelId;
  subject: { contactId?: string; emailHash: string };
  source: { kind: 'order' | 'subscription' | 'staff'; id: string };
  startsAt; endsAt?; revokedAt?; revokedReason?: 'refund' | 'canceled' | 'staff' | 'expired';
  createdBy; createdAt; updatedAt;
}
```

A level is a field on a product, `accessLevel?: { id; name; days?: number }`. So a level is
always something that can be bought or given, and there is no separate catalogue.
`grantId` is derived from the source id, line and level, so a repeated payment notice changes
nothing.

### D2. Payment gives access and a refund removes it

- The paid observer creates the grant. Only a really paid order counts: an order with
  settlement `demo` gives a grant marked as a test, which opens pages only in preview.
- The refund observer revokes on a full refund. A partial refund of the line that carried
  the level revokes too. Any other partial refund changes nothing and tells staff.
- A lost dispute is treated as a refund. An open dispute does not revoke.
- A cancelled subscription ends at the end of the paid period, not at once. A failed renewal
  keeps access for seven days.
- Observers are best effort, so an hourly repair pass compares recent paid and refunded
  orders with grants. **When order state cannot be read, a new visitor is refused and an
  existing session continues for at most one hour.**
- Staff can give or remove access with a reason, which is audited.

### D3. Sign-in is an email code, with no password and no account

`POST …/public/:orgId/access/code` takes an email. It always answers the same way, whether
or not the address has access. When it does, a six-digit code is sent. Checking it sets a
cookie that is first-party, `HttpOnly`, `Secure`, `SameSite=Lax`, limited to the client's
site and valid for 24 hours. The cookie holds a random session id. The server stores only
its hash, with the grant's email hash.

This is not a user of the app. The session carries no workspace scope and is never accepted
by an app route. Codes are limited per address, per IP and per client.

`verificationStore.ts` is keyed by a share link's hash. P1 moves its code logic into
`host/emailCode.ts`, keyed by a purpose and a subject, and sharing uses it unchanged.

### D4. Gated pages

`Page.access?: { levels: string[]; preview: 'title' | 'first-section' }`.

- `publicPageBySlug` is the one reader, and it applies the check. Without access it returns
  the title, the description and the allowed preview with `gated: true`, never the hidden
  sections. The Markdown page, no-script page, feed, search and the copy given to AI crawlers
  use the same reader, so none can leak the text.
- A gated answer is `Cache-Control: private, no-store`. The sitemap lists the page by title.
- A search engine sees the preview, not the full text.
- Setting a page to gated removes any public copies held in caches.
- A file in a gated page is given as a signed address that lasts ten minutes, minted after
  the check. An asset that is also used on a public page stays public, and the editor says so.
- Gated pages do not enter experiments or session recording in this version.

### D5. What the member sees

`/my-access` on the client's site lists what the address can open, until when, and a link to
the order. Cancelling a subscription uses the existing order link. There is no profile, no
community and no comments.

## Matrix

| Row | Answer |
|---|---|
| Feature-package | `features/commerce` (grants), `features/cms` and `features/publishing` (the check) |
| Toggle + admin UI | New sub-toggle `commerce.gated-content`, off, tenant. It must be separate: turning on a shop must not add visitor sign-in to a site |
| Workflow surface | Events `host.commerce.access.granted` and `.revoked` can start a journey |
| Node pack | None. A node must not give access, because a prompt could then give away paid work |
| AI-chat / envelopes | None. Visitor chat never answers from gated pages |
| Agent pack | None |
| Public surface | Three routes under the client's public prefix |
| RBAC + isolation | Staff grants need `workspace:write`. A session is bound to one client and refused on another |
| Replay / fork | No run involvement |
| Frontend | Page settings, product form, member page, buyer list on the product |

**RFC verdict:** host-only. No wire change.

**Erasure and export.** Erasing a person deletes sessions and codes at once. The grant keeps
level, dates and source id, with the email hash and contact removed. Access therefore ends,
and the screen says so before staff confirm the erasure. The exporter lists levels and dates.

## Alternatives rejected

- **Passwords or social sign-in for visitors.** More data to protect and no added value here.
- **App accounts for buyers.** A buyer must never be a member of the client's workspace.
- **Secret links.** They are passed on, and cannot follow a refund.
- **Hiding content in the browser.** The text would still be delivered.

## Phases

| Phase | One PR | Files | Done when | Extend | Sabotage |
|---|---|---|---|---|---|
| P1 | D1, D2: grants from orders | `commerce/accessGrants.ts`, `commerceService.ts` (product field), `feature.ts` | Two paid notices make one grant. A refund revokes. The repair pass fixes a missed notice | `order-concurrent-writes.test.ts`, `subscription-recurrence.test.ts` | Do nothing on refund |
| P2 | D3: codes and sessions | `host/emailCode.ts`, `sharing/verificationStore.ts`, `commerce/accessRoutes.ts` | The answer is the same for a known and an unknown address. The cookie is refused by app routes | `adr1141-share-link-recipient-verification.test.ts` | Answer 404 for an unknown address |
| P3 | D4: gated pages and files | `cms/cmsService.ts`, `publishing/{publishingService,routes}.ts`, page settings | Hidden text is absent from the page, Markdown, no-script page, feed and search | `adr1015-site-runtime.test.ts` | Check only in the page route |
| P4 | D5: member page, staff grants, screens | frontend, `accessRoutes.ts` | Staff give and remove access with a reason | commerce screen tests | Skip the audit entry |

**Dependencies and overlaps.** Area commerce edits `commerceService.ts` and
`subscriptions.ts`; P1 adds one module and two registrations to keep the overlap small. Cancellation and failed
renewal states come from ADR 1328; P1 reads them and changes none.
P3 edits `publicPageBySlug`, which area pages also changes.

## Decision for the user

Selling membership makes the client responsible for clear renewal and cancellation terms.
The product form requires them before a level with a subscription can go on sale.

## Open questions, with the default taken

1. Do visitors need accounts? Default: no, an email code.
2. How long does a session last? Default: 24 hours.
3. Is access lost at once on cancellation? Default: no, at the end of the paid period.

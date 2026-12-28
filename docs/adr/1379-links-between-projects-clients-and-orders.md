# ADR 1379 — Links between a project, its client, and its quotes, orders and tasks

**Status:** Accepted, 2026-12-27 · D1–D3 implemented with this ADR · D4 not started
**Issue:** openwop-app#7217 (CasaVoga CV-0222 D7)
**Surfaces:** `host/crmLinks.ts`, `features/projects`, `features/crm`, `host/kanbanService.ts`, `routes/kanban.ts`, `features/commerce`, `features/media`
**Depends on:** 0046 (project subject) · 0283 (CRM record lifecycle) · 0839 (project delete) · 1256 (contacts per client)
**Wire:** none. Host-extension routes only.

## Context

A firm's client, the client's project, and that project's quotes, orders and tasks are all
records here, but few could name each other. An adopter kept its own link rows, and no
screen of ours could use them.

## Decision

**D1. A project's CRM links.** `related: { kind: 'contact' | 'company' | 'deal', id }[]` on a
project, at most 50, sent whole on `PATCH /projects/:id` (`null` clears it).

- A new link must name a record of the project's own org that the caller can see. A contact
  that no client owns also counts. A merged-away record does not. Every refusal is the same
  400, so it does not say whether the record exists.
- A link the project already has is not checked again, so a list keeps saving for someone who
  cannot see every record on it.
- `projects` and the board do not import `crm`. `crm` registers the check
  (`registerCrmLinkCheck`); with no `crm` in the build every link is refused.

**D2. A card's CRM link.** `crmRef: { kind, id }` on a kanban card, set on create or `PATCH`
by someone who may write the board, under the same rule. A project board's card belongs to
the project's org. Any other board's belongs to the workspace itself.

For D1 and D2, deleting the record drops the link and keeps the project or card. Merging it
moves the link to the surviving record, stamped `mergedFrom`, and undoing the merge moves it
back. Limit: if the row already linked both records, the merge leaves one link, and undoing
the merge does not bring the second back. After two merges in a row, undoing both does not
restore the first link, because only the last `mergedFrom` is kept. A contact later given to
another client stays linked by id; opening it still follows that client's own access rules.

**D3. A project on quotes, orders and media usage.**

- `projectId` on a quote (create, `PATCH`) and on an order (create, `PUT …/orders/:id/project`).
  It must be a project of the store's org that the caller can open. An accepted quote passes
  it to its order. Filing a sent quote under a project does not return it to draft.
- Deleting the project keeps `projectId` on both: they are records of what was sold.
- Anyone who may read the org's orders sees the id, also for a private project. It is an
  opaque id; the project itself still answers 404 to them.
- `'project'` is a `MediaUsageRefKind`, so a feature can record "used by this project". Those
  rows go when the project is deleted.
- **Documents needed nothing.** A document can already be owned by a project
  (`ownerSubject: { kind: 'project', id }`), and the list filters by it.

**D4. A feature's own fields on our records** (`ext: { '<featureId>': … }`). Not built here.
It needs its own rules for validation, size, erasure and export.

## Alternatives

- **`contact`, `company` and `deal` as subject kinds.** A subject owns boards, memory and
  schedules. These links need none of that.
- **Filter orders by project.** Left out: orders are read through an index by date and status,
  and a scan would not page. Add an index family when a screen needs it.

## Not done

No screen shows these links yet. The fields and rules are for adopters first.

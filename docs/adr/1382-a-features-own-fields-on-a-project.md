# ADR 1382 — A feature's own fields on a project

**Status:** Accepted, 2026-12-27 · implemented with this ADR
**Issue:** openwop-app#7217, ask 4 (CasaVoga). Asks 1 to 3 are PR #7888, whose ADR left this open.
**Surfaces:** `features/projects/projectsService.ts`
**Depends on:** 0046 (project subject) · 0839 (project delete) · 1182 (data catalog)
**Wire:** none.

## Context

CasaVoga asked for an `ext` bag on our records so it can stop holding parallel rows. Contacts,
companies and deals already have one: `customFields`. A project has none. CasaVoga keeps a
row per project that names its intake record, and rescans the workspace when it goes missing.

## Decision

**D1. Projects only.** `ext: { '<featureId>': { <name>: <value> } }` on the project row. Contacts,
companies and deals keep `customFields`; a second bag on them would be a second place to look.

**D2. A feature declares its field names** (`registerProjectFields`, from `registerRoutes`) **and
writes only its own** (`setProjectFields`). There is no HTTP write: the feature's own route
decides who may. Writes go through the project's compare-and-swap, so a rename or another
feature's write at the same time is not lost.

**D3. Ids, numbers and yes/no only.** At most 20 fields, 200 characters each. Free text is refused,
and so is an id that names a person. Erasing someone then has nothing to find here; people
belong in the project's members, which erasure already covers.

**D4. Everyone who can open the project sees the fields.** They travel with the row in the project
reads and exports. The client portal sends named fields only, so a client does not see them. A
feature keeps anything more private in its own store.

**D5. They go when the project goes.** Nothing to clean up.

## Alternatives

- **A side table for any record kind.** It needs its own delete, merge, export and erasure for
  each kind, which is the parallel row the request wants to end.
- **A JSON schema per feature.** More than names and three value types need.

## Not covered

- An id in a field is not a reference the host follows: deleting what it names leaves it. The
  feature that owns the other record clears it.
- Quotes, orders, documents and cards. Quotes, orders and cards can name a project or client
  (PR #7888); add fields to them when someone needs it.

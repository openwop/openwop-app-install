# ADR 1381 — Where a run came from

**Status:** Accepted, 2026-12-27 · implemented with this ADR
**Issue:** openwop-app#5893, ask 2 (CasaVoga). Asks 1 and 3 shipped in #7878.
**Surfaces:** `host/actorTrail.ts`; the copy, run-start, interrupt, approval and review routes; the run page
**Depends on:** 0851 (client address) · 1121 (client-scoped runs) · 1182 (data catalog) · 1221 (retention sweep) · 1227 (privacy proof)
**Wire:** none. A host-extension read, and nothing on the run or its events.

## Context

A browser automation signed in as a firm's owner made many workflow copies and started runs.
The run record named the owner and nothing else: not which sign-in, address or browser. It
took an hour to trace, and the cause is still not certain.

## Decision

**D1. A separate store, not the run.** The request asked for the facts in the copy's ownership
record and in run metadata. Both are read by many people and carried into replays, exports and
debug bundles. One small collection is read by one route and expires by itself.

**D2. What is kept:** what was done (a copy, a run start, an answer), to which workflow or run,
the person, how they signed in, a hash of the sign-in session, the client address, the browser
and the time. The routes record it after the act succeeded. A trail that cannot be written is
logged and never fails the request.

**D3. Off until the operator turns it on** (`OPENWOP_ACTOR_TRAIL=true`). Addresses and browsers
are personal data, so keeping them is the operator's decision, and their privacy notice should
say so.

**D4. 30 days**, then the hourly retention sweep deletes it; the read also hides anything older.
Erasing a person deletes their entries and exporting includes them. That covers what they did
with an API key: the entry keeps who issued the key, because erasure deletes the key's record. The entries do not hold up
deleting an organization.

**D5. Who may read it.** `GET /host/openwop-app/runs/:runId/actor-trail`, for a run the caller
can already read. An administrator (`host:members:manage`) of the whole workspace reads every
entry. An administrator of one organization reads only entries of people who belonged to it at
the time. A run's stream link never opens it.

**D6. An emailed link names nobody.** It proves someone held the link, not who. The entry says
"link", with the address and browser.

## Not covered

A person's fork or bulk redrive is a run start like any other, and is recorded.

- Runs started by a schedule, a webhook, an agent or a parent run: no person made the request.
- Copies made inside another feature's own flow (a playbook install), not through the copy route.
- Entries are per run. There is no list across a workspace; add one when someone needs it.

# ADR 1179 — One collection handle per namespace (ratchet)

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR. Data
A+ plan Wave 2, WS5 task MAN-6.

The collection registry now records every `DurableCollection` handle built for
a namespace, and `hostExtNamespacesWithSeveralHandles()` reports the namespaces
with more than one. `test/adr1179-one-handle-per-namespace.test.ts` pins today's
set and the subset whose handles disagree on tenant indexing. Both may only
shrink. Host-only: no wire change, no RFC.

## Context

Every handle self-registers in the collection registry (ADR 0284), and the
registry keeps **one slot per namespace**: a later handle replaces the earlier
one. That slot is what tenant teardown and the KV age-out lane use. With two
handles, it belongs to whichever module was imported last. When the handles
also differ, for example one builds a tenant index and another does not, the
behaviour of teardown depends on import order.

**MEASURED 2026-11-27** on a booted app: **58** namespaces have two to four
handles, and **5** of them disagree on tenant indexing.

| Namespace | Handles | Finding |
|---|---|---|
| `media:asset` | 4 | `host/inMemorySurfaces.ts` keeps legacy media-byte rows (keyed by token, no tenant index) in the same namespace as the media feature's tenant-indexed library assets: two row types in one namespace |
| `advisory:board` | 2 | indexed and unindexed handles |
| `analytics:identity-link` | 2 | indexed and unindexed handles |
| `cms:pageexperiment` | 2 | indexed and unindexed handles |
| `email:engagement` | 2 | indexed and unindexed handles |

The other 53 agree on indexing. Most are a feature's erasure or teardown module
building its own handle over the feature's namespace instead of importing the
service's handle (WF-SHARE-1 shape).

## Decision

- Record each handle per namespace prefix: `HOSTEXT_HANDLES` in
  `hostExtPersistence.ts`. The registry slot itself is unchanged.
- Pin the measured sets in `test/fixtures/hostext-several-handles.json`. The test
  fails when a namespace gains a second handle, when a namespace starts to
  disagree on indexing, or when a fixed namespace is not removed from the
  fixture.
- Fixing the five disagreements is follow-up work, one per PR, because each
  touches its feature's teardown. `media:asset` comes first, together with the
  ADR 1168 media-bytes migration. Its legacy rows should move to their own
  namespace.

> **Same PR, 2026-11-27 — four of the five fixed.** In `advisory:board`,
> `analytics:identity-link`, `cms:pageexperiment` and `email:engagement`, the
> second handle was a demo seed in `host/demo*Seed.ts` that added a tenant index
> the owning feature's handle does not build. When the seed module loaded last,
> teardown took the indexed path over rows the feature had written without
> index markers.
>
> - The seed handles now match their features (no `tenantOf`).
> - The seeds read by key prefix, or by the tenant field where the id carries no
>   tenant.
> - `indexDisagree` is down to `media:asset`.
> - The demo-seed tests pass (5 files, 19 tests).

## Alternatives weighed

- **Throw on a second handle.** It would break 58 namespaces at boot.
- **Merge handles automatically.** Handles carry different validators and
  shapes, so a silent merge would change behaviour.

## White-label and existing installs

None. This is a test plus an in-memory record. An operator's own feature that
builds a second handle over an existing namespace will fail the test in their
copy.

## Tests

`backend/typescript/test/adr1179-one-handle-per-namespace.test.ts` (3 cases):
growth (1), new disagreement (2), stale fixture (3).

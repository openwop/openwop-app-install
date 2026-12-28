# ADR 1174 — Rate limits that agree across instances, without storage on the request path

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR. Data
A+ plan Wave 2, WS6 phase P2.

The per-process limiters (IP read, IP write, operator-key write, API key, MCP
principal, A2A principal, channel inbound) keep deciding each request in memory.
They now also share their counts across instances. Each instance flushes its busy
keys' counts to the shared fixed-window counter every 2 seconds. A key the whole
fleet has exhausted is then refused on every instance until its window ends.
Host-only: no wire change, no RFC.

## Context

`middleware/rateLimit.ts` counts per process. With N Cloud Run instances, a
caller gets N times the budget, and every deploy resets it (SEC-3). The file
explains why it never moved to a shared counter: a database read and CAS on
every request would load the hottest path the limiter exists to protect. ADR
0934/0987 added a shared counter (`takeShared`), but only for public token links
and the run quota, where one storage call per request is acceptable.

The data-architecture review asked for shared limits on the remaining budgets
with a fast in-process path. The constraint is SEC-3's: zero storage calls per
request.

## Decision

### D1 — Decide locally, account in batches

| When | What happens |
|---|---|
| Admitted request | the limiter calls `noteSharedHit(scope, key, limit)`, which only increments a map entry |
| Every 2 s | each busy key's delta is added to the shared counter with `addShared` (one CAS per key); the new fleet total is compared with the key's limit |
| Total at or over the limit | the key is marked refused until the window ends; `sharedRefusal` makes every instance's limiter answer 429 with `Retry-After` until then |

The request path does map lookups only.

### D2 — Bounded writes

A key is flushed only when its delta since the last flush is at least
`max(2, limit / 20)`. A quiet key is far from its limit and is not worth a write.
At most 500 keys are written per tick, busiest first, and at most 20,000 keys are
pending, so a flood of distinct IPs cannot become a write flood. A key that is not
flushed is still bounded by its local limit.

### D3 — What it does and does not guarantee

- **Overshoot:** bounded by what the fleet admits in one flush interval, instead
  of (N − 1) × limit.
- **Hard ceiling:** none. That still needs a gateway or a dedicated limiter, as
  the file always said.
- **Stricter on one instance:** the shared window is fixed (60 s) while the local
  one slides. An instance can reach the fleet limit alone and be refused until
  the fixed window ends, at most a minute.

### D4 — Failure keeps the old behaviour

A failed or contended flush keeps the delta for the next tick and leaves the
local decision in charge. That is how the limiter has always behaved on general
traffic: fail open.

### D5 — On where it matters

On by default when `OPENWOP_STORAGE_DSN` is Postgres, the only multi-instance
backend. `OPENWOP_RATELIMIT_SHARED=on|off` overrides. On SQLite and memory there
is one instance, so the shared layer would only add writes.

The scopes are `mw.ip-read`, `mw.ip-write`, `mw.ip-site-file`, `mw.ip-site-call` (ADR 0295), `mw.key-write`, `mw.api-key`,
`mw.mcp-principal`, `mw.a2a-principal` and `mw.channel-inbound`. Keys are hashed
before storage, as `takeShared` does. Rows age out after a day through the
existing KV age-out lane.

## Alternatives weighed

- **`takeShared` on every request.** The SEC-3 objection: a storage round trip
  per request.
- **Divide each limit by the instance count.** The count changes with traffic,
  and a quiet instance would waste its share while a busy one refuses.
- **Redis.** New infrastructure every white-label operator would have to run.
  This needs none, and an operator who wants a hard ceiling can still add a
  gateway.

## White-label and existing installs

No migration. On a Postgres install, the limits now hold across instances after
upgrading; set `OPENWOP_RATELIMIT_SHARED=off` to return to per-instance counting.
Single-instance installs are unchanged.

## Tests

`backend/typescript/test/adr1174-shared-rate-limits.test.ts` (5 cases):

| Case | What it pins |
|---|---|
| 1 | an exhausted fleet key is refused here until its window ends |
| 2 | a quiet key is not written; a busy one is |
| 3 | hits survive a failed flush |
| 4 | the channel limiter refuses on fleet exhaustion while locally under |
| 5 | the switch and the default |

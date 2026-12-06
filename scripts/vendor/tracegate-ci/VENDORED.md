# Vendored: tracegate-ci broker and Red Reader

Byte copies of `src/config.mjs`, `src/broker/*.mjs`, `src/ledger.mjs`, `src/red.mjs` and
`agents/red-reader.md` from
github.com/davidscotttufts/tracegate-ci at `v0.12.0` (`f6e6507`, release PR #45, tagged 2026-12-04, published to npm; package.json 0.12.0), Apache-2.0 (LICENSE, NOTICE).
Previous copy: `720b219` (#34, 2026-12-01).
Used by `scripts/lib/broker-observe.sh` (ADR 0974) and `scripts/tracegate.mjs red` (ADR 0980 P1). Do not edit here: change it
upstream, re-copy, and regenerate the manifest below (`scripts/test-broker-observe.mjs` checks it).

**The machine's broker server runs from its own worktree** (2026-10-26):
`<checkout>-broker` (here `~/dev/openwop-app-broker`), detached at `origin/main`.
A server keeps the code it started with, and any client can start one from any
tree; one started from a stale checkout ignored `--yield` (ADR 0974 correction).
So: never delete that worktree while a server runs from it, and after a change to
these files, fast-forward it and restart the server BY PID in a gap with no train
registered (`node scripts/vendor/tracegate-ci/src/broker/main.mjs queue`). The
daemon's `broker_stale` refuses a lease from a server whose `core.mjs` differs.

**2026-12-03 re-vendor (`v0.12.0`).** One new file: `src/broker/proc.mjs` (async
`ps` / `/proc` reads of a holder's pid and start time, imported by `server.mjs`). The
other imports are unchanged: `red.mjs` still imports only `config.mjs`, `ledger.mjs` and
`broker/sampler.mjs`, and `client.mjs` still loads `src/role/` only for `lease --role`.
What changed for this repo:
- **Broker (#44), protocol 3.** A restarted server keeps a running lease while its holder
  process (pid + start time) lives, and a current client `reattach`es. The server takes a
  `broker.lock` before replay (still writes `broker.pid`, which `broker_stale` reads), pins
  the host name under `<base>/.machines/` on first use (the current name, so with the
  `ledger` scope pinned here the directory and socket do not move), rotates
  `events.jsonl` (16 MB, 2 kept), and adds `broker release <id> --force`. A `ps` that fails
  is no longer read as "holder gone". `MIN_CLIENT_PROTOCOL` stays 1, so the old server
  still serves the new client until the restart below.
- **`paths.mjs` (#42, #44).** `brokerConfig()` reads `TRACEGATE_BROKER_IDLE_MIN` and
  returns `log`. Scope resolution is unchanged.
- **`red.mjs` (#43).** `baseRedOf` and the `do-not-bisect:base` verdict. Base evidence
  comes from upstream `run.mjs` under `TRACEGATE_TRAIN_BASE`; this repo's
  `scripts/tracegate.mjs red` never writes it, so every verdict here is unchanged, and
  `merge-train.sh` would read `do-not-bisect:base` as unparsed, i.e. `bisect`. Wiring the
  base re-check is a separate change. `scripts/test-tracegate.mjs` pins `baseRedOf`'s
  set-equality rule.
- **`ledger.mjs` (#39, #41).** `putBlob` refreshes an existing blob's mtime, and
  `SHADOW_HEADER` gains a trailing `verified` column. `config.mjs` gains the `prune`
  defaults and the `entryBar` verified-prediction keys. This repo's own Tracegate
  (`scripts/tracegate.mjs`) has its own ledger code and does not read these.

**After this merges:** fast-forward the broker's worktree and restart the server BY PID
in a gap with no train registered, as above. The new server replays the old log; leases
it holds have no recorded holder and end as before.

**2026-12-01 re-vendor (`720b219`).** `red.mjs` now has the solo re-check
(`recheckAlone`), the machine snapshot and contention (`contentionOf`, via
`broker/sampler.mjs` `snapshotSync`, already vendored), packet v2 classes and the
bisect verdict (`verdict`, `gateVerdict`). No new file was needed: `red.mjs` still
imports only `config.mjs`, `ledger.mjs` and `broker/sampler.mjs`. `client.mjs`
loads `src/role/` only for `lease --role`, which nothing here passes, so it is
not vendored. The broker gained protocol 2 and a `machine` scope (one broker per
host, state in `~/.tracegate/`), now upstream's default. **This repo pins
`"broker": {"scope": "ledger"}` in the root `tracegate.config.json`**, so the
socket and `<ledger>/broker/<host>/` stay exactly where they were (measured: same
socket path as `450c2ac`), and `tracegate-daemon.sh`'s `broker_stale`, which reads
`<ledger>/broker/<host>/broker.pid`, keeps working. Moving to `machine` scope is a
separate decision. The new client still talks to a protocol-1 server (it warns);
restart the server anyway, as above, so `core.mjs` matches and `broker_stale`
lets the daemon take leases again. MEASURED the same day: the live server
(started 17:41 local) ran from `~/dev/openwop-app-tracegate-tools`, and
`~/dev/openwop-app-broker` did not exist. Read the worktree from
`ps -o command= -p "$(cat <ledger>/broker/<host>/broker.pid)"`, not from this file.

```
57a96818d83c1104c58ed63449240e18d8cdf62ab767a77e5f9c4238dd8b643f  src/config.mjs
76e1ddb7eb6ca7e9cb18d8134f39f5f83ecb6e8a7025768148adc7f04ed645cd  src/broker/adapt.mjs
7b23707104fb3fa323b22f46bfb66c5f26e6d9daec39423728a7a1ba960695d6  src/broker/client.mjs
2692f30081ebdd68a27f0a77bcef5237bfa8b83cc93be5a5f9505c2cf0bbabc6  src/broker/core.mjs
ca467c2f1852e9969677e325f189b440558988ac294524d5bb4918743534d53d  src/broker/main.mjs
976d7f82e36bc87b693163dee80960b32e0a413ccee0502f7c8025096254bcf0  src/broker/observed.mjs
c89719ccbdd74e35f2e893625a26dd8080cf6107cd6ce3fee8a868a40d57d150  src/broker/paths.mjs
ea961308b248654c80cd26fbcb5e1441bc0db25b8083bef67afd7c6d8f71357c  src/broker/proc.mjs
2b18746d1e8b3df9a329e8eeed628d474ab3de87702567e6b995e73181fec834  src/broker/sampler.mjs
b102fbaba536366e019c137de9d5bfab3f09a4f8fdb40bbc17d8067cc604b897  src/broker/server.mjs
57bf4f4298b30ce7ab9603147c2cec7f29d0bbe47ea66afd8f523236f0c01bd1  src/ledger.mjs
8add4ce2dfb3f445adef8066b4588c0e4631b41fb0bd0ec6e0afcd3068ea2956  src/red.mjs
d2b9ab87ccdf6bb6b31f83f0881efe6ca702781bc5beccaddf6f75d318b9bde8  agents/red-reader.md
```

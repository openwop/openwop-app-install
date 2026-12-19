# Compose qualification evidence (ADR 1218 D8)

`scripts/qualify-compose.sh` writes one file here per step and run:
`<date>-small-team-<install|upgrade|drill>.json`. Each holds the verdict,
release, commit, Docker engine version, timings and counts. Never a secret or a
DSN.

A step in `docs/qualification/packs.json` is `passed` only when its `evidence`
names a file here whose `verdict` is `PASS` and whose `pack`, `tier` and `step`
match the row (`test/adr1218-qualification-table.test.ts`).

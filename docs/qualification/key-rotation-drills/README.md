# Key rotation drills: this project's results

This directory will hold the key rotation drills of ADR 1218 D5: a rehearsal of
the local-key rotation procedure (ADR 1183), including a restore of a backup
taken before the rotation, with and without the old key. Each drill is one file,
`<date>-local.json`.

- `2026-12-25-local.json`: the first, in scripted form (ADR 1218 P3) on SQLite and on
  local Postgres 15. Every step passed; the procedure needed no correction. Step times
  and a boot of the built backend against the restore were not measured.

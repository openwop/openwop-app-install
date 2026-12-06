# ADR 1176 — Ratchet: `host/` grows no new imports from `features/`

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR. Data
A+ plan Wave 2, WS5 task MAN-10.

The set of `host/` modules that import from `features/` is pinned in
`backend/typescript/test/fixtures/host-feature-imports.json`. A new importer
fails `test/adr1176-host-feature-import-ratchet.test.ts`. A removed import must
also remove its line, so the count only goes down. Host-only: no wire change, no
RFC.

## Context

ADR 0001 makes a feature a package that registers into the host through seams
(routes, erasers, exporters, retention purgers, the collection registry). An
import in the other direction, core into a feature, has three costs:

- it ties a core module to one feature, so slim distributions cannot leave the
  feature out;
- it lets data flow outside the seams the data catalog, subject erasure and
  subject export depend on;
- it makes cycles likely.

MEASURED 2026-11-27: **86** `host/` modules import from `features/`, statically
or dynamically. The data-architecture review counted 76 static single-line
imports; multi-line and dynamic imports bring it to 86.

## Decision

- Pin the exact set, not just a count, so a new importer cannot hide behind a
  removed one.
- Detect `from '…/features/…'` and `import('…/features/…')`.
- The cap is 86. Lower it when cutting imports. The usual cure is a host seam
  the feature registers into, the way `registerSubjectEraser` works.

Witnessed red: a planted `host/__sabotage1176.ts` importing a feature fails
case 1.

## Alternatives weighed

- **An ESLint rule.** It would need a per-file disable comment on 86 files to
  start. The fixture is the same list in one place, and the rule can come once
  the list is short.
- **Count only.** Lets a new importer replace a removed one.

## White-label and existing installs

None. This is a test. An operator's own `host/` edits that import their features
will fail this test in their copy, and the message says what to do.

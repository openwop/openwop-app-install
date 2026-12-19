# Proofline kit: whole-app rules in seconds (ADR 1237)

The Proofline kit checks app-wide rules over a **host manifest**: one JSON file
that lists everything start-up registered. A rule over the manifest runs in
milliseconds and needs no app boot. The gate runs it before any vitest lane, so
a broken rule fails the gate in seconds instead of 15 minutes in.

## Run it

```bash
cd backend/typescript
npm run proofline:kit                 # boot once, write the manifest, check every rule
npm run proofline:kit -- --adopter    # ADR 1217 D4 adopter mode (see below)
npm run proofline:kit -- --json       # one JSON line per rule
```

Under the hood this is `node node_modules/tsx/dist/cli.mjs src/proofline/kit/cli.ts --emit`.
The flags:

| Flag | Meaning |
| --- | --- |
| `--emit` | Boot `createApp` once (`memory://` storage, a private empty pack dir) and write the manifest first. `npm run proofline:kit` passes it. |
| `--manifest <file>` | Where the manifest goes with `--emit`, or which manifest to check without it. |
| `--catalog <file>` | The committed data catalog. Default: `docs/data-catalog.json`. |
| `--config <file>` | Upstream ratchet inputs. Default: `backend/typescript/proofline-kit.json`. |
| `--adopter` | Adopter mode. It is the default when `docs/steward/` is absent, as in the white-label bundle. |

Exit 0 means every rule is green. Exit 1 means a rule is red or the manifest is
malformed. Exit 2 means a usage error.

You can also emit the manifest without checking anything:
`node node_modules/tsx/dist/cli.mjs src/proofline/emit.ts --out manifest.json`.

## The manifest

`src/proofline/manifest.ts` defines the format. The manifest is canonical JSON:
keys are sorted and every list is sorted, so two emits of the same tree are byte
for byte the same. It declares its own `sections`. A section that is missing or
empty fails both the emit and the kit, so a broken collector cannot pass as an
empty app.

| Section | What it lists |
| --- | --- |
| `stores` | The full data catalog. Also every registered collection, the tenant purge hooks, the external purge stores, and each store's value cap, tenant scoping and org keying. |
| `routes` | Every Express route (method and path), with the names of the route-local guards in front of the handler. |
| `dsar` | Subject erasers, plus exporters with the erasers they mirror, plus export exemptions and their reasons. |
| `orgDelete` | `deleteOrg`'s own cascade and every `onOrgDeleted` hook, with the collections it covers. |
| `features` | Each feature id with its `dependsOn`, its `recommends` and its toggle default. |
| `packPins` | The pinned packs each feature requires. |
| `settings` | The `OPENWOP_*` names start-up read. Names only, never values. |
| `hostSlots` | The host adapter slots. |

`diffManifests(a, b)` returns, for each section, the keys that were added,
removed or changed. Tracegate uses it to decide which tests a start-up change
can affect.

## The rules (`src/proofline/kit/rules.ts`)

| Rule | Checks | Adopter mode |
| --- | --- | --- |
| `stores-declared` | Every registered store has a declaration, and every declaration names a store. The catalog the app builds equals `docs/data-catalog.json`. | Your own stores may be undeclared and absent from the upstream catalog. They are reported, not failed. An upstream store your fork dropped is not an error. |
| `erasers-have-exporters` | Every subject eraser is either mirrored by an exporter or exempt with a reason. Every exemption and every mirror names a real eraser. | Same |
| `org-delete-covers-org-keyed` | Every store that declares a `cascade` or `unlink` reference to an org is covered by `deleteOrg` or by a hook. No hook names no collection. | Same |
| `schemaless-ceiling` | The number of stores without a row schema does not rise above `proofline-kit.json`. | Skipped, and reported as skipped. This ratchet is upstream-only. |
| `purge-hooks-declared` | Every tenant purge hook declares what it deletes, and covers only declared stores. | Same |

Each rule has sabotage witnesses in `test/proofline/kit.test.ts`. Each witness
feeds the rule a broken manifest and checks that the rule goes red.

## Generated probes (`src/proofline/probes.ts`)

These are behaviour checks generated from the manifest and run against one
booted app (`node node_modules/tsx/dist/cli.mjs src/proofline/probe.ts`):

- **Subject probe.** For every store declared `erasure: 'eraser'`, it seeds a
  synthetic row through the collection's own `put`. Then it exports the subject,
  erases them, reads each row back and exports again.
- **Org probe.** For every declared org `cascade` or `unlink` reference, it seeds
  a row, deletes the org and reads the row back.

The org probe is held green by `test/proofline/probes.test.ts`. The subject
probe's survivor count is reported, not gated. The rows are synthetic, so a
survivor is a lead to read, not a proven leak.

## Adopting it in your repo (DeckTalk first)

1. Keep `backend/typescript/src/proofline/` and the `proofline:kit` script as the
   upstream bundle ships them.
2. Run `npm run proofline:kit` in your gate before your vitest lanes. Adopter
   mode turns on by itself when `docs/steward/` is absent. Pass `--adopter` to
   be explicit.
3. Your own stores show up as operator-own entries. Declare them with
   `defineCollection` when you can. An undeclared store passes in adopter mode
   and is still listed.
4. To add a rule of your own, write a pure function over `HostManifest` that
   returns a `RuleResult`. Add a sabotage witness for it.

## Not covered yet

- **Route access ceilings.** Access is decided in router-level middleware or
  inside handlers, not in a registry. Only 23 of about 2,100 routes carry a named
  route-local guard. A rule here needs a route-declaration registry first, which
  will be a separate ADR.
- **Rules about source text.** One example is checking that
  `ORG_DELETE_OWN_CASCADE` equals the `.delete(` calls in `deleteOrg`. These stay
  as tests.

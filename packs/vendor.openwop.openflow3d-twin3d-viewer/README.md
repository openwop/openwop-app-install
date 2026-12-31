# vendor.openwop.openflow3d-twin3d-viewer

The OpenFlow3D twin viewer for `community.openflow3d.canvas.twin3d` artifacts (ADR 1251).
It sits in the `vendor.openwop.*` namespace, which the registry lets the openwop team's
publisher key sign.

`entry.html` is generated, not hand-written. The viewer, the twin artifact schema the
canvas type validates against, and the render node's kind list are pinned to ONE
openflow3d commit, recorded in `openflow3d.json` beside this file. To move the pin:

```sh
# in a detached openflow3d worktree at the release tag
npm ci && npm run build
node bin/openflow3d.mjs build --target openwop-plugin -o <this folder>/entry.html
# then, in openwop-app
node scripts/vendor-openflow3d-twin.mjs --openflow3d <openflow3d checkout> --ref <tag>
node scripts/gen-steward-manifest.mjs
```

The vendor script writes the bundled schema
(`packs/feature.twin3d.canvas-twin3d/schemas/openflow3d-twin-artifact-v1.json`), the node
facts (`packs/feature.twin3d.nodes/twinSchemaFacts.mjs`) and `openflow3d.json`.
`backend/typescript/test/artifact-created-emission.test.ts` fails if they and `entry.html`
disagree. The entry must stay under 2 MiB (`UI_PLUGIN_MAX_ENTRY_BYTES`). Sign the pack
after every regeneration (a separate step).

## Current build

- openflow3d 1.4.0, tag `v1.4.0`, commit `74f0627af0070e0d324eb0c260c0052aedc1868d` (2026-12-27)
- `entry.html`: 1,066,389 bytes (1041 KiB), under the 2 MiB limit
- bundles three.js 0.187.0 and the meshoptimizer decoder (see `THIRD_PARTY_LICENSES.txt`)

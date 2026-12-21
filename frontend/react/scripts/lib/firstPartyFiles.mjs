/**
 * The ONE first-party walk for upstream's count-based ratchets (ADR 1031 P3).
 *
 * A white-label fork keeps its own frontend code under the top-level
 * `src/adopter/` (ADR 1031: `frontend/react/src/adopter/features/<id>/`). The
 * ratchets in `scripts/check-*.mjs` hold UPSTREAM's debt to a committed number,
 * so a fork's own code must not land on them: it reddened every fork on sync,
 * one ratchet at a time (KickTodo, 2026-12-20: check-unwrapped-buttons 258 vs
 * 250, then check-failed-read-sentinels 41 vs 37, each a fork's own sites). A
 * fork checks its own code in its own `scripts/adopter-check.sh` (ADR 1210 D2).
 *
 * Only the TOP-LEVEL `<src>/adopter` is skipped. A directory named `adopter`
 * anywhere else is first-party code and still counted. Upstream has no
 * `src/adopter`, so every upstream count is unchanged.
 *
 * Correctness gates that must hold for the WHOLE build (an undefined CSS token,
 * a raw colour literal, a missing i18n key) are not count ratchets, keep reading
 * adopter code, and are listed with their reason in
 * `scripts/__tests__/firstPartyWalk.test.ts`. That test refuses a check that
 * walks `src/` without this helper and is not listed there.
 */
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The adopter tree's directory name, directly under `src/`. */
export const ADOPTER_DIR = 'adopter';

/** True when `dir` is `<src>/adopter` itself, the fork's own code. */
export function isAdopterRoot(src, dir) {
  return resolve(dir) === resolve(src, ADOPTER_DIR);
}

/**
 * Every file under `root`, recursively, in directory order, skipping `<src>/adopter`.
 * `src` defaults to `root`; pass it when `root` is a subtree (a vacuity floor over
 * `src/features`). `file(full, name)` keeps a file; `dir(full, name)` descends.
 */
export function firstPartyFiles(root, { src = root, file = () => true, dir = () => true } = {}) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (!isAdopterRoot(src, full) && dir(full, e.name)) walk(full);
      } else if (file(full, e.name)) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

/**
 * "Is this tree a fork of openwop-app?" (ADR 1241 Q18 core-shrink G5, and the
 * ADR 0630 P3 / G4 steward-only rule for a fork's `default` build).
 *
 * A check that must FAIL in a fork cannot key on the file it checks: a fork that
 * deletes the file would then read as upstream and pass. So the signal is a set
 * of paths upstream never has, and which an adopter repo owns for its own
 * reasons:
 *  - the ADR 1031 / 1048 / 1208 / 1210 adopter paths (`build-whitelabel-zip.sh`
 *    `ADOPTER_PATHS` refuses to ship any of them from openwop-app):
 *    `{backend,frontend}/…/src/adopter`, `backend/typescript/test/adopter`,
 *    `contracts/adopter`, `packs/.adopter-manifest.json`,
 *    `scripts/adopter-check.sh`;
 *  - `distributions/core-delta.json` (ADR 1241 Q18, adopter-owned);
 *  - a `<dir>/upstream.json` one level below the root that records the synced
 *    install commit (`distributionCommit`), the convention CasaVoga, Book AI and
 *    MyndHyve use (MEASURED 2026-12-11).
 * MEASURED 2026-12-11: each of KickTodo, CasaVoga, DeckTalk, Book AI and
 * MyndHyve shows at least one; openwop-app and the openwop-app-install mirror
 * show none. A fork that removes every one of them reads as upstream; each is
 * load-bearing for the fork's own code, which is what makes that unlikely.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const ADOPTER_SIGNAL_PATHS = [
  'backend/typescript/src/adopter',
  'frontend/react/src/adopter',
  'backend/typescript/test/adopter',
  'contracts/adopter',
  'packs/.adopter-manifest.json',
  'scripts/adopter-check.sh',
  'distributions/core-delta.json',
];

/** The pins `<dir>/upstream.json` records: [{ file, commit }] (only entries
 *  with a `distributionCommit`, the commit a fork merged from the install repo). */
export function upstreamPins(root) {
  const out = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const f = join(root, e.name, 'upstream.json');
    if (!existsSync(f) || !statSync(f).isFile()) continue;
    try {
      const commit = JSON.parse(readFileSync(f, 'utf8')).distributionCommit;
      if (typeof commit === 'string' && /^[0-9a-f]{7,40}$/.test(commit)) out.push({ file: `${e.name}/upstream.json`, commit });
    } catch {
      // not JSON: not a pin
    }
  }
  return out;
}

/** Evidence that `root` is a fork (repo-relative paths); empty upstream. */
export function forkSignal(root) {
  const evidence = ADOPTER_SIGNAL_PATHS.filter((p) => existsSync(join(root, p)));
  for (const p of upstreamPins(root)) evidence.push(p.file);
  return evidence;
}

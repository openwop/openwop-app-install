/**
 * App-version recording (ADR 0052 §D4).
 *
 * On boot — after the DB schema migrations have run — record the running app
 * version in `__app_meta`, detect a fresh install vs. an upgrade-from-prior, and
 * run any pending app-tier migrations (§D5) before stamping the new version.
 *
 * The recorded `app_version` is what distinguishes a fresh install (no row) from
 * an upgrade (an older row), and is the anchor an operator/log uses to answer
 * "which version did this instance come from."
 */

import type { Storage } from '../storage/storage.js';
import { APP_VERSION } from '../version.js';
import { createLogger } from '../observability/logger.js';
import { runAppMigrations } from './appMigrations.js';

const log = createLogger('host.appVersion');

export const APP_VERSION_KEY = 'app_version';

/**
 * ADR 1164 — the version this install was FIRST created on. Written once and
 * never changed. It is how a release applies a new default to new installs only:
 * an install that predates the default keeps its current behaviour until the
 * operator opts in.
 *
 * Values: a real version (`0.23.0`) for an install created on or after the
 * release that introduced this stamp; `pre:<version>` for an install that
 * already existed when it first booted that release (`<version>` is the one it
 * upgraded from). We cannot know what such an install was created on, only that
 * it is older than the stamp.
 */
export const FIRST_INSTALL_VERSION_KEY = 'app_first_install_version';

export interface InstallProvenance {
  /** The raw stamp, or null before the first boot of a stamping release. */
  stamp: string | null;
  /** True when the install existed before the stamp was introduced. */
  predatesStamp: boolean;
  /** The first version known for this install (the upgrade-from version for a
   *  pre-stamp install). Null only when `stamp` is null. */
  version: string | null;
}

export async function readInstallProvenance(storage: Storage): Promise<InstallProvenance> {
  const stamp = await storage.getAppMeta(FIRST_INSTALL_VERSION_KEY);
  if (stamp === null) return { stamp: null, predatesStamp: false, version: null };
  if (stamp.startsWith('pre:')) return { stamp, predatesStamp: true, version: stamp.slice(4) };
  return { stamp, predatesStamp: false, version: stamp };
}

const parseVersion = (v: string): [number, number, number] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

/**
 * Was this install created BEFORE `version`? The question a default-change asks:
 * "keep the old behaviour for installs older than the release that changed it".
 * An install with no stamp, or one that predates the stamp, counts as older
 * than every version — the conservative answer, because it preserves behaviour.
 */
export async function installPredates(storage: Storage, version: string): Promise<boolean> {
  const p = await readInstallProvenance(storage);
  if (p.stamp === null || p.predatesStamp || p.version === null) return true;
  const have = parseVersion(p.version);
  const want = parseVersion(version);
  if (!have || !want) return true;
  for (let i = 0; i < 3; i++) {
    if (have[i]! !== want[i]!) return have[i]! < want[i]!;
  }
  return false;
}

export interface AppVersionTransition {
  /** `first-record`: no prior version (a fresh store, or one predating version
   *  tracking). `upgrade`: a different prior version. `same`: unchanged. */
  kind: 'first-record' | 'upgrade' | 'same';
  from: string | null;
  to: string;
}

/**
 * Record `APP_VERSION`, run pending app-migrations, and return the transition.
 * Idempotent: a same-version boot runs the (idempotent) app-migrations and
 * re-stamps nothing new.
 */
export async function recordAppVersion(storage: Storage): Promise<AppVersionTransition> {
  const prior = await storage.getAppMeta(APP_VERSION_KEY);
  let kind: AppVersionTransition['kind'];
  if (prior === null) {
    kind = 'first-record';
    log.info('app_version_first_record', { version: APP_VERSION });
  } else if (prior !== APP_VERSION) {
    kind = 'upgrade';
    log.info('app_upgrade', { from: prior, to: APP_VERSION });
  } else {
    kind = 'same';
  }

  // §D5 — apply any pending app-tier migrations BEFORE stamping the new version,
  // so a crash mid-upgrade re-runs them next boot (the version isn't advanced
  // until migrations succeed).
  await runAppMigrations(storage);

  // ADR 1164 — stamp install provenance once. A fresh store records the version
  // it was created on; a store that already had a version is older than the
  // stamp and records what it upgraded from.
  if ((await storage.getAppMeta(FIRST_INSTALL_VERSION_KEY)) === null) {
    await storage.setAppMeta(FIRST_INSTALL_VERSION_KEY, prior === null ? APP_VERSION : `pre:${prior}`);
  }

  if (kind !== 'same') await storage.setAppMeta(APP_VERSION_KEY, APP_VERSION);
  return { kind, from: prior, to: APP_VERSION };
}

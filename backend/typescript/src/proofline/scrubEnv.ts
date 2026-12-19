/**
 * ADR 1237 P5 — what the emitter and the probes see describes THIS TREE, not
 * the shell they were started from. Every inherited OPENWOP_* setting is dropped
 * before the app loads, except the names below, so a toggle exported in a
 * developer's shell (OPENWOP_TEST_SEAM_ENABLED mounts 65 more routes, measured
 * 2026-12-08) cannot change the manifest, the probes or the kit's verdict.
 * OPENWOP_PACK_DIR is dropped too: the callers always use a private pack dir.
 * Add a name here only with a reason; the list is empty on purpose.
 */
export const PROOFLINE_INHERITED_SETTINGS: ReadonlySet<string> = new Set<string>([]);

/** Delete every inherited OPENWOP_* outside the allowlist from `env`; returns the names dropped. */
export function scrubInheritedSettings(env: NodeJS.ProcessEnv = process.env): string[] {
  const dropped: string[] = [];
  for (const name of Object.keys(env)) {
    if (name.startsWith('OPENWOP_') && !PROOFLINE_INHERITED_SETTINGS.has(name)) {
      dropped.push(name);
      delete env[name];
    }
  }
  return dropped;
}

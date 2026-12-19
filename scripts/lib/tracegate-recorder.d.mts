// ADR 0880 — types for the shared Tracegate recorder (plain .mjs, no build step).
export function installRecorder(opts: {
  afterAll: (fn: () => Promise<void> | void) => void;
  /** ADR 1237 P1: registers the end-of-import mark (only with the boot split on). */
  beforeAll?: (fn: () => Promise<void> | void) => void;
  expect: { getState(): { testPath?: string } };
  /** Absolute repo root. */
  repoRoot: string;
  /** Repo-relative lane directory, e.g. `backend/typescript`. */
  laneDir: string;
  /** ADR 0968 P2 (shadow only): a SYNCHRONOUS digest of what one app boot left
   *  behind, run inside each `__tracegateBoot('end', app)` mark. It must load
   *  nothing; its own coverage window is discarded. */
  bootDigest?: (app: unknown) => string;
  /** Repo-relative path of the digest module, left out of every footprint. */
  bootDigestFile?: string;
  /** ADR 1237 P1: repo-relative paths OUTSIDE `laneDir/src/` whose functions are keyed too. */
  keyed?: RegExp;
  /** ADR 1237 P1: record start-up phases. Default: `OPENWOP_TRACEGATE_BOOT === '1'`. */
  boot?: boolean;
}): Promise<void>;
/** ADR 1237 P1: the backend lane's phase-recording default — on only in a warm worker
 *  (`OPENWOP_TRACEGATE_WARM=1`) or when `OPENWOP_TRACEGATE_BOOT=1`; `=0` turns it off. */
export function phasesByDefault(env: Record<string, string | undefined>): boolean;

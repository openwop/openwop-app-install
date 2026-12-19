/**
 * ADR 1237 P2 — the warm backend vitest pool: config-side pieces.
 *
 * A warm worker (`isolate: false`) keeps its module graph from one test file to
 * the next, so a file after the worker's first starts in ~15 ms instead of
 * ~2 s of importing ~1,300 modules (ADR 1237 E2). vitest.config.ts uses this
 * module to build two projects:
 *
 *  - `warm`: every test file except the cold ones, `isolate: false`, run by
 *    `recyclingForksPool` (a forks pool that retires a worker after N files or
 *    M MB), with test/setup/warmReset.ts restoring process state before each file;
 *  - `cold`: `isolate: true`, today's behaviour, for files that SWAP modules
 *    (`vi.mock` and friends) — a replaced module cannot take effect in a graph
 *    where its importers are already evaluated — plus the hand list in
 *    test/setup/cold-files.txt.
 *
 * CORRECTED 2026-12-09 (user decision B): cold is the DEFAULT — one project,
 * isolate true, the old way. `OPENWOP_VITEST_POOL=warm` opts into the two projects
 * below; only the FULL lane's warm A/B pass does (report mode). See vitest.config.ts.
 */
import { readdirSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { ForksPoolWorker } from 'vitest/node';
import type { PoolOptions, PoolRunnerInitializer, PoolTask, WorkerRequest } from 'vitest/node';

/** A test file that swaps modules cannot share a warm module graph. */
export const MODULE_SWAP = /\bvi\.(mock|doMock|unmock|doUnmock|resetModules|importActual|importMock)\s*\(/;

export function moduleSwapping(text: string): boolean {
  return MODULE_SWAP.test(text);
}

const TEST_FILE = /\.test\.tsx?$/;

/** Every `*.test.ts` under the lane's test roots, as lane-relative posix paths. */
export function listTestFiles(laneDir: string, roots: readonly string[] = ['test', 'src']): string[] {
  const out: string[] = [];
  for (const root of roots) {
    const abs = join(laneDir, root);
    if (!existsSync(abs)) continue;
    for (const rel of readdirSync(abs, { recursive: true }) as string[]) {
      if (!TEST_FILE.test(rel) || rel.split(sep).includes('node_modules')) continue;
      out.push(relative(laneDir, join(abs, rel)).split(sep).join('/'));
    }
  }
  return out.sort();
}

/** The hand list: files that must run cold for a reason a scan cannot see. */
export function handColdFiles(laneDir: string): string[] {
  const p = join(laneDir, 'test/setup/cold-files.txt');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
}

/** The files the `cold` project runs: every module-swapping test file plus the hand list. */
export function coldTestFiles(laneDir: string): string[] {
  const scanned = listTestFiles(laneDir).filter((f) => moduleSwapping(readFileSync(join(laneDir, f), 'utf8')));
  return [...new Set([...scanned, ...handColdFiles(laneDir)])].sort();
}

// ── Worker recycling ──────────────────────────────────────────────────────────

export const WARM_MAX_FILES_DEFAULT = 150;
export const WARM_MAX_RSS_MB_DEFAULT = 1536;

/** Where each warm worker reports its RSS after a file (warmReset.ts writes it). */
export function warmRssDir(): string {
  return process.env.OPENWOP_WARM_RSS_DIR ?? join(tmpdir(), `openwop-warm-rss-${process.pid}`);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * A forks pool whose workers are reused across files (vitest's own `forks`
 * logic) until a worker has run `maxFiles` files or last reported more than
 * `maxRssMb` resident memory; vitest then stops it and starts a fresh one.
 * vitest 4 offers a memory limit only for the vm pools, so this is the seam:
 * `canReuse` is consulted before a runner is handed its next file.
 */
export class RecyclingForksPoolWorker extends ForksPoolWorker {
  override readonly name: string = 'warm-forks';
  private files = 0;
  private envKey: string | null = null;
  private readonly maxFiles: number;
  private readonly maxRssMb: number;
  private readonly rssDir: string;

  constructor(options: PoolOptions, limits: { maxFiles: number; maxRssMb: number; rssDir: string }) {
    super(options);
    this.maxFiles = limits.maxFiles;
    this.maxRssMb = limits.maxRssMb;
    this.rssDir = limits.rssDir;
  }

  override send(message: WorkerRequest): void {
    if (message.type === 'run') {
      this.files += message.context.files.length;
      this.envKey ??= JSON.stringify(message.context.environment);
    }
    super.send(message);
  }

  /** The worker's pid, once forked. */
  private pid(): number | undefined {
    return (this as unknown as { _fork?: { pid?: number } })._fork?.pid;
  }

  lastRssMb(): number | null {
    const pid = this.pid();
    if (pid === undefined) return null;
    try {
      const v = Number(readFileSync(join(this.rssDir, String(pid)), 'utf8'));
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  }

  canReuse(task: PoolTask): boolean {
    if (this.envKey !== null && JSON.stringify(task.context.environment) !== this.envKey) return false;
    if (this.files >= this.maxFiles) return false;
    const rss = this.lastRssMb();
    return rss === null || rss < this.maxRssMb;
  }
}

/** The `pool` value for the warm project. */
export function recyclingForksPool(): PoolRunnerInitializer {
  const rssDir = warmRssDir();
  mkdirSync(rssDir, { recursive: true });
  const limits = {
    maxFiles: positiveInt(process.env.OPENWOP_WARM_MAX_FILES, WARM_MAX_FILES_DEFAULT),
    maxRssMb: positiveInt(process.env.OPENWOP_WARM_MAX_RSS_MB, WARM_MAX_RSS_MB_DEFAULT),
    rssDir,
  };
  return { name: 'warm-forks', createPoolWorker: (options) => new RecyclingForksPoolWorker(options, limits) };
}

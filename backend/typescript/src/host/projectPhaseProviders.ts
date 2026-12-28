/**
 * ADR 1271 — project phase providers. A deployment whose projects move through
 * its own stages (a white-label adopter's design phases, say) tells the
 * portfolio which stage each project is in, a short second line for the
 * project (the client's name, say) and the next step. openwop-app registers
 * none; with no provider the projects page groups by the charter status.
 *
 * Same registry as `projectHealthProviders` (ADR 1091): idempotent by id, run
 * in registration order, the first provider with a reading wins, each call has
 * a 2-second budget, and a provider that throws, runs over or returns an
 * invalid reading is logged, named in `failed` and skipped. A provider applies
 * its own toggle and access, and returns nothing for a project it does not know.
 */

import { createLogger } from '../observability/logger.js';
import { PROVIDER_TIMEOUT_MS, hasProjectReader, type ProjectHealthRequest } from './projectHealthProviders.js';

const log = createLogger('host.projectPhaseProviders');

export interface ProjectPhase {
  /** Stable id the page groups by (e.g. `design`). */
  id: string;
  /** What people read on the chip and the column. */
  label: string;
  /** Sort key: chips and columns run in ascending order. */
  order: number;
}
export interface ProjectPhaseReading {
  phase: ProjectPhase;
  /** A muted second line under the project's name (e.g. the client). */
  subtitle?: string;
  /** The next step; it replaces the next milestone on the portfolio row. */
  next?: { text: string; dueDate?: string };
}
/** The same request a health provider gets. */
export type ProjectPhaseRequest = ProjectHealthRequest;
export type ProjectPhaseProvider = (req: ProjectPhaseRequest) => Promise<ProjectPhaseReading | undefined>;

export { PROVIDER_TIMEOUT_MS };
export const PHASE_LIMITS = { id: 64, label: 80, subtitle: 200, next: 200 } as const;
const providers: Array<{ id: string; fn: ProjectPhaseProvider }> = [];

export function registerProjectPhaseProvider(id: string, fn: ProjectPhaseProvider): void {
  if (providers.some((p) => p.id === id)) return;
  providers.push({ id, fn });
}

/** Test seam. */
export function __resetProjectPhaseProviders(): void { providers.length = 0; }

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max;

function valid(r: unknown): r is ProjectPhaseReading {
  if (!r || typeof r !== 'object') return false;
  const x = r as Record<string, unknown>;
  const ph = x.phase as Record<string, unknown> | undefined;
  if (!ph || typeof ph !== 'object') return false;
  if (!text(ph.id, PHASE_LIMITS.id) || !text(ph.label, PHASE_LIMITS.label)) return false;
  if (typeof ph.order !== 'number' || !Number.isFinite(ph.order)) return false;
  if (x.subtitle !== undefined && typeof x.subtitle !== 'string') return false;
  if (x.next !== undefined) {
    const n = x.next as Record<string, unknown> | null;
    if (!n || typeof n !== 'object' || !text(n.text, PHASE_LIMITS.next)) return false;
    if (n.dueDate !== undefined && !(typeof n.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(n.dueDate))) return false;
  }
  return true;
}

/** The reading as stored on a row: trimmed, bounded, empty subtitle dropped. */
function clean(r: ProjectPhaseReading): ProjectPhaseReading {
  const subtitle = r.subtitle?.trim().slice(0, PHASE_LIMITS.subtitle);
  return {
    phase: { id: r.phase.id.trim(), label: r.phase.label.trim(), order: r.phase.order },
    ...(subtitle ? { subtitle } : {}),
    ...(r.next ? { next: { text: r.next.text.trim(), ...(r.next.dueDate ? { dueDate: r.next.dueDate } : {}) } } : {}),
  };
}

/** The first provider's reading for this project, and the providers that failed. */
export async function resolveProjectPhase(req: ProjectPhaseRequest): Promise<{ reading?: ProjectPhaseReading & { providerId: string }; failed: string[] }> {
  const failed: string[] = [];
  if (!hasProjectReader(req)) return { failed }; // #6091 — no caller, no reading (see projectHealthProviders)
  for (const p of providers) {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${PROVIDER_TIMEOUT_MS} ms`)), PROVIDER_TIMEOUT_MS); });
      const r = await Promise.race([p.fn(req), timeout]).finally(() => clearTimeout(timer));
      if (r === undefined) continue;
      if (!valid(r)) { log.warn('project_phase_provider_invalid', { providerId: p.id, projectId: req.project.id }); failed.push(p.id); continue; }
      return { reading: { ...clean(r), providerId: p.id }, failed };
    } catch (err) {
      log.warn('project_phase_provider_failed', { providerId: p.id, projectId: req.project.id, error: err instanceof Error ? err.message : String(err) });
      failed.push(p.id);
    }
  }
  return { failed };
}

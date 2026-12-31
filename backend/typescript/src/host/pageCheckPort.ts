/**
 * Page-check port (ADR-1316 P1, Campaign Studio PAG-12): how `cms` gets the
 * pre-publish check results of a page it has just submitted.
 *
 * The checks read a page's search settings, so they live in `publishing`, which
 * imports `cms`; `cms` must not import it back. `publishing` registers the one
 * runner at boot and both submit lanes (the route and the workflow/agent surface)
 * ask through here.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.pageCheckPort');

/** A report, never a gate: publishing has its own refusals (`publishBlockers` and the size
 *  limit in cms). `fix`: should be fixed before readers get the page. `warn`: worth fixing.
 *  `ok`: checked and sound. `unknown`: it could not be checked, which is never `ok`. */
export type PageCheckLevel = 'fix' | 'warn' | 'ok' | 'unknown';

export interface PageCheckResult {
  /** The editor's id for the same finding (`frontend/react/src/features/cms/publishChecks.ts`). */
  id: string;
  level: PageCheckLevel;
  /** The finding's text key in the editor's `cms` words. Two are the server's alone and
   *  have no words there yet: `checkTooLarge`, `checkSharedMissing`. */
  key: string;
  values?: Record<string, string | number>;
  /** Where it is fixed. */
  sectionId?: string;
  fixOn?: 'section' | 'page';
  /** The stored language it is in, when that is not the base text. */
  locale?: string;
}

export interface PageChecks {
  /** The page version that was checked. */
  version: number;
  at: string;
  results: PageCheckResult[];
}

export interface PageCheckRequest {
  tenantId: string;
  orgId: string;
  pageId: string;
  /** Who is asking. A form of ANOTHER org is looked up only when they may read that org. */
  subject?: string;
  /** False: only answer, and keep nothing on the page (a step that reads). */
  keep?: boolean;
}

/** Runs the checks and keeps the result on the page, with any form of another org as
 *  `unknown`: the page's other readers may not be able to read that org. Null: no such page. */
export type PageCheckRunner = (request: PageCheckRequest) => Promise<PageChecks | null>;

let runner: PageCheckRunner | null = null;
export function registerPageCheckRunner(fn: PageCheckRunner): void { runner = fn; }

/** The checks of a page as it is now, for a step that reads: nothing is kept on the page.
 *  Null means NOT CHECKED, as below. The caller has already found the page. */
export function currentPageChecks(request: Omit<PageCheckRequest, 'keep'>): Promise<PageChecks | null> {
  return run({ ...request, keep: false }, 'page_checks_failed_on_read');
}

/**
 * The checks of a page whose submit has already been committed. Never throws: a
 * failed check must not report a submitted page as not submitted. Null means NOT
 * CHECKED (no runner, or it failed), and the caller says so.
 */
export function pageChecksAfterSubmit(request: PageCheckRequest): Promise<PageChecks | null> {
  return run(request, 'page_checks_failed_after_submit');
}

async function run(request: PageCheckRequest, failed: string): Promise<PageChecks | null> {
  if (!runner) return null;
  try {
    return await runner(request);
  } catch (err) {
    log.warn(failed, { tenantId: request.tenantId, pageId: request.pageId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

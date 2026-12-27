/**
 * ADR 1370 D1 — one small row per organisation that says how many times its public
 * site has changed. The page cache puts the number in its key, so a publish is seen
 * on every server at the next request, with no message between servers: old entries
 * are simply never asked for again.
 *
 * What raises it: anything a visitor can see that is stored in the site's own rows
 * (a page going live, changing or leaving; a shared section; search settings;
 * languages; the site's name). Records drawn into a page can belong to another
 * workspace, so they cannot raise this number; pages that show them are cached
 * briefly instead (`prerenderService.ts`).
 *
 * ADR 1366 — the same row names the release that last went live. Naming it is the one
 * write that switches the site.
 */
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { onCmsPageLifecycle } from './cmsPageLifecycle.js';
import { createLogger } from '../observability/logger.js';
import { OpenwopError } from '../types.js';

const log = createLogger('host.siteState');

export interface SiteState {
  orgId: string;
  tenantId: string;
  /** Rises on every visible change. Never reused, never lowered. */
  contentSeq: number;
  updatedAt: string;
  /** ADR 1366 — the last release that went live. Never cleared: a reader who listed the
   *  pages while one was still locked must still learn that the site has moved on. */
  switchedReleaseId?: string;
  /** Its pages are not all stored yet, so no other release may switch. */
  settling?: boolean;
  /** Raised when a stalled launch is given up, so that launch cannot switch afterwards. */
  switchFence?: number;
}

const siteStates = new DurableCollection<SiteState>('site:state', (s) => s.orgId);
declareCollection('site:state', {
  owner: 'host', description: 'How many times one organisation\'s public site has changed, used to refresh cached pages', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'one row per organisation, removed with it' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['orgId', 'tenantId', 'contentSeq', 'updatedAt'],
    properties: {
      orgId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      contentSeq: { type: 'integer', minimum: 0 },
      updatedAt: { type: 'string', minLength: 1 },
      switchedReleaseId: { type: 'string', minLength: 1 },
      settling: { type: 'boolean' },
      switchFence: { type: 'integer', minimum: 0 },
    },
  },
});

/** The site's number, 0 before its first change. THROWS when it cannot be read: the
 *  caller must then draw the page fresh, because no honest key exists. */
export async function readSiteContentSeq(orgId: string): Promise<number> {
  return (await siteStates.get(orgId))?.contentSeq ?? 0;
}

const MAX_TRIES = 8;

/** Raise the number, AFTER the content write it announces. Never throws: the write is
 *  already durable, and the cost of a miss is one cache lifetime, as before. */
export async function bumpSiteContent(tenantId: string, orgId: string, cause: string): Promise<void> {
  try {
    for (let i = 0; i < MAX_TRIES; i += 1) {
      const cur = await siteStates.get(orgId);
      const next: SiteState = { ...(cur ?? { orgId, tenantId }), contentSeq: (cur?.contentSeq ?? 0) + 1, updatedAt: new Date().toISOString() };
      if (await siteStates.compareAndSwap(cur, next)) return;
    }
    log.warn('site_content_bump_contended', { tenantId, orgId, cause });
  } catch (err) {
    log.warn('site_content_bump_failed', { tenantId, orgId, cause, error: err instanceof Error ? err.message : String(err) });
  }
}

export async function readSwitchedRelease(orgId: string): Promise<string | null> {
  return (await siteStates.get(orgId))?.switchedReleaseId ?? null;
}
export async function readSwitchFence(orgId: string): Promise<number> {
  return (await siteStates.get(orgId))?.switchFence ?? 0;
}

/** `change` returns the next row, or null to leave it. Throws when the row keeps moving. */
async function changeSiteState(tenantId: string, orgId: string, change: (cur: SiteState) => SiteState | null): Promise<SiteState> {
  for (let i = 0; i < MAX_TRIES * 4; i += 1) {
    const cur = await siteStates.get(orgId);
    const base: SiteState = cur ?? { orgId, tenantId, contentSeq: 0, updatedAt: '' };
    const next = change(base);
    if (!next) return base;
    const row = { ...next, updatedAt: new Date().toISOString() };
    if (await siteStates.compareAndSwap(cur, row)) return row;
  }
  throw new OpenwopError('conflict', 'The site is being changed by someone else. Try again in a moment.', 409, { reason: 'site_busy', orgId });
}

/** ADR 1366 D2 — the moment of launch: one write, after every page is locked. `fence` is
 *  the number read before the first lock. */
export async function switchSite(tenantId: string, orgId: string, releaseId: string, fence: number): Promise<void> {
  await changeSiteState(tenantId, orgId, (cur) => {
    if (cur.switchedReleaseId === releaseId) return null;
    if (cur.settling) throw new OpenwopError('conflict', 'Another release is going live. Try again in a moment.', 409, { reason: 'release_switching', releaseId: cur.switchedReleaseId });
    if ((cur.switchFence ?? 0) !== fence) throw new OpenwopError('conflict', 'This launch took too long and was stopped. Nothing changed. Try again.', 409, { reason: 'release_timed_out', releaseId });
    return { ...cur, switchedReleaseId: releaseId, settling: true, contentSeq: cur.contentSeq + 1 };
  });
}

/** Give up a launch, unless it already switched. After `abandoned` it never can. */
export async function abandonSwitch(tenantId: string, orgId: string, releaseId: string): Promise<'abandoned' | 'switched'> {
  let switched = false;
  await changeSiteState(tenantId, orgId, (cur) => {
    switched = cur.switchedReleaseId === releaseId;
    return switched ? null : { ...cur, switchFence: (cur.switchFence ?? 0) + 1 };
  });
  return switched ? 'switched' : 'abandoned';
}

/** Every page of the release is stored. */
export async function siteSettled(tenantId: string, orgId: string, releaseId: string): Promise<void> {
  await changeSiteState(tenantId, orgId, (cur) => {
    if (cur.switchedReleaseId !== releaseId || !cur.settling) return null;
    const { settling: _done, ...rest } = cur;
    return { ...rest, contentSeq: cur.contentSeq + 1 };
  });
}

export async function deleteSiteStateForOrg(orgId: string): Promise<number> {
  return (await siteStates.delete(orgId)) ? 1 : 0;
}

/** Boot: every page change a visitor can see arrives through the one lifecycle seam. */
export function registerSiteStateHooks(): void {
  onCmsPageLifecycle('host.siteState', (e) => bumpSiteContent(e.tenantId, e.orgId, `page:${e.event}`));
}

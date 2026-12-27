/**
 * ADR 1368 D3 — changes the assistant suggested for an open page, kept for seven days.
 *
 * A row belongs to the person who asked: nobody else is shown it. It changes nothing by
 * itself; accepting one is a save of the page by that person (`proposalService.ts`).
 *
 * `cmsService.ts` imports this file for erasure and export, so it imports nothing from there.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';

export const PROPOSAL_DAYS = 7;
/** Open suggestions kept for one person on one page; the oldest goes first. */
const KEPT_PER_PAGE = 10;

/** `from` is what stood there when it was suggested: a different text now makes it out of date. */
export type ProposalChange =
  | { kind: 'field'; sectionId: string; path: string; from?: unknown; to?: unknown }
  | { kind: 'add'; section: { sectionId: string; type: string; data: Record<string, unknown> }; afterSectionId?: string }
  | { kind: 'move'; sectionId: string; afterSectionId?: string }
  | { kind: 'remove'; sectionId: string; from: Record<string, unknown> };
export type ProposalItem = ProposalChange & { id: string; reason?: string; state: 'open' | 'accepted' | 'rejected' };

export interface PageProposal {
  proposalId: string;
  tenantId: string;
  orgId: string;
  pageId: string;
  /** The person who asked, and the only one it is shown to. */
  userId: string;
  agentId?: string;
  summary: string;
  items: ProposalItem[];
  createdAt: string;
  expiresAt: string;
}

const id = { type: 'string', minLength: 1 };
export const proposals = new DurableCollection<PageProposal>('cms:proposal', (p) => p.proposalId, undefined, (p) => p.tenantId);
declareCollection('cms:proposal', {
  owner: 'cms', description: 'Changes the assistant suggested for one page, waiting for the person who asked to accept or refuse them: the old and new text and that person', tenantKey: 'field',
  pii: ['userId'], erasure: 'eraser', eraser: 'eraseCmsSubject',
  retention: { kind: 'operational', days: PROPOSAL_DAYS },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['proposalId', 'tenantId', 'orgId', 'pageId', 'userId', 'summary', 'items', 'createdAt', 'expiresAt'],
    properties: {
      proposalId: id, tenantId: id, orgId: id, pageId: id, userId: id, agentId: id, summary: { type: 'string' },
      items: { type: 'array', items: { type: 'object' } }, createdAt: id, expiresAt: id,
    },
  },
});
declarePiiFields('cms:proposal', ['userId'], { maskGloballyByFieldName: false });

const live = (p: PageProposal, now = Date.now()): boolean => Date.parse(p.expiresAt) > now;

/** What this person still has to decide on this page, newest first. */
export async function openProposals(tenantId: string, orgId: string, pageId: string, userId: string): Promise<PageProposal[]> {
  return (await proposals.listForTenantIndexed(tenantId))
    .filter((p) => p.orgId === orgId && p.pageId === pageId && p.userId === userId && live(p) && p.items.some((i) => i.state === 'open'))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.proposalId.localeCompare(b.proposalId));
}
export async function getProposal(tenantId: string, orgId: string, pageId: string, userId: string, proposalId: string): Promise<PageProposal | null> {
  const p = await proposals.get(proposalId);
  return p && p.tenantId === tenantId && p.orgId === orgId && p.pageId === pageId && p.userId === userId && live(p) ? p : null;
}
export async function keepProposal(row: PageProposal): Promise<void> {
  await proposals.put(row);
  const older = (await openProposals(row.tenantId, row.orgId, row.pageId, row.userId)).slice(KEPT_PER_PAGE);
  for (const p of older) await proposals.delete(p.proposalId);
}

/** The retention of this store: rows past their seven days. */
export async function dropExpiredProposals(now = Date.now()): Promise<number> {
  let n = 0;
  for (let afterId: string | undefined; ;) {
    const page = await proposals.listByPrefixPage('', { limit: 200, ...(afterId ? { afterId } : {}) });
    for (const p of page.items) if (!live(p, now) && (await proposals.delete(p.proposalId))) n += 1;
    if (!page.lastId) return n;
    afterId = page.lastId;
  }
}
export async function deleteProposalsWhere(tenantId: string, gone: (p: PageProposal) => boolean): Promise<number> {
  let n = 0;
  for (const p of await proposals.listForTenantIndexed(tenantId)) if (gone(p) && (await proposals.delete(p.proposalId))) n += 1;
  return n;
}
export async function proposalsOfSubject(tenantId: string, hit: (v: unknown) => boolean): Promise<object[]> {
  return (await proposals.listForTenantIndexed(tenantId)).filter((p) => hit(p.userId))
    .map((p) => ({ proposalId: p.proposalId, orgId: p.orgId, pageId: p.pageId, userId: p.userId, summary: p.summary, createdAt: p.createdAt, expiresAt: p.expiresAt }));
}

/**
 * Links from another feature's record to a CRM contact, company or deal (issue 7217).
 *
 * The features that hold one (projects, the kanban board) must not import `crm`, which owns
 * the records and the rule for who may link one. `crm` registers the check at boot; with
 * none registered there is nothing to name, so every link is refused, with the answer a
 * missing record gets.
 */
import type { Request } from 'express';
import type { CrmRecordEntity, CrmRecordMergedEvent } from './crmRecordLifecycle.js';

export interface CrmLink {
  kind: CrmRecordEntity;
  id: string;
  /** The merged-away record this link named, so undoing the merge can put it back. */
  mergedFrom?: string;
}

const KINDS: readonly CrmRecordEntity[] = ['contact', 'company', 'deal'];
const MAX_ID = 200;

export type CrmLinkCheck = (req: Request, tenantId: string, orgId: string, link: CrmLink) => Promise<boolean>;
let check: CrmLinkCheck | null = null;

export function registerCrmLinkCheck(next: CrmLinkCheck): void {
  check = next;
}

/** May this caller link this record from a row of `orgId`? */
export async function callerCanLinkCrm(req: Request, tenantId: string, orgId: string, link: CrmLink): Promise<boolean> {
  return check ? check(req, tenantId, orgId, link) : false;
}

/** `{ kind, id }` from a caller, or null when it is not one. Nothing else is kept. */
export function parseCrmLink(raw: unknown): CrmLink | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { kind, id } = raw as { kind?: unknown; id?: unknown };
  const known = KINDS.find((k) => k === kind);
  return known && typeof id === 'string' && id.length > 0 && id.length <= MAX_ID ? { kind: known, id } : null;
}

export const sameCrmLink = (a: CrmLink, b: CrmLink): boolean => a.kind === b.kind && a.id === b.id;

/** Where a link points after a merge, or after one is undone. Null: not this link's merge. */
export function mergedCrmLink(link: CrmLink, e: CrmRecordMergedEvent): CrmLink | null {
  return link.kind === e.entity && link.id === e.sourceId ? { kind: link.kind, id: e.survivorId, mergedFrom: e.sourceId } : null;
}
export function unmergedCrmLink(link: CrmLink, e: CrmRecordMergedEvent): CrmLink | null {
  return link.kind === e.entity && link.id === e.survivorId && link.mergedFrom === e.sourceId ? { kind: link.kind, id: e.sourceId } : null;
}

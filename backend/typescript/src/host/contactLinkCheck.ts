/**
 * ADR 1256 D2 — may a caller put this contact on a row of `orgId`? For features that must
 * not import `crm`, which owns contacts and the rule (`canLinkContact`).
 *
 * `crm` registers the check at boot. With none registered (`crm` is not in the build) the
 * answer is no: there is no contact to name, so an id gets the answer a missing one gets.
 */
import type { Request } from 'express';

export type ContactLinkCheck = (req: Request, tenantId: string, orgId: string, contactId: string) => Promise<boolean>;

let check: ContactLinkCheck | null = null;

/** Returns the check it replaces. */
export function registerContactLinkCheck(next: ContactLinkCheck | null): ContactLinkCheck | null {
  const before = check;
  check = next;
  return before;
}

export async function callerCanLinkContact(req: Request, tenantId: string, orgId: string, contactId: string): Promise<boolean> {
  return check ? check(req, tenantId, orgId, contactId) : false;
}

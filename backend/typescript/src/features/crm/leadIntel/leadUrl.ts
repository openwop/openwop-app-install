/**
 * ADR 0954 D10 — the one address of a lead: its client's queue, opened on that lead.
 * Both lead notices use it. Notices sent before it link to
 * `/campaign-studio?client=…&lead=…`, which the frontend sends here.
 */
export const leadUrl = (orgId: string, contactId: string): string =>
  `/crm?tab=leads&client=${encodeURIComponent(orgId)}&lead=${encodeURIComponent(contactId)}`;

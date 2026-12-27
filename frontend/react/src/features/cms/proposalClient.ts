/** ADR 1368 D3 — the assistant's suggestions for the open page, and deciding on them. */
import { authedHeaders, fetchOpts } from '../../client/config.js';
import { asJson, base, type Page } from './cmsClient.js';

export type ProposalItem = { id: string; reason?: string; state: 'open' | 'accepted' | 'rejected'; outOfDate?: true } & (
  | { kind: 'field'; sectionId: string; path: string; from?: unknown; to?: unknown }
  | { kind: 'add'; section: { sectionId: string; type: string; data: Record<string, unknown> }; afterSectionId?: string }
  | { kind: 'move'; sectionId: string; afterSectionId?: string }
  | { kind: 'remove'; sectionId: string; from: Record<string, unknown> }
);
export interface PageProposal { proposalId: string; pageId: string; summary: string; items: ProposalItem[]; createdAt: string; expiresAt: string }
/** `conversationId`: the saved conversation this person had about this page, if any. */
export interface PageProposals { proposals: PageProposal[]; conversationId?: string }

const url = (orgId: string, pageId: string, tail = ''): string => `${base(orgId)}/pages/${encodeURIComponent(pageId)}/proposals${tail}`;
export async function listProposals(orgId: string, pageId: string): Promise<PageProposals> {
  return asJson<PageProposals>(await fetch(url(orgId, pageId), fetchOpts({ headers: authedHeaders() })), 'listProposals');
}
export async function decideProposal(orgId: string, pageId: string, proposalId: string, accept: string[], reject: string[]): Promise<{ page: Page; proposal: PageProposal }> {
  return asJson(await fetch(url(orgId, pageId, `/${encodeURIComponent(proposalId)}/decide`), fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ accept, reject }),
  })), 'decideProposal');
}

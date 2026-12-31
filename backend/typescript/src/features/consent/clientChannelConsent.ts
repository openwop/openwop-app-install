/**
 * ADR 0955 Q7 (team-lead decision 2026-10-20) — per-CLIENT channel consent, owned by CONSENT.
 *
 * In an agency workspace each client is a separate sender and brand, and TCPA/CTIA practice
 * ties consent to the brand that collected it. A workspace-level `marketing.sms: true` names no
 * brand, so it never reaches a client: a client may text a person only when THAT client holds a
 * grant (`granted: true`). This is an opt-IN record, which is why it is not an ADR 0905 topic
 * (topics are opt-out only, `topicOptOuts.ts`, architect E5).
 *
 * The decision stays in the ONE evaluator: `isAllowed(…, 'marketing.sms', {client: {orgId}})`
 * denies on an erasure tombstone, then a workspace-level `false` (STOPALL / an explicit no),
 * then a missing or `false` grant; topic narrowing applies after.
 *
 * Lifecycle mirrors the topic store: PII-declared, erased with the subject, and a CRM merge
 * carries rows onto the survivor where a `false` always wins and a `true` lands only where the
 * survivor has no row (the same person — no widening past what they gave). An erased subject's
 * grant cannot be written (ADR 0657 D10).
 *
 * ADR 0905 (correction 2026-12-23) — the same store keeps a person's OWN YES (`ownYes`): one
 * sender, one channel, one address, when and how, written as they say it. It is what lets that
 * sender past a workspace-wide kept no (`crm/suppressionService.ts`). It is about an address and
 * not a contact, so no edit, move, merge or import touches it; it never grants consent.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { onCrmRecordMerged } from '../../host/crmRecordLifecycle.js';
import { campaignClientOf } from '../../host/campaignClients.js';
import { OpenwopError } from '../../types.js';

export type ClientConsentChannel = 'sms';
export type OwnYesChannel = 'email' | 'sms';

export interface ClientChannelGrant {
  tenantId: string; orgId: string; subjectKey: string; channel: OwnYesChannel;
  granted: boolean; source: string; at: string;
  /** The person's own yes: `subjectKey` is the normalized address, `orgId` the sender. */
  ownYes?: true;
}

const key = (tenantId: string, orgId: string, subjectKey: string, channel: ClientConsentChannel): string =>
  JSON.stringify([tenantId, orgId, subjectKey, channel]);
/** An own yes is keyed address first, so every sender's for one address is one prefix. */
const yesPrefix = (tenantId: string, channel: OwnYesChannel, address: string): string => `${JSON.stringify(['yes', tenantId, channel, address]).slice(0, -1)},`;
const yesKey = (tenantId: string, channel: OwnYesChannel, address: string, sender: string): string => JSON.stringify(['yes', tenantId, channel, address, sender]);
const keyOfRow = (r: ClientChannelGrant): string => (r.ownYes
  ? yesKey(r.tenantId, r.channel, r.subjectKey, r.orgId)
  : JSON.stringify([r.tenantId, r.orgId, r.subjectKey, r.channel]));
const grants = new DurableCollection<ClientChannelGrant>('consent:client-channel', (r) => keyOfRow(r), undefined, (r) => r.tenantId);
declareCollection('consent:client-channel', { // ADR 1169 P2
  owner: 'consent', description: 'The SMS consent grant or withdrawal a client org recorded for one subject, and a person\'s own yes to one sender on one channel, kept by address', tenantKey: 'indexed', pii: ['subjectKey'], erasure: 'eraser', eraser: 'eraseClientChannelGrants', retention: { kind: 'permanent', reason: 'kept until changed, ended by a later no, or the subject is erased' },
});
declarePiiFields('consent.client-channel', ['subjectKey'], { maskGloballyByFieldName: false });

/** The client's grant for this subject and channel, or null. A point read. */
export async function getClientChannelGrant(tenantId: string, orgId: string, subjectKey: string, channel: ClientConsentChannel): Promise<ClientChannelGrant | null> {
  if (!tenantId || !orgId || !subjectKey) return null;
  const row = await grants.get(key(tenantId, orgId, subjectKey, channel));
  return row && row.tenantId === tenantId && row.orgId === orgId && row.subjectKey === subjectKey ? row : null;
}

/**
 * Record a client's grant (or its withdrawal). The erasure write barrier (ADR 0657 D10) is
 * passed in by `consentService`, which owns the tombstone, so this module imports nothing back.
 */
export async function setClientChannelGrant(
  input: { tenantId: string; orgId: string; subjectKey: string; channel: ClientConsentChannel; granted: boolean; source: string },
  assertNotErased: (tenantId: string, subjectKey: string) => Promise<void>,
): Promise<ClientChannelGrant> {
  if (!input.orgId || !input.subjectKey) throw new OpenwopError('validation_error', 'A client grant needs an org and a subject.', 400, {});
  await assertNotErased(input.tenantId, input.subjectKey);
  const row: ClientChannelGrant = { ...input, at: new Date().toISOString() };
  await grants.put(row);
  return row;
}

async function rowsForSubject(tenantId: string, subjectKey: string): Promise<ClientChannelGrant[]> {
  const address = normalizeAddress(subjectKey);
  return (await grants.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId && r.subjectKey === (r.ownYes ? address : subjectKey));
}

/** Email lower-cased, a number as `+` and digits: the forms the suppression list uses. */
const normalizeAddress = (raw: string): string => (raw.includes('@') ? raw.trim().toLowerCase() : raw.trim().replace(/[^\d+]/g, ''));

/** The workspace itself as a sender. */
const WORKSPACE_SENDER = '*';
/**
 * Who a send from this org is, to the person. A Campaign Studio client is its own sender; any
 * other org's email is the workspace's. A text comes from a number bound to one org, so an SMS
 * sender is always that org.
 */
async function senderOf(tenantId: string, orgId: string | undefined, channel: OwnYesChannel): Promise<{ sender: string; client: boolean }> {
  const client = !!orgId && !!(await campaignClientOf(tenantId, orgId));
  return { sender: orgId && (client || channel === 'sms') ? orgId : WORKSPACE_SENDER, client };
}

/** The person's own yes to this sender at this address, or null. `client`: the sender is one. */
export async function ownYesTo(tenantId: string, orgId: string | undefined, channel: OwnYesChannel, address: string): Promise<{ at: string; client: boolean } | null> {
  const a = normalizeAddress(address);
  if (!tenantId || !a) return null;
  const { sender, client } = await senderOf(tenantId, orgId, channel);
  const row = await grants.get(yesKey(tenantId, channel, a, sender));
  return row?.ownYes && row.granted && row.tenantId === tenantId && row.orgId === sender && row.channel === channel && row.subjectKey === a ? { at: row.at, client } : null;
}

export interface OwnYes { tenantId: string; orgId: string | undefined; channel: OwnYesChannel; address: string; source: string; at?: string }
/** Write it, at the moment of the act only. The erasure barrier is passed in, as above. */
export async function setOwnYes(input: OwnYes, assertNotErased: (tenantId: string, subjectKey: string) => Promise<void>): Promise<void> {
  const { tenantId, channel, source } = input;
  const address = normalizeAddress(input.address);
  if (!tenantId || !address) throw new OpenwopError('validation_error', 'A yes needs an address.', 400, {});
  await assertNotErased(tenantId, address);
  const { sender } = await senderOf(tenantId, input.orgId, channel);
  const id = yesKey(tenantId, channel, address, sender);
  const at = input.at ?? new Date().toISOString();
  const earlier = await grants.get(id);
  if (earlier && earlier.at >= at) return; // a form delivered late does not age a newer yes
  await grants.put({ tenantId, orgId: sender, subjectKey: address, channel, granted: true, source, at, ownYes: true });
  try { await assertNotErased(tenantId, address); } // an erasure that ran between the two
  catch (err) { await grants.delete(id); throw err; }
}

/** The person said no to this sender later: their yes to it ends. */
export async function endOwnYes(tenantId: string, orgId: string | undefined, channel: OwnYesChannel, address: string): Promise<void> {
  const { sender } = await senderOf(tenantId, orgId, channel);
  await grants.delete(yesKey(tenantId, channel, normalizeAddress(address), sender));
}

/** They said no to every sender. */
export async function endEveryOwnYes(tenantId: string, channel: OwnYesChannel, address: string): Promise<void> {
  for (const r of await ownYesRows(tenantId, [channel], [address])) await grants.delete(keyOfRow(r));
}

async function ownYesRows(tenantId: string, channels: readonly OwnYesChannel[], addresses: readonly string[]): Promise<ClientChannelGrant[]> {
  if (!tenantId) return [];
  const out: ClientChannelGrant[] = [];
  for (const address of new Set(addresses.map(normalizeAddress).filter(Boolean))) {
    for (const channel of channels) {
      out.push(...(await grants.listByPrefix(yesPrefix(tenantId, channel, address))).filter((r) => r.ownYes === true && r.tenantId === tenantId && r.subjectKey === address));
    }
  }
  return out;
}

/** Erasure by contact: the yeses kept under the person's addresses. Returns how many went. */
export async function eraseOwnYesForAddresses(tenantId: string, addresses: readonly string[]): Promise<number> {
  const rows = await ownYesRows(tenantId, ['email', 'sms'], addresses);
  for (const r of rows) await grants.delete(keyOfRow(r));
  return rows.length;
}

/** The access-export mirror of `eraseOwnYesForAddresses`. Read only. */
export async function exportOwnYesForAddresses(tenantId: string, addresses: readonly string[]): Promise<Array<Pick<ClientChannelGrant, 'orgId' | 'subjectKey' | 'channel' | 'source' | 'at'>>> {
  return (await ownYesRows(tenantId, ['email', 'sms'], addresses)).map((r) => ({ orgId: r.orgId, subjectKey: r.subjectKey, channel: r.channel, source: r.source, at: r.at }));
}

/** The clients this subject withdrew from on a channel (their latest word was no). */
export async function clientsWithdrawnFrom(tenantId: string, subjectKey: string, channel: ClientConsentChannel): Promise<string[]> {
  if (!tenantId || !subjectKey) return [];
  return (await rowsForSubject(tenantId, subjectKey)).filter((r) => r.channel === channel && !r.granted).map((r) => r.orgId);
}

/** Subject erasure — throws after doing all it can, so `eraseSubject` counts a failure. */
export async function eraseClientChannelGrants(tenantId: string, subjectKey: string): Promise<void> {
  let failed = 0;
  for (const r of await rowsForSubject(tenantId, subjectKey)) {
    try { await grants.delete(keyOfRow(r)); } catch { failed += 1; }
  }
  if (failed > 0) throw new Error(`client channel grant erasure incomplete: ${failed} row(s) could not be deleted`);
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseClientChannelGrants`, matched
 * the SAME way (the tenant index, `subjectKey` equal to the key, exactly).
 *  - `clientChannelConsent`: each per-client channel consent recorded for the
 *    person: the client org, the channel, granted or withdrawn, the source, when.
 * Read only.
 */
export async function exportClientChannelGrants(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const out = (await rowsForSubject(tenantId, subjectKey))
    .sort((a, b) => a.orgId.localeCompare(b.orgId) || a.channel.localeCompare(b.channel))
    .map((r) => ({ orgId: r.orgId, subjectKey: r.subjectKey, channel: r.channel, granted: r.granted, source: r.source, at: r.at }));
  return out.length ? { clientChannelConsent: out } : {};
}

/** Registered at consent boot, toggle-independently (like the consent eraser). */
export function registerClientChannelConsentLifecycle(): void {
  registerSubjectEraser(eraseClientChannelGrants);
  registerSubjectExporter(exportClientChannelGrants, { mirrors: ['eraseClientChannelGrants'] });
  onCrmRecordMerged('consent-client-channel-merge', async ({ tenantId, entity, sourceId, survivorId }) => {
    if (entity !== 'contact' || !sourceId || !survivorId || sourceId === survivorId) return;
    for (const r of await rowsForSubject(tenantId, sourceId)) {
      if (r.ownYes || r.channel !== 'sms') continue; // about an address, not a contact
      const mine = await getClientChannelGrant(tenantId, r.orgId, survivorId, r.channel);
      // A `false` always wins; a `true` lands only where the survivor has no row.
      if ((mine === null || (!r.granted && mine.granted))) {
        await grants.put({ ...r, subjectKey: survivorId, source: `merge:${sourceId}`, at: new Date().toISOString() });
      }
    }
  });
}

// Core-shrink W2d1 — register on load, beside the store: this module is compiled into
// every build that can write these rows (consentService imports it), including one that
// leaves the consent FEATURE out, so its eraser must not wait for `feature.ts`.
// Idempotent (the eraser/exporter by reference, the merge hook by key).
registerClientChannelConsentLifecycle();

/** ADR 1227 P5 (PRV-7) — the workspace's client channel grants, for the business export. */
export async function exportClientChannelGrantsBusinessData(tenantId: string): Promise<FeatureDataSections> {
  return { clientChannelGrants: (await grants.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId) };
}

/**
 * ADR 1042 D7 — the person a relay device belongs to.
 *
 * A device's messages land in its owner's main-chat conversations, and its
 * turns run as that owner. `relay_devices` has no owner column, so the owner is
 * recorded beside it at ACTIVATION (ADR 1043 D3), from the AUTHENTICATED caller
 * (never the request body), who must be the person who registered it. A device
 * activated with no signed-in user (an operator key) has no owner, and its
 * conversation-mode messages are dropped (fail empty).
 */
import { DurableCollection, hostExtStorage } from '../host/hostExtPersistence.js';
import { declareCollection } from '../host/dataCatalog.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../host/subjectExport.js';
import { subjectKeyForms } from '../host/subjectErasureRedaction.js';
import { eraseRelayRegistrationSubject, listRelayRegistrationsForExport } from './relayLifecycle.js';
import { deleteRelayInboundClaims, listRelayInboundClaimsForExport } from './inboundClaims.js';

interface RelayOwner { relayId: string; tenantId: string; ownerUserId: string; ownerPersonalTenant?: string; ownerAccountId?: string; recordedAt: string }

const owners = new DurableCollection<RelayOwner>('messaging:relay-owner', (o) => o.relayId, undefined, (o) => o.tenantId);
declareCollection('messaging:relay-owner', { // ADR 1169 P2
  owner: 'host', description: 'The person a relay device belongs to: the owner user, their personal workspace and their own account id on the channel', tenantKey: 'indexed', pii: ['ownerUserId', 'ownerAccountId'], erasure: 'eraser', eraser: 'eraseRelayOwnerSubject', retention: { kind: 'permanent', reason: 'kept until the device is revoked or its owner is erased' },
});

export async function recordRelayOwner(relayId: string, tenantId: string, ownerUserId: string, ownerPersonalTenant?: string, ownerAccountId?: string): Promise<void> {
  await owners.put({
    relayId, tenantId, ownerUserId,
    ...(ownerPersonalTenant ? { ownerPersonalTenant } : {}),
    ...(ownerAccountId ? { ownerAccountId } : {}),
    recordedAt: new Date().toISOString(),
  });
}

/** The device's owner, only when the row is for the same tenant as the device. */
export async function getRelayOwner(relayId: string, tenantId: string): Promise<string | null> {
  return (await getRelayOwnerRecord(relayId, tenantId))?.ownerUserId ?? null;
}

/** The owner plus their own personal workspace (the presence check needs both, M4). */
export async function getRelayOwnerRecord(relayId: string, tenantId: string): Promise<{ ownerUserId: string; ownerPersonalTenant?: string; ownerAccountId?: string } | null> {
  const o = await owners.get(relayId);
  if (!o || o.tenantId !== tenantId) return null;
  return {
    ownerUserId: o.ownerUserId,
    ...(o.ownerPersonalTenant ? { ownerPersonalTenant: o.ownerPersonalTenant } : {}),
    ...(o.ownerAccountId ? { ownerAccountId: o.ownerAccountId } : {}),
  };
}

/** ADR 1043 D3 — the owner changes the self lane's account id. False when there is no owner row. */
export async function setRelayOwnerAccountId(relayId: string, tenantId: string, accountId: string | undefined): Promise<boolean> {
  const o = await owners.get(relayId);
  if (!o || o.tenantId !== tenantId) return false;
  const next: RelayOwner = { ...o };
  if (accountId) next.ownerAccountId = accountId; else delete next.ownerAccountId;
  await owners.put(next);
  return true;
}

export async function deleteRelayOwner(relayId: string): Promise<void> {
  await owners.delete(relayId);
}

/**
 * ADR 1042 D8 — subject erasure (ADR 0464): an erased owner's device rows are
 * DELETED. The device then has no owner, so its conversation-mode messages are
 * dropped (fail empty) instead of running as a person who asked to be forgotten.
 * ADR 1043 RELAY-LOG-RETENTION-1: the device's `messaging_delivery_log` rows too,
 * and the inbound dedup claims of the owner's devices or of the key as a contact.
 */
export async function eraseRelayOwnerSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const forms = subjectKeyForms(subjectKey).forms;
  let rowsTouched = 0;
  const owned: string[] = [];
  for (const o of await owners.listForTenantIndexed(tenantId)) {
    if (!forms.has(o.ownerUserId)) continue;
    owned.push(o.relayId);
    // ADR 1043 RELAY-LOG-RETENTION-1 — the device's delivery log goes with its owner,
    // and BEFORE the owner row: that row is the only record of whose device it was,
    // so this is the one place the owner leg can live without depending on eraser
    // order. (`eraseRelayDeliveryLogSubject` owns the other leg: the contact id.)
    rowsTouched += await hostExtStorage().deleteDeliveryLogForRelay(tenantId, o.relayId);
    await owners.delete(o.relayId);
    rowsTouched += 1;
  }
  // ADR 1043 RELAY-LOG-RETENTION-1 — the inbound dedup claims (`messaging:inbound-claim`,
  // each keyed by a conversation id). This eraser is the ONE eraser for that store:
  // the owner's devices' claims, and the claims whose conversation id EQUALS the key.
  rowsTouched += await deleteRelayInboundClaims(tenantId, { relayIds: owned, conversationId: subjectKey });
  // ADR 1043 — a registration not yet activated names who registered it.
  rowsTouched += await eraseRelayRegistrationSubject(tenantId, subjectKey);
  return { rowsTouched };
}

/** Called from `host/hostSubjectErasers.ts` (rows are written with the feature off too). */
export function registerRelayOwnerErasure(): void {
  registerSubjectEraser(eraseRelayOwnerSubject);
  registerSubjectExporter(exportRelayOwnerSubject, { mirrors: ['eraseRelayOwnerSubject'] });
}

/** The delivery-log read cap (`listDeliveryLog` clamps at 1000, newest first). */
export const RELAY_EXPORT_LOG_LIMIT = 1000;

/**
 * ADR 1170 P2 — the access-export mirror of `eraseRelayOwnerSubject`, matched the
 * SAME way (the tenant index, `ownerUserId` in `subjectKeyForms`; claims of the
 * owned devices or whose conversation equals the key; registrations by them):
 *  - `relayDevicesOwned`: each relay device the person owns: the device id,
 *    their personal workspace and their own account id on the channel, when.
 *  - `relayDeliveryLog`: the owned devices' delivery-log rows: channel,
 *    direction, status, when. The external contact (`conversationId`) is
 *    `other-participant`, and the free-text `detail` is left out. The log is
 *    read newest first up to `RELAY_EXPORT_LOG_LIMIT` rows across the tenant
 *    (it ages out after 7 days); `relayDeliveryLogCapped` says when that cap
 *    was reached.
 *  - `relayInboundClaims`: the dedup claims of the owned devices, and of the key
 *    as a contact: device, when (no platform message id).
 *  - `relayRegistrations`: devices the person registered and has not activated.
 * Read only.
 */
export async function exportRelayOwnerSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const owned = (await owners.listForTenantIndexed(tenantId)).filter((o) => o.tenantId === tenantId && forms.has(o.ownerUserId))
    .sort((a, b) => a.relayId.localeCompare(b.relayId));
  const ids = new Set(owned.map((o) => o.relayId));
  const log = ids.size ? await hostExtStorage().listDeliveryLog({ tenantId, limit: RELAY_EXPORT_LOG_LIMIT }) : [];
  const logRows = log.filter((r) => r.tenantId === tenantId && r.relayId !== undefined && ids.has(r.relayId))
    .map((r) => ({ logId: r.logId, relayId: r.relayId, channel: r.channel, direction: r.direction, conversationId: 'other-participant', status: r.status, at: r.at }));
  const claims = await listRelayInboundClaimsForExport(tenantId, { relayIds: [...ids], conversationId: subjectKey });
  const registrations = await listRelayRegistrationsForExport(tenantId, subjectKey);
  return {
    ...(owned.length ? { relayDevicesOwned: owned.map((o) => ({
      relayId: o.relayId, ownerUserId: o.ownerUserId,
      ...(o.ownerPersonalTenant ? { ownerPersonalTenant: o.ownerPersonalTenant } : {}),
      ...(o.ownerAccountId ? { ownerAccountId: o.ownerAccountId } : {}), recordedAt: o.recordedAt,
    })) } : {}),
    ...(logRows.length ? { relayDeliveryLog: logRows } : {}),
    ...(log.length >= RELAY_EXPORT_LOG_LIMIT ? { relayDeliveryLogCapped: [{ limit: RELAY_EXPORT_LOG_LIMIT }] } : {}),
    ...(claims.length ? { relayInboundClaims: claims } : {}),
    ...(registrations.length ? { relayRegistrations: registrations } : {}),
  };
}

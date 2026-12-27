/**
 * ADR 0955 D3 — which client a Twilio SMS number sends for. `{tenant, number} → {orgId?,
 * connectionId}`, admin-set, never read from a request.
 *
 * Two readers: the inbound `twilio-sms` observer (a STOP to client A's number is scoped to
 * client A's sender) and the SMS exit guard (`host/smsAdapter.ts`: a send from client A's
 * number is checked against client A's rows). It is NOT the ADR 0175 connection pairing,
 * which is one reply channel per connection; a Twilio account carries many numbers, one
 * per client. It is tied to the connection so it cannot drift from it: the connection must
 * be this tenant's, an org-scoped connection fixes the client, and a revoked connection
 * drops its numbers (`dropSmsSendersForConnection`).
 */
import { declareCollection } from '../../host/dataCatalog.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import { OpenwopError } from '../../types.js';
import { cleanString } from '../../host/boundedStrings.js';
import { getConnection } from '../connections/connectionsService.js';
import { getOrg } from '../../host/accessControlService.js';
import { normalizeChannelAddress } from './suppressionService.js';

export interface SmsSenderBinding {
  /** `${tenantId}::${number}` */
  key: string;
  tenantId: string;
  /** E.164. */
  number: string;
  /** The client this number sends for. Absent ⇒ the workspace's own sender. */
  orgId?: string;
  connectionId: string;
  boundBy: string;
  boundAt: string;
}

const bindings = new DurableCollection<SmsSenderBinding>('crm:sms-sender', (b) => b.key, undefined, (b) => b.tenantId);
declareCollection('crm:sms-sender', { // ADR 1169 P2
  owner: 'crm', description: 'Which client a Twilio SMS number sends for: number, org, connection and who bound it', tenantKey: 'indexed', pii: ['boundBy'], erasure: 'eraser', eraser: 'eraseCrmTaskAssignees', retention: { kind: 'permanent', reason: 'kept until unbound; dropped when its connection is revoked' },
  references: [{ field: 'connectionId', target: 'connections:connection', onDelete: 'cascade' }],
});
const keyOf = (tenantId: string, number: string): string => `${tenantId}::${number}`;

/** Census wave E (ADR 0464 §9) — the member who bound a sender number is erased:
 *  `boundBy` becomes the erased marker and the binding keeps sending. The number is the
 *  business's own, not a person's. */
export async function eraseSmsSenderBinders(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  return tombstoneSubjectFields(bindings, (b) => b.key, tenantId, forms, ['boundBy']);
}

/** The binding for a number in this tenant, or null (also for a number that is not E.164). */
export async function getSmsSender(tenantId: string, rawNumber: string): Promise<SmsSenderBinding | null> {
  const number = normalizeChannelAddress('sms', rawNumber);
  if (!number) return null;
  const row = await bindings.get(keyOf(tenantId, number));
  return row && row.tenantId === tenantId ? row : null;
}

export async function listSmsSenders(tenantId: string): Promise<SmsSenderBinding[]> {
  return (await bindings.listForTenantIndexed(tenantId)).filter((b) => b.tenantId === tenantId).sort((a, b) => a.number.localeCompare(b.number));
}

export async function setSmsSender(input: { tenantId: string; number: string; orgId?: string; connectionId: string; boundBy: string }): Promise<SmsSenderBinding> {
  const number = normalizeChannelAddress('sms', input.number);
  if (!number) throw new OpenwopError('validation_error', 'The sender number must be E.164 (+ and country code).', 400, { field: 'number' });
  const connectionId = cleanString(input.connectionId, 160);
  const connection = connectionId ? await getConnection(input.tenantId, connectionId) : null;
  if (!connection) throw new OpenwopError('not_found', 'Connection not found.', 404, { field: 'connectionId' });
  if (connection.provider !== 'twilio') throw new OpenwopError('validation_error', 'SMS numbers bind to a Twilio connection.', 400, { field: 'connectionId', reason: 'not_twilio' });
  const orgId = cleanString(input.orgId, 160) || undefined;
  if (orgId) {
    const org = await getOrg(orgId);
    if (!org || org.tenantId !== input.tenantId) throw new OpenwopError('not_found', 'Organization not found.', 404, { field: 'orgId' });
  }
  if (connection.orgId && connection.orgId !== orgId) {
    throw new OpenwopError('validation_error', 'This connection belongs to one client; bind its numbers to that client.', 400, { field: 'orgId', reason: 'connection_org_mismatch' });
  }
  const row: SmsSenderBinding = { key: keyOf(input.tenantId, number), tenantId: input.tenantId, number, ...(orgId ? { orgId } : {}), connectionId, boundBy: input.boundBy, boundAt: new Date().toISOString() };
  await bindings.put(row);
  return row;
}

export async function removeSmsSender(tenantId: string, rawNumber: string): Promise<boolean> {
  const row = await getSmsSender(tenantId, rawNumber);
  return row ? bindings.delete(row.key) : false;
}

/** A revoked connection drops every number bound through it. */
export async function dropSmsSendersForConnection(tenantId: string, connectionId: string): Promise<number> {
  let n = 0;
  for (const b of await listSmsSenders(tenantId)) {
    if (b.connectionId === connectionId && (await bindings.delete(b.key))) n += 1;
  }
  return n;
}

/** ADR 1170 P2 — the read half of `scrubSmsSenderBinder`: each SMS number this
 *  person bound to a client. Read only. */
export async function smsSendersBoundBy(tenantId: string, matches: (id: string) => boolean): Promise<SmsSenderBinding[]> {
  return (await bindings.listForTenantIndexed(tenantId))
    .filter((row) => row.tenantId === tenantId && typeof row.boundBy === 'string' && matches(row.boundBy))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** Data A+ assessment RI-2 — redact an erased member's id in `boundBy`; the row
 *  stays (the org's record). Called by the CRM member eraser. Returns rows changed. */
export async function scrubSmsSenderBinder(tenantId: string, matches: (id: string) => boolean, marker: string): Promise<number> {
  let n = 0;
  for (const row of await bindings.listForTenantIndexed(tenantId)) {
    const v = row.boundBy;
    if (typeof v === 'string' && v !== marker && matches(v)) { await bindings.put({ ...row, boundBy: marker }); n += 1; }
  }
  return n;
}

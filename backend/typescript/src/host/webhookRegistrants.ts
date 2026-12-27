/**
 * Who registered a webhook (ADR 0755 correction 2026-12-23): the subject erasure and
 * access export of `webhooks.created_by`.
 *
 * A webhook is the workspace's integration, so it outlives the person who added it:
 * erasure replaces their id with `[erased]` and the webhook keeps delivering. The
 * registered address and the signing secret are the workspace's, never in the export.
 */
import { hostExtStorage } from './hostExtPersistence.js';
import { ERASED } from './subjectErasureRedaction.js';
import type { WebhookSubscriptionRecord } from '../types.js';

async function registeredBy(tenantId: string, forms: ReadonlySet<string>): Promise<WebhookSubscriptionRecord[]> {
  return (await hostExtStorage().listWebhooks({ tenantId })).filter((w) => w.createdBy !== undefined && forms.has(w.createdBy));
}

/** True for a webhook whose registrant's data was erased. */
export function isErasedRegistrant(createdBy: string | undefined): boolean {
  return createdBy === ERASED;
}

export async function eraseWebhookRegistrantSubject(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  let touched = 0;
  for (const w of await registeredBy(tenantId, forms)) {
    if (await hostExtStorage().setWebhookCreator(tenantId, w.subscriptionId, w.createdBy ?? null, ERASED)) touched += 1;
  }
  return touched;
}

export async function listWebhooksForSubjectExport(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await registeredBy(tenantId, forms)).map((w) => ({
    subscriptionId: w.subscriptionId, events: w.events, createdAt: w.createdAt, createdBy: w.createdBy,
  }));
}

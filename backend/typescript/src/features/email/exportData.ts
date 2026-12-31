/**
 * ADR 1227 P5 (PRV-7) — the email business export: templates and their versions,
 * campaigns, send attempts, engagement events, subscription topics, org settings,
 * campaign schedules and bounce webhook registrations.
 *
 * Left out:
 *  - engagement link tokens: each opens one recipient's links, so a token is a
 *    credential;
 *  - the per-contact copy of engagement events and its migration marker, and the
 *    due-schedule index: derived from the rows above;
 *  - soft-bounce streaks, webhook liveness and last test sends: operational state.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportEmailWebhookConfigs } from './bounceWebhooks.js';
import { exportEmailCampaigns, exportEmailSendLogs, exportEmailSettings, exportEmailTemplates, exportEmailTemplateVersions, exportEmailTopics } from './emailService.js';
import { exportEmailEngagementEvents } from './engagementService.js';
import { exportEmailSchedules } from './scheduledSends.js';

export async function exportEmailData(tenantId: string): Promise<FeatureDataSections> {
  return {
    templates: await exportEmailTemplates(tenantId),
    templateVersions: await exportEmailTemplateVersions(tenantId),
    campaigns: await exportEmailCampaigns(tenantId),
    sends: await exportEmailSendLogs(tenantId),
    engagement: await exportEmailEngagementEvents(tenantId),
    topics: await exportEmailTopics(tenantId),
    settings: await exportEmailSettings(tenantId),
    schedules: await exportEmailSchedules(tenantId),
    bounceWebhooks: await exportEmailWebhookConfigs(tenantId),
  };
}

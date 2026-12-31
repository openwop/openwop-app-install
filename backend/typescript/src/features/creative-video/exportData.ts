/**
 * ADR 1227 P5 (PRV-7) — the creative-video business export: the workspace's
 * generation jobs and its likeness-consent affirmations.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportVideoJobs } from './entities/videoJob.js';
import { exportLikenessConsents } from './likenessConsent.js';

export async function exportCreativeVideoData(tenantId: string): Promise<FeatureDataSections> {
  return { jobs: await exportVideoJobs(tenantId), likenessConsents: await exportLikenessConsents(tenantId) };
}

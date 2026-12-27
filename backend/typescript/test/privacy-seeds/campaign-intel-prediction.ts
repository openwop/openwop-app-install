/** ADR 1227 D3 — the ADR 1305 P2 prediction store: a forecast the subject saved.
 *  Its one PII field, `createdBy`, is the subject's id, with no free text, so the
 *  evidence is `subject` and the probe is the prediction id (random, not a marker)
 *  that sits in the row and in the `predictionsSaved` export section. The eraser
 *  tombstones `createdBy` and keeps the row (the client's forecast). */
import { persistRecords } from '../../src/features/campaign-connectors/performanceService.js';
import { computeDerived } from '../../src/features/campaign-connectors/csvImport.js';
import { saveForecast } from '../../src/features/campaign-intel/predictions.js';
import type { Evidence, PrivacySeed } from './kit.js';

export const campaignIntelPredictionSeed: PrivacySeed = {
  id: 'campaign-intel-prediction',
  owner: 'campaign-intel',
  covers: ['campaign-intel:prediction'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const base = { spend: 10, impressions: 100, clicks: 1, conversions: 1, revenue: 20 };
    await persistRecords(tenantId, orgId, [{ platform: 'meta', campaignName: 'PRV-5', adSet: 'a', date: '2026-07-01', ...base, ...computeDerived(base) }], 'csv');
    const saved = await saveForecast(tenantId, orgId, userId, 7, { now: new Date() });
    const evidence: Evidence[] = [{ namespace: 'campaign-intel:prediction', kind: 'subject', probe: saved.predictionId }];
    return evidence;
  },
};

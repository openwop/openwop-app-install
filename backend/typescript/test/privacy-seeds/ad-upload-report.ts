/** ADR 1227 D3 — the ADR 1310 D8 import report: the subject reported a platform's
 *  upload file as imported. Its one PII field, `reportedBy`, is the subject's id, with
 *  no free text, so the evidence is `subject` and the probe is a report time derived
 *  from this workspace's own probe (so the other workspace's differs), which sits in
 *  the row and in the `adUploadImportsReported` export section.
 *  The eraser tombstones `reportedBy` and keeps the row (it is about a file format). */
import { createHash } from 'node:crypto';
import { recordImportReport } from '../../src/features/campaign-orchestration/adUploadReports.js';
import type { Evidence, PrivacySeed } from './kit.js';

export const adUploadReportSeed: PrivacySeed = {
  id: 'campaign-orchestration-ad-upload-report',
  owner: 'campaign-orchestration',
  covers: ['campaign-orchestration:ad-upload-report'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const ns = 'campaign-orchestration:ad-upload-report';
    const offset = parseInt(createHash('sha256').update(ctx.probe(ns)).digest('hex').slice(0, 10), 16) % 1e11;
    const at = new Date(Date.UTC(2031, 0, 1) + offset);
    await recordImportReport(tenantId, 'meta', userId, at);
    const evidence: Evidence[] = [{ namespace: ns, kind: 'subject', probe: at.toISOString() }];
    return evidence;
  },
};

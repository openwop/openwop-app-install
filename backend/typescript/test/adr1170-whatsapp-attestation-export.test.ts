/**
 * ADR 1170: the access export mirrors census wave E's WhatsApp attestation
 * eraser. A member who signed the no-training attestation sees it in their
 * export; another member does not, and nor does another tenant.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { recordNoTrainAttestation, exportWhatsAppAttestationSubject } from '../src/features/whatsapp/compliance.js';
import { subjectExportCoverage } from '../src/host/subjectExport.js';

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

describe('exportWhatsAppAttestationSubject', () => {
  it('returns the attestation to the member who signed it, and to no one else', async () => {
    const t = `t-wa-att-${Date.now()}`;
    await recordNoTrainAttestation(t, 'user:signer-1');
    const mine = await exportWhatsAppAttestationSubject(t, 'user:signer-1');
    expect(mine.whatsappNoTrainAttestation).toHaveLength(1);
    expect(mine.whatsappNoTrainAttestation?.[0]).toMatchObject({ attestedBy: 'user:signer-1' });
    expect(await exportWhatsAppAttestationSubject(t, 'user:someone-else')).toEqual({});
    expect(await exportWhatsAppAttestationSubject(`${t}-other`, 'user:signer-1')).toEqual({});
  });

  it('is registered as the mirror of the attestation eraser', () => {
    expect(subjectExportCoverage().covered).toContain('eraseWhatsAppAttestationSubject');
  });
});

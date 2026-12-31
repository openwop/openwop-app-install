/**
 * WhatsApp compliance layer (ADR 0394 Phase 2).
 *
 * Meta's Business Solution Terms (effective 2026-01-15) prohibit external LLM
 * providers from TRAINING on WhatsApp message data. The structural v1
 * enforcement (correction-noted in the ADR): inbound WhatsApp messages will
 * not fire AI workflows for a tenant until an admin has recorded the
 * NO-TRAINING ATTESTATION — one per tenant, covering both postures:
 *   - managed keys: the platform configures no-train / zero-retention on the
 *     managed provider accounts (disclosed in OPENWOP-WHATSAPP.md so the
 *     operator's own Meta attestation is truthful);
 *   - BYOK: the platform cannot control the tenant's provider account, so the
 *     admin confirms training is disabled / zero-retention is enabled there.
 * The ADR's finer managed-allowlist filter refines this when a per-run
 * model-policy seam exists; the attestation gate is the fail-closed superset.
 *
 * Also owns the STOP/START keyword ladder — the inbound opt-out/opt-in flow
 * Meta requires to be immediate and fail-closed.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import { emitHostEvent } from '../../host/hostEventDispatcher.js';
import { applyKeywordConsent, classifyKeyword } from '../consent/keywordLadder.js';
import { normalizeWaNumber } from './whatsappService.js';
import { tenantMayUseFeature } from '../../host/tenantFeatureGate.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';

/** ADR 0820 §7 / G10 — the toggle inbound workflow dispatch belongs to. */
export const WHATSAPP_FEATURE_ID = 'whatsapp';

const log = createLogger('features.whatsapp.compliance');

export interface WaAttestation {
  tenantId: string;
  /** The admin who confirmed the no-training posture. */
  attestedBy: string;
  attestedAt: string;
}
const attestations = new DurableCollection<WaAttestation>(
  'whatsapp:attestation',
  (a) => a.tenantId,
  undefined,
  (a) => a.tenantId,
);
declareCollection('whatsapp:attestation', { // ADR 1169 P2
  owner: 'whatsapp', description: 'The no-training attestation of a tenant for WhatsApp AI dispatch, and the admin who recorded it', tenantKey: 'indexed', pii: ['attestedBy'], erasure: 'eraser', eraser: 'eraseWhatsAppAttestationSubject', retention: { kind: 'permanent', reason: 'kept until an admin revokes it' },
});

export async function getAttestation(tenantId: string): Promise<WaAttestation | null> {
  return attestations.get(tenantId);
}

export async function recordNoTrainAttestation(tenantId: string, attestedBy: string): Promise<WaAttestation> {
  const attestation: WaAttestation = { tenantId, attestedBy, attestedAt: new Date().toISOString() };
  await attestations.put(attestation);
  log.info('whatsapp_no_train_attested', { tenantId, attestedBy });
  return attestation;
}

export async function revokeAttestation(tenantId: string): Promise<boolean> {
  return attestations.delete(tenantId);
}

/**
 * ADR 0464 §9 (census wave E, user decision 2026-11-26) — the admin who signed the
 * attestation is erased: their id becomes `ERASED_USER_REF` and the attestation is
 * kept, because it is the tenant's compliance record and still gates inbound AI
 * dispatch. The brand-font attestation (`brandFonts.ts`) does the same.
 * `eraseWhatsAppSubject` handles phone-number subjects only, hence a second eraser.
 */
export async function eraseWhatsAppAttestationSubject(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  await tombstoneSubjectFields(attestations, (a) => a.tenantId, tenantId, subjectKeyForms(subjectKey).forms, ['attestedBy']);
}
declarePiiFields('whatsapp:attestation', ['attestedBy'], { maskGloballyByFieldName: false });

/**
 * ADR 1170 — the access export that mirrors `eraseWhatsAppAttestationSubject`: the
 * tenant's no-training attestation when this subject is the admin who signed it
 * (same subject-key forms, same tenant scope). Read only.
 */
export async function exportWhatsAppAttestationSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const row = await attestations.get(tenantId);
  if (!row || row.tenantId !== tenantId || !subjectKeyForms(subjectKey).forms.has(row.attestedBy)) return {};
  return { whatsappNoTrainAttestation: [{ attestedBy: row.attestedBy, attestedAt: row.attestedAt }] };
}

/**
 * The inbound AI-dispatch gate: without the tenant attestation, a verified
 * inbound WhatsApp message is ACKED but does not fire the configured workflow
 * — WhatsApp message data structurally never reaches a model path the tenant
 * has not attested for. Fail-closed.
 */
export async function whatsappDispatchAllowed(tenantId: string): Promise<{ allow: true } | { allow: false; reason: string }> {
  // ADR 0820 §7 / G10 — firing a workflow off an inbound message IS the paid
  // product, so the tenant must be able to use `whatsapp` (toggle + plan). The
  // message is still ACKED, and the STOP/START keyword ladder + the 24h window
  // ledger run in the OBSERVERS, which stay ungated (Meta compliance: an opt-out
  // must apply immediately, plan or no plan).
  if (!(await tenantMayUseFeature(WHATSAPP_FEATURE_ID, tenantId))) return { allow: false, reason: 'feature_unavailable' };
  const attestation = await attestations.get(tenantId);
  if (attestation) return { allow: true };
  return { allow: false, reason: 'no_train_attestation_missing' };
}

/**
 * Inbound keyword ladder (Phase 2): STOP revokes the `marketing.whatsapp`
 * consent immediately (fail-closed — the send gate denies from the next
 * message); START records an explicit re-opt-in (the keyword IS the explicit
 * per-number consent, captured with source+method for the Meta audit trail).
 * Non-keyword messages do nothing here. Returns what happened for the caller's
 * observability line.
 *
 * ADR 0955 D3 — the words and the CAS merge now live in the shared ladder
 * (`consent/keywordLadder.ts`); WhatsApp's behaviour is unchanged.
 */
export async function applyInboundKeyword(
  tenantId: string,
  from: string,
  body: string,
  opts: {
    /** ADR 1053 D4a — false for a message that arrived on a USER-axis connection:
     *  its inbound signer is any editor who owns it, so it cannot grant consent. */
    optInAllowed: boolean;
    /** ADR 1053 D4a (lead addition) — the lane the keyword arrived on, recorded on the
     *  consent write's source so a forged mass-STOP from one lane can be found. */
    connectionId: string;
    axis: 'user' | 'org' | 'workspace';
  },
): Promise<'opt-out' | 'opt-in' | null> {
  const subject = normalizeWaNumber(from);
  if (!subject) return null;
  const kind = classifyKeyword('whatsapp', body);
  if (kind !== 'opt-out' && kind !== 'opt-in') return null;
  if (kind === 'opt-in' && !opts.optInAllowed) {
    log.info('whatsapp_keyword_ignored_user_connection', { tenantId, kind });
    return null;
  }

  // GRADE-DATA 2026-07-17 — CAS-merge (never latest-wins); only the whatsapp channel flips.
  // ADR 0657 D10 — an erased number's keyword cannot be written: nothing to report.
  if ((await applyKeywordConsent(tenantId, 'whatsapp', [subject], kind === 'opt-in', `whatsapp:keyword:${kind}:conn=${opts.connectionId}:axis=${opts.axis}`)) === 0) return null;
  log.info('whatsapp_keyword_consent', { tenantId, kind });
  await emitHostEvent({ type: `host.whatsapp.consent.${kind}`, tenantId, payload: { channel: 'whatsapp', kind } });
  return kind;
}

/** Test-only. */
export async function __resetWhatsAppCompliance(): Promise<void> {
  await attestations.__clear();
}

/** ADR 1227 P5 — the workspace's no-training attestation, if one was recorded. */
export async function exportWhatsAppAttestation(tenantId: string): Promise<FeatureDataSections> {
  const a = await attestations.get(tenantId);
  return { attestation: a && a.tenantId === tenantId ? [a] : [] };
}

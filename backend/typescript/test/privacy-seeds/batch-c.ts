/** ADR 1227 P1 — seed batch C. See `kit.ts` for the seed contract. */
import type { PrivacySeed } from './kit.js';
import {
  crmBookingSeed, crmContactSeed, crmLeadSeed, crmSignatureRecordSeed, crmSignSeed, crmSuppressionOwnAddressSeed, crmSuppressionSeed,
} from './crm-contact.js';
import {
  crmActivitySeed, crmCompanyMergeSeed, crmGmailSyncSeed, crmLeadModelSeed, crmLeadRoutingSeed, crmLeadSlaSettingsSeed,
  crmSegmentSeed, crmSenderStateSeed, crmSmsSenderSeed, crmStageHistorySeed, crmTaskSeed,
} from './crm-member.js';
import { commentsSeed, consentChannelSeed, formsSeed } from './comments-consent-forms.js';

export const SEEDS_C: readonly PrivacySeed[] = [
  crmContactSeed, crmBookingSeed, crmSignSeed, crmSuppressionSeed, crmLeadSeed,
  crmTaskSeed, crmSegmentSeed, crmStageHistorySeed, crmCompanyMergeSeed, crmLeadModelSeed, crmLeadRoutingSeed, crmLeadSlaSettingsSeed,
  crmSenderStateSeed, crmSmsSenderSeed, crmActivitySeed,
  commentsSeed, consentChannelSeed, formsSeed,
  crmSignatureRecordSeed, crmGmailSyncSeed, crmSuppressionOwnAddressSeed,
];

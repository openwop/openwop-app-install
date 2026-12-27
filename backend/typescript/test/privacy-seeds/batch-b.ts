/** ADR 1227 P1 — seed batch B. See `kit.ts` for the seed contract. */
import type { PrivacySeed } from './kit.js';
import {
  a2aTaskSeed, activeWorkspacePrefSeed, cmsLanguageSettingsSeed, cmsRedirectSeed, customDomainSeed, experimentCreatorSeed, featureToggleSeed, governancePolicySeed,
  headlessAiDefaultSeed, hostEventBindingSeed, packRevocationSeed, packTombstoneSeed, siteBrandSeed, siteConfigSeed, workspaceSsoSeed,
} from './host-attribution.js';
import { applyGrantSeed, dsarRequestSeed, relaySeed, subjectLinkDenySeed, workspaceJoinSeed } from './host-person-stores.js';
import { auditChainSeed, collabSeedClaimSeed, emailSentSeed, emailUnconfirmedTagSeed, hostEventLogSeed, runArtifactSeed } from './host-tenant-only.js';
import { collabPortalContentSeed, extCollabSeed } from './host-extcollab.js';

export const SEEDS_B: readonly PrivacySeed[] = [
  governancePolicySeed,
  customDomainSeed,
  workspaceSsoSeed,
  hostEventBindingSeed,
  a2aTaskSeed,
  activeWorkspacePrefSeed,
  siteBrandSeed,
  experimentCreatorSeed,
  subjectLinkDenySeed,
  dsarRequestSeed,
  applyGrantSeed,
  relaySeed,
  workspaceJoinSeed,
  auditChainSeed,
  emailSentSeed,
  emailUnconfirmedTagSeed,
  hostEventLogSeed,
  runArtifactSeed,
  collabSeedClaimSeed,
  extCollabSeed,
  cmsLanguageSettingsSeed,
  cmsRedirectSeed,
  collabPortalContentSeed,
  headlessAiDefaultSeed,
  featureToggleSeed,
];

/** Host-global operator records (pack revocations, pack tombstones, site
 *  config): erased and exported ONLY from a tenant in `OPENWOP_SUPERADMIN_TENANTS`
 *  (`host/operatorAttributionErasure.ts`). The harness runs them in its
 *  superadmin case, not in the main round trip. */
export const SUPERADMIN_SEEDS_B: readonly PrivacySeed[] = [
  packRevocationSeed,
  packTombstoneSeed,
  siteConfigSeed,
];

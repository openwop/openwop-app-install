/** ADR 1227 D1/D3 — every privacy seed. A seed's `covers` is what makes a
 *  catalog namespace SEEDED in the D3 ratchet. */
import type { PrivacySeed } from './kit.js';
import { hostChatSeed } from './host-chat.js';
import { hostCanvasSeed, hostKanbanSeed, hostMembersSeed, hostMemorySeed, hostSchedulerSeed } from './host-workspace.js';
import { consentSeed, usersSeed } from './users-consent.js';
import { SEEDS_A } from './batch-a.js';
import { SEEDS_B, SUPERADMIN_SEEDS_B } from './batch-b.js';
import { SEEDS_C } from './batch-c.js';
import { emailScheduleSeed } from './email-schedule.js';

export const PRIVACY_SEEDS: readonly PrivacySeed[] = [
  usersSeed,
  consentSeed,
  hostMembersSeed,
  hostChatSeed,
  hostKanbanSeed,
  hostSchedulerSeed,
  hostMemorySeed,
  hostCanvasSeed,
  ...SEEDS_A,
  ...SEEDS_B,
  ...SEEDS_C,
  emailScheduleSeed,
];

/** Seeds for host-global stores, run from a superadmin workspace (D1 step 7b). */
export const SUPERADMIN_SEEDS: readonly PrivacySeed[] = [...SUPERADMIN_SEEDS_B];

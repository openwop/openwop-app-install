/** ADR 1227 P1 — the subject's account row (users) and their consent record. */
import { updateUser } from '../../src/features/users/usersService.js';
import { recordConsent } from '../../src/features/consent/consentService.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const usersSeed: PrivacySeed = {
  id: 'users',
  owner: 'users',
  covers: ['users:user'],
  // One row per user id, in the user's home workspace: it cannot be seeded twice.
  otherTenant: false,
  async run(ctx) {
    const u = await updateUser(ctx.subject.userId, { displayName: ctx.canary('users:user') });
    if (!u) throw new Error('seed users: the subject has no user row');
    return [canary(ctx, 'users:user')];
  },
};

export const consentSeed: PrivacySeed = {
  id: 'consent',
  owner: 'consent',
  covers: ['consent:record'],
  async run(ctx) {
    await recordConsent({ tenantId: ctx.subject.tenantId, subjectKey: ctx.subject.userId, categories: { analytics: true, marketing: false }, source: ctx.probe('consent:record') });
    return [subjectEvidence(ctx, 'consent:record')];
  },
};

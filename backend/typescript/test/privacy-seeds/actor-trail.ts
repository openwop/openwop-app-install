/** ADR 1227 P1 / ADR 1381 — where one of the subject's runs was started from. */
import { recordActor } from '../../src/host/actorTrail.js';
import { canary, type PrivacySeed } from './kit.js';

export const actorTrailSeed: PrivacySeed = {
  id: 'host-actor-trail',
  owner: 'host',
  covers: ['host:actor-trail'],
  async run(ctx) {
    await recordActor({
      tenantId: ctx.subject.tenantId, kind: 'run.start', target: `run:${ctx.probe('host:actor-trail')}`, subject: ctx.subject.userId,
      signIn: 'cookie', session: '0123456789abcdef', ip: '203.0.113.7', userAgent: `Browser ${ctx.canary('host:actor-trail')}`,
    });
    return [canary(ctx, 'host:actor-trail')];
  },
};

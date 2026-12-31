/** ADR 1227 P2 — seeds for podcast shows and knowledge collections and documents.
 *  A show, a collection and a document stay with the org after erasure (the eraser
 *  replaces the creator id), so their names hold only the probe. */
import { createShow } from '../../src/features/podcasts/podcastsService.js';
import { createCollection as createKbCollection, upsertDocument } from '../../src/features/kb/kbService.js';
import { subjectEvidence, type PrivacySeed } from './kit.js';

export const podcastShowSeed: PrivacySeed = {
  id: 'podcast-show',
  owner: 'podcasts',
  covers: ['podcasts:show'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createShow(tenantId, orgId, userId, { title: ctx.probe('podcasts:show'), author: 'Product team' });
    return [subjectEvidence(ctx, 'podcasts:show')];
  },
};

export const kbSeed: PrivacySeed = {
  id: 'kb',
  owner: 'kb',
  covers: ['kb:collection', 'kb:document'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const col = await createKbCollection(tenantId, orgId, userId, { name: ctx.probe('kb:collection') });
    await upsertDocument(tenantId, orgId, col.collectionId, `prv5-${ctx.probe('kb:document')}`, userId, {
      title: ctx.probe('kb:document'), text: 'Our refund window is thirty days.',
    });
    return [subjectEvidence(ctx, 'kb:collection'), subjectEvidence(ctx, 'kb:document')];
  },
};

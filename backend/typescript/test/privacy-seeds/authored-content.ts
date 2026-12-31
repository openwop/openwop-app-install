/** ADR 1227 P2 — seeds for social posts, BI metrics, marketplace reviews and media
 *  collections. Each row names the subject as its author (`createdBy`, `authorId`);
 *  a review's body is the subject's own words, so it holds the canary. */
import { createDraft } from '../../src/features/social-publishing/postService.js';
import { createMetric } from '../../src/features/bi/biService.js';
import { upsertReview } from '../../src/features/marketplace/reviewService.js';
import { createCollection as createMediaCollection } from '../../src/features/media/mediaService.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const socialPostSeed: PrivacySeed = {
  id: 'social-post',
  owner: 'social-publishing',
  covers: ['social:post'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createDraft(tenantId, orgId, { platform: 'linkedin', accountRef: 'urn:li:organization:prv5', text: `Launch week ${ctx.probe('social:post')}` }, userId);
    return [subjectEvidence(ctx, 'social:post')];
  },
};

export const biMetricSeed: PrivacySeed = {
  id: 'bi-metric',
  owner: 'bi',
  covers: ['bi:metric'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createMetric(tenantId, orgId, userId, ctx.probe('bi:metric'), { title: 'Open deals', entityType: 'crm.deal', aggregate: 'count' });
    return [subjectEvidence(ctx, 'bi:metric')];
  },
};

export const marketplaceReviewSeed: PrivacySeed = {
  id: 'marketplace-review',
  owner: 'marketplace',
  covers: ['marketplace:review'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await upsertReview({ tenantId, orgId, packName: `vendor.prv5.${ctx.probe('marketplace:review')}`, rating: 4, body: `Useful pack. ${ctx.canary('marketplace:review')}`, authorId: userId });
    return [canary(ctx, 'marketplace:review')];
  },
};

export const mediaCollectionSeed: PrivacySeed = {
  id: 'media-collection',
  owner: 'media',
  covers: ['media:collection'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createMediaCollection(tenantId, orgId, ctx.probe('media:collection'), userId);
    return [subjectEvidence(ctx, 'media:collection')];
  },
};

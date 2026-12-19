/** ADR 1227 P1 — a comment the subject wrote, their per-client SMS consent and
 *  topic opt-out, a form they created and a form they submitted. */
import { createPage } from '../../src/features/cms/cmsService.js';
import { createComment } from '../../src/features/comments/commentsService.js';
import { recordClientChannelConsent } from '../../src/features/consent/consentService.js';
import { setTopicOptOut } from '../../src/features/consent/topicOptOuts.js';
import { createForm, recordSubmission } from '../../src/features/forms/formsService.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const commentsSeed: PrivacySeed = {
  id: 'comments',
  owner: 'comments',
  covers: ['comments:thread'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    // The page is the org's (another member made it); the subject comments on it.
    const page = await createPage({ tenantId, orgId, title: 'Pricing', createdBy: 'prv5-seed-admin' });
    await createComment({
      tenantId, orgId, resourceType: 'cms_page', resourceId: page.pageId, body: `typo here ${ctx.canary('comments:thread')}`,
      authorId: userId, caller: { subject: userId, principal: userId, audience: 'member' },
    });
    return [canary(ctx, 'comments:thread')];
  },
};

export const consentChannelSeed: PrivacySeed = {
  id: 'consent-channel',
  owner: 'consent',
  covers: ['consent:client-channel', 'consent:topic-optout'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await recordClientChannelConsent({ tenantId, orgId, subjectKey: userId, channel: 'sms', granted: true, source: ctx.probe('consent:client-channel') });
    await setTopicOptOut(tenantId, orgId, userId, `etopic:${ctx.probe('consent:topic-optout')}`, true, 'preference-centre');
    return [subjectEvidence(ctx, 'consent:client-channel'), subjectEvidence(ctx, 'consent:topic-optout')];
  },
};

export const formsSeed: PrivacySeed = {
  id: 'forms',
  owner: 'forms',
  covers: ['forms:def', 'forms:submission'],
  async run(ctx) {
    const { tenantId, orgId, userId, email } = ctx.subject;
    // A form the subject (a member) created …
    await createForm({
      tenantId, orgId, title: ctx.probe('forms:def'), createdBy: userId,
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true }, { key: 'note', label: 'Note', type: 'textarea', required: false }],
    });
    // … and another form, the org's, that the subject filled in by email.
    const contactForm = await createForm({
      tenantId, orgId, title: 'Contact us', createdBy: 'prv5-seed-admin',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true }, { key: 'note', label: 'Note', type: 'textarea', required: false }],
    });
    await recordSubmission(contactForm, { email, note: `call me ${ctx.canary('forms:submission')}` }, {});
    return [subjectEvidence(ctx, 'forms:def'), canary(ctx, 'forms:submission')];
  },
};

/** ADR-1307 D1 — an email template takes comments, and `element` pins on its subject or
 *  its body at its CURRENT version (ADR 0905 D1). */
import { anchorError, pruneThreadsForDeletedResources, registerCommentTarget } from '../comments/commentsService.js';
import { getTemplate, templateVersionOf } from './emailService.js';

export function registerEmailCommentTarget(): void {
  registerCommentTarget('email.template', {
    featureId: 'email',
    async validate(tenantId, orgId, resourceId) {
      const tpl = await getTemplate(tenantId, orgId, resourceId);
      if (!tpl) return null;
      return {
        title: tpl.name, ownerId: tpl.createdBy, restricted: false,
        checkAnchor: (anchor) => {
          if (anchor.subjectVersion !== String(templateVersionOf(tpl))) throw anchorError('`anchor.subjectVersion` is not this template\'s current version.', 'stale_subject_version');
          if (anchor.target.kind !== 'element') throw anchorError('An email template takes only `element` anchors.', 'kind_not_allowed');
          if (anchor.target.sectionId !== 'subject' && anchor.target.sectionId !== 'body') throw anchorError('`anchor.target.sectionId` must be `subject` or `body`.', 'unknown_section');
        },
      };
    },
  });
}

/** A deleted template leaves no surface for its threads. */
export const pruneTemplateComments = (tenantId: string, templateId: string): Promise<number> =>
  pruneThreadsForDeletedResources(tenantId, 'email.template', [templateId]);

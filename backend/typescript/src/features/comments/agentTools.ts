/**
 * Comments chat tools (CFP-1 repair; ADR 0308 D2 seam) — the read + post
 * grounding for the Content Reviewer agent. The pack formerly allowlisted the
 * workflow node typeIds `feature.comments.nodes.list` / `post`, which nothing
 * projects into a conversational tool, so the reviewer loaded toothless (CFP-1).
 * These `registerFeatureAgentTool` tools make the same list + post real, over
 * the same `commentsService` owner the routes use.
 *
 * Authority parity (hard rule #1): both resolve org scope through the same
 * `listOrgs` + `resolveEffectiveAccess` predicate the comments routes enforce —
 * `list` needs `workspace:read`, `post` needs `host:comments:write` (ADR 0947 D2; matching the
 * GET/POST route scopes). Read-before-write (hard rule #4): `list` grounds the
 * reviewer before it posts. The read fails EMPTY without an acting user; the
 * write (an action tool) fails TYPED. The comment is authored by the acting
 * human (`authorId = actingUserId`), through the `createComment` owner + its
 * notification — never raw storage.
 */

import { registerFeatureAgentTool } from '../../host/agentToolProvider.js';
import { resolveActionOrgScope, resolveReadOrgScope, str, toolEmpty, toolError, toolOk } from '../../host/agentToolKit.js';
import { listThread, createComment, isResourceType, commentableTypes, type ResourceType, COMMENT_WRITE_SCOPE } from './commentsService.js';
import { emitCommentNotification } from './notifications.js';
import { OpenwopError } from '../../types.js';

export const COMMENTS_LIST_TOOL_ID = 'openwop:comments.list';
export const COMMENTS_POST_TOOL_ID = 'openwop:comments.post';

const COMMENTS_GATE = { featureId: 'comments', featureLabel: 'Comments' } as const;

const INTERNAL = new Set(['tenantId']);
function project(o: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!INTERNAL.has(k)) out[k] = v;
  return out;
}

// Getters, not values: a feature registers its own types after these tools (issue 7215),
// and the model must be told the set the service accepts.

export function registerCommentsAgentTools(): void {
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: COMMENTS_LIST_TOOL_ID,
      get description() { return `Read a resource's existing comment thread (resourceType one of: ${commentableTypes().join(', ')}) so you can avoid repeating a note already made. `
        + 'Read-only. Read this BEFORE posting.'; },
      get inputSchema() { return {
        type: 'object',
        properties: {
          resourceType: { type: 'string', enum: [...commentableTypes()], description: 'The kind of resource the thread hangs off.' },
          resourceId: { type: 'string', description: 'The resource id.' },
          orgId: { type: 'string', description: 'Organization id (optional when the workspace has one org).' },
        },
        required: ['resourceType', 'resourceId'],
        additionalProperties: false,
      }; },
    },
    async run(input, scope) {
      // Read tool: no acting user ⇒ empty; feature off / ambiguous org ⇒ typed
      // (CFPT-1c majority posture); unknown org / no scope ⇒ empty.
      const r = await resolveReadOrgScope(scope, COMMENTS_GATE, str(input.orgId));
      if (r.kind === 'empty') return toolEmpty({ comments: [], note: r.note });
      if (r.kind === 'error') return r.result;
      const rt = input.resourceType;
      if (!isResourceType(rt)) return toolEmpty({ comments: [], note: `resourceType must be one of: ${commentableTypes().join(', ')}.` });
      const resourceId = str(input.resourceId);
      if (!resourceId) return toolEmpty({ comments: [], note: 'resourceId is required.' });
      // ADR 0659 D1 — an app-state tool SHARES its route's access predicate and fails
      // EMPTY without an acting user (CLAUDE.md). `null` = target absent OR invisible;
      // the note names no resource, so this is not an existence oracle for a model.
      const actor = scope.actingUserId;
      const rows = await listThread(scope.tenantId, r.orgId, rt as ResourceType, resourceId, actor ? { subject: actor, principal: actor, toggle: { userId: actor }, audience: 'member' } : { subject: undefined });
      if (rows === null) return toolEmpty({ comments: [], note: 'That resource is not available in this organization.' });
      return toolOk({ comments: rows.map(project) });
    },
  });

  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    def: {
      name: COMMENTS_POST_TOOL_ID,
      get description() { return `Post a review comment (or a reply via \`parentId\`) on a resource (resourceType one of: ${commentableTypes().join(', ')}) — this notifies the resource owner, or everyone in the thread for a reply, over the existing inbox. `
        + 'One focused issue per comment. Read the thread first (comments.list) to avoid duplicates. It does NOT edit the resource.'; },
      get inputSchema() { return {
        type: 'object',
        properties: {
          resourceType: { type: 'string', enum: [...commentableTypes()], description: 'The kind of resource to comment on.' },
          resourceId: { type: 'string', description: 'The resource id.' },
          body: { type: 'string', description: 'The comment text — what is wrong + a suggested fix.' },
          parentId: { type: 'string', description: 'Optional: the root comment id this is a reply to (same thread).' },
          orgId: { type: 'string', description: 'Organization id (optional when the workspace has one org).' },
        },
        required: ['resourceType', 'resourceId', 'body'],
        additionalProperties: false,
      }; },
    },
    async run(input, scope) {
      // Action tool: fail TYPED.
      const resolved = await resolveActionOrgScope(scope, { ...COMMENTS_GATE, requiredScope: COMMENT_WRITE_SCOPE }, str(input.orgId));
      if ('error' in resolved) return resolved.error;
      try {
        const parentId = str(input.parentId);
        const { comment, notify } = await createComment({
          tenantId: scope.tenantId,
          orgId: resolved.orgId,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          ...(parentId ? { parentId } : {}),
          body: input.body,
          // Author and caller are the same principal on this lane; passed separately
          // because the workflow lane's are NOT (ADR 0659 D1).
          authorId: resolved.actingUserId,
          caller: { subject: resolved.actingUserId, principal: resolved.actingUserId, toggle: { userId: resolved.actingUserId } },
        });
        await emitCommentNotification(comment, notify);
        return { content: JSON.stringify({ comment: project(comment) }) };
      } catch (err) {
        if (err instanceof OpenwopError) return toolError(err.code, err.message, err.details);
        throw err;
      }
    },
  });
}

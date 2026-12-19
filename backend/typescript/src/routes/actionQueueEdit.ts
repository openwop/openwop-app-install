/**
 * The draft-edit route of the host action queue:
 * `PATCH /host/openwop-app/assistant/pending-actions/:id`.
 *
 * Core-shrink S10 follow-up (ADR 1241 P5, review on #6881). It used to be an
 * assistant feature route, so once the assistant gained a toggle, editing a
 * draft went through that toggle. A workspace with the assistant off, unsold or
 * out of the build then got a 404 when it edited a SERVICE DESK reply, which
 * broke the "support replies are unaffected" contract. Editing a queued draft is
 * queue substrate, like deciding it, so it moved to host. The path is unchanged,
 * so the wire is stable and both inboxes (`editAssistantAction`) keep calling it.
 * The host route list registers it before any feature, and the assistant no
 * longer registers a PATCH on it.
 *
 * Behaviour is otherwise identical to the feature route:
 *  - `workspace:write` in the tenant;
 *  - another org's action is a uniform 404 (no oracle);
 *  - the edited-version hash is required and compared inside the CAS;
 *  - a decided action is refused (409);
 *  - the response is the projected card with its new `contentHash`.
 * The per-kind rule (a support reply's payload is locked) comes from the kind's
 * owner through `registerActionEditRule`.
 */
import type { Express, NextFunction, Request, Response } from 'express';
import { OpenwopError } from '../types.js';
import { callerSubjectSpellings, requireTenantScope } from '../features/featureRoute.js';
import { isOwnPersonalWorkspace } from '../host/requestSubject.js';
import { editPendingAction, getPendingAction } from '../host/actionQueue/store.js';
import { contentHashOf, mayActOnAction, projectActionCard, type ActionActor } from '../host/actionQueue/approval.js';
import { actionEditRuleFor } from '../host/actionQueue/editRules.js';

const tenantOf = (req: Request): string => req.tenantId ?? 'default';

export function registerActionQueueEditRoute(app: Express): void {
  /** ADR 0878 D6 — the request's person, for an org-scoped action's check. */
  const actorOf = async (req: Request): Promise<ActionActor> => ({
    spellings: await callerSubjectSpellings(req),
    ...(req.principal?.tenants?.includes('*') ? { isOperator: true } : {}),
    ...(isOwnPersonalWorkspace(req) ? { isPersonalOwner: true } : {}),
  });

  // §12 T4 — edit a still-pending draft. Kind/sources/taint are immutable;
  // the card surfaces `editedAt` so the approver knows they approve an edit.
  app.patch('/host/openwop-app/assistant/pending-actions/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      // (2026-07 vuln-scan M9) — editing a draft that can send a real message
      // needs workspace:write, as every decide lane does.
      await requireTenantScope(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const editedByUserId = req.userId ?? req.principal?.principalId;
      const recipientDiff =
        body.recipientDiff && typeof body.recipientDiff === 'object' &&
        Array.isArray((body.recipientDiff as Record<string, unknown>).before) &&
        Array.isArray((body.recipientDiff as Record<string, unknown>).after)
          ? (body.recipientDiff as { before: string[]; after: string[] })
          : undefined;
      // ADR 0862 D2 — you edit the version you read: the editor's displayed hash is required
      // and compared INSIDE the CAS, on the row being swapped.
      const expectedContentHash = typeof body.expectedContentHash === 'string' && body.expectedContentHash.trim().length > 0 ? body.expectedContentHash.trim() : undefined;
      // ADR 0878 D6 — another org's action is not yours to edit (uniform 404: no oracle).
      const target = await getPendingAction(tenantOf(req), req.params.id!);
      if (target && !(await mayActOnAction(tenantOf(req), target, await actorOf(req)))) {
        throw new OpenwopError('not_found', 'Pending action not found.', 404, { actionId: req.params.id });
      }
      // A kind whose payload is fixed at draft time (a support reply's ticket, ADR 0878
      // D6): the route SAYS so rather than answering 200 for an edit that did not happen
      // (grade-code SD2CD-12). The rule is the kind owner's.
      const locked = target ? actionEditRuleFor(target.kind).payloadLocked : undefined;
      if (locked !== undefined && body.payload !== undefined) {
        throw new OpenwopError('validation_error', locked, 422, { field: 'payload' });
      }
      if (expectedContentHash === undefined) {
        throw new OpenwopError('validation_error', 'This draft is out of date. Reload it before editing.', 400, { field: 'expectedContentHash', reason: 'content_hash_required' });
      }
      const edited = await editPendingAction(tenantOf(req), req.params.id!, {
        ...(typeof body.draft === 'string' ? { draft: body.draft } : {}),
        ...(body.payload && typeof body.payload === 'object' ? { payload: body.payload as Record<string, unknown> } : {}),
        ...(recipientDiff !== undefined ? { recipientDiff } : {}),
        ...(editedByUserId !== undefined ? { editedByUserId } : {}),
      }, (current) => contentHashOf(current) === expectedContentHash);
      if (!edited.ok) {
        if (edited.reason === 'content_changed') {
          throw new OpenwopError('conflict', 'This draft changed since you opened it. Re-read it before editing.', 409, {
            reason: 'action_changed', actionId: req.params.id, ...(edited.current ? { contentHash: contentHashOf(edited.current) } : {}),
          });
        }
        throw new OpenwopError('conflict', 'Action is missing or no longer pending — a decided action is re-drafted, not edited.', 409, { actionId: req.params.id });
      }
      // The projected CARD (with its new `contentHash`), so the editor's next approve binds to
      // the bytes they just wrote — the edit-then-approve binding.
      res.json(projectActionCard(edited.action));
    } catch (err) {
      next(err);
    }
  });
}

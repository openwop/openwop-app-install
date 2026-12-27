/**
 * Forms feature routes (host-extension, ADR 0017).
 *   Authed (org-scoped, RBAC):  /v1/host/openwop-app/forms/orgs/:orgId/forms[...]
 *   Public (unauthed):          /v1/host/openwop-app/public-forms/:formId[/submit]
 * The public prefix is on PUBLIC_PATH_PREFIXES (auth.ts) — `public-forms` does
 * NOT shadow the authed `…/forms/*`. The public submit relies on the global
 * per-IP rate-limit middleware for abuse control (plus the honeypot + caps here).
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { authorizeOrgScope, requireString, optionalString } from '../featureRoute.js';
import { listFormTemplateEntries, getFormTemplateEntry } from '../../host/formContentPackLoader.js';
import { issueTimingToken } from './submitTiming.js';
import { resolvePublicForm, submitPublicForm } from './publicSubmit.js';
import { retrySubmission } from './sinkRetry.js';
import { publicDisplaysFor } from './publicDisplays.js';
import {
  listForms, getForm, createForm, updateForm, setFormStatus, deleteForm, endingFor,
  redirectTarget,
  listSubmissions, listSubmissionsPage,
  deleteSubmission, releaseSubmission, submissionStatsOf, HONEYPOT_FIELD, type FormStatus,
} from './formsService.js';
import { alertEmailStatus } from './submissionAlert.js';

const FEATURE = { toggleId: 'forms', label: 'Forms' };
const ORG = '/host/openwop-app/forms/orgs/:orgId';

const PUB = '/host/openwop-app/public-forms';

type Scope = 'workspace:read' | 'workspace:write';

export function registerFormsRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const authz = (req: Request, scope: Scope) => authorizeOrgScope(req, FEATURE, scope);

  // ───────────────────────── form templates (ADR 0516) ───────────────────────
  // The catalog is READ-ONLY pack data — no tenant rows — but it stays behind the
  // same org gate as the rest of the feature: which templates exist is not a
  // secret, yet an ungated sibling route beside gated ones is how a surface
  // quietly becomes reachable without membership.
  app.get(`${ORG}/form-templates`, async (req, res, next) => {
    try {
      await authz(req, 'workspace:read');
      // DOCTPL-19 — each catalog entry carries its pack provenance so the
      // gallery can attribute the source (packName@packVersion). Additive.
      res.json({ templates: listFormTemplateEntries() });
    } catch (err) { next(err); }
  });

  // Instantiate a template into a real form. Deliberately a THIN wrapper over the
  // ordinary create path (ADR 0516 §Security): the template supplies a title and
  // fields, and `createForm` sanitizes them exactly as it sanitizes typed input.
  // Writing a FormDef row directly here would bypass `sanitizeFields` and let pack
  // data define a public submission surface unchecked.
  app.post(`${ORG}/forms/from-template`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const templateId = requireString(body.templateId, 'templateId');
      const entry = getFormTemplateEntry(templateId);
      // A missing template is a 404 naming the id — an operator who mistypes, or
      // whose pack was tombstoned, must be able to tell that from a server error.
      if (!entry) throw new OpenwopError('not_found', `Form template '${templateId}' is not installed.`, 404, { templateId });
      const tpl = entry.template;
      const form = await createForm({
        tenantId,
        orgId,
        // The caller may override the title; the template's is the default.
        title: optionalString(body.title) ?? tpl.title,
        fields: tpl.fields,
        createToContact: false,
        // Provenance comes from the REGISTRY, never from `body` — this route
        // reads no origin off the wire, so the stamp cannot be forged.
        originTemplate: { templateId, packName: entry.packName, packVersion: entry.packVersion, templateVersion: entry.templateVersion },
        createdBy: user.userId,
      });
      res.status(201).json(form);
    } catch (err) { next(err); }
  });

  // ───────────────────────── authed org-scoped management ─────────────────────
  app.post(`${ORG}/forms`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const submitMessage = optionalString(body.submitMessage);
      const form = await createForm({
        tenantId,
        orgId,
        title: requireString(body.title, 'title'),
        fields: body.fields ?? [],
        createToContact: body.createToContact === true,
        // ADR 0850 D1 — opt-in per form; anything but `true` is off.
        createTicket: body.createTicket === true,
        alertOnSubmission: body.alertOnSubmission === true, // FRM-11 — opt-in per form
        ...(body.alertUserIds !== undefined ? { alertUserIds: body.alertUserIds } : {}), // ADR 0330 A1
        ...(body.alertEmail === true ? { alertEmail: true } : {}),
        strictSpamCheck: body.strictSpamCheck === true, // FRM-06 — opt-in per form
        ...(body.emailOptInField !== undefined ? { emailOptInField: body.emailOptInField } : {}),
        ...(submitMessage ? { submitMessage } : {}),
        ...(body.endings !== undefined ? { endings: body.endings } : {}), // FRM-03
        ...(body.displays !== undefined ? { displays: body.displays } : {}), // FRM-10
        ...(body.intakeBinding !== undefined ? { intakeBinding: body.intakeBinding } : {}),
        ...(body.contactMap !== undefined ? { contactMap: body.contactMap } : {}), // ADR 1323 D5
        createdBy: user.userId,
      });
      res.status(201).json(form);
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/forms`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.json({ forms: await listForms(tenantId, orgId) });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/forms/:formId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const form = await getForm(tenantId, orgId, req.params.formId);
      if (!form) throw new OpenwopError('not_found', 'Form not found.', 404, { formId: req.params.formId });
      res.json(form);
    } catch (err) { next(err); }
  });

  // ADR 0330 addition A1 — who among the people a form tells has email notifications
  // off, so the form page can say their email copy will not be sent. Form editors only.
  app.get(`${ORG}/forms/:formId/alert-email`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const form = await getForm(tenantId, orgId, req.params.formId);
      if (!form) throw new OpenwopError('not_found', 'Form not found.', 404, { formId: req.params.formId });
      res.json({ people: await alertEmailStatus(form) });
    } catch (err) { next(err); }
  });

  app.patch(`${ORG}/forms/:formId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: { title?: string; fields?: unknown; createToContact?: boolean; createTicket?: boolean; alertOnSubmission?: boolean; alertUserIds?: unknown; alertEmail?: boolean; strictSpamCheck?: boolean; emailOptInField?: unknown; submitMessage?: string; endings?: unknown; displays?: unknown; intakeBinding?: unknown; contactMap?: unknown } = {};
      if (typeof body.title === 'string') patch.title = body.title;
      if (body.fields !== undefined) patch.fields = body.fields;
      if (typeof body.createToContact === 'boolean') patch.createToContact = body.createToContact;
      if (typeof body.createTicket === 'boolean') patch.createTicket = body.createTicket; // ADR 0850 D1
      if (typeof body.alertOnSubmission === 'boolean') patch.alertOnSubmission = body.alertOnSubmission; // FRM-11
      if (body.alertUserIds !== undefined) patch.alertUserIds = body.alertUserIds; // ADR 0330 A1: list sets, null or [] clears
      if (typeof body.alertEmail === 'boolean') patch.alertEmail = body.alertEmail;
      if (typeof body.strictSpamCheck === 'boolean') patch.strictSpamCheck = body.strictSpamCheck; // FRM-06
      if (typeof body.submitMessage === 'string') patch.submitMessage = body.submitMessage;
      if (body.endings !== undefined) patch.endings = body.endings; // FRM-03 — array sets, null/[] clears
      if (body.displays !== undefined) patch.displays = body.displays; // FRM-10 — array sets, null/[] clears
      if (body.intakeBinding !== undefined) patch.intakeBinding = body.intakeBinding; // object sets, null clears (ADR 0246)
      if (body.contactMap !== undefined) patch.contactMap = body.contactMap; // list sets, null or [] clears (ADR 1323 D5)
      if (body.emailOptInField !== undefined) patch.emailOptInField = body.emailOptInField; // string sets, null/'' clears (ADR 0338)
      const form = await updateForm(tenantId, orgId, req.params.formId, patch);
      if (!form) throw new OpenwopError('not_found', 'Form not found.', 404, { formId: req.params.formId });
      res.json(form);
    } catch (err) { next(err); }
  });

  app.patch(`${ORG}/forms/:formId/status`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const status = (req.body ?? {} as Record<string, unknown>).status;
      if (status !== 'draft' && status !== 'published') throw new OpenwopError('validation_error', '`status` MUST be `draft` or `published`.', 400, { field: 'status' });
      const form = await setFormStatus(tenantId, orgId, req.params.formId, status as FormStatus);
      if (!form) throw new OpenwopError('not_found', 'Form not found.', 404, { formId: req.params.formId });
      res.json(form);
    } catch (err) { next(err); }
  });

  app.delete(`${ORG}/forms/:formId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const ok = await deleteForm(tenantId, orgId, req.params.formId);
      if (!ok) throw new OpenwopError('not_found', 'Form not found.', 404, { formId: req.params.formId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/forms/:formId/submissions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const form = await getForm(tenantId, orgId, req.params.formId);
      if (!form) throw new OpenwopError('not_found', 'Form not found.', 404, { formId: req.params.formId });
      // FORMS-3 — optional pagination (`?limit=&before=<createdAt~id>`); the
      // no-limit read stays the back-compat full list.
      if (req.query.limit !== undefined) {
        const limit = Number(req.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new OpenwopError('validation_error', 'limit MUST be an integer between 1 and 200.', 400);
        }
        const before = typeof req.query.before === 'string' && req.query.before.includes('~') ? req.query.before : undefined;
        res.json(await listSubmissionsPage(tenantId, orgId, req.params.formId, { limit, ...(before ? { before } : {}) }));
        return;
      }
      // ADR 0584 — the abuse numbers ride BOTH shapes, so the two reads cannot
      // disagree about how many leads an abuse control took.
      const stats = await submissionStatsOf(req.params.formId);
      res.json({
        submissions: await listSubmissions(tenantId, orgId, req.params.formId),
        flaggedCount: stats.flaggedCount,
        droppedCount: stats.droppedCount,
      });
    } catch (err) { next(err); }
  });

  // ADR 0584 §Correction (FORM-BUDGET-1) — delete ONE submission. The
  // quarantine budget is occupancy, so this is the operator's only way to give
  // it back short of deleting the whole form (which destroys every real lead
  // with it). `workspace:write`, like every other destructive forms route.
  app.delete(`${ORG}/forms/:formId/submissions/:submissionId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const ok = await deleteSubmission(tenantId, orgId, req.params.formId, req.params.submissionId);
      // A miss is a uniform 404 whether the form, the org or the row is wrong —
      // the same non-probe posture the read above takes.
      if (!ok) throw new OpenwopError('not_found', 'Submission not found.', 404, { submissionId: req.params.submissionId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ADR 0850 D3 — release ONE held submission: the recovery ADR 0584's
  // quarantine promised and no path offered. `workspace:write`, the same tier as
  // Discard; `releasedBy` is the user this gate authorized (never a second
  // caller resolution — ADR 0839). A miss is the same uniform 404 as the delete.
  app.post(`${ORG}/forms/:formId/submissions/:submissionId/release`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const form = await getForm(tenantId, orgId, req.params.formId);
      const result = form ? await releaseSubmission(form, req.params.submissionId, user.userId) : null;
      if (!result) throw new OpenwopError('not_found', 'Submission not found.', 404, { submissionId: req.params.submissionId });
      res.json(result);
    } catch (err) { next(err); }
  });

  // ADR 0330 correction 2026-12-15 — a person sends a failed lead to CRM again.
  // `workspace:write`, the tier of Release and Delete beside it; a miss is a uniform 404.
  app.post(`${ORG}/forms/:formId/submissions/:submissionId/retry-contact`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const form = await getForm(tenantId, orgId, req.params.formId);
      const result = form ? await retrySubmission(form, req.params.submissionId) : null;
      if (!result) throw new OpenwopError('not_found', 'Submission not found.', 404, { submissionId: req.params.submissionId });
      res.json(result);
    } catch (err) { next(err); }
  });

  // ───────────────────────── public unauthed render + submit ──────────────────
  // `resolvePublicForm` + `submitPublicForm` (publicSubmit.ts) are shared with the
  // form a workspace's custom domain serves (siteForm.ts): one submission path.
  // FRM-10 (ADR-1324) — the forms that may open over one page. Registered before
  // `/:formId`, which would otherwise read `displays` as a form id.
  app.get(`${PUB}/displays`, async (req, res, next) => {
    try {
      const orgId = requireString(req.query.org, 'org');
      const page = requireString(req.query.page, 'page');
      if (orgId.length > 200 || page.length > 200) throw new OpenwopError('validation_error', '`org` and `page` MUST be at most 200 characters.', 400, {});
      res.json({ displays: await publicDisplaysFor(orgId, page) });
    } catch (err) { next(err); }
  });

  app.get(`${PUB}/:formId`, async (req, res, next) => {
    try {
      const form = await resolvePublicForm(req.params.formId);
      // FRM-06 — the signed time this form was handed out; the renderer sends it
      // back untouched as `timing`. Absent when it cannot be signed.
      const timingToken = issueTimingToken(form.formId);
      res.json({
        formId: form.formId,
        title: form.title,
        fields: form.fields,
        honeypotField: HONEYPOT_FIELD,
        ...(timingToken ? { timingToken } : {}),
        ...(form.submitMessage ? { submitMessage: form.submitMessage } : {}),
      });
    } catch (err) { next(err); }
  });

  app.post(`${PUB}/:formId/submit`, async (req, res, next) => {
    try {
      const form = await resolvePublicForm(req.params.formId);
      const submission = await submitPublicForm(req, form, (req.body ?? {}) as Record<string, unknown>);
      // FRM-03 — the ending is chosen from the answers that were KEPT, so a held
      // submission gets the same shape of reply as a clean one. The public GET
      // never lists the endings: a visitor sees only the one they reached.
      const ending = endingFor(form, submission.values);
      // A redirect is offered only while the link's host is still one of this
      // client's live domains; otherwise the visitor gets the link to click.
      const redirect = await redirectTarget(form, ending);
      res.status(201).json({ ok: true, submissionId: submission.submissionId, ...(ending.message ? { message: ending.message } : {}), ...(ending.linkUrl ? { linkUrl: ending.linkUrl } : {}), ...(redirect ? { redirect: true } : {}) });
    } catch (err) { next(err); }
  });
}

/**
 * Computer-use subject erasure (ADR 0894 D9; ADR 0464 store ledger — this was
 * `computer-use:session` RECORDED_DEBT, "needs the computer-use owner").
 *
 * The decision: a session row is the audit of what an agent did on a third-party
 * site, under whose authority (ADR 0541 D5 — "what did it submit, under what
 * authority" must stay answerable). So the ROW is kept, and the PERSON leaves it:
 * `createdBy` and `applyContext.subjectId` are tombstoned, and every free-text
 * field is dropped — the task (which names what the person wanted done), the
 * provider's summaries and descriptions (which echo the page the person was on),
 * and the error text. What stays is the shape of the record: action kinds, the
 * URLs' ORIGINS, tiers, `decidedBy`, approval interrupt ids and timestamps.
 *
 * A tombstoned opener matches no actor, so an erased person's live session can no
 * longer be decided and fails its next authority recheck.
 */
import { registerSubjectEraser, type SubjectEraseReport, subjectEraserRowGuard } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { createLogger } from '../../observability/logger.js';
import type { CuAction } from './adapter.js';
import { listSessions, putSession, type CuSession } from './sessionStore.js';
import { eraseBrowserPresence, listBrowserPresenceForExport } from './browserPresence.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';

const log = createLogger('computer-use.erasure');

const originOnly = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try { return new URL(url).origin; } catch { return undefined; }
};
const scrubAction = (a: CuAction): CuAction => {
  const url = originOnly(a.url);
  return { actionId: a.actionId, kind: a.kind, description: '', ...(url ? { url } : {}) };
};

export async function eraseComputerUseSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  // ADR 1237 P5 — one malformed row is a failed row, never the end of this erasure.
  const guard = subjectEraserRowGuard('eraseComputerUseSubject');
  const forms = subjectKeyForms(subjectKey).forms;
  let rowsTouched = 0;
  for (const s of await listSessions(tenantId)) {
    await guard.row(async () => {
      const opener = forms.has(s.createdBy);
      const subject = s.applyContext ? forms.has(s.applyContext.subjectId) : false;
      if (!opener && !subject) return;
      const { resultSummary: _r, error: _e, pendingAction, ...rest } = s;
      const scrubbed: CuSession = {
        ...rest,
        task: '',
        startUrl: originOnly(s.startUrl) ?? '',
        createdBy: opener ? ERASED_USER_REF : s.createdBy,
        ...(s.applyContext ? { applyContext: { ...s.applyContext, subjectId: subject ? ERASED_USER_REF : s.applyContext.subjectId } } : {}),
        ...(pendingAction ? { pendingAction: scrubAction(pendingAction) } : {}),
        steps: s.steps.map((st) => ({ ...st, action: scrubAction(st.action) })),
      };
      await putSession(scrubbed);
      rowsTouched += 1;
    }, s.sessionId);
  }
  // ADR 1136 P2a — the person's attached-browser row holds no audit value: delete it.
  rowsTouched += (await guard.row(() => eraseBrowserPresence(tenantId, forms), 'eraseBrowserPresence')) ?? 0;
  if (rowsTouched > 0) log.info('computer_use_subject_erased', { tenantId, rowsTouched });
  guard.done();
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseComputerUseSubject`, matched the
 * SAME way (`listSessions`; the opener or the apply-context subject in
 * `subjectKeyForms`).
 *  - `computerUseSessions`: each session the person opened or that ran under
 *    their job-search grant: the task, start URL, every step's action (kind,
 *    description, URL) with its tier and decision, the pending action, take-over,
 *    result summary, error, status, times. The opener or apply subject who is
 *    someone else is `other-participant`.
 *  - `computerUseBrowsers`: the person's attached-browser row (device, executor,
 *    when).
 * Left out: `requestHash` (a digest), `providerSessionId` (the provider's handle
 * on a live browser) and the consumed approval ids. Read only.
 */
export async function exportComputerUseSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const sessions: unknown[] = [];
  for (const s of await listSessions(tenantId)) {
    if (s.tenantId !== tenantId) continue;
    const opener = forms.has(s.createdBy);
    const subject = s.applyContext ? forms.has(s.applyContext.subjectId) : false;
    if (!opener && !subject) continue;
    sessions.push({
      sessionId: s.sessionId, orgId: s.orgId, status: s.status, task: s.task, startUrl: s.startUrl, allowedOrigins: s.allowedOrigins,
      steps: s.steps.map((st) => ({ action: st.action, tier: st.tier, decidedBy: st.decidedBy, at: st.at })),
      ...(s.pendingAction ? { pendingAction: s.pendingAction } : {}),
      ...(s.takeover ? { takeover: s.takeover } : {}),
      ...(s.applyContext ? { applyContext: { subjectId: subject ? s.applyContext.subjectId : 'other-participant', campaignId: s.applyContext.campaignId, tier: s.applyContext.tier } } : {}),
      ...(s.resultSummary !== undefined ? { resultSummary: s.resultSummary } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
      createdBy: opener ? s.createdBy : 'other-participant', ...(s.runId ? { runId: s.runId } : {}), createdAt: s.createdAt, updatedAt: s.updatedAt,
    });
  }
  const browsers = (await listBrowserPresenceForExport(tenantId, forms))
    .map((p) => ({ subject: p.subject, deviceId: p.deviceId, executorId: p.executorId, protocolVersion: p.protocolVersion, attachedAt: p.attachedAt }));
  return {
    ...(sessions.length ? { computerUseSessions: sessions } : {}),
    ...(browsers.length ? { computerUseBrowsers: browsers } : {}),
  };
}

export function registerComputerUseErasure(): void {
  registerSubjectEraser(eraseComputerUseSubject);
  registerSubjectExporter(exportComputerUseSubject, { mirrors: ['eraseComputerUseSubject'] });
}

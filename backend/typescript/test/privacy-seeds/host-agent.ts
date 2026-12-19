/** ADR 1227 P1 — host agent stores: a twin link and grant, a tool-allowlist
 *  override the subject set with a note, tool-boundary capture (switch, captured
 *  call, run index), an eval suite they created, a user-agent revision they
 *  authored, and a self-hosted runner dispatch result. */
import { setAgentTwin } from '../../src/host/agentProfileService.js';
import { upsertAgentToolAllowlistOverride } from '../../src/host/agentToolAllowlistService.js';
import { maybeCaptureExecuteTool, setCaptureSetting } from '../../src/host/evals/toolBoundary.js';
import { putEvalSuite } from '../../src/host/evals/suiteStore.js';
import { createRosterEntry } from '../../src/host/rosterService.js';
import * as twin from '../../src/host/twinService.js';
import { hostExtStorage } from '../../src/host/hostExtPersistence.js';
import { alignHead } from '../../src/host/userAgentRevisions.js';
import { dispatchToRunner, registerRunner } from '../../src/host/selfHostedRunner.js';
import type { ExecuteAgentTool } from '../../src/host/agentDispatch.js';
import type { UserAgentRecord } from '../../src/types.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

const TWIN_INIT = { roleKey: 'aide', autonomy: { specLevel: 'draft-only' as const } };

export const hostAgentTwinSeed: PrivacySeed = {
  id: 'host-agent-twin',
  owner: 'host',
  covers: ['agent-profile', 'twin-grant'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // An agent profile that is the subject's twin (the eraser anonymizes the link).
    await setAgentTwin(tenantId, ctx.probe('agent-profile'), { userId, linkedBy: 'user:prv5-admin', linkedAt: new Date().toISOString() }, TWIN_INIT);
    // A roster agent linked to the subject, and the subject's grant on it (deleted).
    const entry = await createRosterEntry({ tenantId, persona: ctx.probe('twin-grant'), agentRef: { agentId: 'a.b.c.d' } });
    await twin.linkTwin(hostExtStorage(), tenantId, entry.rosterId, userId, 'user:prv5-admin');
    await twin.grantTwin(hostExtStorage(), tenantId, entry.rosterId, userId, ['memory']);
    return [subjectEvidence(ctx, 'agent-profile'), subjectEvidence(ctx, 'twin-grant')];
  },
};

export const hostAgentAllowlistSeed: PrivacySeed = {
  id: 'host-agent-allowlist',
  owner: 'host',
  covers: ['agent-toolallowlist-override'],
  async run(ctx) {
    await upsertAgentToolAllowlistOverride(ctx.subject.tenantId, ctx.probe('allowlist-agent'), {
      toolAllowlist: ['openwop:schema.lookup'], note: `narrowed for the audit ${ctx.canary('agent-toolallowlist-override')}`, updatedBy: ctx.subject.userId,
    });
    return [canary(ctx, 'agent-toolallowlist-override')];
  },
};

export const hostToolBoundarySeed: PrivacySeed = {
  id: 'host-tool-boundary',
  owner: 'host',
  covers: ['agent:eval-capture', 'agent:tool-boundary', 'agent:tool-boundary-run'],
  async run(ctx) {
    const { tenantId, userId, email } = ctx.subject;
    // The capture switch the subject flipped (its `updatedBy` is redacted).
    await setCaptureSetting(tenantId, ctx.probe('agent:eval-capture'), true, userId);
    // One captured call naming the subject. The run id is one probe and the agent
    // id the other: the call row and its run-index row both hold both, and the
    // export lists both. String VALUES are secret-scrubbed on capture (a
    // `user:<32 hex>` value is masked), so the id rides as a map KEY, which the
    // scrub keeps: the shape of a per-person role map.
    const agentId = ctx.probe('agent:tool-boundary-run');
    await setCaptureSetting(tenantId, agentId, true, 'user:prv5-admin');
    const inner: ExecuteAgentTool = async () => ({ content: 'ok' });
    const exec = await maybeCaptureExecuteTool(inner, { tenantId, runId: ctx.probe('agent:tool-boundary'), agentId, lane: 'chat' });
    await exec({ name: 'share', input: { roles: { [userId]: 'editor' }, notify: email } });
    return [subjectEvidence(ctx, 'agent:eval-capture'), subjectEvidence(ctx, 'agent:tool-boundary'), subjectEvidence(ctx, 'agent:tool-boundary-run')];
  },
};

export const hostEvalSuiteSeed: PrivacySeed = {
  id: 'host-eval-suite',
  owner: 'host',
  covers: ['agent:eval-suite'],
  async run(ctx) {
    await putEvalSuite(ctx.subject.tenantId, {
      suiteId: ctx.probe('agent:eval-suite'), version: '1.0.0', modes: ['golden'],
      tasks: [{ taskId: 't1', input: { q: 'hello' }, expected: { kind: 'golden', match: { strategy: 'exact', value: 'hi' } } }],
    }, ctx.subject.userId, { create: true });
    return [subjectEvidence(ctx, 'agent:eval-suite')];
  },
};

export const hostUserAgentRevisionSeed: PrivacySeed = {
  id: 'host-user-agent-revision',
  owner: 'host',
  covers: ['user-agent-revisions'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const base: UserAgentRecord = {
      agentId: `user.${ctx.probe('user-agent')}`, tenantId, persona: 'Research aide', modelClass: 'standard',
      systemPrompt: 'Answer briefly.', toolAllowlist: [], memoryShape: { scratchpad: false, conversation: true, longTerm: false },
      createdAt: new Date().toISOString(),
    };
    // Revision 0: the agent as created by someone else. Revision 1: the subject's
    // edit (their prompt text). Revision 2: a later edit by someone else, so the
    // subject's revision is not the one serving. The eraser DELETES a non-serving
    // revision the subject authored and only re-attributes a serving one (its
    // content is the agent's live prompt), so the canary is placed where the
    // eraser is meant to clear it.
    await alignHead(base, 'user:prv5-admin');
    await alignHead({ ...base, systemPrompt: `Answer briefly. ${ctx.canary('user-agent-revisions')}` }, userId);
    await alignHead({ ...base, systemPrompt: 'Answer briefly and cite sources.' }, 'user:prv5-admin');
    return [canary(ctx, 'user-agent-revisions')];
  },
};

/**
 * Host-global (the dispatch wire carries no tenant): seeded once.
 * PENDING FINDING (batch A): `runner-dispatch-result` is declared `erasure:
 * 'eraser'`, but its eraser has no exporter: `registerSelfHostedRunnerErasure`
 * (host/selfHostedRunner.ts) calls `declareSubjectExportExempt`, so the stored
 * output is erased and never exported. Not registered: see PENDING_FINDINGS_A.
 */
export const hostRunnerDispatchSeed: PrivacySeed = {
  id: 'host-runner-dispatch',
  owner: 'host',
  covers: ['runner-dispatch-result'],
  otherTenant: false,
  async run(ctx) {
    const { userId } = ctx.subject;
    registerRunner({ runnerId: ctx.probe('runner'), subject: userId, capabilities: {} });
    await dispatchToRunner({ subject: userId, runId: ctx.probe('runner-run'), stepId: 's1', frame: {} },
      async () => ({ ok: true, note: ctx.canary('runner-dispatch-result') }));
    // Erased, never exported: a reviewed ADR 1170 P2 exemption (selfHostedRunner.ts,
    // `registerSelfHostedRunnerErasure`). Step 3 holds it to the live coverage report.
    return [{ ...canary(ctx, 'runner-dispatch-result'), exportExemptBy: 'eraseSubjectRunnerDispatches' }];
  },
};


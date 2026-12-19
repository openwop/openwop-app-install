/**
 * ADR 0710 — a run notice reaches the people who can act on it.
 *
 * The defect was NOT that `emitRunFailureNotification` was careless. It is the
 * opposite: it demands the classified `userMessage` so a provider's 401 text
 * cannot echo an API key, and it strips secrets from metadata. It was written
 * for an OPERATOR and it was right for an operator. Then headless
 * participant-facing runs arrived (ADR 0689 KickBot reminders), the same emit
 * started firing on behalf of people who never asked for a run, and a
 * tenant-wide broadcast put "Check the server logs" on a participant's lock
 * screen. Same species as ADR 0684's org id and ADR 0711's member scope: a
 * component correct for its original audience, reused where the audience moved.
 *
 * These legs pin the AUDIENCE DECISION, which is the thing that drifted — not
 * the copy, which was always fine.
 *
 * Sabotage record (/grade-tests wave 58, re-probed in wave 122; tracker TST-BGF-14):
 *   - `runNoticeAudience` role-addresses a personal tenant   → leg 1
 *   - drop `recipientRole: 'admin'` for a shared tenant      → legs 2, 3
 *   - drop `recipientRole` from the failure EMIT (notify.ts) → legs 3, 9 (behavioural;
 *     leg 6's same-spelling pin is also met by the approver-unreadable emit)
 *   - drop the role from the open-gate emit                  → leg 6
 *   - drop the FEATURE-declared purpose lookup               → leg 9
 *   - drop the `alreadyNoticedToday` aggregation guard       → leg 9
 *
 * Leg 9 (ADR 1031 P2/P3): openwop-app composes no feature that declares a
 * participant-facing purpose since KickTodo left, so the aggregation path would
 * have no witness here. Leg 9 injects ONE declared purpose into the real
 * registry read (`featureParticipantFacingPurposes`, wrapped below; empty for
 * every other leg) and drives the real failure emit.
 *
 * CEILINGS: legs 5, 7 and 8 are source checks (a registry that names written
 * purposes; the two conditional sites; a recorded decision comment). Leg 5's
 * per-owner loop iterates nothing in openwop-app (no feature declares a purpose);
 * it binds only in an adopter checkout that does. Behavioural legs for
 * approvalSla / actionExecution would be new coverage.
 */
import { describe, expect, it, vi } from 'vitest';

/** Purposes leg 9 declares on behalf of an adopter feature. Empty outside leg 9. */
const testPurposes = vi.hoisted(() => new Set<string>());
vi.mock('../src/host/featureContributions.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/host/featureContributions.js')>();
  return {
    ...real,
    featureParticipantFacingPurposes: (): string[] => [...real.featureParticipantFacingPurposes(), ...testPurposes],
  };
});
// ADR 1031 P2 — participant-facing purposes are feature-declared, recorded at composition.
import '../src/features/index.js';
import { runNoticeAudience, isParticipantFacingRun, PARTICIPANT_FACING_PURPOSES, participantFacingPurposes } from '../src/notifications/runNoticeAudience.js';
import { featureParticipantFacingPurposeOwners } from '../src/host/featureContributions.js';
import { featureSourceRoots } from './helpers/featureSourceRoots.js';
import { setNotificationBackend } from '../src/notifications/emitter.js';
import { openStorage } from '../src/storage/index.js';
import { emitRunFailureNotification } from '../src/notifications/notify.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const src = (rel: string): string =>
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', rel), 'utf8');

const walkTs = (d: string): string[] => readdirSync(d).flatMap((n) => {
  const p = path.join(d, n);
  return statSync(p).isDirectory() ? (n === '__tests__' ? [] : walkTs(p)) : (p.endsWith('.ts') ? [p] : []);
});

describe('ADR 0710 — run-notice audience', () => {
  it('leg 1: a PERSONAL workspace keeps the broadcast — role-addressing it would hide a solo user\'s own failures', () => {
    // The read path is default-deny on `recipientRole`. A solo user carrying no
    // `admin` role row would STOP SEEING THEIR OWN FAILURES if this returned a
    // role. That is why the audience is a predicate and not a constant.
    for (const t of ['user:abc123', 'anon:s7Kq2mVx9Lp4']) {
      const a = runNoticeAudience({ tenantId: t });
      expect(a.recipientRole, `${t} must stay a broadcast`).toBeUndefined();
      expect(a.reason).toBe('personal-tenant-broadcast');
    }
  });

  it('leg 2: a SHARED workspace is addressed to the operator role, ordinary workflows included', () => {
    const a = runNoticeAudience({ tenantId: 'ws:0d2f9c' });
    expect(a.recipientRole, 'a shared tenant must not broadcast a failure').toBe('admin');
    expect(a.reason).toBe('operator-role');
  });

  it('leg 3: operator = the EXISTING admin role — no new notification role was invented', async () => {
    // BEHAVIOURAL: the role reaches the STORED record through the real failure emit,
    // and a personal tenant's record stays a broadcast.
    const storage = await openStorage('memory://');
    setNotificationBackend(storage);
    const now = new Date().toISOString();
    const cases = [['run:leg3-shared', 'ws:leg3-shared'], ['run:leg3-solo', 'user:leg3solo']] as const;
    for (const [runId, tenantId] of cases) {
      await storage.insertRun({
        runId, tenantId, workflowId: `wf:${runId}`, status: 'failed',
        createdAt: now, updatedAt: now, inputs: {}, configurable: {}, metadata: {},
      });
      await emitRunFailureNotification(storage, runId, { code: 'x', userMessage: 'boom' });
    }
    const failed = async (tenantId: string) =>
      (await storage.listNotifications({ tenantId, limit: 50, includeArchived: true })).filter((r) => r.type === 'workflow.failed');
    const shared = await failed('ws:leg3-shared');
    expect(shared.map((r) => r.recipientRole), 'ADR 0710 §Decision 1: reuse ADR 0050 Phase 3 recipientRole with the admin role').toEqual(['admin']);
    const solo = await failed('user:leg3solo');
    expect(solo).toHaveLength(1);
    expect(solo[0]!.recipientRole ?? null, 'a personal workspace keeps the broadcast').toBeNull();
  });

  it('leg 4: an ordinary purpose is NOT participant-facing (the positive path is leg 9)', () => {
    const shared = 'ws:0d2f9c';
    expect(isParticipantFacingRun({ purpose: 'some-ordinary-workflow' })).toBe(false);
    expect(isParticipantFacingRun(undefined)).toBe(false);

    const o = runNoticeAudience({ tenantId: shared, metadata: { purpose: 'ordinary' } });
    expect(o.aggregatePerJobPerDay, 'an ordinary workflow does NOT aggregate').toBe(false);
  });

  it('leg 5: every registered purpose is actually WRITTEN at a scheduling site in its declaring feature', () => {
    // A registry of strings nobody emits is a gate that cannot fire. ADR 1031 P2:
    // the purposes are feature-declared (`hostContributions.participantFacingRunPurposes`),
    // so each must appear as a `purpose:` in a file of the feature that declares it,
    // wherever that feature lives (src/features or src/adopter/features).
    const owners = featureParticipantFacingPurposeOwners();
    expect([...participantFacingPurposes()].sort()).toEqual([...PARTICIPANT_FACING_PURPOSES, ...owners.map((o) => o.purpose)].sort());
    for (const { featureId, purpose } of owners) {
      const dir = featureSourceRoots().map((r) => path.join(r, featureId)).find((d) => existsSync(d));
      expect(dir, `${featureId} has no source directory`).toBeDefined();
      const text = walkTs(dir!).map((f) => readFileSync(f, 'utf8')).join('\n');
      expect(text, `'${purpose}' (declared by ${featureId}) is not written by any of its scheduling sites — the registry would never match`).toContain(`purpose: '${purpose}'`);
    }
  });

  it('leg 6: the failure emit and the OPEN GATE both consult the shared predicate, not a local copy', () => {
    const notify = src('notifications/notify.ts');
    expect(notify, 'the failure emit must set recipientRole from the audience').toContain('...(audience.recipientRole ? { recipientRole: audience.recipientRole } : {})');
    expect(notify, 'the open gate must no longer be an unaddressed broadcast').not.toContain('await getNotificationEmitter().emit(base); // broadcast');
    // ADR 1125 D5 stamps `reason` beside the role, so the spread spans lines now;
    // the pin still requires the role to come from `gateAudience`, and binds
    // `gateAudience` to the shared predicate.
    expect(notify, 'the open gate reads the shared predicate').toContain('const gateAudience = runNoticeAudience({ tenantId: run.tenantId, metadata: run.metadata });');
    expect(notify, 'the open gate emits the role from the same predicate').toMatch(/\.\.\.\(gateAudience\.recipientRole\s*\?\s*\{ recipientRole: gateAudience\.recipientRole[,\s]/);
    // NOTE: this file previously asserted `toContain('alreadyNoticedToday')` here.
    // That was a GATE THAT COULD NOT FAIL — the function DEFINITION keeps the
    // string in the file, so deleting the CALL left the leg green (measured).
    // Aggregation is pinned behaviourally in leg 9 instead. Derive a ratchet from
    // the CALL, never from the mere presence of a name.
  });

  it('leg 7: the two CONDITIONAL sites no longer fail open to a broadcast', () => {
    const sla = src('host/approvalSla.ts');
    expect(sla, 'approvalSla must fall back to a role, not to nothing').toContain('fallback.recipientRole');
    expect(sla, 'the bare conditional spread is gone').not.toContain('...(recipientUserId ? { recipientUserId } : {}),');

    // Core-shrink S10 (ADR 1241 P5) — the failure receipt moved to the host action queue.
    const exec = src('host/actionQueue/execution.ts');
    expect(exec, 'the action queue\'s failure receipt must fall back to a role').toContain('runNoticeAudience({ tenantId })');
    expect(exec, 'the bare conditional spread is gone').not.toContain('...(decidedByUserId !== undefined ? { recipientUserId: decidedByUserId } : {}),');
  });

  it('leg 8: commerce.order.paid keeps its broadcast, and the decision is RECORDED at the site', () => {
    // ADR 0710 asked the implementing PR to decide this one explicitly. Leaving it
    // unchanged silently would be indistinguishable from never having looked.
    const c = src('features/commerce/commerceService.ts');
    expect(c, 'the audience decision must be written where the emit is').toContain('ADR 0710 AUDIENCE DECISION');
    expect(c, 'and must state what would reverse it').toContain('What WOULD change this');
  });

  it('leg 9: BEHAVIOURAL — a feature-declared participant-facing job emits ONE operator notice per day, an ordinary workflow emits every time', async () => {
    const PURPOSE = 'adr0710-participant-reminder';
    testPurposes.add(PURPOSE);
    try {
      expect([...participantFacingPurposes()], 'the host table unions the feature-declared purposes').toContain(PURPOSE);
      expect(isParticipantFacingRun({ purpose: PURPOSE })).toBe(true);
      expect(runNoticeAudience({ tenantId: 'ws:0d2f9c', metadata: { purpose: PURPOSE } })).toEqual({
        recipientRole: 'admin', aggregatePerJobPerDay: true, reason: 'operator-role-participant-facing',
      });

      const storage = await openStorage('memory://');
      setNotificationBackend(storage);
      const TENANT = 'ws:leg9-agg';
      const now = new Date().toISOString();
      const seed = async (runId: string, workflowId: string, purpose?: string): Promise<void> => {
        await storage.insertRun({
          runId, tenantId: TENANT, workflowId, status: 'failed',
          createdAt: now, updatedAt: now, inputs: {}, configurable: {},
          metadata: purpose ? { purpose } : {},
        });
      };
      const failedFor = async (workflowId: string) =>
        (await storage.listNotifications({ tenantId: TENANT, limit: 200, includeArchived: true }))
          .filter((r) => r.type === 'workflow.failed' && r.workflowId === workflowId);

      // participant-facing: three failed runs of the SAME job (none is a schedule
      // or trigger run, so the unattended dedupe cannot be what collapses them)
      for (const r of ['run:p1', 'run:p2', 'run:p3']) {
        await seed(r, 'wf:coach', PURPOSE);
        await emitRunFailureNotification(storage, r, { code: 'x', userMessage: 'boom' });
      }
      const coach = await failedFor('wf:coach');
      expect(coach, 'a broken reminder must page the operator ONCE, not once per participant').toHaveLength(1);
      expect(coach[0]!.recipientRole).toBe('admin');
      expect(coach[0]!.metadata?.noticeAudience).toBe('operator-role-participant-facing');

      // ordinary workflow: aggregation must NOT apply — every failure is its own event
      for (const r of ['run:o1', 'run:o2']) {
        await seed(r, 'wf:ordinary');
        await emitRunFailureNotification(storage, r, { code: 'x', userMessage: 'boom' });
      }
      const ordinary = await failedFor('wf:ordinary');
      expect(ordinary, 'an ordinary workflow must not be silently aggregated').toHaveLength(2);
      expect(ordinary.map((r) => r.metadata?.noticeAudience)).toEqual(['operator-role', 'operator-role']);
    } finally {
      testPurposes.delete(PURPOSE);
    }
  });
});

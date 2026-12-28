/**
 * Issue 7539 — remove one whole tenant (a firm that leaves). The operator previews it
 * (`tenantRemovalPreview.ts`), then starts it here; the wipe itself is the one a person's
 * own account deletion runs (`tenantWipe.ts`).
 *
 * `startTenantRemoval` answers once every refusal is past; the deletion then goes on in the
 * background, because a large tenant takes longer than a request may. Its progress is the
 * ADR 1191 record. A removal that failed or was cut off is started again: every step is
 * safe to repeat.
 */
import type { Storage } from '../storage/storage.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';
import { deleteMember, removeDeactivatedMembershipsOf, sharedWorkspaceMembershipsForSubject } from './accessControlService.js';
import { runAccountDeletionHooks } from './accountDeletion.js';
import { clearActiveWorkspace } from './activeWorkspacePref.js';
import { notifySubjectErased } from './delegatedSubject.js';
import { getRetentionHold } from './retentionHold.js';
import { previewTenantRemoval, type TenantRemovalPreview } from './tenantRemovalPreview.js';
import { TEARDOWN_STALL_MS, readTeardownProgress, runTeardownCompare, startTeardownProgress, type TeardownProgressRecorder } from './tenantTeardownWalk.js';
import { purgeTenantEverywhere } from './tenantWipe.js';

const log = createLogger('host.tenantRemoval');

export interface TenantRemovalRequest {
  tenantId: string;
  /** Who runs it, as the operator states it: the admin token names nobody. */
  requestedBy: string;
  /** Go ahead although people are still members (or the member list could not be read).
   *  The operator's own tenant and a legal hold are refused either way. */
  force: boolean;
}

export type TenantRemovalState = 'none' | 'running' | 'stalled' | 'failed';
export interface TenantRemovalStatus { tenantId: string; state: TenantRemovalState; startedAt?: string; lastStep?: string }

/** The accounts a tenant owns. The users feature registers it (ADR 1176: the host imports no
 *  feature). No default: without it a removal is refused before anything is deleted, because
 *  the people it could not see would keep their sign-in. */
export interface TenantAccounts {
  list: (tenantId: string) => Promise<ReadonlyArray<{ userId: string; principalId: string }>>;
  /** Disable the account and end its sessions, in one write. */
  disable: (userId: string) => Promise<void>;
}
let accounts: TenantAccounts | undefined;
/** Returns what was registered before, so a test can put it back. */
export function registerTenantAccounts(impl: TenantAccounts | undefined): TenantAccounts | undefined { const before = accounts; accounts = impl; return before; }
function tenantAccounts(): TenantAccounts {
  if (!accounts) throw new OpenwopError('host_capability_missing', 'The accounts of this tenant cannot be read, so it cannot be removed.', 503, { capability: 'users' });
  return accounts;
}

const running = new Map<string, Promise<void>>();

const conflict = (message: string, reason: string, details: Record<string, unknown> = {}): OpenwopError => new OpenwopError('conflict', message, 409, { reason, ...details });

/** `none`: no removal is under way. It never started, or it finished; the preview's
 *  `found` tells the two apart. */
export async function tenantRemovalStatus(storage: Storage, tenantId: string): Promise<TenantRemovalStatus> {
  const p = await readTeardownProgress(storage, tenantId, 'account');
  if (!p || p.status === 'done') return { tenantId, state: running.has(tenantId) ? 'running' : 'none' };
  const state = p.status === 'failed' ? 'failed' : Date.now() - Date.parse(p.updatedAt) >= TEARDOWN_STALL_MS ? 'stalled' : 'running';
  return { tenantId, state, startedAt: p.startedAt, ...(p.lastStep ? { lastStep: p.lastStep } : {}) };
}

/** The legal hold has its own check (`startTenantRemoval`). */
function refuse(preview: TenantRemovalPreview, force: boolean): void {
  const { blockers } = preview;
  if (blockers.includes('operator_tenant')) throw conflict('This is the operator\'s own tenant. It cannot be removed.', 'operator_tenant');
  if (force) return;
  if (blockers.includes('active_members')) throw conflict(`${preview.members} people are still members of this tenant. Remove them first, or send "force": true.`, 'active_members', { members: preview.members });
  if (blockers.includes('members_unread')) throw conflict('The member list could not be read in full, so there may still be members. Try again, or send "force": true.', 'members_unread');
}

/** Refuses, or starts the removal and answers with what the preview counted. */
export async function startTenantRemoval(storage: Storage, req: TenantRemovalRequest): Promise<TenantRemovalPreview> {
  const { tenantId, requestedBy, force } = req;
  // A person's own workspace is deleted with their account, which also signs them out.
  if (tenantId.startsWith('user:')) throw new OpenwopError('validation_error', 'This is one person\'s own workspace. It is deleted with their account.', 400, { field: 'tenantId' });
  tenantAccounts();
  const before = await tenantRemovalStatus(storage, tenantId);
  if (running.has(tenantId) || before.state === 'running') throw conflict('This tenant is already being removed.', 'removal_running');
  let finish!: () => void;
  running.set(tenantId, new Promise<void>((r) => { finish = r; }));
  const release = (): void => { running.delete(tenantId); finish(); };
  try {
    const preview = await previewTenantRemoval(storage, tenantId);
    const hold = await getRetentionHold(tenantId);
    if (hold) throw new OpenwopError('legal_hold', `This tenant is under legal hold (${hold.reason}), so its data cannot be deleted. Lift the hold first.`, 409, { held: true, reason: hold.reason, since: hold.createdAt });
    refuse(preview, force);
    // Nothing found and nothing half-done: a mistyped id, not a tenant to remove.
    if (!preview.found && before.state === 'none') throw new OpenwopError('not_found', 'Nothing is stored for this tenant.', 404, { tenantId });
    const audit = (action: string, outcome: 'success' | 'failure', payload: Record<string, unknown>): Promise<void> => runUnderWorkerContract(
      () => storage.appendAudit({ timestamp: new Date().toISOString(), action, resource: tenantId, outcome, payload: { requestedBy, ...payload } }), { job: 'tenant-removal-audit' });
    // Written before anything goes, so a removal nobody can attribute never starts.
    await audit('tenant.remove.start', 'success', { force, members: preview.members, rows: preview.totalRows, countedInFull: preview.complete });
    // Billing first, as an account deletion does: a throw refuses with nothing deleted.
    const { subscriptions } = await runUnderWorkerContract(() => runAccountDeletionHooks(tenantId), { job: 'tenant-removal-billing' }).catch(async (err: unknown) => {
      await audit('tenant.remove.finish', 'failure', { stage: 'billing', deleted: false }).catch(() => undefined);
      throw err;
    });
    void runUnderWorkerContract(() => removeTenantNow(storage, tenantId), { job: 'tenant-removal' })
      .then(async (counts) => {
        await audit('tenant.remove.finish', counts.incomplete.length > 0 ? 'failure' : 'success', { ...counts, stripeSubscriptionsCanceled: subscriptions.canceled });
        log.info('tenant removed', { tenantId, ...counts });
      })
      .catch(async (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        log.error('tenant removal failed; start it again', { tenantId, error });
        await audit('tenant.remove.finish', 'failure', { error }).catch(() => undefined);
      })
      .finally(release);
    return preview;
  } catch (err) {
    release();
    throw err;
  }
}

async function removeTenantNow(storage: Storage, tenantId: string): Promise<Record<string, unknown> & { incomplete: string[] }> {
  let progress: TeardownProgressRecorder | null = null;
  try {
    progress = await startTeardownProgress(storage, tenantId, 'account');
    const people = await endAccounts(tenantId, progress);
    const wiped = await purgeTenantEverywhere(storage, tenantId, progress);
    const ran = [...progress.ran];
    // What could not be reclaimed keeps the record as `failed`, so the status says so.
    const incomplete = [...wiped.vectors.failed.map((b) => `vectors:${b}`), ...(wiped.storedExports.failed > 0 ? ['stored-exports'] : [])];
    if (incomplete.length > 0) await progress.failed(); else await progress.done();
    progress = null;
    runTeardownCompare(storage, tenantId, { lane: 'account', steps: ran, hostextNamespaces: wiped.purgedNamespaces, ghostRows: wiped.hostExt.ghostRows, ...(wiped.ownedWorkflowIds ? { ownedWorkflowIds: wiped.ownedWorkflowIds } : {}) });
    return { ...wiped.counts, ...people, hostExtRows: wiped.hostExt.deleted, hostExtCollections: wiped.hostExt.collections, vectorRows: wiped.vectors.purged, incomplete };
  } catch (err) {
    if (progress) await progress.failed();
    throw err;
  }
}

/** The accounts this tenant owns (a firm's own sign-in creates them here) go with it. Each
 *  is signed out and disabled, what it delegated anywhere is revoked, and it leaves the
 *  other workspaces it was added to. Someone who only joined keeps their account. */
async function endAccounts(tenantId: string, progress: TeardownProgressRecorder): Promise<{ accounts: number; membershipsElsewhereRemoved: number; membershipsElsewhereKept: number }> {
  let membershipsElsewhereRemoved = 0; let membershipsElsewhereKept = 0;
  const { list, disable } = tenantAccounts();
  const users = await list(tenantId);
  for (const u of users) {
    progress.heartbeat();
    await disable(u.userId);
    await notifySubjectErased({ userId: u.userId, principalId: u.principalId, homeTenant: tenantId });
    const subject = `user:${u.userId}`;
    for (const m of await sharedWorkspaceMembershipsForSubject(subject, tenantId)) {
      try { if (await deleteMember(m.memberId, { actor: 'operator' })) membershipsElsewhereRemoved += 1; }
      catch (e) {
        // The last owner of someone else's workspace: never leave it without one.
        if (!(e instanceof OpenwopError && e.code === 'conflict')) throw e;
        membershipsElsewhereKept += 1;
      }
    }
    await removeDeactivatedMembershipsOf(subject);
    await clearActiveWorkspace(subject);
  }
  return { accounts: users.length, membershipsElsewhereRemoved, membershipsElsewhereKept };
}

/** Test seam: wait for the removals started so far. */
export async function __drainTenantRemovals(): Promise<void> { await Promise.all(running.values()); }

/**
 * ADR 1237 P2 — member-authority-lost hooks follow the LATEST registration.
 *
 * Each hook closes over the storage of the boot that registered it. The registry
 * used to keep the FIRST registration per id, so a second boot in one process
 * (a warm test worker, or any embedder that boots twice) ran every removal
 * cascade against the first boot's storage. Now a re-registration replaces the
 * hook and keeps its position in the run order.
 *
 * Red when: a re-registered id still runs the old hook (1); a re-registration
 * moves the hook to the end of the run order or runs it twice (2).
 */
import { describe, expect, it } from 'vitest';
import { onMemberAuthorityLost, runMemberAuthorityLostHooks, type MemberAuthorityLost } from '../src/host/accessControlService.js';

const lost: MemberAuthorityLost = { tenantId: 't-adr1237', orgId: 'o-adr1237', subject: 'u-adr1237', memberIds: ['m-adr1237'], roles: ['member'], reason: 'removed' };

describe('ADR 1237 P2 — onMemberAuthorityLost is last-wins', () => {
  it('1. a re-registered id runs the new hook, not the old one', async () => {
    const calls: string[] = [];
    onMemberAuthorityLost('adr1237.last-wins', async () => { calls.push('first-boot'); return 0; });
    onMemberAuthorityLost('adr1237.last-wins', async () => { calls.push('second-boot'); return 0; });
    await runMemberAuthorityLostHooks(lost);
    expect(calls).toEqual(['second-boot']);
  });

  it('2. a re-registration keeps the id\'s place in the run order and runs once', async () => {
    const calls: string[] = [];
    onMemberAuthorityLost('adr1237.order-a', async () => { calls.push('a1'); return 0; });
    onMemberAuthorityLost('adr1237.order-b', async () => { calls.push('b'); return 0; });
    onMemberAuthorityLost('adr1237.order-a', async () => { calls.push('a2'); return 0; });
    await runMemberAuthorityLostHooks(lost);
    expect(calls).toEqual(['a2', 'b']);
  });
});

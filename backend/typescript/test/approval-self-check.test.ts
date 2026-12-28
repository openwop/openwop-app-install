/**
 * ADR 0905 P2a — the shared separation-of-duties core (`host/approvalSelfCheck.ts`),
 * hoisted out of `features/cms/contentApproval.ts` so `email-campaign-send` can call
 * the same one. Behaviour is unchanged for CMS (its review suites stay green); this pins
 * the identity rules themselves:
 *  - a decider who is not a submitter is never refused;
 *  - a submitter IS refused while someone else can approve, and is NOT when they are
 *    the only approver (a sole approver is never locked out);
 *  - "someone else" excludes every submitter (two co-submitters are not each other's
 *    escape hatch);
 *  - no recorded submitter ⇒ allowed (and logged);
 *  - an identity that cannot be canonicalised is treated as the submitter: fail closed.
 *
 * Sabotage-witnessed: returning false for an unresolvable decider reds the fail-closed
 * case; not passing the submitters as `exclude` reds the co-submitter case.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selfApprovalBlockedCore, selfApprovalRefusal, selfApprovalVerdict } from '../src/host/approvalSelfCheck.js';
import { hostActorIdentity, isSamePerson, mintDeciderIdentity, registerOwnOidcIdLookup } from '../src/host/approvalIdentity.js';
import { actor } from './helpers/deciderIdentity.js';
import { durableUserIdForOidcSubject } from '../src/host/oidcSubjectHome.js';
import { registerKeyIssuerLookup } from '../src/host/delegatedSubject.js';

const base = { tenantId: 't1', approvalId: 'a1', logTag: 'test_review' };
/** "Another approver exists" iff the pool holds someone outside {decider} ∪ exclude. */
const pool = (members: string[]) => async (decider: string, exclude: string[]): Promise<boolean> =>
  members.some((m) => m !== decider && !exclude.includes(m));

// This file has no store. An earlier file in the same warm worker may have booted the
// users feature, whose lookup reads one: start from a lookup that knows nobody.
beforeEach(() => registerOwnOidcIdLookup(async () => undefined));

describe('ADR 0905 P2a — selfApprovalBlockedCore', () => {
  it('a decider who did not submit is never refused', async () => {
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('bob'), submitters: ['alice'], otherApproverExists: pool(['alice', 'bob']) })).toBe(false);
  });
  it('a submitter is refused while another approver exists, and not when sole', async () => {
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('alice'), submitters: ['alice'], otherApproverExists: pool(['alice', 'bob']) })).toBe(true);
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('alice'), submitters: ['alice'], otherApproverExists: pool(['alice']) })).toBe(false);
  });
  it('co-submitters are not each other\'s "someone else"', async () => {
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('alice'), submitters: ['alice', 'bob'], otherApproverExists: pool(['alice', 'bob']) })).toBe(false);
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('alice'), submitters: ['alice', 'bob'], otherApproverExists: pool(['alice', 'bob', 'carol']) })).toBe(true);
  });
  it('no recorded submitter ⇒ allowed', async () => {
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('alice'), submitters: [], otherApproverExists: pool(['alice', 'bob']) })).toBe(false);
  });
  it('two keys that no longer work: their issuers are not each other\'s "someone else"', async () => {
    const issuers: Record<string, string> = { k1: 'user:a', k2: 'user:b' };
    registerKeyIssuerLookup(async (id) => (issuers[id] ? { issuer: issuers[id], tenantId: base.tenantId } : null));
    try {
      const submitters = ['apikey:k1', 'apikey:k2'];
      const ask = (all: string[], who: string, by = submitters) => selfApprovalBlockedCore({ ...base, decider: actor(who), submitters: by, otherApproverExists: pool(all) });
      expect([await ask(['user:a', 'user:b'], 'user:a'), await ask(['user:a', 'user:b'], 'user:b')]).toEqual([false, false]);
      // A third approver decides instead.
      expect([await ask(['user:a', 'user:b', 'user:c'], 'user:a'), await ask(['user:a', 'user:b', 'user:c'], 'user:c')]).toEqual([true, false]);
      // A key nobody can trace could be anyone's: still refused.
      expect(await ask(['user:a', 'user:b'], 'user:a', ['apikey:gone'])).toBe(true);
    } finally {
      registerKeyIssuerLookup(async () => null);
    }
  });
  it('an unresolvable delegated decider is treated as the submitter (fail closed)', async () => {
    // A delegated-key subject whose delegation does not exist canonicalises to null.
    expect(await selfApprovalBlockedCore({ ...base, decider: actor('apikey:missing-delegation'), submitters: ['alice'], otherApproverExists: pool(['alice', 'bob']) })).toBe(true);
  });
});

describe('ADR 1355 — two comparisons: refuse widely, grant narrowly', () => {
  // One person known by two ids; only the first is on their request.
  const ana = mintDeciderIdentity({ ref: 'user:ana', grantIds: ['user:ana'], alsoKnownAs: ['oidc:ana'] });

  it('refuses a submitter who is the decider under an id their request does not carry', async () => {
    expect(await selfApprovalVerdict({ ...base, decider: ana, submitters: ['oidc:ana'], otherApproverExists: pool(['user:ana', 'user:bo']) })).toBe('other_approver');
  });
  it('the sole-approver exemption reads only the request\'s ids: a second membership of one\'s own still refuses, and says so', async () => {
    const verdict = await selfApprovalVerdict({ ...base, decider: ana, submitters: ['user:ana'], otherApproverExists: pool(['user:ana', 'oidc:ana']) });
    expect(verdict).toBe('own_second_row');
    if (verdict === 'allowed') throw new Error('unreachable');
    expect(selfApprovalRefusal(verdict, 'kind copy')).toMatchObject({ httpStatus: 403, message: expect.stringContaining('sign in again'), details: { reason: 'separation-of-duties', cause: 'own_second_membership' } });
  });
  it('an unpaired provider id is another person; the very same stored string is refused', async () => {
    const cy = mintDeciderIdentity({ ref: 'user:cy', grantIds: ['user:cy', 'saml:shared'] });
    const di = mintDeciderIdentity({ ref: 'user:di', grantIds: ['user:di'] });
    expect(await isSamePerson('t1', di, 'saml:shared')).toBe(false);
    expect(await isSamePerson('t1', cy, 'saml:shared')).toBe(true);
    expect(di.grantIds).toEqual(['user:di']);
  });
  it('a host actor cannot be a person or a key', () => {
    expect(hostActorIdentity('policy:x').ref).toBe('policy:x');
    for (const id of ['user:a', 'oidc:a', 'saml:a', 'scim:a', 'apikey:a']) expect(() => hostActorIdentity(id), id).toThrow();
  });
});

describe('PR #7571 review — an unbound OIDC person who submitted cannot approve under their other spelling', () => {
  it('submitted as oidc:X and frozen as their user id, deciding as oidc:X: refused', async () => {
    vi.stubEnv('OPENWOP_OIDC_ISSUER', 'https://issuer.example');
    vi.stubEnv('OPENWOP_OIDC_AUDIENCE', 'aud');
    try {
      // What funnel publish / creative review freeze since #7571's users resolver maps oidc:X.
      const frozen = durableUserIdForOidcSubject('oidc:x-sub');
      expect(frozen).toMatch(/^user:/);
      expect(await selfApprovalBlockedCore({ ...base, decider: actor('oidc:x-sub'), submitters: [frozen!], otherApproverExists: pool(['oidc:x-sub', 'oidc:y-sub']) })).toBe(true);
      // and another person is not refused
      expect(await selfApprovalBlockedCore({ ...base, decider: actor('oidc:y-sub'), submitters: [frozen!], otherApproverExists: pool(['oidc:x-sub', 'oidc:y-sub']) })).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('ADR 1355 — every lane goes through the one comparison (source ratchet)', () => {
  const SRC = join(import.meta.dirname, '../src');
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ f: f.split('\\').join('/'), text: readFileSync(join(SRC, f), 'utf8').replace(/^\s*(\*|\/\/|\/\*).*$/gm, '') }));
  const calling = (fn: string): string[] => files.filter(({ text }) => new RegExp(`(?<!function )\\b${fn}\\(`).test(text)).map(({ f }) => f).sort();

  it('an identity is built only at the request boundary, or for an actor that is not a person', () => {
    expect(calling('mintDeciderIdentity')).toEqual(['features/featureRoute.ts', 'host/approvalIdentity.ts']);
    expect(calling('hostActorIdentity')).toEqual(['features/campaign-ops/portal.ts', 'host/workflowComposeTool.ts']);
    // A recorded id is re-checked, never used to decide.
    expect(calling('recordedIdentity')).toEqual([
      'features/campaign-intel/reallocation.ts', 'features/campaign-ops/approval.ts', 'features/featureRoute.ts', 'host/approvalIdentity.ts', 'host/autonomyPolicy/spendEligibility.ts', 'routes/interrupts.ts',
    ]);
  });
  it('no approval lane compares a submitter to a decider by hand', () => {
    const asker = String.raw`(?:requestedBy|submittedBy|startedBy|proposedBy|requester|submitter)`;
    const decider = String.raw`(?:decidedBy|decidedByUserId|reviewerRef|voter|decider(?:\.ref)?)`;
    const byHand = new RegExp(String.raw`\b${asker}\b\s*[!=]==\s*(?:\w+\.)*${decider}\b|\b${decider}\s*[!=]==\s*(?:\w+\.)*${asker}\b`);
    // The scan can see one: the comparison two lanes used to make.
    expect(byHand.test('if (requestedBy === decidedBy) {')).toBe(true);
    expect(byHand.test('if (decidedBy === row.requestedBy) {')).toBe(true);
    expect(files.filter(({ text }) => byHand.test(text)).map(({ f }) => f)).toEqual([]);
  });
  it('nor through a helper that takes one bare id', () => {
    const decider = String.raw`(?:decidedBy|decidedByUserId|reviewerRef|voter|decider\.ref)`;
    // `isSamePerson(tenant, decider, …)` takes the identity, so a bare id never matches it.
    const helper = new RegExp(String.raw`\b(?:same|isSame|equal|isEqual|matches)[A-Z]\w*\((?:[^()]|\([^()]*\))*?\b${decider}\b`);
    const listed = new RegExp(String.raw`\b\w*(?:[sS]ubmitters?|[rR]equesters?|[pP]roposers?)\)?\.(?:includes|has|indexOf)\((?:\w+\.)*${decider}\b`);
    // The scan can see one: the comparison the commissions lane used to make.
    expect(helper.test("if (outcome === 'approved' && sameSubject(live.subjectId, decidedBy)) {")).toBe(true);
    expect(helper.test('if (await isSamePerson(tenantId, decider, live.subjectId)) {')).toBe(false);
    expect(listed.test('if (submitters.includes(decidedBy)) {')).toBe(true);
    expect(files.filter(({ text }) => helper.test(text) || listed.test(text)).map(({ f }) => f)).toEqual([]);
    // `sameSubject` compares two bare ids: visibility and stored rows, never a decision.
    // The scheduler's own function of that name compares a schedule's owner before and
    // after a save (#7384). There is no decider in it.
    expect(calling('sameSubject')).toEqual([
      'features/sales-commissions/entities/plan.ts', 'features/sales-commissions/entities/statement.ts',
      'features/sales-commissions/entities/subject.ts', 'features/sales-commissions/routes.ts',
      'host/schedulingService.ts', 'routes/scheduler.ts',
    ]);
  });
  it('votes are written through the per-person writer only', () => {
    expect(calling('appendDecision')).toEqual(['host/reviewDecisionLedger.ts']);
  });
});

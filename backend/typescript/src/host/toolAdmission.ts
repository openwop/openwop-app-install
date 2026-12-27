/**
 * RFC 0256 G6 — whether this host advertises `aiProviders.toolAdmission`, and so
 * the `conformance-tool-turn` fixture (conformance/fixtures.md: "A host that does
 * not advertise `aiProviders.toolAdmission` MUST NOT advertise this fixture").
 * One source for both readers: `routes/discovery.ts` and
 * `listLoadedConformanceFixtures` (`host/index.ts`). A leaf module, so neither
 * reader imports the fixture node.
 *
 * FALSE until `v2-tool-admission-order` AND `v2-turn-trust-approver` both pass
 * against this host. The trust scenario needs the run lane's held write to
 * suspend on an approval interrupt that only the run's creator can resolve; the
 * run lane ends that turn ESCALATED today (ADR 0150), which RFC 0256 phase 2b
 * builds. Flip this only with both scenario results in hand
 * (`OPENWOP_REQUIRE_BEHAVIOR=true` must stay green).
 *
 * MEASURED 2026-12-22 (suite 2.51.3, phase 2c): admission-order 5/5 and three
 * trust-approver legs pass; the bound-person leg is BLOCKED, because the
 * conformance boot is bearer-only (`OPENWOP_AUTH_DISABLE_COOKIES=true`) and so
 * cannot present the signed-in session that alone may decide the hold. Still
 * false: every trust-approver leg must pass first (`conformance.md` § RFC 0256).
 *
 * MEASURED 2026-12-22 (suite 2.51.4, phase 2d), one leg per run with this
 * function returning true: admission-order 5/5 and all four trust-approver legs
 * pass, the bound person presented as an OIDC bearer the suite mints
 * (`OPENWOP_TEST_BOUND_OIDC_SUB`, `conformance/run.ts`). So it is advertised,
 * exactly while the untrusted-write hold is on: with the operator's kill switch
 * (`OPENWOP_UNTRUSTED_WRITE_HOLD=off`) a held write runs, and the trust-approver
 * contract no longer holds, so the advert (and the fixture) go with it.
 */
export const TOOL_TURN_FIXTURE_ID = 'conformance-tool-turn';

export function toolAdmissionAdvertised(): boolean {
  return untrustedWriteHoldEnabled();
}

/**
 * RFC 0256 §D — `toolHooks.turnReplay`. The facet's description covers replay
 * AND same-attempt recovery.
 *
 * MEASURED 2026-12-22 (phase 2f, flipped locally): the replay half passed and
 * the recovery in-doubt leg failed, because `crashAfterDispatch` was ignored. So
 * it stayed false (`conformance.md` § RFC 0256 phase 2f).
 *
 * MEASURED 2026-12-22 (phase 2g, suite 2.51.5, flipped locally, one leg per
 * run): `v2-tool-turn-replay` and BOTH `v2-tool-turn-recovery` legs are
 * `executed-pass`, each recovery leg for real: the crash fired, the run was
 * abandoned with no terminal event, and the orphan lane reclaimed it and served,
 * re-ran or refused per the `turn_recovery_decision` lines
 * (`conformance.md` § RFC 0256 phase 2g). So it is advertised, exactly while
 * recovery is on: with `OPENWOP_TURN_RECOVERY=off` a reclaimed run re-executes
 * its cut-off node live, and the recovery half of the claim no longer holds.
 */
export function turnReplayAdvertised(): boolean {
  return turnRecoveryEnabled();
}

/**
 * ADR 1009 P2 / RFC 0256 §C — the untrusted-write hold, ON by default for every
 * tenant (user decision 2026-12-21). Once a turn has read content from outside
 * the workspace (`BuiltinTool.contentOrigin: 'outside'`, an unlabelled tool, a
 * provider web search, or a run started across the boundary), a call to a tool
 * that can change anything (`effect: 'write'`, or no label) waits for the run's
 * creator, in a signed-in session. With no such person, it is refused.
 *
 * `OPENWOP_UNTRUSTED_WRITE_HOLD=off` turns the hold off. It exists for an
 * operator emergency only, such as a hold that blocks a critical flow while a
 * fix ships. It changes only whether a write is held. A turn is still marked
 * untrusted (ADR 1009 lanes, ADR 1001 D4) whatever it is set to. Any other value,
 * or none, means ON.
 */
export const UNTRUSTED_WRITE_HOLD_ENV = 'OPENWOP_UNTRUSTED_WRITE_HOLD';

export function untrustedWriteHoldEnabled(): boolean {
  return (process.env[UNTRUSTED_WRITE_HOLD_ENV] ?? '').trim().toLowerCase() !== 'off';
}

/**
 * RFC 0256 §D (ADR 1011 P2g) — same-attempt recovery of a tool loop after a
 * LEASE RECLAIM, ON by default (user decision 2026-12-22: build it directly, and
 * log every decision as `turn_recovery_decision` so it can be watched in
 * production). The orphan lane then re-enters a cut-off node with its own
 * recorded rounds and results served, re-runs a call in doubt only when its tool
 * is `deterministic` or `idempotent`, and fails the node `tool_outcome_unknown`
 * otherwise.
 *
 * `OPENWOP_TURN_RECOVERY=off` is the operator's kill switch: a reclaimed run
 * then re-executes its cut-off node live, as before P2g, and
 * `toolHooks.turnReplay` (whose description includes recovery) is withdrawn with
 * it. Any other value, or none, means ON.
 */
export const TURN_RECOVERY_ENV = 'OPENWOP_TURN_RECOVERY';

export function turnRecoveryEnabled(): boolean {
  return (process.env[TURN_RECOVERY_ENV] ?? '').trim().toLowerCase() !== 'off';
}

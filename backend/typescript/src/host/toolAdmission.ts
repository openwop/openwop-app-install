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
 */
export const TOOL_TURN_FIXTURE_ID = 'conformance-tool-turn';

export function toolAdmissionAdvertised(): boolean {
  return false;
}

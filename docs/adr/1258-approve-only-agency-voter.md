# ADR 1258 — An approver who cannot edit: apply as the change's author

Status: implemented (P1; the change-set page line moved to P2, see the correction under Phases)

Date: 2026-12-19

Related: ADR 0924 (version-bound approval and the client portal; P2b and the
2026-10-19 security review D5), ADR 0942 D10.1 (approvers named by role), Campaign
Studio GOV-01 (#6972, merged: a custom role named on a client may cast the
agency's vote).

## Context

On a client whose policy needs both the agency and the client (`client_and_agency`,
ADR 0924 P2b), the approved change set is written by an execution run that acts
as one person. Today that person is the **agency voter**:

- `approval.ts` `decideChangeSet`: `writesAs` is the agency vote's reviewer, and
  the run starts with `approvedBy: writesAs`;
- so the agency voter must hold `workspace:write` on the client, checked when
  they vote (`cannot_write`, 403) and again at apply (`writer_unavailable`, 409);
- the member who sends a client the approval link stands in for the agency, so
  they need `workspace:write` too (`agencyStandInRefusal`, the D5 rule: "a client
  approval must never be weaker than an agency one").

So an agency cannot have a dedicated approver who signs off without being able to
edit the client's work. #6972 let a custom role vote, but that role still needs
edit rights.

**User decision, 2026-12-19:** an approver needs only the right to respond to
approvals. Once every party has approved, the change is written **with its
author's permissions**, which were checked when it was proposed and are checked
again at apply time. The approver is recorded in the audit chain. That is how
GitHub and most review tools work.

## Decision

### D1. The writer is the change's author

The author is the member who sent the change set for review: the row's
`changeSetProposedBy`. It is stamped by the one route that opens a review
(`POST …/clients/:orgId/change-sets/:changeSetId/request-approval`,
`authorizeClient(req, 'workspace:write')`), so the author held
`workspace:write` on the client when they submitted. No run or agent opens a
review.

- At apply, `writesAs = changeSetProposedBy`, on every policy: agency only, and
  agency and client.
- It is re-checked then: the author still holds `workspace:write` on the client
  and the client is active. If not: 409 `writer_unavailable`, "The person who sent
  this for review can no longer edit this client's work. Someone who can will
  need to send it for review again." The row stays pending (the ADR 0924 order:
  no CAS is consumed by a refusal).
- The execution run starts with `approvedBy: writesAs` (the author), exactly as
  it did with the voter.

> **CORRECTED 2026-12-20 (post-merge review of #7098):** as built, the writer is
> NOT the author always. `finalizeChangeSet` keeps the voter (the agency voter on
> a two-party row, the deciding member on an agency-only row) when that person
> still holds `workspace:write` on the client, and falls back to the author only
> when they do not (`writtenAs: 'voter' | 'author'` on the change set). If neither
> can edit: 409 `writer_unavailable` with the text "Neither the approver nor the
> person who sent this for review can edit this client's work now…". The rights
> argument below holds either way: whoever is written as held edit rights at apply.
> The fallback applies on the `agency` policy too, where any member whose role
> grants `approvals:respond` on the client may vote (a custom role is not
> required to be named there, unlike GOV-01 on two-party rows); pinned by
> `adr0924-p2b-client-and-agency.test.ts` "agency-only policy". An erased author
> (`[erased]`) counts as no author (`changeSetAuthorOf` returns null), so the
> voter then needs edit rights up front, as on a D5 row.
>
> > **CORRECTED 2026-12-20 (#7179 review):** the sentence above was half wrong.
> > `changeSetAuthorOf` does return null for `[erased]`, so nobody is written as an
> > erased author. But the finalize write check is keyed on the row having RECORDED
> > an author (`changeSetProposedBy` present, `[erased]` included), not on
> > `changeSetAuthorOf`. So the check still runs: a voter who cannot edit is refused
> > 409 `writer_unavailable`, the row stays pending, and nothing is recorded. The
> > first fix keyed it on `changeSetAuthorOf`, which skipped the check on an
> > agency-only row with an erased author. On two-party rows the voter is also
> > refused up front (`cannot_write`, 403), as on a D5 row. Pinned by the "erased
> > author on the agency-only policy" case.

### D2. The agency vote needs only `approvals:respond`

The `workspace:write` checks on the agency voter go: the vote check
(`cannot_write`, 403) and the quorum re-check of earlier votes. Everything else in
ADR 0924's per-vote hook stays:

- the hash the voter saw;
- the request and asset versions;
- an active client;
- `approvals:respond` on the client, and the #6972 rule for custom roles (the role
  must be named on the client);
- **separation of duties.** The author can never approve their own change. This is
  what makes D1 safe: the author's rights apply only after someone else approved.

> **DECIDED 2026-12-20 (user, release manager session 76):** agency-only
> (`agency` policy) reviews require named voter roles, the same rule as two-party
> rows (GOV-01): only the roles the client names as agency approvers may vote. A
> client with no named roles falls back to the built-in voters (owner, admin,
> editor). Built in `checkChangeSetVote` (agency lane, single-decision rows): the
> voter must be a holder of one of those roles on the client org, resolved by the
> same `isEligibleApprover` the two-party gate uses, with no delegation. Otherwise
> it is refused 403 `not_a_named_approver` and nothing is recorded. A single-decision
> row has no frozen policy, so the live client's names are read on each vote.
> Before this, any role with `approvals:respond` could vote on an agency row and
> get a change written as its author (the post-merge review of #7098).
> Pinned by `adr0924-p2b-client-and-agency.test.ts` "agency-only reviews take votes
> from named roles only".

### D3. The link sender

The member who sends a client the approval link needs `approvals:respond` on the
client and must pass separation of duties. They no longer need `workspace:write`.
D5's rule still holds: a client approval is never weaker than an agency one,
because an agency vote no longer needs edit rights either. The sender is never
the writer (D1).

### D4. The record says who approved and who it was written as

The audit entry `approval.approved` carries `by` (the deciding voter, as today)
and now always `writesAs` (the author). The change set's page shows "Approved by
… · written as …".

> **CORRECTED 2026-12-20 (post-merge review of #7098):** `writesAs` is whoever
> the change was written as (the voter when they could edit, else the author; see
> the D1 correction), and the entry also carries `writtenAs` (`voter` | `author`),
> the rule that applied. The change set's page line ("Approved by … · written as
> …") was NOT built in P1: the change set carries `writtenAs`, but no screen shows
> it. It is now P2 in the phase table.

### D5. Rows from before this ADR

A row with no `changeSetProposedBy` (none should exist; the field has been set
since ADR 0924 P0) keeps the old rule: written as the agency voter, who must
hold `workspace:write`. The refusal says which rule applied.

## Why this is not an escalation

- **Rights.** Before, a change was written with the rights of someone who could
  edit the client. After, it still is: the author's, re-checked at apply.
- **Approval.** Before, a change needed an approval from someone with edit rights.
  After, it needs one from someone with the right to respond to approvals. That is
  the point of the decision, and it is the permission the approval queue already
  calls an approver.
- **What gains a path.** A member who can edit but not respond still cannot
  approve. A member who can respond but not edit can now approve, but cannot
  author, so cannot get a change of their own applied.

## Alternatives weighed

- **Apply as a system actor.** Offered to the user and declined. The write would
  carry no person's permission check, and a change could land after its author
  lost access.
- **Keep approve-and-edit.** Declined: no dedicated approver.

## Phases

| Phase | What | Gate |
|---|---|---|
| P1 | D1 to D5 in `campaign-ops/approval.ts`; the change set page line; refusal text in four locales | **review lane** (the approval gate and route authz); sabotage witnesses: the author re-check, separation of duties, the D5 fallback, the vote without write |
| P2 | The change set page line "Approved by … · written as …" (D4), from the change set's `writtenAs` and the approval's decider, in four locales | frontend build + a page test |

> **CORRECTED 2026-12-20 (post-merge review of #7098):** P1 as merged did not
> include the change set page line; it is split out as P2 above (not started).

## Implementation record

| Phase | Commit | Test |
| --- | --- | --- |
| P1 | c52d2457c9 (#7098), landed 2026-12-20 with the 32-PR union | `campaign-ops` approval tests in #7098 |

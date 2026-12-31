# ADR 1355 — One identity for approval decisions

Status: implemented (P0 and P1, #7382; P2, inbox visibility, is a separate PR)

## Context

A person can reach the host under more than one id: the provider id of a session
that has not bound yet, the canonical `user:<id>`, and a key they issued. The
approval lanes each decide for themselves which of those to compare. ADR 0845 D5
and ADR 0859 D4 introduced one comparison for keys; several lanes predate it or
compare ids directly.

## Decision

**D1. One required value.** The decision core takes a `DeciderIdentity`, not a
string. Only the HTTP boundary (and the in-run equivalent) can build one from an
authenticated request, so a caller that leaves it out does not compile.

**D2. Two comparisons, named for what they do.**
- To *refuse*, or to count a person once: every id the caller is known by, which
  is the ids on their request, their canonical id, their key's issuer, and the
  `oidc:` id on their own user row, in any workspace. If this is ever too wide,
  someone is refused and nobody gains anything.
- To *grant* (eligibility, scopes, visibility, the sole-approver exemption): only
  the ids on the caller's request, under the existing home-tenant rule.

**D3. No lookups of stored strings.** An id found on a row is never looked up in
another tenant. Only `oidc:` is paired with a canonical id, never `saml:` or
`scim:`, because only `oidc:` has one configured issuer. A `user:` id is a primary
key, so that one person's own row may be read by it, to refuse or to count.

**D4. One vote per person.** The vote ledger is keyed on the canonical person. The
readable voter id stays the one they were eligible under. Reading a tally folds two
rows of one person into the newest. The key is the id derived from their `oidc:` id
when they have one, so a user row older than that derivation is still one person.
A vote stored under a key's id counts for the key's issuer. Erasing a person replaces
that key, on all their votes, with one digest per approval, so the count does not change.
A delegate votes for the person they cover, so someone who covers two approvers still
supplies two votes (ADR 0198). This ADR does not change that.

**D5. Covering for the person who asked is not a second opinion.** A delegate who may
decide only through the submitter is refused, on gates that take one approval as well
as on quorums. An emailed link counts as the person it was signed for,
whoever else they cover; a sole approver refused by link is told to approve in the app. A delegation from one of your own ids
to another is refused when it is created. `allowDelegation: false` on a policy now
applies on the approvals lane as it already did on the in-run lane.

**D6. A payee is a submitter.** Approving a commission statement, and marking it paid,
refuse the person being paid under any id they are known by.
Marking paid checks this on the same read of the statement that the write compares
against, so an approval that lands during the request cannot skip it.

## What happens to work already pending

- Pending approvals stay valid and nothing is rewritten. Their stored submitter is
  compared under the new rule at the next decision.
- Votes already cast stay valid. Two votes one person cast under two ids count once
  from now on, so such an approval waits for another person.
- An approval that was already decided is not reopened.
- A row submitted by a key that has since been revoked or has expired resolves to the
  person who issued it. If the key's record is gone, the submitter cannot be told and
  the decision is refused.

## Deciding with a key that has no user behind it

An ordinary org authorizes the caller as their durable user, so a page review there is
decided as that user. The reserved system site authorizes the request itself: an operator
key or a self-service key decides its reviews under the key's own id, the id a submission
records. The self-approval rule never runs on that site, as before: the review gate is
always off there (`liveEditGateActive` in `features/cms/contentApproval.ts`), and the
rule applies only while the gate is on. So a submitter may approve their own page there,
even when someone else could approve it, and adding a member would not change that.

## Two people with the same provider id

- To grant, they stay two people: only the ids on the caller's own request count.
- To refuse, an `oidc:` id means one person, because one issuer is configured. A
  `saml:` or `scim:` id is never paired with a canonical id. If the very same `saml:`
  string is both the stored submitter and on the caller's request, the caller is
  refused. They gain nothing, and another approver can decide.

## Keys minted with an operator's environment key

Every such key has the same issuer, `bearer:<hash>` of that environment key. Two of
them therefore count as one voter, and as the same requester. Accepted: it can only
withhold an approval, never add one. If two automation keys must count as two
approvers, issue them from two people's accounts.

## Alternatives

- Rewrite pending rows and votes when a person binds. Rejected: it cannot cover a
  run stamp or a second live session, and it writes to every workspace on sign-in.
- Add an optional list of ids to each check. Rejected: a caller that forgets it
  gets the old behaviour silently.

## Plan

| Phase | What | Status |
|---|---|---|
| P0 | Cases for one lane of each shape, and for votes (`oidc-bind.test.ts`) | done, #7382 |
| P1 | `DeciderIdentity`, the shared comparison, every approval lane, votes, delegation; a source ratchet in `approval-self-check.test.ts`, which also refuses a comparison made through a helper | done, #7382 |
| P2 | Inbox visibility uses the same identity | separate PR |

## Open questions

- A sole approver with a second member row left over from before a bind is still
  refused. They get a message telling them to sign in again, which merges the rows.
  Follow-up: join the rows without the person having to act.
- Settled: a user row that predates the derived id is paired with its owner's `oidc:`
  id through that row (D3, D4), for refusing and counting only.

# core.openwop.hitl

Human-in-the-loop primitives. Each node suspends the workflow via the existing interrupt mechanism (`spec/v1/interrupt.md`, `spec/v1/interrupt-profiles.md`) and resumes when the human provides input.

| typeId | role | interrupt kind | purpose |
|---|---|---|---|
| `core.hitl.form-request` | side-effect | `clarification` | Suspend on a typed JSON-Schema form. Mirrors the flat-schema constraint MCP elicitation uses. |
| `core.hitl.approval-request` | side-effect | `approval` | Suspend on an approve / reject choice with optional comment. Outputs `decision: "accept"` or `"reject"`. |
| `core.hitl.ask-user` | side-effect | `clarification` | Suspend on a free-text chat-question. Useful inside chat-driven workflows. |

`core.hitl.approval-request` reads `action`, or its older field `decision`. Both fields take the same words: `accept`, `accepted`, `approve` and `approved`. When both are sent, both must accept. `approved: true` counts only when neither is sent. Any other answer, and a missing one, is a reject.

`override` is never a yes, with or without a `quorum`. This step offers no override, and whoever may override may also accept.

## Who enforces the approval settings

The host does. The node checks its settings, sends them with the request, and reads the answer it gets back. It cannot tell who answered, how many people did, or when.

| setting | sent to the host as | what a host that reads it does |
|---|---|---|
| `approvers` | `approverRefs`, `approversList` | Refuses an answer from anyone else. Entries are ids of people, such as `user:<id>` or `oidc:<subject>`. |
| `quorum` | `requiredApprovals` | Waits until that many different people accept. Each vote needs an `action`. |
| `deadlineSeconds` | `timeoutSec` | Rejects the request once the time has passed. |

**A host that does not read these names will not enforce them**, and will let anyone who can answer the request decide it. Check your host before you rely on them. The settings are also sent under their own names, as before.

The node fails with `CONFIG_INVALID`, and asks nobody, when:

- `approvers` is empty, is not a list, or has a blank entry or one with spaces around it;
- an entry in `approvers` looks like an email, a role or a group, which no person's id would match;
- `quorum` is not a whole number of 1 or more, or is higher than the number of people in `approvers`;
- `deadlineSeconds` is not a whole number of 1 or more.

Write each entry in `approvers` as the person's id on your host, with its kind in front: `user:<id>`, or `oidc:<subject>` for someone known only by their sign-in. An email, a role or a group matches nobody, so nobody could answer the request. The node refuses the ones it can recognise. It cannot check that an id exists.

`quorum` and `deadlineSeconds` may also be plain digits in text, such as `"2"`. A run input used as `"{{inputs.quorum}}"` arrives that way. If that input is empty, the node refuses it.

Two ids of the same person count as two entries in `approvers`, but a host that counts people counts one vote. Such a `quorum` may never be met. The request then stays open; it is never accepted early.

**A setting that is bound to a run input with no value** should fail the step too. The step can only see that if the host passes the setting as `null`. The manifest asks for this with `x-keepUnsetConfig`, but a host may ignore that and drop the setting. The step then runs as if it was never set, and anyone may decide. On such a host, make the run input required.

`decidedBy` and `decidedAt` repeat what the answer said. They do not prove who decided; the host's own record does.

On `core.hitl.form-request` and `core.hitl.ask-user`, `deadlineSeconds` is sent to the host under that name only.

## Moving from 1.x

- `decision` is `accept` or `reject`. An edge that compares it with `approve` should compare it with `accept`.
- `approvers`, `quorum` and `deadlineSeconds` now take effect on hosts that read the names above, and the values listed above are refused.
- A request with any of these settings that 1.x raised, and that is still open, does not count. When someone answers it, the step asks once more, now with the settings, and the deadline starts again. Requests without these settings are not asked again.

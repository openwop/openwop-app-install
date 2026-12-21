# ADR 1269 — An agent changes an email draft only over the version it read (AGT-07)

Status: implemented

Date: 2026-12-19

Related: ADR 0905 (email send review), ADR 0848 M6 (the template CAS), ADR 0922
(a sent email is never altered), Campaign Studio gap analysis AGT-07.

## Context

AGT-07 asks that agents read current state before they change it. In code that
already held for change sets (`campaign-ops` checks the version each step was
planned against) and for the app builder's render (a CAS over the design it read).
For the email draft it was only an instruction in the prompts.

`openwop:email.save-draft` updates an existing draft's copy when it is given a
`campaignId`. It replaced the template's subject and body with no check of what the
agent had read. If a person edited the draft in the email screen after the agent's
`get-campaign`, the agent's save overwrote that edit without a trace. Three agents
hold the tool: the Campaign Studio copywriter and lifecycle marketer, and the email
copywriter.

The other write tools those agents hold either create something new
(`save-draft` without `campaignId`, `campaign-channels.generate`, `kanban.add-todo`,
`comments.post`, `notifications.notify-me`) or already compare versions
(`campaign-studio.render`). None of them replaces state someone else may have
changed, so none needs this rule.

## Decision

1. **`get-campaign` returns the template's `version`** with its copy.
2. **An update through `save-draft` must name the version it read** as
   `templateVersion`. Without a whole number there, the tool answers
   `read_required` and changes nothing.
3. **The write is the template's own compare-and-swap**
   (`updateTemplate(…, { expectedVersion })`, ADR 0848 M6). A newer version answers
   a typed `version_conflict`; the person's edit stands, and the agent reads again
   and applies its change to the current copy.
4. **A template a sent campaign used is not changed** (`refuseIfSent`, ADR 0922):
   typed `template_sent`. Before, only the campaign named in the call had to be a
   draft. Another campaign sharing its template could already have been sent.
5. **`save-draft` returns `templateVersion`** on create and on update, so an agent
   can save twice in one turn without reading again in between.
6. The three prompts say how to update a draft. The packs are bumped:
   `vendor.openwop-app.campaign-studio.agents` 1.2.2 and
   `vendor.openwop-app.email.agents` 1.1.1.

## Alternatives

- **Compare `updatedAt` instead of the version.** The template already carries a
  version and a CAS on it. A timestamp is weaker (two writes in one millisecond) and
  would need a second comparison path.
- **Leave it to the prompt.** That is the state AGT-07 names as the gap. A model that
  skips the read loses a person's edit, and nothing shows it happened.
- **Merge the agent's change into the person's edit.** Copy is prose; there is no
  safe automatic merge. The agent reads the new copy and decides, in front of the
  user.

## Consequences

- An agent's update now costs a read first. The tool description and the prompts
  say so, and `read_required` names the field, so a model that skips it learns in one
  turn.
- A draft whose template another campaign sent can no longer have its copy changed
  by an agent; the agent creates a new draft. People in the email screen are not
  affected by this ADR.

## Implementation record

| Part | Where | Witness |
|---|---|---|
| 1–5 | `features/email/agentTools.ts` (`projectTemplate`, `save-draft`) | `email-agent-tools.test.ts`: the read-first update; an update with no or a bad `templateVersion` (`read_required`, copy untouched); a person's edit after the read (`version_conflict`, the edit stands, a re-read saves); a template another campaign sent (`template_sent`). 7 deliberate breaks, all caught. |
| 6 | the three prompts; `packPins.ts`; `.steward-manifest.json` | the pack tests (64 files green) |

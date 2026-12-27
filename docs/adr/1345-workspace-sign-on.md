# ADR 1345 — Each workspace can bring its own company sign-on

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: PLT-15 (R2). Extends ADR 0002 (SAML, SCIM), ADR 0623 (subject linking) and ADR 0833 (SAML hardening).

## Context and boundaries audit

Read on `origin/main` `f3d6e28813`. Company sign-on works, but for the whole server and one workspace.

| Need | Today | Evidence |
|---|---|---|
| SAML settings | environment only, one identity provider, one workspace | `backend/typescript/src/host/auth/samlSso.ts:90` |
| Sign-in, assertion, metadata routes | built | `backend/typescript/src/routes/authSamlSso.ts:39`, `:49`, `:176` |
| Assertion used once | keyed on issuer and id | `samlSso.ts:244` |
| SCIM | one token from the environment | `backend/typescript/src/routes/authScim.ts:177` |
| Leaver check, same-provider check | built, by tenant | `host/auth/scimProvisioningService.ts:126`, `host/auth/subjectLinkService.ts:191` |
| Person row | keyed by tenant and principal `saml:<NameID>` | `features/users/usersService.ts:376` |
| Trust in an email address | `emailProvenance`, where `idp` counts as vouched | `features/users/usersService.ts:55`, `:64` |
| Roles | access control groups | `host/accessControlService.ts:1859` |

**The risk that shapes the design.** Today the server's operator chooses the identity provider, so its word is trusted. A workspace admin
who can plug in their own provider can make it say anything: any name, any email address. So its word may count **inside that
workspace only**, and never for anything that follows a person across workspaces.

## Decision

### D1 — A sign-on connection per workspace

Collection `auth:workspace-sso`:

```ts
{ connectionId; tenantId; displayName; status: 'draft' | 'tested' | 'on' | 'off';
  saml: { ssoUrl; idpEntityId; certs: string[] /* max 2, for rotation */ };
  scim?: { tokenHash; tokenPrefix; createdAt; lastUsedAt? };
  groupMap: Array<{ idpGroup: string; groupId: string }>;
  required: boolean; assumeMfa: boolean; trust: number; createdBy; updatedAt }
```

A new collection is needed: the Connections store holds credentials the app uses to call out, and its rows can be shared and used by
workflows. This row decides who may come in. Certificates are public. The SCIM token is shown once and only its hash is kept.

### D2 — Routes beside the existing ones

- `GET …/auth/saml/c/:connectionId/login`, `POST …/c/:connectionId/acs`, `GET …/c/:connectionId/metadata`.
- `/scim/v2/*` finds the connection from the presented token's hash. The environment token keeps working and is checked first.
- `samlSettings()` becomes `samlSettingsFor(connection | env)`. **Validation, replay claim, leaver check and session issue stay one
  implementation** for both. The environment connection's behaviour does not change by a byte.
- The assertion must be signed by one of *that* connection's certificates, name *its* issuer and be addressed to *its* audience and
  address. The connection id comes from the path and is never taken from the assertion or `RelayState`.

### D3 — What such a sign-in is worth

- The principal is `saml:<connectionId>:<NameID>`. The same NameID from two providers is two people.
- **It never links to an existing account by email.** An existing member who wants company sign-on is matched only by an admin's
  action on the members page, or by accepting an invite while signed in both ways.
- **One account, one sign-in.** A person who also signs in directly has two accounts, and they stay two: joining them
  would mean trusting the email the workspace's provider asserts, and we do not. So every rule about such a person is
  per account.
- The email it asserts is stored with a new provenance, `workspace-idp`. `isEmailVouched` is today "anything but `self`", so a new value would count as
  vouched. **It becomes an allowlist (`idp`, `admin`) in the same change**, and `upsertFromPrincipal` takes the provenance from
  its caller instead of always writing `idp`. So such an address cannot claim an
  invite, a collaborator grant or a workspace meant for that address elsewhere.
- The session is limited to that workspace. It carries no personal workspace and cannot switch. It is never a superadmin: the
  superadmin lookup refuses this principal form, and a superadmin's workspace cannot turn a connection on.
- `assumeMfa` defaults to **false** here. The assertion must state a multi-factor method, else the workspace's own rule applies.

### D4 — Roles and leavers

- A mapped group adds the person to an existing access-control group. Unmapped groups are ignored. Owner and billing roles cannot be
  mapped. A person with no mapped group gets the workspace's default member role.
- On each sign-in and SCIM change, membership of **mapped** groups is made to match. Groups given by hand are left alone.
- SCIM removal ends sessions at once through the existing disable path.

### D5 — Turning it on without locking everyone out

1. Save as draft. 2. "Test sign-in" opens the provider and shows what came back, without a session. 3. An owner turns it on.
4. Optionally require it for members.

`required` needs a passed test in the last hour, and at least one owner who keeps another way in. That owner is named on the page and
exempt. An expired certificate warns 30 days before. Every change is audited and notifies all owners.

### D6 — Finding the way in

People use the workspace's own sign-in address, which the settings page shows, or their provider's tile. The general sign-in page does
not ask for an email and guess: that would tell strangers which companies use the app.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Package | host auth, beside the existing files; screen in the access hub |
| 2 | Toggle | `workspace-sso`, new, default off, in the security group. No existing toggle can stand for it: company sign-on today is switched by environment settings, and a server must be able to offer this to one plan and not another |
| 3–6 | Surface, packs, chat, agents | none; no agent may read or change it |
| 7 | Public surface | login, assertion and metadata per connection; rate limited by address |
| 8 | Access | `host:members:manage` and a recent sign-in for all of it. An owner to add it, turn it on, or change certificates, address or `assumeMfa` (corrected below) |
| 9 | Replay | none |
| 10 | Frontend | `/access/sign-on`; 4 locales |

## RFC verdict

None. RFC 0050 (Accepted) defines the profiles, and RFC 0163 and 0164 (Accepted) the linking rules. This applies them per workspace. The
discovery document keeps describing the server-level connection only: a workspace connection is not a claim about the host, and listing
it would reveal customers. Before P1 merges, `../openwop` conformance rows for both profiles must be unchanged.

## Tenancy, erasure and export

- The combined-profile rule (an unbound subject is refused) applies per connection that has both SAML and SCIM.
- The leaver deny list gains `connectionId` in its key for new rows. Old rows keep their key and meaning.
- Erasing a person covers rows under the new principal form. `docs` note: aliasing user and principal outside the home workspace is
  forbidden, and this ADR does not add one.
- Deleting a workspace deletes its connection and ends its sessions.

## Alternatives weighed

- **An outside sign-on broker.** Rejected as the default: a new processor for every sign-in. The seam allows it later.
- **Match by verified email domain.** Rejected: a domain check proves control of DNS, not of each mailbox's existing account.
- **OpenID Connect per workspace.** Later. SAML and SCIM are what the requirement names.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1–D3 SAML, API only | Two workspaces with two providers work; a victim's email from a hostile provider gains nothing anywhere else; the environment lane is unchanged | `auth-saml-sso.test.ts`, `adr0833-saml-hardening.test.ts`, `auth-saml-sso-trust-root.test.ts`. Validate with another connection's certificate; mark the email `idp` |
| P2 | SCIM per workspace, D4 | One workspace's token cannot see another's people; owner cannot be mapped; removal ends sessions | `auth-scim-routes.test.ts`, `auth-saml-disabled-user.test.ts`. Resolve the tenant from the body |
| P3 | D5, D6 screen | `required` is refused without a fresh test and a named owner | `auth-saml-sso.test.ts`, the access hub frontend tests. Skip the owner check |

All three are security changes and need the review lane with sabotage proof.

## Dependencies and overlaps

None with other areas of this program.

## Open questions, with the default taken

1. Which plans include it? The user decides the price. **Default: toggle off everywhere.**
2. Must a proof with a real provider exist before turning it on for a customer? **Yes.** A free developer tenant is enough, but someone
   must create it.

## Corrections from building P1 (2026-12-22, PR #7332)

- P1 stores only the fields it uses. `scim`, `groupMap`, `required` and the `tested` status wait for later phases.
- Managing a connection needs a sign-in in the last 15 minutes. Only the host's own OIDC sign-in can prove that, so someone who
  signed in through SAML cannot manage one. `OPENWOP_PUBLIC_BASE_URL` must be set.
- **The `workspace-sso` switch stays off until these are closed:** an answer is accepted only by the browser that started the
  sign-in (in #7332); API keys made in such a session stop with the connection; a deleted account does not return by itself.
- **Two owner-rights defects in the existing environment sign-on** were found on the way. The fix is in PR #7334, which must
  land before this one; the details are there.
- **Sign-in to a workspace connection must start here.** The request id is tied to the browser, works once and lasts 10 minutes.
  A provider-started sign-in is refused. HTTPS cookies are required, because the provider's answer is a cross-site POST.
- **A Continue page names the workspace and the provider** before the provider is asked. Without it, another site could send
  someone to an address that redirects at once. What is left: a person who presses Continue on a page naming the attacker's
  workspace is signed in there.
- **CORRECTED 2026-12-22 (pre-review of #7332): only an owner may choose the provider.** This ADR let any admin with
  `host:members:manage` change the certificates. Inside the workspace too, whoever chooses the provider can make it name an
  owner, so an admin could become one and pass ADR 0797's `requireOwner`. An owner is now needed to create a connection, turn it
  on, or change any `saml` field or `assumeMfa`. An admin can still read, rename, turn off and delete, which only remove access.
- **Removing a certificate signs out everyone who came in through the connection,** as does turning it off or ending
  `assumeMfa`. The row's `trust` number goes up and every session is checked against it. To rotate, add the new certificate,
  then remove the old one.
- **What remains by design:** an owner chooses the certificate, so they can sign in as any member and could act as two
  approvers. Certificate changes are audited by fingerprint (owner question 15).

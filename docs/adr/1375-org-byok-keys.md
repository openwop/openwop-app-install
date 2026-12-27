# ADR 1375 — An organization's own keys (per-org BYOK)

Status: Accepted (user, 2026-12-25)

Date: 2026-12-25

## Context

The secret store is per tenant (ADR 0711). One tenant can hold several
organizations. In the CasaVoga distribution each organization is a design firm.
A host feature that calls a provider for an org can only pick a tenant-wide key
today. It takes the first key whose name names the provider, so a key one firm
saved can pay for another firm's calls. CasaVoga's board images do exactly that
(CasaVoga `CODE-IMG-4`).

The owner decided on 2026-12-25 that each firm should be able to hold its own
keys, built here rather than as a naming rule in one distribution.

## Decision

### 1. Where an org key lives

An org key is a secret in the tenant's existing store, under a new owned
namespace (ADR 0779 D2):

    org-key:<first 32 hex of sha256(orgId)>:<name>

- **Owner.** `byok/orgKeys.ts` is the namespace's only writer. It builds every
  ref from `OWNED_REF_PREFIXES.orgKey`, and the ADR 0779 writer ratchet
  classifies it.
- **Not user-nameable.** `USER_NAMEABLE.orgKey` is `false`, so a workflow,
  chat or binding that names an `org-key:` ref is refused
  (`assertUserNameableRef`). Otherwise a member could read another org's key
  through a run.
- **Hashed org id.** Org ids can contain a colon (a shared workspace's org is
  `ws:<uuid>`). With the raw id, org `ws` would prefix-match `ws:<uuid>`'s keys.
  The fixed-length hash cannot collide that way, and it keeps org ids out of key
  names.
- **Never matched by a tenant lookup.** `refNamedProvider` reads `org-key:…` as
  naming no provider. Every existing tenant-wide lookup (the run credential
  ladder, `refNamesProvider` callers) therefore never selects an org key.

There is no new storage dimension and no migration. Account erasure is
unchanged, because `deleteAllSecretsForTenant` already removes every key in
the store.

### 2. Routes

Non-normative host routes in `routes/byok.ts`:

- `GET /host/openwop-app/orgs/:orgId/byok/secrets` returns the key names,
  never a value.
- `POST /host/openwop-app/orgs/:orgId/byok/secrets` takes
  `{ credentialRef, value }` and answers with the name and a masked preview.
- `DELETE /host/openwop-app/orgs/:orgId/byok/secrets/:credentialRef` answers
  404 when the org has no key by that name.

**Gate (`orgKeyAccess`):**
- **Not found** when the org is not in the caller's tenant or the caller has
  no access in it (`callerOrgAccess`). A "forbidden" would confirm that the
  org exists.
- **Writes** need `host:byok:manage` in that org: the right the tenant Keys page
  needs tenant-wide, held by built-in admin and owner only.
- **Names** are the Keys page's own naming (`google`, `google:prod`,
  `openai-work`), at most 80 characters, and never an owned namespace.

The tenant Keys page (`POST /byok/secrets`) refuses `org-key:` refs, as it
refuses every owned namespace. Its list still shows them, as it shows
`connection:` refs: names only.

### 3. The reader

`resolveOrgCredential({ tenantId, orgId }, providers)` is the one reader:

1. It tries the org's own key for the first provider the org has one for.
2. Otherwise it uses the tenant-wide key for the first provider the tenant has
   one for.

It returns `from: 'org' | 'account'`, so a caller can say which key paid. The
tenant key stays a deliberate shared default that the account owner chose.

`orgCredentialProvider` gives the same answer from key names alone, for reads
that must not touch a value.

### 4. Lifecycle

`onOrgDeleted('byok.org-keys')` removes the org's keys when the org is deleted.

### 5. Out of scope

- **The run credential ladder.** A run carries no org today, so org keys reach
  only host-side callers that know their org. Binding a run to an org's key
  would need the org on the run principal. That is a wire question for an RFC,
  not this ADR.
- **A Keys page section per org in the SPA.** The routes are ready for one; a
  distribution can add its own screen on them.

## Consequences

- **Isolation.** One org's key can no longer pay for another org's calls when a
  caller uses `resolveOrgCredential`. Callers that still use a tenant-wide
  lookup keep today's behaviour until they move.
- **No RFC needed.** These are non-normative `/host/openwop-app/*` routes. They
  add no event, schema or capability, and replay is untouched, because no run
  resolves an org key.
- **Test:** the `ADR 1375 — org keys` block in `test/adr0711-byok-operator-gate.test.ts` (moved from its own file for the test-file cap), a route-level test:
  - the admin path;
  - an editor refused on writes;
  - another org's admin refused on all three routes;
  - the Keys page and the run lane both refuse the namespace;
  - the reader's org-first order with no cross-org fallback;
  - removal on org deletion.

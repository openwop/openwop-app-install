# ADR 1249 — Every marketing email names the sender's postal address, or is not sent

Status: Accepted (2026-12-16, branch `feat/cs-marketing-postal-address`)

Builds on ADR 0193 (sender per org), ADR 0848 D7 (the host adds the opt-out, or refuses),
ADR 0895 (the chain lane's sender) and ADR 0905 (send approval).

## Context

US law (CAN-SPAM) asks every commercial email for a valid postal address, and Canada's CASL
for a mailing address. The app had no setting for one, so no marketing email carried one unless
the author typed it. ADR 0848 D7 settled the same question for the opt-out link: the host adds
it, because an author who has to remember it will forget.

## Decision

- **D1 — one setting per organization.** `postalAddress` on the existing `email:settings` row,
  saved through the existing settings `PUT`. Admins only, like the sender. An absent field keeps its
  value; an empty string unsets it.
- **D2 — no address, no send.** A campaign is refused (501, `field: 'postalAddress'`) before anyone
  is contacted and stays as it was. Every other marketing send, test sends included, is refused by
  the adapter. A workflow node fails with `email_postal_address_missing`, which is not retried.
  An unreadable settings store is retryable.
- **D3 — in every body part.** One labelled line above the unsubscribe line, in the text and the
  HTML, also when the author's body already holds an opt-out link.
- **D4 — the sender decides whose address it is.** The org that has `from` as its sender address.
  If several do, the sending org's own, otherwise the one address they agree on, otherwise none and
  the send is refused. An org with a sender but no address never borrows the workspace's: the wrong
  business's address is worse than no send. A sender nobody configured uses the sending org's
  address, then the workspace root's.
- **D5 — plain text.** Line breaks become commas, 300 characters at most. Links, control
  characters and the characters the body renderers treat as markup are refused, so the footer says
  what was typed. The label stops "#200" from reading as a heading.
- **D6 — it can be somebody's home.** The setting says that every recipient will see it. It is
  listed as personal data in the data catalog, never logged, and never stored on a link row.
  Erasing the member who saved it keeps it, as with the sender address: it belongs to the org, and
  an admin can clear it.

## Alternatives

- **Warn instead of refuse.** Rejected: a warning nobody reads sends the same non-compliant email.
- **One address per workspace.** Rejected: an agency's clients are separate businesses.
- **Put it in the send approval.** Rejected for now: the approval does not cover the footer's
  links either. Changing the address does not reopen an approval.
- **Check that the address exists.** Rejected: it needs an outside service, and the sender is
  answerable for it.

## Consequences

- **Upgrading stops marketing email until an admin sets the address.** The Email page says so, and
  the run page links there.
- The label is English in every language, as the unsubscribe line already is.
- Whether an address meets a given country's rules is for the sender to judge.

## Witness

`backend/typescript/test/marketing-postal-address.test.ts`, the updated footer assertion in
`marketing-unsubscribe-every-send.test.ts`, and the Email page and run page tests.

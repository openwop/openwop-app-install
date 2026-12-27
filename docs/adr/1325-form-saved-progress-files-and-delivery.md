# ADR 1325 — Forms: saved progress, file answers, known visitors and lead-magnet delivery

Status: Accepted (2026-12-22, user direction: build all planned work)
Date: 2026-12-22
Feature: `forms` (extends ADR 0330, 0558, 0584, 0850; composes ADR 0013/0448 sharing, 0905 mail, 0958 upload scan). No new package, toggle or agent tool.
Requirements: FRM-02, FRM-04, FRM-07, FRM-09 (all R2)

## Context

Four features hold or hand out something private about one visitor: a half-filled form, a
file, what we already know, and a gift file. They share one rule: whoever is not proven to
be that person learns nothing.

### Boundaries audit (origin/main `f3d6e28813`; paths under `backend/typescript/src/`)

| Seam reused | Where |
|---|---|
| Steps and same-browser draft (done) | `features/forms/formsService.ts:47` (`isPageBreak`); `render/PublicFormRenderer.tsx` (30-minute local draft) |
| Submission, quarantine, release | `formsService.ts:1040` (`recordSubmission`), `:1211` (`isSubmissionHeld`), `:1272` (`releaseSubmission`) |
| After-submit work with retry | `features/forms/submissionSinks.ts:125` (`registerSubmissionSink`), `:140`; `sinkRetry.ts:119` |
| A link a person opens is a sharing resolver, never a second token store (ADR 0448 D3) | `features/sharing/shareResolverRegistry.ts:26`, `:100`; `sharingService.ts:557` (`createLink`, lane `visitor`), `:1166` (`resolveActiveResource`) |
| Precedents for a system-minted visitor link | `features/crm/bookingService.ts:204`, `features/crm/shareResolver.ts:26` |
| Transactional mail | `host/transactionalEmail.ts:121`, `:185` (`sendTransactional`), `:62` (`transactionalEmailReady`) |
| Virus scan, fail closed | `host/uploadScan.ts:56` (`scannerRequiredButMissing`), `:61` (`scanUpload`); real scanner `host/uploadScanClamav.ts` |
| Outsider upload pattern | `features/campaign-ops/collaboration/intake.ts:162` (`intakeContentType`), `:264` (`submitIntake`) |
| Private bytes with an owner org | `features/media/mediaStorage.ts:38` (`put`), `:131` (`registerExternalByteRefProvider`), `:167` (`remove`) |
| Body size limits per route | `middleware/scopedBodyParsers.ts:27`, `:30` |
| Short signed file address (15 minutes at most) | `host/assetSigning.ts:32`, `:44` (`signedAssetUrl`) |
| Session to contact, with how it was proven | `features/analytics/identityLinkService.ts:29` (`email-click` or `form-submit`), `:97` |
| Consent | `host/consentSeam.ts:79`, `:85` (`visitorAnalyticsAllowed`) |

Not found (grepped `partial`, `resume`, `file` in `features/forms`): any server-side
partial answer, file field or delivery step.

## Decision

### D1 — Saved progress (FRM-02)

- Only a form with steps and `saveProgress: true` saves. The visitor presses "Save and
  finish later"; nothing is sent while they merely type. Unsent answers are not leads and
  are not shown to the workspace, only counted ("12 people saved, 7 finished").
- `POST /host/openwop-app/public-forms/:formId/progress` stores `{ values, step }` after
  the same validator (required fields excepted) and returns a link, shown with a copy
  button. Fields marked `sensitivity`, `file` and consent boxes are never saved.
- The link is a sharing link of new type `form_progress`, 14 days, minted on the
  `visitor` lane. Its `load` returns the saved values to the holder; `card` is null.
  Opening it restores the step. Saving again updates the same row and keeps the expiry.
  Submitting deletes the row and revokes the link.
- "Email me the link" is offered only when `transactionalEmailReady` is true. One mail per
  saved form, 3 per address per day per workspace, through the sent ledger's idempotency
  key and the form's burst limit, so the route cannot be used to flood a stranger. The
  mail holds the link and the form title, no answers.

**New store `forms:progress`.** `forms:submission` cannot hold it: every reader of that
store treats a row as a real response (counts and caps `:467`, sinks, retry, the list, the
agent tools, exports). A row that is "not yet a response" would need a filter in each, and
one missed filter turns an unsent answer into a lead. The store is a forms-owned
`DurableCollection`, declared with `pii`, an eraser, and `registerKvAgeOut` on `expiresAt`.

### D2 — File answers (FRM-04)

- New kind `file`: `file: { accept: Array<'image'|'pdf'>, maxMb: 1..8, maxFiles: 1..3 }`.
  Images are PNG, JPEG, GIF, WebP. The type is decided from the bytes, as in
  `intakeContentType`. No archives, office files, SVG or HTML.
- `POST …/public-forms/:formId/uploads` takes one file (scoped JSON parser, 12 MB, the
  library's own limit). Order: form published, field exists, burst limit, size, type,
  **scan**, then store. No scanner means the route refuses (`scanner_required`), and a
  form with a file field cannot be published. An infected or failed scan stores nothing.
- Bytes go through `mediaStorage.put` with the form's org as owner. A row in new store
  `forms:upload` holds `{ uploadId, claimHash, formId, storageRef, name, type, bytes,
  contentHash, submissionId? }`. The browser gets `uploadId` and a claim secret once
  (`host/capabilityToken.ts:40` `mintToken`, hash at rest). The submit must present both;
  the claim is a CAS, so one upload joins one submission.
- `Submission.values[key]` stores the `uploadId` list only. A person downloads through
  `GET …/forms/:formId/submissions/:submissionId/files/:uploadId` (`workspace:read`),
  served as an attachment with `nosniff`. No public address and no signed link in lists.
- An upload with no submission is deleted after 24 hours. Quotas: 200 MB held per form,
  1 GB per org. Deleting or erasing a submission deletes its files. forms registers a byte
  reference provider, so the media orphan sweep never takes a live file.
- A held submission keeps its files; the list marks them "Held for review".

**New store `forms:upload`.** A `media:asset` row is a library item that every editor and
AI tool can see and publish; a stranger's passport photo must not be one. The
`campaign-ops:intake` store is keyed to a collaborator grant and rights statement that a
form visitor does not have.

### D3 — Known visitor (FRM-07)

- `FormDef.progressive?: { skipKnown: string[]; ask?: { pool: string[]; atMost: 1|2|3 } }`.
- A visitor is **known** only when all hold: consent allows analytics
  (`visitorAnalyticsAllowed`), the session is linked to a live contact, and that link's
  source is `email-click`. A `form-submit` link does not count: a stranger can type any
  address. identityLinkService gains `verifiedContactForSession`, which returns a contact
  only for that source. `contactForSession` is unchanged.
- `GET …/public-forms/:formId` then returns `known: string[]`: keys to leave out, from
  `skipKnown`, using the ADR 1323 contact map. It never returns a
  value, a name or a greeting. Consent, `sensitivity`, `file` and email fields cannot be in
  `skipKnown`. A session that is not known gets a response with the same shape and
  `known: []`. The response is `Cache-Control: private, no-store`.
- From `ask.pool`, the first `atMost` questions without a known answer are shown.
- On submit the server recomputes the known set; it does not trust the browser. A skipped
  required field passes only if the server also finds it known. The submission stores
  `skippedKnown: [keys]`, not the values.
- Any doubt (consent store error, link missing, contact erased) shows every question.

### D4 — Lead magnet and delivery (FRM-09)

- `FormDef.delivery?: { assetId: string; linkDays: 1..30; subject?: string }`. The asset is
  an existing private item of the org's media library. Making it needs no new builder: the
  documents and slides features export a PDF, and "Save to library" is the link. The
  builder offers "Choose a file" and "Write one" (opens Documents).
- A retryable sink `form-delivery` runs after a submission is accepted, so a held
  submission sends nothing until a person releases it. It mints a sharing link of new type
  `form_delivery` for that submission and sends one mail through `sendTransactional` with
  key `form-delivery:<submissionId>`. A replay or retry never sends twice.
- **The file goes to the mailbox only.** The page says "We sent it to the address you
  gave." This proves the address and keeps the answer the same for a held submission. No
  download button on the page.
- Opening the link shows the file name and a button. The button calls
  `POST /host/openwop-app/public-forms/delivery/:token/open`, which checks the link is
  live and answers a `signedAssetUrl` of at most 5 minutes. The resolver's `load` returns
  no asset token: `publicAssetTokensForLink` would otherwise make the file public for the
  life of the link. A mail scanner that opens the link does not count as a download.
- Each open adds one to `downloads` on the submission and one dated activity on the
  contact. An erased contact's link is revoked. The mail is a service message: it carries
  no promotion, and an erased or hard-bounced address is refused.
- Enabling delivery requires a working sender (`transactionalEmailReady`) and, for a client
  org, the same sender rules as other mail. Publishing the form is the human approval; the
  confirmation names what will be sent.

## Matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | `features/forms`; two resolver types in the sharing registry, registered by forms |
| 2 | Toggle | `forms`. None new. File fields also need a scanner |
| 3 | Workflow surface | `getSubmission` adds file metadata (never bytes) and `downloads` |
| 4 | Node pack | `feature.forms.nodes` `get-submission`: `files[]` metadata (minor version) |
| 5 | AI chat | No new tool. File names are untrusted text when shown to a model |
| 6 | Agent pack | None |
| 7 | Public surface | Three routes under the existing `/public-forms` prefix; uniform 404 |
| 8 | RBAC | Downloads `workspace:read` on the org; settings `workspace:write` |
| 9 | Replay / fork | A run never mints a link or sends this mail; both ride the sink, keyed by submission |
| 10 | Frontend | `PublicFormRenderer.tsx`, `siteForm.ts` (file and save work without script by a normal post in P2), builder panels, submissions table |

## RFC verdict

Host-extension. No RFC. The new kind and settings are not in the form content pack
vocabulary, and packs cannot carry them.

## Authorization, tenancy, consent, erasure, replay

- `eraseFormsSubject` and `exportFormsSubject` gain both stores: a partial or an upload is
  matched by the address in its values or by its submission. Erasure removes bytes first,
  then the row, and revokes both link types. An export lists file names and offers the bytes.
- Tenant teardown and form deletion cascade to both stores and to the bytes.
- Links, claim secrets, answers and file names never enter logs, events or notifications.
- `host.forms.submission.created` stays ids only.

## Alternatives

- Save every keystroke: records people who chose not to send. Refused.
- A forms-owned resume token: breaks the one-home rule for links. Refused.
- Scan later, show a "pending" file: an unscanned file at rest. Refused.
- Raise the signed address limit to days: `assetSigning.ts` forbids it for good reason.

## Phases (each one PR)

**P1 — delivery (FRM-09).** Files: `features/forms/delivery.ts` (new module), `feature.ts`,
`routes.ts`, `shareResolverRegistry.ts`, builder panel, delivery page. Accept: a clean
submit sends one mail; a held one none until release; an expired or revoked link gives no
file. Tests: `forms-submission-sinks.test.ts`, `forms-lead-retry.test.ts`,
`sharing-owning-feature-gate.test.ts`. Sabotage: return the asset token from `load`; drop
the idempotency key.

**P2 — file answers (FRM-04).** Files: `features/forms/uploads.ts` (new module),
`scopedBodyParsers.ts`, `formsService.ts`, `erasure.ts`, both renderers. Accept: with no
scanner the upload is refused and publish names the reason; another submission cannot claim
the file; erasure removes the bytes. Tests: `forms-route.test.ts`,
`custom-domain-form.test.ts`, `media-byte-gc.test.ts`. Sabotage: store before scan; skip
the claim check; unregister the byte reference provider.

**P3 — saved progress (FRM-02).** Files: `features/forms/progress.ts` (new module), routes,
eraser, both renderers. Accept: resume works on a second device; a sensitive value is never
saved; the link dies on submit. Tests: `adr0558-forms-multipage.test.ts`,
`adr0558MultiPage.test.tsx`. Sabotage: save sensitive fields; leave the link live.

**P4 — known visitor (FRM-07; needs the contact map).** Files: `identityLinkService.ts`,
`publicSubmit.ts`, `routes.ts`, renderer. Accept: a `form-submit` link gets every question;
no response body contains a stored value. Tests: `analytics-identity-link.test.ts`,
`forms-route.test.ts`. Sabotage: accept a `form-submit` link; fail open on a consent error.

## Dependencies and overlaps

- Area media owns the asset library; delivery reads one asset by id.
- Area crm-lifecycle owns follow-up journeys. Delivery is one service mail, not a journey.
- Area platform: the ClamAV sidecar must be running before file fields are offered. Not
  verified here: whether production has `OPENWOP_CLAMAV_HOST` set.
- Two edits to `RESOURCE_TYPES` (`shareResolverRegistry.ts:26`): P1 adds both at once.

## Open questions (default chosen)

1. File size: the design says 10 MB. Default 8 MB, because base64 in a 12 MB body holds
   no more than about 9. A larger limit needs a raw-body route and is not planned.
2. Office documents: not accepted until a scanner policy for macros exists.
3. Can the agency see who saved but did not finish? No, only counts.

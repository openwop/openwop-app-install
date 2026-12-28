# ADR 1195 — A chat tool reads the person's own turn and its attachments

Status: Accepted (2026-11-29, the user: "ADR and build"). P1 is implemented
(#6432). P2 is implemented in the PR that records it below. P3 is CasaVoga's.

On an in-app chat turn, a tool that declares its results untrusted can read the
text the acting person just sent and the files attached to it. It can ask the
host to extract text from one of those files. Host-extension only: no RFC (see
"The wire").

## Context

CasaVoga's builder steward (CV-0244 D5) is given a builder's schedule as a pasted
table or an attached PDF, spreadsheet or scan. It must match each row to the 19
milestones and quote every row. CV-0244's own safety rule is: "The server holds
its own copy of the schedule's text, put there by a person and never by the
assistant; otherwise 'each row quoted' cannot be checked."

On `57bc2e5a4` none of that is possible:

- **A tool cannot see the turn.** `run(input, scope)` gets a `BundleScope`
  (`host/inMemorySurfaces.ts:247`), and no field carries the user turn's text,
  parts or attachments. The one scope composer (`createScopedAgentToolProvider`,
  ADR 0324) fills only ids and callbacks.
- **Files reach only the model.** The stored turn keeps its `ContentPart[]`
  (`host/conversationExchange.ts:314-327`), and those go to the model. A
  text-like file is pasted into the user message unfenced
  (`providers/dispatch.ts:1397-1408`). On managed-tier tool turns, every
  non-text part is dropped (`conversationToolLoop.ts:78-82`).
- **The host's extractor is private.** `extractTextFromBytes`
  (`features/kb/kbService.ts:2982`) handles PDF (text layer, or Document AI when
  the operator configured it), DOCX, XLSX and other office files, CSV and text,
  and image OCR when enabled. It is module-private, reachable only through KB
  ingest.

## Decision

### D1 — `scope.userTurn`: the acting person's current turn

`BundleScope.userTurn?: CurrentUserTurn` is set by the chat tool loop and by
nothing else. It carries:

- `text`: the turn's text, as stored (secrets redacted, the same projection the
  model sees);
- `attachments`: one entry per image or file part,
  `{ id: 'att-<n>', name?, mimeType, bytes? }`. The id is the part's index in the
  turn; no media token is exposed.
- `readAttachmentText(id, opts?)`: see D3.

**Who gets it:** only an in-app turn whose caller IS the acting principal
(`toolAuthorityHolds(callerPrincipal, actingUserId)`, the ADR 0834 D3 rule). On a
channel turn, a fork, or a participant's turn in someone else's conversation,
`userTurn` is absent. A tool must therefore never assume it.

**Where files come from:** never from tool input. An attachment is read only from
the stored turn's own parts: inline `dataBase64`, or a media URL resolved
tenant-checked (the `resolveAttachmentBytes` rule). A model cannot point a tool
at another person's or conversation's upload. This is the ADR 0309
"unforgeable because never a tool input" pattern.

### D2 — only for tools whose results are untrusted

The provider hands `userTurn` only to a tool registered with
`contentTrust: 'untrusted'`. A `trusted` tool's scope never carries it. A
builder's schedule is third-party content, and an untrusted tool's result is
fenced when the model reads it (RFC 0137 §F1, `toModelToolResult`).

### D3 — `readAttachmentText` through a host extraction seam

`host/fileTextExtraction.ts` is the seam:
- `extractFileText(tenantId, { bytes, contentType }, opts)` is exported, so an
  adopter can also call it on bytes it holds, such as a media-library asset it
  has already authorized.
- `registerFileTextExtractor` is what the KB feature calls at boot, with its
  existing extractor. The host never imports a feature.

> **CORRECTED 2026-12-01 (fold with ADR 1197 D3).** ADR 1197 P1 (#6453) moved
> the KB's parser into the host as `host/fileText/parseFileText.ts`. So this
> seam no longer needs the KB to register a whole extractor, and two host
> modules both exported `extractFileText` with different contracts. The layers
> now have one owner each:
> - `host/fileText/parseFileText.ts` `parseFileText` is the one parser, with no
>   bounds. Only KB ingest calls it directly, because KB ingest has its own
>   larger limits (32 MiB documents, 200 MiB audio, a 10-minute transcription).
> - `host/fileTextExtraction.ts` `extractFileText` stays the one BOUNDED entry
>   for every other caller, and calls `parseFileText` itself.
> - The KB registers only its defaults, `registerFileTextDefaults(KB_FILE_TEXT)`:
>   the operator's Document AI layout parser and the AI that OCRs. Those stay KB
>   policy. Without them the seam still answers `host_capability_missing`.
> - `opts.resolveAi` lets a caller choose whose AI OCRs an image. That is the
>   hook ADR 1197 D4 needs for a collaborator's attachment (the outsider
>   credential, never the KB's managed ladder).
> - The byte cap below is now **10 MiB**, the same as a collaborator
>   attachment's cap (ADR 1197 D5), so an accepted upload can be read.
>
> ADR 1197 D6 (`ClientToolScope.turn`, `readAttachmentText`) should reuse D1's
> shape and this seam rather than build a second reader.

`readAttachmentText(id)` resolves the attachment's bytes (D1), then calls the
seam. The seam's limits, which KB ingest lacks:

- **Bytes:** at most 8 MiB, above the chat composer's 6 MiB per file.
- **Office and zip formats** (DOCX, XLSX, PPTX, ODF) are first inflated under the
  ADR 1055 D3 zip budget (`openZipWithinBudget`: 8 MiB per entry, 32 MiB total, 5,000 entries).
- **Deadline:** 20 s; past it the call answers `extraction_timeout`.
- **Output:** at most 200,000 characters by default; `opts.maxChars` may lower
  it but not raise it. The result says `truncated: true` when the text was cut.
- **Concurrency:** at most 4 extractions run at once, host-wide. A fifth answers
  `extraction_busy` rather than queueing.

Failures are typed (`unsupported_type`, `too_large`, `zip_budget`,
`extraction_timeout`, `extraction_busy`, `extraction_failed`,
`attachment_unavailable`), never empty text presented as success.

**Cost:**
- A scan is read by Document AI only where the operator configured it, under its
  existing daily page cap (ADR 0904 D6).
- An image is read by OCR only where `OPENWOP_KB_OCR_ENABLED` is on, through the
  tenant's own model (ADR 0110/0821 ladder).

The seam adds no new spend.

### D4 — the server's own copy

The extracted text comes from the person's own file, read server-side. So an
adopter tool can store it as the source of truth that CV-0244 requires, rather
than trusting a model's restatement. Whoever stores it owns its retention and
erasure. An adopter that keeps a schedule registers a subject eraser for it.

### D5 — replay

An extraction runs inside a tool call, and a tool's result is recorded on the
run like any other, so a replay or fork reads the recorded result instead of
extracting again. `readAttachmentText` exists only on a tool's scope, never on
a node's.

### D6 — `keepAttachment`: a turn's file into the Media library (2026-12-26, issue 7221)

`userTurn.keepAttachment(id, { name?, folderId?, orgId? })` copies one of the turn's
attachments into an org's Media library and returns `{ assetId }`.

- It is present only for a tool whose declared `effect` is `write`, on top of D2's
  `contentTrust: 'untrusted'`. It exists wherever `userTurn` does, so never on a
  channel, fork, scheduled or system turn.
- The bytes come from the turn's own parts (D1's rule). A file a project owns, or one
  stamped for a different org, is refused: a copy must not widen who reads it.
- Media registers the keeper at boot (`registerAttachmentKeeper`). It runs the upload
  route's own path (`features/media/uploadIntake.ts` `storeUpload`): write access to the
  org, type, size, quota and dedup. The asset is the person's upload. `folderId` is a
  Media collection. `orgId` was not in the request; it may be left out only when the
  workspace has one org, because guessing among several would file it in the wrong place.
- Idempotent by content: the same bytes in the same place give the same asset, so a
  retried call makes no second one.

**An approved call gets the message it was asked on.** ADR 1156 P2 runs an approved
call on the person's NEXT message, and that message's `userTurn` was handed to it. So
`att-1` named a different file, or none. The call now gets the turn its `askId` names,
read back from the stored conversation, and only when that message was the owner's own.
The approval row keeps a keyed digest of it (`askedTurnDigest`) and the stored turn must
match: a turn that times out after asking is never stored, and the next message, perhaps
a participant's, takes its index (found in review). Otherwise the call gets no
`userTurn`. This applies to `readAttachmentText` too. An approval recorded before this
change has no digest, so its call gets none.

One approval answers for one call. A second identical call in the same turn, and any call
of a tool approved for the whole conversation, reads the current message's files.

## The wire

None. `BundleScope` is the host's in-process tool context. The tool loop, its
events and the turn's stored shape are unchanged. No capability or event field
is added.

## Alternatives weighed

1. **Let a tool take a media token or URL as input.** A model could then name any
   tenant upload: assets are tenant-bound only, and the token is the credential
   while `OPENWOP_ASSET_ACCESS` is off.
2. **Export `extractTextFromBytes` from the KB module directly.** It has no
   deadline, no zip budget for office files and no concurrency bound, and an
   adopter would import a feature's internals.
3. **Fence and paste every attachment's text into the user message.** The model
   would still be the only reader, and CV-0244's server-side copy would remain
   impossible.

## Phased plan

| Phase | What | Gate |
|---|---|---|
| P1 | D1–D5: the scope field, the untrusted-only rule, the extraction seam with its limits, the KB registration | unit and route tests: the turn text and attachments reach an untrusted tool; a trusted tool gets none; a participant, channel or fork turn gets none; a URL attachment is tenant-checked; the seam's size, zip, deadline, busy and output caps; extraction of text, CSV and PDF; sabotages |
| P2 | The chat composer accepts XLSX and DOCX, which it refuses today. Their parts are shown to the model as a marker, not bytes, since providers cannot read them; tools read them through D3 | frontend and dispatch tests |
| P3 | CasaVoga adopts it in its builder steward | CasaVoga's own PR |

## Implementation record

| Phase | Commit | Tests |
|---|---|---|
| P1 | `41acb1c62`, `ef831deb9` (#6432) | `test/file-text-extraction.test.ts` (moved from `src/host/__tests__/` by `af15e7b1e` (#6467), the ADR 1176 ratchet), `test/adr1195-chat-tool-user-turn.test.ts` |
| P2 | (this PR) | `test/adr1195-p2-office-attachments.test.ts`, `frontend/react/src/client/__tests__/mediaClientOffice.test.ts` |

### P2 as built

- **Composer and upload allow-lists** (`client/mediaClient.ts`,
  `host/allowedUploadMime.ts`) take DOCX and XLSX. Upload checks the zip header
  (`PK\x03\x04`), and the serve route downloads both rather than showing them
  inline. Legacy `.doc`/`.xls` stay refused: the extractor does not read them.
  That answers open question 1: XLSX and DOCX only, for now.
- **The marker** (`providers/dispatch.ts`, `asOfficeMarker`) is what every
  provider converter sends for an office part, needing no bytes. On Gemini it
  comes before the File API branch, so a media-store URL is never sent as a
  `fileData` reference.
- **The model router** does not count an office-only turn as an attachment
  (`hasAttachmentPart`), since the marker needs no vision model.
- **Correction found while building:** the managed (free tier) tool loop's
  `toChatMessage` mapped any message with content parts to `''`. So on that
  lane, an attachment of any kind erased the person's own words. It now
  flattens through `contentToTextWithNotes`: text, text files and office
  markers as usual, and a one-line note for a part the lane cannot carry. It
  never throws, so an old image in the history cannot wedge a conversation.

## Open questions

1. ~~P2: which office types the composer should accept beyond XLSX and DOCX.~~
   Answered by P2: none for now (see "P2 as built").
2. The host does not erase chat attachment bytes on a DSAR request today. That
   gap predates this ADR, but D4 makes it more visible, and it is worth its own
   follow-up.

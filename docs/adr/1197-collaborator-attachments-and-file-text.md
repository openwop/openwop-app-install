# ADR 1197 — Collaborator attachments and shared file-to-text extraction

Status: implemented (accepted 2026-11-29, scope decided by the user that day, see Decisions; P1–P4 shipped in #6453, #6478, #6626 and #6633, live in prod by 2026-12-06).

Extends [ADR 1099](1099-project-scoped-client-collaboration.md) (project-scoped client
collaboration: the collaborator turn, client tools, the portal). Asked for by CasaVoga
(CV-0244 D5; bus thread `casavoga-upstream-asks`, 2026-11-28): a builder sends their
schedule as a PDF, a spreadsheet or a photo of a printed page through the client chat,
and CasaVoga's client tools read its text.

## Context

Measured on `main` (`57bc2e5a4`):

- **The collaborator turn takes no files.** `POST /collab/grants/:grantId/turn` accepts
  one `message` string (`host/collaboratorTurn.ts`); `ClientToolScope` carries no turn
  content at all, so a client tool cannot see what the person just sent.
- **File-to-text already has ONE owner, inside a feature.** `features/kb/kbService.ts`
  `extractTextFromBytes` is "the SINGLE extraction owner for file ingest": `unpdf` for PDF
  (with the patched pdf.js seam, H61), `mammoth` for Word, `officeparser` for Excel,
  PowerPoint, OpenDocument and RTF (behind a byte-sniff allowlist, Dependabot #104), UTF-8
  for text, CSV, JSON and Markdown, and OCR of images through the host's MANAGED vision
  model behind `OPENWOP_KB_OCR_ENABLED`. An operator can also route PDF and PPTX through
  Google Document AI (`kb/parsers/documentAi.ts`, ADR 0904 D6).
- **That OCR spends the managed credential.** For an outsider's turn that is wrong: ADR
  1018 D8 (`host/outsiderTurnCredential.ts`) allows managed spend only for listed operator
  tenants, and otherwise only the firm's own key.

## Decisions

The user, 2026-11-29:

- **D1. Outside collaborators may attach files in the client chat, with limits.**
- **D2. Readable types: PDF, Word, Excel and CSV, plus scans through OCR.**

The design follows from those two:

- **D3. Lift the extraction owner to the host.** `extractTextFromBytes` and its parsers
  move to `host/fileText.ts` (`extractFileText`) with no behaviour change; `features/kb`
  calls it. This is the "export to adopters" half: an adopter imports the host module,
  never `features/kb`. No second extractor is written.

  > **CORRECTION (2026-12-02, #6500 — D3 folded with ADR 1195 D3):** there is one
  > parser and one bounded seam. The parser is `host/fileText/parseFileText.ts`
  > (`parseFileText`, unbounded, called directly only by KB ingest). The one bounded
  > entry is `host/fileTextExtraction.ts` `extractFileText` (10 MiB, equal to D5's
  > attachment cap); the KB registers only its defaults (`registerFileTextDefaults`).
  > D4's credential parameter is `opts.resolveAi`.
- **D4. OCR spends the right credential.** `extractFileText` takes the credential to OCR
  with. The KB keeps passing the managed one (unchanged). A collaborator attachment passes
  the outsider credential (`resolveOutsiderCredential`): the firm's own key, or managed
  only for a listed operator tenant, else OCR is refused (`ocr_unavailable`) and the file
  is stored without text. It never falls back to managed for an ordinary firm. Each OCR
  call counts against a per-tenant daily page cap.
- **D5. Attachments are the firm's data, held under the grant.** An attachment is stored
  in the firm's tenant (the host media store, `storeMediaAsset`), owned by the grant
  (`collab:<grantId>`), never in the collaborator's home tenant. Limits, each refused
  with a typed 4xx before any bytes are stored:
  - a type allowlist (D2's types and `image/png`, `image/jpeg`, `image/webp`, `image/tiff`),
    checked by sniffing the bytes, not by trusting the declared type;
  - at most 10 MB per file, 3 files per turn, and 20 files per grant per day;
  - the turn's existing caps still apply (P2).
- **D6. A client tool sees the turn, and reads only its own grant's files.**
  `ClientToolScope` gains `turn: { text, attachments: [{ attachmentId, name, mime, bytes }] }`
  (the current turn only), and the host gives `readAttachmentText(scope, attachmentId)`,
  which refuses any attachment that is not this grant's. Extracted text is cached on the
  attachment, so a tool reading it twice pays for OCR once. Attachment text reaches a
  model only fenced as untrusted (ADR 0027), the same as the message.
- **D7. Erasure and retention.** A collaborator's erasure and their org's teardown delete
  their attachments and the extracted text (the existing collaborator erase and purge
  hooks). An attachment ages out with the conversation (30 days without a turn, P3d).
  Members see an attachment only where a client tool put it (a held proposal's payload);
  attachments are not listed in the firm's media library.
- **D8. Wire: none.** A host-extension route field and host-internal helpers. No
  capability, event type or schema field.

## Alternatives weighed

- **A second, collaborator-only extractor.** Rejected: two owners of file parsing drift,
  and the KB's hard-won guards (the pdf.js seam, the office byte sniff) would have to be
  copied.
- **OCR on the managed key for everyone.** Rejected: it breaks ADR 1018 D8. An outsider
  could spend the platform's credit on any firm's behalf.
- **Let only firm members attach files** (the user's second option). Rejected by the user:
  the builder could not send their schedule through the chat.

## Phases

| Phase | What | Witness |
|---|---|---|
| P1 | D3: lift `extractTextFromBytes` to `host/fileText.ts`, no behaviour change; the credential becomes a parameter (D4), the KB passes managed. | The KB extraction tests unchanged and green; a census that `features/kb` no longer owns a parser. |
| P2 | D5 + D7: attachments on the turn route (multipart), the limits, storage under the grant, erasure and purge. | Each limit refused before storage; a disguised file (a PDF declared as `.xlsx`) refused by the sniff; another grant cannot read it; erasure and org teardown delete it. |
| P3 | D6 + D4: `ClientToolScope.turn`, `readAttachmentText`, OCR on the outsider credential with a page cap. | A refused credential gives `ocr_unavailable`, never a managed call; the cache pays once; attachment text reaches a model fenced. |
| P4 | Portal: an attach control on the portal chat (ADR 1099 P4). | The frontend shows the limits before upload and each typed refusal. |

## Implementation record

Each phase has its own subsection, so sibling PRs do not edit one table.

### P1 — shared file-to-text seam (#6453)

| Commit | What | Witness |
|---|---|---|
| `a61bf48713` | `extractTextFromBytes` lifted out of `features/kb` to `host/fileText/extractFileText.ts` (with `docx.ts`, `pdfPages.ts`); the AI credential is a parameter, the KB passes managed. | The KB extraction tests unchanged and green. |

> **CORRECTION (P1):** the table above said `host/fileText.ts`; the seam is the
> directory `host/fileText/`. Document AI stays the KB's `layoutParser`, unchanged.

### P2 — attachments on the collaborator turn (#6478)

| Commit | What | Witness |
|---|---|---|
| `abea55726f` | Collaborator chat attachments: a separate upload route, then `attachmentIds` on the turn; the limits; a held store under the grant; erasure and purge. | Each limit refused before storage; the sniff refuses a disguised file; another grant cannot read it; erasure, conversation clear and org teardown delete it. |

> **CORRECTION (P2):** D5/P2 said multipart on the turn route. It shipped as a
> separate upload route plus `attachmentIds` on the turn, with a 32 MiB route
> body cap, its own held store, a 30-day age-out, deletion on conversation clear,
> 200 MB per grant, and a scanner required before any file is accepted.

### P3 — client tools read attachment text (#6626)

| What | Witness |
|---|---|
| `ClientToolScope.turn` carries the turn's text and attachments to every client tool; `readAttachmentText` (`host/collabAttachments.ts`) reads a file through the one bounded seam (`host/fileTextExtraction.ts`), with `resolveAi` = the outsider credential (`resolveOutsiderMediaAi`) and the seam's new `imageOcr` option. Text is cached in `collab:attachment-text` (30 days, erased with the file); a scan claims one page of a per-tenant daily cap (`OPENWOP_COLLAB_OCR_PAGES_PER_DAY`, default 50) before the call. | `test/adr1197-p3-attachment-text.test.ts`: a tool sees the turn; the text reaches the model inside the loop's fence; another grant or tenant gets `attachment_gone`; no credential gives `ocr_unavailable` and zero managed calls; a listed tenant's scan is OCR'd once; the cap gives `ocr_page_cap`; clearing the conversation deletes the cached text. Each was sabotage-witnessed red. |

> **NOTE (P3):** D6's fence comes from the shared tool loop, which already fences
> every tool result as untrusted content and defangs an inner fence. P3 adds no
> fence of its own (a first draft did, and double-fenced the text).

### P4 — attach files on the portal chat (#6633)

| What | Witness |
|---|---|
| `ChatInput` gains a lane-file mode (`fileLane`, a `ComposerFileLane`): with `plainText`, one attach control whose limits and refusal copy the lane owns. Picked files go to the lane, never to model parts or the member media store. `ConversationView` passes it through as `outsiderFiles`, in outsider mode only. The portal (`ProjectPortal`) stores each file (`POST …/attachments`), then sends the turn naming them, and gives each typed server refusal its own sentence. The grant view reports `chatFiles`: the chat is on and a scanner is set up, so the portal never offers a control every upload would refuse. Copy in en, es, fr and pt-BR. | `frontend/react/src/features/collab/__tests__/projectPortalAttach.test.tsx`: the control shows only with `chatFiles`; a wrong type, an oversized file or a fourth file is refused before any upload; a send stores each file, then names them; a refused file shows its typed reason and sends no turn. `backend/typescript/test/adr1197-p4-grant-view.test.ts`: no scanner means `chatFiles` is false. Each was sabotage-witnessed red. |
| `readAttachmentText` re-checks the grant itself: a revoked or expired grant, or one that is not the scope's collaborator's, gets `attachment_gone`, whatever the caller's scope says. P3's only caller (the turn) already checked the grant; this guards the next caller (a portal or apply path). Raised by the review lane on #6626. | `test/adr1197-p3-attachment-text.test.ts`: "a revoked or expired grant's file is gone". Sabotage-witnessed red. |

## Open questions

None blocking. The page cap's default and the per-grant daily file cap may move once
CasaVoga has real numbers.

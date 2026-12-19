/**
 * ADR 1195 P2 — office files no provider reads natively (DOCX, XLSX). The model
 * gets a marker naming the file, never the bytes; a tool reads its text through
 * the host's file-text seam (`scope.userTurn.readAttachmentText`). A leaf module,
 * so the exchange's content-part helpers can read it without loading dispatch.
 */
export const OFFICE_MARKER_MIME: ReadonlySet<string> = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

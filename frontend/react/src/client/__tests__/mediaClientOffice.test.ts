/**
 * ADR 1195 P2 — the chat composer accepts Word and Excel files.
 *
 * Red when: `.docx`/`.xlsx` leave the allow-list or the picker's `accept`, an
 * empty browser type stops falling back to the extension, or a legacy `.xls`
 * (which no host extractor reads) starts being accepted.
 */
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_ACCEPT, attachmentRejectionReason, mimeOf } from '../mediaClient';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

describe('ADR 1195 P2 — office attachments in the composer', () => {
  it('accepts DOCX and XLSX, by type and by extension', () => {
    expect(ATTACHMENT_ACCEPT.split(',')).toEqual(expect.arrayContaining([DOCX, XLSX]));
    expect(attachmentRejectionReason(new File(['x'], 'plan.docx', { type: DOCX }))).toBeNull();
    const bare = new File(['x'], 'schedule.xlsx', { type: '' });
    expect(mimeOf(bare)).toBe(XLSX);
    expect(attachmentRejectionReason(bare)).toBeNull();
  });

  it('still refuses a legacy .xls', () => {
    expect(attachmentRejectionReason(new File(['x'], 'old.xls', { type: 'application/vnd.ms-excel' }))).toMatch(/unsupported type/);
  });
});

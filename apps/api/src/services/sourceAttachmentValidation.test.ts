import { describe, expect, it } from 'vitest';
import { validateSourcePdf } from './sourceAttachmentValidation';

describe('source PDF validation', () => {
  it('accepts a real PDF even when the connector reports octet-stream', () => {
    const result = validateSourcePdf({ buffer: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(200)]), fileName: 'invoice.pdf', contentType: 'application/octet-stream' });
    expect(result).toMatchObject({ valid: true, bytes: 209 });
  });

  it('rejects zero-byte metadata-only attachments as re-upload required', () => {
    expect(validateSourcePdf({ buffer: Buffer.alloc(0), fileName: 'invoice.pdf', contentType: 'application/pdf' }).reason).toMatch(/^SOURCE_EMPTY/);
  });

  it('rejects valid image bytes even when the filename says PDF', () => {
    const result = validateSourcePdf({ buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200)]), fileName: 'invoice.pdf', contentType: 'application/pdf' });
    expect(result).toMatchObject({ valid: false, bytes: 204 });
    expect(result.reason).toMatch(/^SOURCE_NOT_PDF/);
  });

  it('rejects a PDF payload with a non-PDF filename', () => {
    expect(validateSourcePdf({ buffer: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200)]), fileName: 'invoice.png', contentType: 'image/png' }).reason).toMatch(/^SOURCE_FILENAME_NOT_PDF/);
  });
});

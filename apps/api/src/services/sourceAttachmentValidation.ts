export type SourceAttachmentValidation = {
  valid: boolean;
  reason?: string;
  contentType: string;
  bytes: number;
};

const MIN_PDF_BYTES = 100;

/**
 * Validate the bytes that arrived from an email/SFTP connector before OCR.
 * File names and MIME types are advisory; the PDF magic header is authoritative.
 * This prevents metadata-only attachments, inline images, and HTML/base64 text
 * from becoming invoice records or entering an automatic retry loop.
 */
export function validateSourcePdf(input: {
  buffer: Buffer;
  fileName?: string;
  contentType?: string;
}): SourceAttachmentValidation {
  const buffer = input.buffer;
  const fileName = String(input.fileName || '').trim();
  const contentType = String(input.contentType || '').split(';', 1)[0].trim().toLowerCase();
  const bytes = buffer.length;

  if (bytes === 0) {
    return { valid: false, reason: 'SOURCE_EMPTY: attachment content is empty (0 bytes); re-upload the original PDF.', contentType, bytes };
  }
  if (bytes < MIN_PDF_BYTES) {
    return { valid: false, reason: `SOURCE_TOO_SMALL: attachment is only ${bytes} bytes; re-upload the original PDF.`, contentType, bytes };
  }

  const hasPdfHeader = buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (!hasPdfHeader) {
    return { valid: false, reason: 'SOURCE_NOT_PDF: attachment has no valid %PDF- header; send the original PDF instead of an image/metadata file.', contentType, bytes };
  }
  if (fileName && !/\.pdf$/i.test(fileName)) {
    return { valid: false, reason: 'SOURCE_FILENAME_NOT_PDF: attachment content is PDF but filename is not .pdf; re-upload with the original PDF filename.', contentType, bytes };
  }

  // Outlook/Power Automate occasionally reports application/octet-stream. A
  // valid PDF signature is sufficient; never reject it solely for that label.
  return { valid: true, contentType, bytes };
}

export const SOURCE_PDF_MIN_BYTES = MIN_PDF_BYTES;

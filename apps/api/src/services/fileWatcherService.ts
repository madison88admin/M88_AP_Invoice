import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { logger } from '../utils/logger';
import { analyzeInvoice } from './ocrService';
import { getUnknownVendorPlaceholder, matchOrCreateVendor } from './vendorMatchingService';
import { getVendorPaymentTermDefault, preferExtractedPaymentTerms } from './vendorDefaultsService';
import { validateInvoice } from './validationService';
import { checkEmailDuplicate, generateFileHash, getDuplicateReplacementDecision, isHardDuplicate, supersedeInvoiceForReplacement } from './emailDuplicateService';
import { createInvoiceOnceByFileHash } from './exactFileIntakeService';
import { checkDuplicateInvoice } from './duplicateDetectionService';
import { uploadToStorage } from './supabaseStorageService';
import { InvoiceStatus, InvoiceSource, SignatureType, ExceptionReason, determineApprovalTier, BrandTier, isTop10Brand, TOP_10_BRANDS, UserRole } from '@ap-invoice/shared';
import prisma from '../config/database';
import { inAppNotificationService } from './inAppNotificationService';
import { detectMultiInvoice, splitPdfByPageRanges } from './multiInvoiceDetector';
import { sanitizeInvoiceType, sanitizeCategory } from '../utils/enumSanitizer';
import { parseMPOReference } from '../utils/mpoReference';
import { alertEmailIntakeFailure, recordEmailIntakeEvent } from './emailIntakeMonitoringService';
import { evaluateCurrencyPolicy, normalizeToUsd } from './currencyPolicyService';
import { analyzeWithRetry, describeIntakeError } from './intakeRetryService';
import { hasStrongNonInvoiceHeading, isObviouslyNonInvoiceFilename, nonInvoiceSuppressionReason } from './nonInvoiceSuppression';
import { PDFDocument } from 'pdf-lib';
import { blockingIntakeReasons, evaluateIntakeControls } from './intakeControlService';
import { getPayableBlockReason } from './payableDocumentGuard';
import { createDuplicateRevisionReviewFromCandidate, normalizeInvoiceReference } from './accountingControlService';
import { ensureInvoiceBankSnapshot } from './invoiceBankSnapshotService';

const INCOMING_DIR = process.env.WATCHER_INCOMING_DIR || '/incoming-invoices';
const PROCESSING_DIR = process.env.WATCHER_PROCESSING_DIR || '/incoming-invoices/processing';
const PROCESSED_DIR = process.env.WATCHER_PROCESSED_DIR || '/incoming-invoices/processed';
const DUPLICATES_DIR = process.env.WATCHER_DUPLICATES_DIR || '/incoming-invoices/duplicates';
const MANUAL_REVIEW_DIR = process.env.WATCHER_MANUAL_REVIEW_DIR || '/incoming-invoices/manual-review';
const FAILED_DIR = process.env.WATCHER_FAILED_DIR || '/incoming-invoices/failed';
// The AP SFTP intake is fed by the invoice flow and must receive the original
// PDF. Images and connector placeholders are retained for audit, but require a
// source-PDF re-upload instead of entering OCR or the retry queue. Set to
// `false` only for an explicitly approved legacy image-intake mailbox.
const WATCHER_REQUIRE_PDF = String(process.env.WATCHER_REQUIRE_PDF || 'true').toLowerCase() !== 'false';
const NON_INVOICE_HINTS = /\b(statement|packing\s*(?:list|slip)|delivery\s*(?:note|receipt)|purchase\s*order|sales\s*order|order\s*confirmation|quotation|quote|remittance|receipt|shipping\s*document|shipment\s*document|air\s*way\s*bill|airway\s*bill|awb|bill\s*of\s*lading|cargo\s*manifest|waybill|layout|tech\s*pack|bill\s*stub|account\s*information|forwarder(?:['’]s|s)?\s+billing\s+invoice|expeditors?\s+billing\s+invoice|forwarder(?:['’]s|s)?\s+invoice|expeditors?\s+invoice)\b/i;
const WATCHER_FILE_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

function watcherContentType(fileName: string): string | null {
  return WATCHER_FILE_TYPES[path.extname(fileName).toLowerCase()] || null;
}

function isSupportedWatcherFile(fileName: string): boolean {
  return watcherContentType(fileName) !== null;
}

function hasSupportedFileSignature(buffer: Buffer, contentType: string): boolean {
  if (contentType === 'application/pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (contentType === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (contentType === 'image/jpeg') return buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (contentType === 'image/gif') return buffer.subarray(0, 4).toString('ascii') === 'GIF8';
  if (contentType === 'image/tiff') return buffer.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || buffer.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]));
  // WebP and BMP are handled by the image-capable OCR path; validate their
  // container headers so arbitrary text/HTML files are never sent to OCR.
  if (contentType === 'image/webp') return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (contentType === 'image/bmp') return buffer.subarray(0, 2).toString('ascii') === 'BM';
  return false;
}

type IntakeProvenance = {
  fromAddress?: string;
  toMailbox?: string;
  receivedBy?: string;
  receivedDateTime?: string;
};

function normalizeIntakeProvenance(input?: IntakeProvenance): Required<IntakeProvenance> {
  const toMailbox = String(input?.toMailbox || '').trim();
  return {
    fromAddress: String(input?.fromAddress || '').trim(),
    toMailbox,
    receivedBy: String(input?.receivedBy || toMailbox || '').trim(),
    receivedDateTime: String(input?.receivedDateTime || '').trim(),
  };
}

function readIntakeSidecar(filePath: string, fileName: string): IntakeProvenance {
  const sidecarPath = `${filePath}.metadata.json`;
  try {
    if (!fs.existsSync(sidecarPath)) return {};
    const raw = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Record<string, unknown>;
    const provenance = normalizeIntakeProvenance({
      fromAddress: String(raw.fromAddress || ''),
      toMailbox: String(raw.toMailbox || ''),
      receivedBy: String(raw.receivedBy || ''),
      receivedDateTime: String(raw.receivedDateTime || ''),
    });
    logger.info(`[File Watcher] Loaded email provenance sidecar for ${fileName}`);
    return provenance;
  } catch (error) {
    logger.warn(`[File Watcher] Ignoring invalid provenance sidecar for ${fileName}:`, error);
    return {};
  }
}
const SFTP_PLACEHOLDER_INVOICE_NUMBER = /^SFTP-\d+$/i;
const UPLOAD_ONLY_AUDIT_INTERVAL_MS = 5 * 60 * 1000;
const UPLOAD_ONLY_MIN_AGE_MS = 10 * 60 * 1000;
const UPLOAD_ONLY_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
// OCR extraction alone is not a completed intake. A document can be extracted
// successfully and still stall before review/creation (the historical
// 5666715316.pdf failure did exactly that), so only terminal routing events
// satisfy the upload-only guard.
const UPLOAD_COMPLETION_STAGES = new Set(['REVIEW_REQUIRED', 'PDF_REPLACED', 'DUPLICATE', 'CREATED', 'SPLIT_COMPLETED', 'FAILED', 'RETRY_QUEUED']);

let watcherInterval: NodeJS.Timeout | null = null;
let isProcessing = false;
const processedFiles = new Set<string>();
let lastUploadOnlyAuditAt = 0;
let lastPdfPathReconcileAt = 0;
const PDF_PATH_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

type IntakeEventSummary = {
  file_name: string | null;
  intake_id?: string | null;
  stage: string;
  created_at: Date;
  message_id?: string | null;
  metadata?: unknown;
};

export type SingleInvoiceOutcome = {
  fileName: string;
  terminalStage: 'CREATED' | 'PDF_REPLACED' | 'DUPLICATE' | 'REVIEW_REQUIRED' | 'FAILED';
  invoiceId?: string;
  invoiceNumber?: string;
  error?: string;
};

export function summarizeSplitOutcomes(outcomes: readonly SingleInvoiceOutcome[], expectedCount: number) {
  const failed = outcomes.filter((outcome) => outcome.terminalStage === 'FAILED');
  return {
    complete: outcomes.length === expectedCount && failed.length === 0,
    completedCount: outcomes.length - failed.length,
    failedCount: failed.length + Math.max(0, expectedCount - outcomes.length),
    failedParts: failed.map((outcome) => ({ fileName: outcome.fileName, error: outcome.error || 'Unknown split failure' })),
  };
}

type IntakeEventRecord = Parameters<typeof recordEmailIntakeEvent>[0];

/**
 * SFTP/Power Automate watcher events do not have a message ID from Graph.
 * Generate one intake ID at the start of the run and stamp every event with
 * it so replacement/split events can be correlated without relying on a
 * mutable filename.
 */
async function recordWatcherIntakeEvent(intakeId: string, input: IntakeEventRecord): Promise<void> {
  await recordEmailIntakeEvent({
    ...input,
    messageId: input.messageId || intakeId,
    metadata: { ...(input.metadata || {}), intake_id: intakeId },
  });
}

/**
 * Park a watcher attachment for review without leaving it visible only in the
 * filesystem.  REVIEW_REQUIRED is a valid terminal intake outcome, but the
 * PDF still needs a searchable repository review row so the coordinator can
 * find it, inspect the source document, and correct the extraction.
 */
async function recordWatcherReviewRequired(
  intakeId: string,
  sourcePath: string,
  fileName: string,
  reason: string,
  metadata: Record<string, unknown> = {},
): Promise<string | null> {
  const finalPath = safeMove(sourcePath, MANUAL_REVIEW_DIR);
  await recordWatcherIntakeEvent(intakeId, {
    source: 'POWER_AUTOMATE',
    stage: 'REVIEW_REQUIRED',
    status: 'REVIEW_REQUIRED',
    fileName,
    error: reason,
    metadata: {
      ...metadata,
      storage_path: finalPath || path.join(MANUAL_REVIEW_DIR, path.basename(fileName)),
      review_required: true,
    },
  });
  return finalPath;
}

function watcherOCRReviewMetadata(ocrResult: any): Record<string, unknown> {
  const raw = ocrResult?.raw_data && typeof ocrResult.raw_data === 'object' ? ocrResult.raw_data : {};
  return {
    field_evidence: ocrResult?.field_evidence ?? raw.field_evidence ?? null,
    field_evidence_verification: ocrResult?.field_evidence_verification ?? raw.field_evidence_verification ?? null,
    field_evidence_source_type: ocrResult?.field_evidence_source_type ?? raw.field_evidence_source_type ?? null,
    field_evidence_verification_method: raw.field_evidence_verification_method ?? null,
    ocr_engine: raw.ocr_engine ?? ocrResult?.ocr_engine ?? null,
    model_name: raw.model_name ?? ocrResult?.model_name ?? null,
    prompt_version: raw.prompt_version ?? ocrResult?.prompt_version ?? null,
    ocr_score_method: 'heuristic_field_presence_v1',
  };
}

function eventIntakeId(event: IntakeEventSummary): string | undefined {
  if (typeof event.intake_id === 'string' && event.intake_id.trim()) return event.intake_id;
  const metadata = event.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>).intake_id
      || (metadata as Record<string, unknown>).idempotency_key;
    if (typeof value === 'string' && value.trim()) return value;
  }
  return typeof event.message_id === 'string' && event.message_id.trim() ? event.message_id : undefined;
}

/**
 * An upload event for a multi-page PDF is followed by events for
 * `${fileName}_partN`. Treat those split events as completion for the parent
 * file; otherwise every successfully split document would look orphaned.
 */
export function hasUploadCompletionEvent(
  fileName: string,
  uploadedAt: Date,
  events: readonly IntakeEventSummary[],
  intakeId?: string,
): boolean {
  return events.some((event) => {
    if (!event.file_name || event.created_at < uploadedAt || !UPLOAD_COMPLETION_STAGES.has(event.stage)) return false;
    // New watcher runs are correlated by intake ID. This prevents a previous
    // upload/replacement of the same filename from satisfying a later upload.
    if (intakeId) return eventIntakeId(event) === intakeId;
    return event.file_name === fileName || event.file_name.startsWith(`${fileName}_part`);
  });
}

async function countPdfPages(buffer: Buffer): Promise<number | undefined> {
  try {
    return (await PDFDocument.load(buffer, { ignoreEncryption: true })).getPageCount();
  } catch {
    return undefined;
  }
}

function safeInvoiceDate(value: unknown): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  const maxYear = new Date().getUTCFullYear() + 5;
  return year >= 2000 && year <= maxYear ? parsed : null;
}

function normalizeVendorKey(value: unknown): string {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .replace(/(?:LIMITED|LTD|INCORPORATED|INC|CORPORATION|CORP|COMPANY|CO)$/g, '');
}

// A corrected/replacement PDF may keep the same invoice number and amount. It
// is still a new revision when the file content changes, but only while the
// invoice is still with the coordinator. Once it has been endorsed into an
// approval or accounting/payment stage, the current cancellation-request
// workflow must be used instead of silently replacing the record.
const REVISION_REPLACEMENT_STATUSES = new Set<string>([
  InvoiceStatus.RECEIVED,
  InvoiceStatus.OCR_PROCESSING,
  InvoiceStatus.VALIDATION_PENDING,
  InvoiceStatus.EXCEPTION_FLAGGED,
  InvoiceStatus.PENDING_COORDINATOR,
]);

export function shouldTreatAsRevision(
  existing: { status: string; vendor_name_raw?: string | null; invoice_hash?: string | null },
  incoming: { vendorName?: string | null; fileHash: string },
): boolean {
  const sameVendor = Boolean(incoming.vendorName)
    && normalizeVendorKey(existing.vendor_name_raw) === normalizeVendorKey(incoming.vendorName);
  const changedFile = existing.invoice_hash !== incoming.fileHash;
  const coordinatorOwned = REVISION_REPLACEMENT_STATUSES.has(String(existing.status));
  return Boolean(sameVendor && changedFile && coordinatorOwned);
}

/**
 * Power Automate deliberately sends every non-inline PDF here.  The backend,
 * not the mail-flow filename, decides whether it is safe to create as an AP
 * invoice.  Ambiguous documents stay available in manual-review.
 */
export function intakeReviewReason(ocrResult: any, fileName = ''): string | null {
  const consensusReviewFields = Array.isArray(ocrResult?.consensus_review_required_fields) ? ocrResult.consensus_review_required_fields : [];
  if (consensusReviewFields.length > 0) return `OCR engines disagreed on: ${consensusReviewFields.join(', ')}`;
  const type = String(ocrResult?.invoice_type || ocrResult?.document_type || '').toUpperCase();
  const amount = Number(ocrResult?.total_amount ?? ocrResult?.amount);
  const currency = String(ocrResult?.currency || '').toUpperCase();
  const rawText = String(ocrResult?.raw_text || ocrResult?.raw_data?.raw_text || '');
  const payableBlockReason = getPayableBlockReason({
    document_type: ocrResult?.document_type,
    invoice_type: ocrResult?.invoice_type,
    source_document_type: ocrResult?.source_document_type,
    document_classification: ocrResult?.document_classification || ocrResult?.raw_data?.document_classification,
    is_non_invoice_document: ocrResult?.is_non_invoice_document,
    raw_text: rawText,
    fileName,
    invoice_number: ocrResult?.invoice_number,
    vendor_name: ocrResult?.vendor_name,
    total_amount: ocrResult?.total_amount ?? ocrResult?.amount,
    invoice_date: ocrResult?.invoice_date,
  });
  if (payableBlockReason) {
    // Keep a clear, consistent reason for shipment/supporting documents while
    // still using the shared guard for the actual blocking decision.
    if (hasStrongNonInvoiceHeading(rawText)) {
      return 'Document is a shipping/non-invoice document (packing list, AWB, delivery or shipment document) — not eligible for invoice creation';
    }
    return payableBlockReason;
  }
  const hasPayableHeading = /\b(?:INVOICE|DEBIT\s+NOTE|CREDIT\s+NOTE)\b/i.test(rawText);
  const shipmentDocument = hasStrongNonInvoiceHeading(rawText) || (!hasPayableHeading && /(?:^|\n)\s*(?:PACKING\s+(?:LIST|SLIP)|AIR\s*WAY\s*BILL|SHIPMENT\s+AIRWAYBILL|BILL\s+OF\s+LADING|CARGO\s+MANIFEST|SHIPPING\s+DOCUMENT|SHIPMENT\s+DOCUMENT|DELIVERY\s+(?:NOTE|RECEIPT))\b/im.test(rawText));

  if (['AIRWAY_BILL', 'PACKING_LIST', 'TECH_PACK', 'TRIM_RECEIPT', 'FAKTUR_PAJAK', 'FORWARDER_BILLING_INVOICE', 'FORWARDERS_BILLING_INVOICE', 'EXPEDITOR_BILLING_INVOICE', 'EXPEDITORS_BILLING_INVOICE', 'FORWARDER_INVOICE', 'EXPEDITOR_INVOICE', 'EXPEDITORS_INVOICE'].includes(type) || shipmentDocument) {
    return 'Document is a shipping/non-invoice document (packing list, AWB, delivery or shipment document) — not eligible for invoice creation';
  }
  // Filename hints are decisive ONLY when the document body did not yield a
  // clearly payable type. Previously this check ran unconditionally, so valid
  // INVOICE-typed extractions with words like "layout" or "quote" in the
  // filename were parked (30d log: 40x "Document type INVOICE is not
  // eligible"). Body classification now wins over the filename.
  const typeLooksPayable =
    type.startsWith('INVOICE') ||
    type === 'PROFORMA' ||
    type === 'PROFORMA_INVOICE' ||
    type === 'COMMERCIAL' ||
    type === 'SALES' ||
    type === 'DEBIT_NOTE' ||
    type === 'CREDIT_NOTE';
  const normalizedFileName = fileName.replace(/[_-]+/g, ' ');
  if ((type === 'STATEMENT' || type === 'OTHER' || type === 'UNKNOWN') || (!typeLooksPayable && NON_INVOICE_HINTS.test(normalizedFileName))) {
    return `Document type ${type || 'unknown'} is not eligible for automatic invoice creation`;
  }
  const invoiceNumber = String(ocrResult?.invoice_number || '').trim();
  if (!invoiceNumber || SFTP_PLACEHOLDER_INVOICE_NUMBER.test(invoiceNumber)) {
    return 'Invoice number could not be extracted';
  }
  if (!Number.isFinite(amount) || amount <= 0) return 'A valid non-zero invoice amount could not be extracted';
  const subtotal = Number(ocrResult?.subtotal);
  if (!Number.isFinite(subtotal) || subtotal <= 0) {
    return 'Invoice subtotal is missing or invalid (subtotal excluding bank charges)';
  }
  if (!ocrResult?.invoice_date) return 'Invoice date could not be extracted';
  // Non-USD handling is policy-driven (INTAKE_CURRENCY_MODE / vendor allowlists).
  // 'park' keeps the old behavior; 'exception'/'auto' create the invoice and let
  // the currency exception route it through accounting review instead.
  if (currency && currency !== 'USD') {
    const policy = evaluateCurrencyPolicy(currency, ocrResult?.vendor_name, {
      needsCurrencyConfirmation: !!(ocrResult as any)?.needs_currency_confirmation,
      hasUsdEquivalent: Number((ocrResult as any)?.usd_equivalent || 0) > 0,
    });
    if (policy.park) {
      return `Currency ${currency} requires manual review before invoice creation`;
    }
    // USD-only amounts: compute the USD settlement now; park if no basis exists.
    const usd = normalizeToUsd(currency, Number((ocrResult as any)?.total_amount || 0), {
      usdEquivalent: (ocrResult as any)?.usd_equivalent ?? null,
      exchangeRateToUsd: (ocrResult as any)?.exchange_rate_to_usd ?? null,
    });
    if (!usd) {
      return `Currency ${currency} has no USD equivalent or exchange rate — cannot store a non-USD amount`;
    }
    (ocrResult as any)._usdNormalization = usd;
    // allowed: store the decision for the creation step to attach as an exception
    (ocrResult as any)._currencyPolicy = policy;
  }
  return null;
}

/**
 * Ensure all watcher directories exist.
 */
function ensureDirectories(): void {
  const dirs = [INCOMING_DIR, PROCESSING_DIR, PROCESSED_DIR, DUPLICATES_DIR, MANUAL_REVIEW_DIR, FAILED_DIR];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      logger.info(`[File Watcher] Created directory: ${dir}`);
    }
  }
}

/**
 * Recover stuck files from processing/ directory on startup.
 * Files left in processing/ are from crashed/interrupted processing cycles.
 * Move them back to incoming/ so they get reprocessed.
 */
function recoverStuckFiles(): void {
  if (!fs.existsSync(PROCESSING_DIR)) return;

  const files = fs.readdirSync(PROCESSING_DIR).filter(isSupportedWatcherFile);
  if (files.length === 0) return;

  logger.info(`[File Watcher] Found ${files.length} stuck file(s) in processing/ — recovering...`);

  for (const fileName of files) {
    const processingPath = path.join(PROCESSING_DIR, fileName);
    try {
      const stat = fs.statSync(processingPath);
      if (!stat.isFile()) continue;

      // Check if this file is referenced by an existing invoice in the DB
      // If so, move it to the appropriate final folder instead of reprocessing
      // For now, just move back to incoming for reprocessing
      const incomingPath = path.join(INCOMING_DIR, fileName);

      // Handle name collision in incoming
      let targetPath = incomingPath;
      if (fs.existsSync(targetPath)) {
        const ext = path.extname(fileName);
        const base = path.basename(fileName, ext);
        targetPath = path.join(INCOMING_DIR, `${base}_recovered_${Date.now()}${ext}`);
      }

      fs.renameSync(processingPath, targetPath);
      logger.info(`[File Watcher] Recovered stuck file: ${fileName} → incoming/`);
    } catch (err) {
      logger.error(`[File Watcher] Failed to recover stuck file ${fileName}:`, err);
    }
  }
}

/**
 * Periodic recovery: move files stuck in processing/ for more than 10 minutes
 * back to incoming/ so they get reprocessed. Runs on every poll cycle.
 */
function recoverStuckFilesPeriodic(): void {
  if (!fs.existsSync(PROCESSING_DIR)) return;

  const STUCK_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes
  const now = Date.now();

  let files: string[];
  try {
    files = fs.readdirSync(PROCESSING_DIR).filter(isSupportedWatcherFile);
  } catch {
    return;
  }
  if (files.length === 0) return;

  let recovered = 0;
  for (const fileName of files) {
    const processingPath = path.join(PROCESSING_DIR, fileName);
    try {
      const stat = fs.statSync(processingPath);
      if (!stat.isFile()) continue;

      // Use the change time for the processing-age clock. A file move from
      // SFTP/incoming preserves its original mtime, so mtime-only recovery
      // can incorrectly treat a newly claimed file as stuck immediately.
      // ctime changes when the watcher claims the file and is therefore the
      // correct start point for the 10-minute recovery threshold.
      const processingStartedAt = Math.max(stat.ctimeMs, stat.mtimeMs);
      const ageMs = now - processingStartedAt;
      if (ageMs < STUCK_THRESHOLD_MS) continue;

      // Move back to incoming (handle name collision)
      let targetPath = path.join(INCOMING_DIR, fileName);
      if (fs.existsSync(targetPath)) {
        const ext = path.extname(fileName);
        const base = path.basename(fileName, ext);
        targetPath = path.join(INCOMING_DIR, `${base}_recovered_${Date.now()}${ext}`);
      }

      fs.renameSync(processingPath, targetPath);
      // Remove from processed set so it gets picked up
      processedFiles.delete(fileName);
      recovered++;
      logger.info(`[File Watcher] Recovered stuck file (age: ${Math.round(ageMs / 1000)}s): ${fileName} → incoming/`);
    } catch (err) {
      // File might be in use — skip silently
    }
  }

  if (recovered > 0) {
    logger.info(`[File Watcher] Periodic recovery: ${recovered} stuck file(s) moved back to incoming/`);
  }
}

/**
 * Best-effort recovery of an invoice number from an SFTP filename.
 * SFTP filenames frequently embed the real invoice number, e.g.
 *   "1786950726377__PT_PAXAR_INV_PCI-26031718..pdf" → PCI-26031718
 *   "Bo Hing_Inv_1609160_HT&DRT.pdf"                  → INV-1609160
 * Returns null when no credible pattern is found.
 */
export function extractInvoiceNumberFromFilename(fileName: string): string | null {
  const base = path.basename(fileName).replace(/\.pdf$/i, '');

  // Some suppliers use the invoice number as the entire filename, e.g.
  // `254070.pdf`. Keep this deliberately narrow so arbitrary numeric names
  // are not treated as invoice numbers.
  if (/^\d{4,12}$/.test(base)) return base;

  // Label-prefixed numbers first (most specific, least ambiguous):
  //   PCI-26031718, INV-1609160, INVOICE_123456, I/V.123456, NO-123456
  // Note: underscores are word characters, so we anchor with an explicit
  // non-letter/non-digit boundary instead of \b ("INV_PCI-..." would otherwise fail).
  const labeledPatterns = [
    /(?:^|[^A-Za-z0-9])((?:BSNINVUJI)\d{9})(?![0-9])/i,
    /(?:^|[^A-Za-z0-9])((?:UJDB|UJCR)[-_. ]?\d{2,10}(?:[-_. ]\d{1,10})?)(?![0-9])/i,
    /(?:^|[^A-Za-z0-9])(PCI[-_. ]?\d{4,10})(?![0-9])/i,
    /(?:^|[^A-Za-z0-9])((?:INV|INVOICE|IV|I\/V)[-_. ]?\d{3,12})(?![0-9])/i,
    /(?:^|[^A-Za-z0-9])(NO[-_. ]?\d{4,10})(?![0-9])/i,
  ];
  const normalize = (value: string): string =>
    value.replace(/[_. ]+/g, '-').replace(/-+/g, '-').trim().toUpperCase();

  for (const pattern of labeledPatterns) {
    const match = base.match(pattern);
    if (!match) continue;
    const raw = normalize(match[1]);
    if (/\d/.test(raw)) return raw;
  }

  // Generic vendor-prefixed pattern: PAX-445-2026, GF-2026-001234
  const generic = base.match(/(?:^|[^A-Za-z0-9])([A-Z]{2,4}[-_. ]\d{4,10}(?:[-_. ]\d{2,8})?)(?![0-9])/i);
  if (generic) {
    const raw = normalize(generic[1]);
    // Never treat SFTP/FTPS watcher names, PO numbers, or MPO references as invoice numbers
    if (/^(SFTP|FTPS|FTP|PO|MPO|SO|DO)/i.test(raw)) return null;
    if (/\d/.test(raw)) return raw;
  }

  return null;
}

/** Recover a YYMMDD date embedded in filenames such as PI260915-INDONESIA. */
function extractDateFromFilename(fileName: string): Date | null {
  const match = path.basename(fileName).match(/(?:^|[^A-Za-z0-9])PI(\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/i);
  if (!match) return null;
  const year = 2000 + Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year && candidate.getUTCMonth() === month - 1 && candidate.getUTCDate() === day
    ? candidate
    : null;
}

/** Recover an explicitly labelled YYYY/M/D date from OCR text when date parsing missed it. */
function extractLabeledDateFromOcr(ocrResult: any): Date | null {
  const text = String(ocrResult?.raw_text || ocrResult?.rawText || ocrResult?.raw_data?.raw_text || '');
  const match = text.match(/(?:^|\n)\s*(?:INVOICE\s+DATE|DEBIT\s+NOTE\s+DATE|DOCUMENT\s+DATE|DATE)\s*[:#-]?\s*(\d{4})[/-](\d{1,2})[/-](\d{1,2})/im);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year && candidate.getUTCMonth() === month - 1 && candidate.getUTCDate() === day
    ? candidate
    : null;
}

/**
 * Process a single PDF file:
 * 1. Move to Processing
 * 2. Multi-invoice detection (split if needed)
 * 3. OCR extraction
 * 4. Vendor matching
 * 5. Duplicate detection (3 levels)
 * 6. NextGen validation
 * 7. Save to database
 * 8. Move to final folder
 */
/**
 * Run one file through the watcher pipeline and convert any unexpected
 * exception into a durable failure event. Previously an exception after the
 * UPLOADED event could leave a file with no terminal intake event at all.
 */
async function processFile(filePath: string, fileName: string, provenance?: IntakeProvenance): Promise<void> {
  const intakeId = crypto.randomUUID();
  const processingPath = path.join(PROCESSING_DIR, fileName);
  try {
    await processFileInternal(filePath, fileName, intakeId, provenance);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.error(`[File Watcher] Unhandled pipeline failure for ${fileName}:`, err);
    if (fs.existsSync(processingPath)) safeMove(processingPath, FAILED_DIR);
    await createAuditLog(null, 'WATCHER_PIPELINE_FAILED', `Unhandled watcher failure for ${fileName}: ${detail}`);
    await recordWatcherIntakeEvent(intakeId, {
      source: 'POWER_AUTOMATE',
      stage: 'FAILED',
      status: 'FAILED',
      fileName,
      error: `Watcher pipeline failed after upload: ${detail}`,
      metadata: { failure_boundary: 'processFile', upload_only_guard: true },
    });
    await alertEmailIntakeFailure({
      source: 'Power Automate SFTP intake',
      fileName,
      error: `Watcher pipeline failed after upload: ${detail}`,
    });
  } finally {
    const sidecarPath = `${filePath}.metadata.json`;
    try {
      if (fs.existsSync(sidecarPath)) fs.unlinkSync(sidecarPath);
    } catch (sidecarError) {
      logger.warn(`[File Watcher] Could not remove provenance sidecar for ${fileName}:`, sidecarError);
    }
  }
}

async function processFileInternal(filePath: string, fileName: string, intakeId: string, inputProvenance?: IntakeProvenance): Promise<void> {
  const provenance = normalizeIntakeProvenance(inputProvenance);
  logger.info(`[File Watcher] Processing: ${fileName}`);
  await recordWatcherIntakeEvent(intakeId, { source: 'POWER_AUTOMATE', stage: 'ATTACHMENT_DETECTED', fileName, metadata: { channel: 'SFTP', ...provenance } });

  // Step 1: Move to Processing
  const processingPath = path.join(PROCESSING_DIR, fileName);
  try {
    fs.renameSync(filePath, processingPath);
  } catch (err) {
    logger.error(`[File Watcher] Failed to move ${fileName} to processing:`, err);
    const detail = err instanceof Error ? err.message : String(err);
    await recordWatcherIntakeEvent(intakeId, {
      source: 'POWER_AUTOMATE', stage: 'FAILED', status: 'FAILED', fileName,
      error: `Could not move attachment into processing: ${detail}`,
      metadata: { failure_boundary: 'move_to_processing' },
    });
    return;
  }

  // Step 2: Read file content
  let fileBuffer: Buffer;
  try {
    fileBuffer = fs.readFileSync(processingPath);
    await recordWatcherIntakeEvent(intakeId, { source: 'POWER_AUTOMATE', stage: 'UPLOADED', fileName, metadata: { bytes: fileBuffer.length, channel: 'SFTP', ...provenance } });
  } catch (err) {
    logger.error(`[File Watcher] Failed to read ${fileName}:`, err);
    safeMove(processingPath, FAILED_DIR);
    await recordWatcherIntakeEvent(intakeId, { source: 'POWER_AUTOMATE', stage: 'FAILED', fileName, error: 'File could not be read from incoming folder' });
    await alertEmailIntakeFailure({ source: 'Power Automate SFTP intake', fileName, error: 'File could not be read from incoming folder' });
    return;
  }

  // Step 2a: Detect and decode base64-encoded files (Power Automate SFTP workaround)
  if (fileBuffer.length > 0 && fileBuffer[0] === 0x4a && fileBuffer[1] === 0x56) {
    // Check if it starts with "JVBERi" (base64 of "%PDF-")
    const headerStr = fileBuffer.slice(0, 6).toString('ascii');
    if (headerStr === 'JVBERi') {
      logger.warn(`[File Watcher] Base64-encoded PDF detected for ${fileName} — decoding...`);
      try {
        fileBuffer = Buffer.from(fileBuffer.toString('ascii'), 'base64');
        fs.writeFileSync(processingPath, fileBuffer);
        logger.info(`[File Watcher] Base64 decoded: ${fileName} (${fileBuffer.length} bytes)`);
      } catch (decodeErr) {
        logger.error(`[File Watcher] Base64 decode failed for ${fileName}:`, decodeErr);
        safeMove(processingPath, FAILED_DIR);
        const detail = decodeErr instanceof Error ? decodeErr.message : String(decodeErr);
        await recordWatcherIntakeEvent(intakeId, {
          source: 'POWER_AUTOMATE', stage: 'FAILED', status: 'FAILED', fileName,
          error: `Base64 PDF decode failed: ${detail}`,
          metadata: { failure_boundary: 'base64_decode' },
        });
        return;
      }
    }
  }

  const contentType = watcherContentType(fileName) || 'application/octet-stream';
  // Power Automate can expose attachment metadata without actual ContentBytes.
  // Validate the source container before sending it to OCR. The AP SFTP
  // channel requires a real PDF; invalid/image payloads remain auditable in
  // failed/REUPLOAD_REQUIRED instead of becoming invoice records.
  const sourcePdfRequired = WATCHER_REQUIRE_PDF && contentType !== 'application/pdf';
  if (sourcePdfRequired || fileBuffer.length < 100 || !hasSupportedFileSignature(fileBuffer, contentType)) {
    const error = sourcePdfRequired
      ? `SOURCE_PDF_REQUIRED: ${fileName} is ${contentType}, not a PDF. Re-upload the original source PDF before intake.`
      : `Invalid or empty ${contentType} payload (${fileBuffer.length} bytes). Use Outlook Get attachment content before SFTP Create file.`;
    logger.error(`[File Watcher] ${fileName}: ${error}`);
    safeMove(processingPath, FAILED_DIR);
    await createAuditLog(null, 'WATCHER_INVALID_FILE', `${fileName}: ${error}`);
    await recordWatcherIntakeEvent(intakeId, {
      source: 'POWER_AUTOMATE', stage: 'FAILED', fileName, error,
      metadata: {
        bytes: fileBuffer.length,
        content_type: contentType,
        reupload_required: true,
        source_pdf_required: true,
        retryable: false,
      },
    });
    await alertEmailIntakeFailure({ source: 'Power Automate SFTP intake', fileName, error });
    return;
  }

  // Do not spend OCR quota on files that are unambiguously shipment/supporting
  // documents. They remain in manual-review for auditability, but can never
  // become an invoice record from a filename-only match.
  if (isObviouslyNonInvoiceFilename(fileName)) {
    const reason = nonInvoiceSuppressionReason(fileName);
    logger.info(`[File Watcher] ${fileName} → ManualReview without OCR: ${reason}`);
    await recordWatcherReviewRequired(intakeId, processingPath, fileName, reason, {
      suppressed_before_ocr: true,
      suppression_rule: 'obvious_filename_pattern',
    });
    await createAuditLog(null, 'WATCHER_NON_INVOICE_SUPPRESSED', reason);
    return;
  }

  // Step 2b: Multi-invoice detection applies to PDFs only. Images are single
  // document inputs and go directly to the image-capable OCR path.
  if (contentType === 'application/pdf') try {
    const detection = await detectMultiInvoice(fileBuffer);
    if (detection.hasIsolatedInvoice || detection.isMultiInvoice) {
      logger.info(`[File Watcher] Multi-invoice PDF detected: ${detection.invoiceCount} invoices in ${fileName}. Splitting...`);

      const splitBuffers = await splitPdfByPageRanges(fileBuffer, detection.pageRanges);
      const splitOutcomes: SingleInvoiceOutcome[] = [];

      for (let i = 0; i < splitBuffers.length; i++) {
        const partName = `${fileName}_part${i + 1}`;
        // Keep each split as a real file while it is being processed. This is
        // important when a page needs manual review or OCR retry: the parent
        // PDF must remain an archive, while the page that needs attention must
        // have its own durable path.
        const splitProcessingPath = path.join(PROCESSING_DIR, partName);
        try {
          fs.writeFileSync(splitProcessingPath, splitBuffers[i]);
        } catch (splitWriteErr) {
          logger.error(`[File Watcher] Could not persist split ${i + 1} of ${fileName}:`, splitWriteErr);
          await recordWatcherIntakeEvent(intakeId, {
            source: 'POWER_AUTOMATE',
            stage: 'FAILED',
            status: 'FAILED',
            fileName: partName,
            error: `Could not persist split PDF: ${splitWriteErr instanceof Error ? splitWriteErr.message : String(splitWriteErr)}`,
            metadata: { parent_file: fileName, split_index: i },
          });
          splitOutcomes.push({
            fileName: partName,
            terminalStage: 'FAILED',
            error: `Could not persist split PDF: ${splitWriteErr instanceof Error ? splitWriteErr.message : String(splitWriteErr)}`,
          });
          continue;
        }
        logger.info(`[File Watcher] Processing split invoice ${i + 1}/${splitBuffers.length} from ${fileName}`);
        try {
          splitOutcomes.push(await processSingleInvoiceBuffer(splitBuffers[i], partName, splitProcessingPath, i, intakeId, provenance));
        } catch (splitErr) {
          logger.error(`[File Watcher] Error processing split ${i + 1} of ${fileName}:`, splitErr);
          if (fs.existsSync(splitProcessingPath)) safeMove(splitProcessingPath, FAILED_DIR);
          await recordWatcherIntakeEvent(intakeId, {
            source: 'POWER_AUTOMATE',
            stage: 'FAILED',
            status: 'FAILED',
            fileName: partName,
            error: `Split invoice processing failed: ${splitErr instanceof Error ? splitErr.message : String(splitErr)}`,
            metadata: { parent_file: fileName, split_index: i },
          });
          splitOutcomes.push({
            fileName: partName,
            terminalStage: 'FAILED',
            error: splitErr instanceof Error ? splitErr.message : String(splitErr),
          });
        }
      }

      const summary = summarizeSplitOutcomes(splitOutcomes, splitBuffers.length);
      if (!summary.complete) {
        const error = `${summary.failedCount} of ${splitBuffers.length} split invoice(s) did not reach a saved or reviewable terminal state.`;
        safeMove(processingPath, FAILED_DIR);
        await createAuditLog(null, 'WATCHER_SPLIT_FAILED', `${fileName}: ${error}`);
        await recordWatcherIntakeEvent(intakeId, {
          source: 'POWER_AUTOMATE',
          stage: 'FAILED',
          status: 'FAILED',
          fileName,
          error,
          metadata: {
            split_count: splitBuffers.length,
            completed_count: summary.completedCount,
            failed_count: summary.failedCount,
            failed_parts: summary.failedParts,
            child_outcomes: splitOutcomes,
            parent_archived: false,
          },
        });
        await alertEmailIntakeFailure({ source: 'Power Automate SFTP intake', fileName, error });
        logger.error(`[File Watcher] ${fileName} → Failed (${summary.completedCount}/${splitBuffers.length} split invoices routed)`);
        return;
      }

      // Archive the parent only after every child has a durable terminal result.
      safeMove(processingPath, PROCESSED_DIR);
      await recordWatcherIntakeEvent(intakeId, {
        source: 'POWER_AUTOMATE',
        stage: 'SPLIT_COMPLETED',
        status: 'SUCCESS',
        fileName,
        metadata: { split_count: splitBuffers.length, child_outcomes: splitOutcomes, parent_archived: true },
      });
      logger.info(`[File Watcher] ${fileName} → Processed (${detection.invoiceCount} invoices extracted) ✅`);
      return;
    }
  } catch (detectErr) {
    logger.warn(`[File Watcher] Multi-invoice detection failed for ${fileName}, processing as single:`, detectErr);
  }

  // Single invoice — process normally
  await processSingleInvoiceBuffer(fileBuffer, fileName, processingPath, undefined, intakeId, provenance);
}

/**
 * Process a single invoice buffer (used for both single and multi-invoice PDFs).
 * Steps: OCR → Duplicate detection → Vendor matching → DB save → Validation → Move to final folder
 */
async function processSingleInvoiceBuffer(
  fileBuffer: Buffer,
  fileName: string,
  processingPath: string,
  splitIndex?: number,
  intakeId?: string,
  provenanceInput?: IntakeProvenance,
): Promise<SingleInvoiceOutcome> {
  const runIntakeId = intakeId || crypto.randomUUID();
  const provenance = normalizeIntakeProvenance(provenanceInput);
  const partLabel = splitIndex !== undefined ? ` [part ${splitIndex + 1}]` : '';
  const currentProcessingPath = splitIndex !== undefined
    ? path.join(PROCESSING_DIR, fileName)
    : processingPath;

  // Step 3: OCR extraction
  let ocrResult: any;
  try {
    const retryOutcome = await analyzeWithRetry(
      () => analyzeInvoice(fileBuffer, watcherContentType(fileName) || 'application/octet-stream'),
      {
        label: `OCR ${fileName}`,
        onRetry: (attempt, reason) => recordWatcherIntakeEvent(runIntakeId, {
          source: 'POWER_AUTOMATE',
          stage: 'RETRY_ATTEMPT',
          fileName,
          metadata: { attempt, reason },
        }),
      },
    );
    ocrResult = retryOutcome.result;
    const extractedInvoiceDate = safeInvoiceDate(ocrResult?.invoice_date);
    const extractedDueDate = safeInvoiceDate(ocrResult?.due_date);
    const extractedPriorityDate = safeInvoiceDate(ocrResult?.priority_pay_date);
    const extractedRangeStart = safeInvoiceDate(ocrResult?.date_range_start);
    const extractedRangeEnd = safeInvoiceDate(ocrResult?.date_range_end);
    ocrResult.invoice_date = extractedInvoiceDate?.toISOString() || null;
    ocrResult.due_date = extractedDueDate?.toISOString() || null;
    ocrResult.priority_pay_date = extractedPriorityDate?.toISOString() || null;
    ocrResult.date_range_start = extractedRangeStart?.toISOString() || null;
    ocrResult.date_range_end = extractedRangeEnd?.toISOString() || null;
    if (!ocrResult.invoice_date) {
      const labeledDate = extractLabeledDateFromOcr(ocrResult);
      if (labeledDate) {
        ocrResult.invoice_date = labeledDate.toISOString();
        logger.info(`[File Watcher] Recovered labelled invoice date "${ocrResult.invoice_date}" from OCR text for "${fileName}"`);
      }
    }
    if (!ocrResult.invoice_date) {
      const filenameDate = extractDateFromFilename(fileName);
      if (filenameDate) {
        ocrResult.invoice_date = filenameDate.toISOString();
        logger.info(`[File Watcher] Recovered invoice date "${ocrResult.invoice_date}" from filename "${fileName}"`);
      }
    }
    const inputPages = watcherContentType(fileName) === 'application/pdf' ? await countPdfPages(fileBuffer) : 1;
    const rawProcessedPages = Number(ocrResult?.processed_pages ?? ocrResult?.pages_processed ?? ocrResult?.raw_data?.processed_pages);
    const processedPages = Number.isFinite(rawProcessedPages) ? rawProcessedPages : inputPages;
    ocrResult.input_pages = inputPages;
    ocrResult.processed_pages = processedPages;
    await recordWatcherIntakeEvent(runIntakeId, { source: 'POWER_AUTOMATE', stage: 'EXTRACTED', fileName, metadata: { documentType: ocrResult?.document_type, currency: ocrResult?.currency, input_pages: inputPages, processed_pages: processedPages, page_coverage_complete: inputPages === undefined || inputPages === processedPages } });
  } catch (err) {
    const detail = describeIntakeError(err);
    logger.error(`[File Watcher] OCR failed for ${fileName}${partLabel}:`, err);
    safeMove(currentProcessingPath, FAILED_DIR);
    await createAuditLog(null, 'WATCHER_OCR_FAILED', `OCR extraction failed for ${fileName}${partLabel}: ${detail}`);
    await recordWatcherIntakeEvent(runIntakeId, { source: 'POWER_AUTOMATE', stage: 'FAILED', fileName, error: `OCR extraction failed: ${detail}` });
    await alertEmailIntakeFailure({ source: 'Power Automate SFTP intake', fileName, error: `OCR extraction failed: ${detail}` });
    return { fileName, terminalStage: 'FAILED', error: `OCR extraction failed: ${detail}` };
  }

  // Recover invoice identifiers embedded in SFTP filenames before applying
  // review gates. Some valid PDFs have unreadable invoice-number fields but
  // arrive with the supplier number in the filename (for example BSN files).
  if (!String(ocrResult.invoice_number || '').trim()) {
    const filenameNumber = extractInvoiceNumberFromFilename(fileName);
    if (filenameNumber) {
      logger.info(`[File Watcher] Recovered invoice number "${filenameNumber}" from filename "${fileName}" before review`);
      ocrResult.invoice_number = filenameNumber;
    }
  }

  const reviewReason = intakeReviewReason(ocrResult, fileName);
  if (reviewReason) {
    logger.info(`[File Watcher] ${fileName}${partLabel} → ManualReview: ${reviewReason}`);
    await recordWatcherReviewRequired(runIntakeId, currentProcessingPath, fileName, reviewReason, {
      invoice_number: ocrResult.invoice_number,
      invoice_type: ocrResult.invoice_type,
      document_type: ocrResult.document_type,
      vendor_name: ocrResult.vendor_name,
      total_amount: ocrResult.total_amount,
      currency: ocrResult.currency,
      invoice_date: ocrResult.invoice_date,
      payment_terms: ocrResult.payment_terms,
      confidence: ocrResult.ocr_confidence_score, ...watcherOCRReviewMetadata(ocrResult),
    });
    await createAuditLog(null, 'WATCHER_REVIEW_REQUIRED', `${fileName}${partLabel}: ${reviewReason}`);
    return { fileName, terminalStage: 'REVIEW_REQUIRED', error: reviewReason };
  }

  const intakeControls = evaluateIntakeControls(ocrResult);
  const blockingReasons = blockingIntakeReasons(intakeControls.reasons);
  if (intakeControls.reasons.length > blockingReasons.length) {
    logger.info(
      `[File Watcher] ${fileName}${partLabel} → Reconciliation warning retained for post-save validation: ` +
      intakeControls.reasons.filter((reason) => !blockingReasons.includes(reason)).join(' '),
    );
  }
  if (blockingReasons.length > 0) {
    const reason = blockingReasons.join(' ');
    logger.info(`[File Watcher] ${fileName}${partLabel} → ManualReview: ${reason}`);
    await recordWatcherReviewRequired(runIntakeId, currentProcessingPath, fileName, reason, {
      invoice_number: ocrResult.invoice_number,
      invoice_type: ocrResult.invoice_type,
      document_type: ocrResult.document_type,
      vendor_name: ocrResult.vendor_name,
      total_amount: ocrResult.total_amount,
      currency: ocrResult.currency,
      invoice_date: ocrResult.invoice_date,
      confidence: ocrResult.ocr_confidence_score, ...watcherOCRReviewMetadata(ocrResult),
      intake_controls: intakeControls,
    });
    await createAuditLog(null, 'WATCHER_INTAKE_CONTROL_REVIEW', `${fileName}${partLabel}: ${reason}`);
    await alertEmailIntakeFailure({ source: 'Power Automate intake control', fileName, error: reason });
    return { fileName, terminalStage: 'REVIEW_REQUIRED', error: reason };
  }

  // Step 3b: OCR confidence threshold check
  // If confidence < 60%, route to manual review instead of creating invoice with bad data
  const OCR_CONFIDENCE_THRESHOLD = parseFloat(process.env.OCR_CONFIDENCE_THRESHOLD || '0.60');
  const ocrConfidence = ocrResult.ocr_confidence_score ?? 0;
  if (ocrConfidence < OCR_CONFIDENCE_THRESHOLD) {
    logger.warn(
      `[File Watcher] Low OCR confidence (${(ocrConfidence * 100).toFixed(1)}% < ${(OCR_CONFIDENCE_THRESHOLD * 100).toFixed(0)}%) for ${fileName}${partLabel} → ManualReview`
    );
    await recordWatcherReviewRequired(runIntakeId, currentProcessingPath, fileName, `OCR confidence ${(ocrConfidence * 100).toFixed(1)}% below threshold`, {
      invoice_number: ocrResult.invoice_number,
      invoice_type: ocrResult.invoice_type,
      document_type: ocrResult.document_type,
      vendor_name: ocrResult.vendor_name,
      total_amount: ocrResult.total_amount,
      currency: ocrResult.currency,
      invoice_date: ocrResult.invoice_date,
      confidence: ocrResult.ocr_confidence_score, ...watcherOCRReviewMetadata(ocrResult),
      reason: 'LOW_OCR_CONFIDENCE',
      split_index: splitIndex ?? null,
    });
    await createAuditLog(
      null,
      'WATCHER_LOW_OCR_CONFIDENCE',
      `OCR confidence ${(ocrConfidence * 100).toFixed(1)}% below threshold ${(OCR_CONFIDENCE_THRESHOLD * 100).toFixed(0)}% for ${fileName}${partLabel}. Routed to manual review.`
    );
    return { fileName, terminalStage: 'REVIEW_REQUIRED', error: `OCR confidence ${(ocrConfidence * 100).toFixed(1)}% below threshold` };
  }

  // Step 3c: Recover the invoice number from the original filename when OCR missed it.
  // SFTP filenames frequently embed the real invoice number
  // (e.g. "1786950726377__PT_PAXAR_INV_PCI-26031718..pdf" → PCI-26031718).
  // Doing this before duplicate detection lets the number-based checks catch
  // re-ingested PDFs and avoids creating placeholder numbers like SFTP-<timestamp>.
  if (!String(ocrResult.invoice_number || '').trim()) {
    const filenameNumber = extractInvoiceNumberFromFilename(fileName);
    if (filenameNumber) {
      logger.info(`[File Watcher] Recovered invoice number "${filenameNumber}" from filename "${fileName}" (OCR returned none)`);
      ocrResult.invoice_number = filenameNumber;
    }
  }

  // Never manufacture an invoice number for an SFTP file.  Older watcher
  // builds used SFTP-<timestamp> here, which created records that could not be
  // reconciled with the supplier invoice (for example SFTP-1785919897931).
  // If OCR and filename recovery both fail, keep the PDF auditable in
  // manual-review and wait for a human correction instead of creating AP data.
  const recoveredInvoiceNumber = String(ocrResult.invoice_number || '').trim();
  if (!recoveredInvoiceNumber || SFTP_PLACEHOLDER_INVOICE_NUMBER.test(recoveredInvoiceNumber)) {
    const reason = `Invoice number could not be extracted for ${fileName}${partLabel}; placeholder invoice numbers are disabled`;
    logger.warn(`[File Watcher] ${fileName}${partLabel} → ManualReview: ${reason}`);
    await recordWatcherReviewRequired(runIntakeId, currentProcessingPath, fileName, reason, {
      invoice_type: ocrResult.invoice_type,
      document_type: ocrResult.document_type,
      vendor_name: ocrResult.vendor_name,
      total_amount: ocrResult.total_amount,
      currency: ocrResult.currency,
      invoice_date: ocrResult.invoice_date,
      confidence: ocrResult.ocr_confidence_score, ...watcherOCRReviewMetadata(ocrResult),
    });
    await createAuditLog(null, 'WATCHER_REVIEW_REQUIRED', reason);
    return { fileName, terminalStage: 'REVIEW_REQUIRED', error: reason };
  }
  ocrResult.invoice_number = recoveredInvoiceNumber;

  // Step 4: Duplicate/revision detection. An identical PDF is blocked before
  // AP creation. A changed PDF remains immutable and may enter the separate
  // revision/duplicate-review workflow without replacing an approved record.
  const fileHash = generateFileHash(fileBuffer);
  // Step 4b: retain the best matching record only as a review candidate. Do
  // not auto-supersede the candidate; the Purchasing Coordinator decides.
  let revisionParent: any = null;
  let normalizedRevisionCandidate: any = null;
  const normalizedIncomingReference = normalizeInvoiceReference(ocrResult.invoice_number);
  if (ocrResult.invoice_number) {
    const incomingVendorKey = normalizeVendorKey(ocrResult.vendor_name);
    const sameNumber = await prisma.invoice.findMany({
      where: { OR: [{ invoice_number: ocrResult.invoice_number }, ...(normalizedIncomingReference ? [{ normalized_invoice_number: normalizedIncomingReference }] : [])] },
      orderBy: { revision: 'desc' },
      select: { id: true, revision: true, status: true, vendor_id: true, vendor_name_raw: true, invoice_number: true, normalized_invoice_number: true, total_amount: true, currency: true, invoice_date: true, invoice_hash: true, mpo_number: true, customer_po_number: true, document_layout_fingerprint: true },
    });
    revisionParent = sameNumber.find((existing) => {
      return shouldTreatAsRevision(existing, { vendorName: incomingVendorKey, fileHash });
    }) || null;
    // A changed reference such as 0001-A/0001-REV is not automatically made
    // payable. Keep it as an auditable review candidate until Purchasing
    // classifies it as new, corrected, replacement, or duplicate.
    normalizedRevisionCandidate = sameNumber.find((existing) => {
      const existingRef = existing.normalized_invoice_number || normalizeInvoiceReference(existing.invoice_number);
      if (!existingRef || existingRef !== normalizedIncomingReference || existing.invoice_number === ocrResult.invoice_number) return false;
      if (normalizeVendorKey(existing.vendor_name_raw) !== incomingVendorKey) return false;
      const sameMpo = Boolean(existing.mpo_number && ocrResult.mpo_number && String(existing.mpo_number).toUpperCase() === String(ocrResult.mpo_number).toUpperCase());
      const sameAmount = Math.abs(Number(existing.total_amount || 0) - Number(ocrResult.total_amount || 0)) < 0.01;
      const existingDate = existing.invoice_date ? new Date(existing.invoice_date).toISOString().slice(0, 10) : '';
      const incomingDate = ocrResult.invoice_date ? new Date(ocrResult.invoice_date).toISOString().slice(0, 10) : '';
      const sameDate = Boolean(existingDate && incomingDate && existingDate === incomingDate);
      return sameMpo || sameAmount || sameDate;
    }) || null;
    if (revisionParent) {
      logger.info(`[File Watcher] Treating ${fileName} as revision ${revisionParent.revision + 1} of ${ocrResult.invoice_number}`);
    }
  }
  const dupResult: any = await checkEmailDuplicate(fileBuffer, undefined, {
      vendorName: ocrResult.vendor_name,
      invoiceNumber: ocrResult.invoice_number,
      amount: ocrResult.total_amount,
      invoiceDate: ocrResult.invoice_date,
    });

  // Exact re-delivery of an unprotected invoice starts a replacement cycle:
  // the new row goes through coordinator review from the beginning and the
  // old row is retained as SUPERSEDED. Protected rows remain blocked.
  let replacementParentId: string | null = null;
  if (isHardDuplicate(dupResult) && dupResult.existingInvoiceId) {
    const replacement = await getDuplicateReplacementDecision(dupResult.existingInvoiceId);
    if (!replacement?.canReplace) {
      const reason = replacement?.reason || `Identical PDF already captured as ${dupResult.existingInvoiceNumber || dupResult.existingInvoiceId}; duplicate invoice creation blocked.`;
      logger.warn(`[File Watcher] ${fileName}${partLabel} → duplicate blocked: ${reason}`);
      safeMove(currentProcessingPath, DUPLICATES_DIR);
      await createAuditLog(dupResult.existingInvoiceId, 'WATCHER_DUPLICATE_BLOCKED', reason);
      await recordWatcherIntakeEvent(runIntakeId, {
        source: 'POWER_AUTOMATE', stage: 'DUPLICATE', status: 'BLOCKED', fileName,
        invoiceId: dupResult.existingInvoiceId, error: reason,
        metadata: { duplicate_level: dupResult.level, existing_invoice_id: dupResult.existingInvoiceId, existing_invoice_number: dupResult.existingInvoiceNumber, file_hash: fileHash },
      });
      return { fileName, terminalStage: 'DUPLICATE', invoiceId: dupResult.existingInvoiceId, invoiceNumber: dupResult.existingInvoiceNumber, error: reason };
    }
    replacementParentId = replacement.existingInvoiceId;
    logger.info(`[File Watcher] ${fileName}${partLabel} exact duplicate will replace unprotected invoice ${replacement.existingInvoiceNumber}`);
  }

  // A matching hash/business key is a candidate, not a reason to drop the
  // attachment. Keep the PDF in the normal processing path and flag the new
  // record after it is committed.
  if (ocrResult.invoice_number) {
    const existing = await prisma.invoice.findFirst({
      where: { invoice_number: ocrResult.invoice_number },
      select: { id: true, revision: true, status: true, vendor_id: true, vendor_name_raw: true, invoice_number: true, normalized_invoice_number: true, total_amount: true, currency: true, invoice_date: true, invoice_hash: true, mpo_number: true, customer_po_number: true, document_layout_fingerprint: true },
    });
    if (existing && !revisionParent && !normalizedRevisionCandidate) normalizedRevisionCandidate = existing;
  }
  let duplicateCandidate: any = replacementParentId ? null : (revisionParent || normalizedRevisionCandidate || null);
  if (!replacementParentId && !duplicateCandidate && dupResult?.isDuplicate && dupResult.existingInvoiceId) {
    duplicateCandidate = await prisma.invoice.findUnique({
      where: { id: dupResult.existingInvoiceId },
      select: { id: true, revision: true, status: true, vendor_id: true, vendor_name_raw: true, invoice_number: true, normalized_invoice_number: true, total_amount: true, currency: true, invoice_date: true, invoice_hash: true, mpo_number: true, customer_po_number: true, document_layout_fingerprint: true, line_items_signature: true },
    });
  }

  // Step 5: Vendor matching (read-only; OCR never creates a Vendor Master row)
  let vendorId: string | undefined;
  try {
    const bankInfo = (ocrResult as any).bank_info || {};
    const vendorResult = await matchOrCreateVendor(ocrResult.vendor_name, {
      beneficiary_name: bankInfo.beneficiary_name || (ocrResult as any).beneficiary_name,
      bank_name: bankInfo.bank_name || (ocrResult as any).bank_name,
      swift_code: bankInfo.swift_code || (ocrResult as any).bank_swift,
      account_number: bankInfo.account_usd || bankInfo.account_number || (ocrResult as any).bank_account,
    });
    vendorId = vendorResult?.vendor_id;
  } catch {
    logger.warn(`[File Watcher] No vendor match for "${ocrResult.vendor_name}"`);
    vendorId = undefined;
  }

  // Unknown suppliers use one system placeholder. Never create a new Vendor
  // Master row from OCR text; the source name stays on vendor_name_raw for
  // Accounting to map later.
  const effectiveVendorId = vendorId || await getUnknownVendorPlaceholder() || undefined;
  const isVendorUnknown = !vendorId;

  // Step 5b: Fuzzy duplicate check — same vendor + amount + invoice date (±3 days).
  // Catches re-ingested PDFs that slip past the number-based duplicate checks above
  // because the invoice number could not be extracted (OCR missed it AND the
  // filename has none). Only run for KNOWN vendors — matching against the UNKNOWN
  // vendor bucket would produce false positives.
  if (effectiveVendorId && !ocrResult.invoice_number && !isVendorUnknown && ocrResult.total_amount > 0 && ocrResult.invoice_date) {
    try {
      const fuzzyDup = await checkDuplicateInvoice(
        '', // no number available — rely on fuzzy vendor/amount/date matching
        effectiveVendorId,
        ocrResult.total_amount,
        new Date(ocrResult.invoice_date)
      );
      if (fuzzyDup.is_duplicate && fuzzyDup.existing_invoice_id) {
        const reason = fuzzyDup.fuzzy_match_details?.match_reason || fuzzyDup.duplicate_type || 'fuzzy match';
        logger.warn(`[File Watcher] Duplicate (${fuzzyDup.duplicate_type}) for ${fileName}${partLabel} → existing ${fuzzyDup.existing_invoice_number}: ${reason}`);
        safeMove(currentProcessingPath, DUPLICATES_DIR);
        await createAuditLog(fuzzyDup.existing_invoice_id, 'WATCHER_DUPLICATE', `Duplicate detected for ${fileName}: ${reason}`);
        await recordWatcherIntakeEvent(runIntakeId, {
          source: 'POWER_AUTOMATE', stage: 'DUPLICATE', status: 'COMPLETED', fileName,
          invoiceId: fuzzyDup.existing_invoice_id,
          metadata: { invoice_number: fuzzyDup.existing_invoice_number, duplicate_type: fuzzyDup.duplicate_type, detail: reason },
        });
        return { fileName, terminalStage: 'DUPLICATE', invoiceId: fuzzyDup.existing_invoice_id, invoiceNumber: fuzzyDup.existing_invoice_number };
      }
    } catch (fuzzyErr) {
      logger.warn(`[File Watcher] Fuzzy duplicate check failed for ${fileName}${partLabel}:`, fuzzyErr);
    }
  }

  const effectiveInvoiceNumber = recoveredInvoiceNumber;

  // Step 6: Build invoice data
  const tier = determineApprovalTier(ocrResult.total_amount || 0);
  const memoParts = [
    ocrResult.brand_code || ocrResult.brand || '',
    ocrResult.season || '',
    ocrResult.order_type || '',
    ocrResult.mpo_number || '',
  ].filter(Boolean);
  const qbMemo = memoParts.length > 0 ? memoParts.join('_') : undefined;

  let brand_tier: BrandTier | undefined;
  if (ocrResult.brand_code && TOP_10_BRANDS[ocrResult.brand_code]) {
    brand_tier = BrandTier.TOP_10;
  } else if (ocrResult.brand && isTop10Brand(ocrResult.brand)) {
    brand_tier = BrandTier.TOP_10;
  } else {
    brand_tier = BrandTier.OTHER;
  }

  // Step 7: Save to database
  let invoiceId: string | null = null;
  const _finalPdfPath: string | null = null;
  try {
    // Parse MPO reference for base MPO, order sequence, and material code
    const headerParsedMpo = ocrResult.mpo_number ? parseMPOReference(ocrResult.mpo_number) : { baseMpo: null, orderSequence: null, materialCode: null };
    // USD-only amounts policy: store the USD settlement in total_amount/currency and
    // keep the original currency/amount/rate in the reference fields.
    const usdNorm = (ocrResult as any)._usdNormalization;
    if (usdNorm && ocrResult.currency && String(ocrResult.currency).toUpperCase() !== 'USD') {
      ocrResult.invoice_currency_original = usdNorm.originalCurrency;
      ocrResult.exchange_rate_to_usd = usdNorm.rateUsed;
      ocrResult.total_amount = usdNorm.usdAmount;
      ocrResult.currency = usdNorm.usdCurrency;
    }
    const baseData: any = {
        invoice_number: effectiveInvoiceNumber,
        revision: replacementParentId ? 1 : (duplicateCandidate ? Number(duplicateCandidate.revision || 1) + 1 : 1),
        ...(replacementParentId
          ? { parent_invoice_id: replacementParentId }
          : (duplicateCandidate ? { parent_invoice_id: duplicateCandidate.id } : {})),
        invoice_date: ocrResult.invoice_date,
        due_date: ocrResult.due_date ? new Date(ocrResult.due_date) : null,
        invoice_received_date: (() => {
          const parsed = provenance.receivedDateTime ? new Date(provenance.receivedDateTime) : null;
          return parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
        })(),
        vendor_id: effectiveVendorId,
        pdf_path: processingPath,
        vendor_name_raw: ocrResult.vendor_name,
        total_amount: ocrResult.total_amount,
        currency: ocrResult.currency,
        invoice_currency_original: ocrResult.invoice_currency_original,
        exchange_rate_to_usd: ocrResult.exchange_rate_to_usd || undefined,
        incoterm: ocrResult.incoterm,
        bank_charges: ocrResult.bank_charges || 0,
        freight_charges: ocrResult.freight_charges || 0,
        additional_charges: ocrResult.additional_charges || 0,
        courier_charges: (ocrResult as any).courier_charges || undefined,
        handling_fee: (ocrResult as any).handling_fee || undefined,
        tt_charge: (ocrResult as any).tt_charge || undefined,
        setup_charge: (ocrResult as any).setup_charge || undefined,
        sample_charge: (ocrResult as any).sample_charge || undefined,
        min_order_charge: (ocrResult as any).min_order_charge || undefined,
        finance_surcharge: (ocrResult as any).finance_surcharge || undefined,
        subtotal: ocrResult.subtotal || undefined,
        tax_amount: (ocrResult as any).tax_amount || undefined,
        discount_amount: (ocrResult as any).discount_amount || undefined,
        ship_to: (ocrResult as any).ship_to || undefined,
        sold_to: (ocrResult as any).sold_to || undefined,
        invoice_type: sanitizeInvoiceType(ocrResult.invoice_type) as any,
        category: sanitizeCategory((ocrResult as any).category) as any,
        invoice_template_type: (ocrResult as any).invoice_template_type as any,
        order_type: ocrResult.order_type as any,
        order_type_detail: (ocrResult as any).order_type === 'OTHER' ? (ocrResult as any).order_type_detail : undefined,
        brand: ocrResult.brand,
        brand_code: ocrResult.brand_code,
        brand_tier: brand_tier,
        season: ocrResult.season,
        qty_shipped: (ocrResult as any).qty_shipped || undefined,
        mpo_number: ocrResult.mpo_number,
        mpo_base_number: headerParsedMpo.baseMpo || undefined,
        mpo_order_sequence: headerParsedMpo.orderSequence || undefined,
        material_code: headerParsedMpo.materialCode || undefined,
        customer_po_number: ocrResult.customer_po_number,
        bill_to_entity: (ocrResult.bill_to_entity || 'MADISON_88_LTD') as any,
        is_handwritten: ocrResult.is_handwritten || false,
        is_urgent: ocrResult.is_urgent || false,
        priority_flag: ocrResult.is_urgent || false,
        priority_pay_date: ocrResult.priority_pay_date ? new Date(ocrResult.priority_pay_date) : null,
        is_duplicate: false,
        duplicate_review_status: duplicateCandidate ? 'PENDING' : 'NOT_REVIEWED',
        duplicate_review_reason: duplicateCandidate ? `Incoming invoice matches ${duplicateCandidate.invoice_number}; Purchasing Coordinator classification required.` : undefined,
        invoice_hash: fileHash,
        normalized_invoice_number: normalizedIncomingReference || undefined,
        ocr_confidence_score: ocrResult.ocr_confidence_score || undefined,
        ocr_raw_data: { ...ocrResult, email_from_address: provenance.fromAddress || undefined, email_to_mailbox: provenance.toMailbox || undefined, email_received_by: provenance.receivedBy || undefined, email_received_date_time: provenance.receivedDateTime || undefined } as any,
        beneficiary_name: (ocrResult as any).bank_info?.beneficiary_name || (ocrResult as any).beneficiary_name || undefined,
        bank_name: (ocrResult as any).bank_info?.bank_name || (ocrResult as any).bank_name || undefined,
        swift_code: (ocrResult as any).bank_info?.swift_code || (ocrResult as any).swift_code || undefined,
        account_number: (ocrResult as any).bank_info?.account_usd || (ocrResult as any).bank_info?.account_number || (ocrResult as any).account_number || (ocrResult as any).bank_account || undefined,
        qb_memo: qbMemo,
        qb_account_class: ocrResult.qb_account_class,
        status: (vendorId ? InvoiceStatus.RECEIVED : InvoiceStatus.EXCEPTION_FLAGGED) as any,
        source: InvoiceSource.MANUAL_UPLOAD as any,
        approval_tier: tier,
        payment_terms: preferExtractedPaymentTerms(ocrResult.payment_terms, await getVendorPaymentTermDefault(vendorId)),
        ...(ocrResult.date_range_start ? { date_range_start: new Date(ocrResult.date_range_start) } : {}),
        ...(ocrResult.date_range_end ? { date_range_end: new Date(ocrResult.date_range_end) } : {}),
    };
    // Add invoice lines from OCR extraction if present
    const ocrLineItems = (ocrResult as any).line_items;
    if (Array.isArray(ocrLineItems) && ocrLineItems.length > 0) {
      baseData.invoice_lines = {
        create: ocrLineItems.map((line: any, index: number) => {
          // Use per-line MPO if present, otherwise fall back to invoice-level MPO
          const lineMpo = line.mpo_number || null;
          const lineParsedMpo = lineMpo ? parseMPOReference(lineMpo) : headerParsedMpo;
          return {
            line_number: Number(line.line_number || index + 1),
            description: line.description || line.material_name || null,
            mpo_base_number: line.mpo_base_number || lineParsedMpo.baseMpo || null,
            mpo_order_sequence: line.mpo_order_sequence || lineParsedMpo.orderSequence || null,
            material_code: line.material_code || line.item_code || lineParsedMpo.materialCode || null,
            material_name: line.material_name || line.description || null,
            quantity: line.quantity != null ? Number(line.quantity) : null,
            unit_price: line.unit_price != null ? Number(line.unit_price) : null,
            line_amount: line.line_amount != null ? Number(line.line_amount) : (line.total_amount != null ? Number(line.total_amount) : null),
            match_status: 'PENDING',
          };
        }),
      };
    }

    // Detect multiple MPOs in a single invoice
    const lineMpos = Array.isArray(ocrLineItems)
      ? [...new Set(ocrLineItems.map((l: any) => l.mpo_number).filter(Boolean))]
      : [];
    const hasMultipleMpos = lineMpos.length > 1;
    if (hasMultipleMpos) {
      logger.info(`[File Watcher] Invoice ${baseData.invoice_number} has multiple MPOs in one invoice: ${lineMpos.join(', ')}`);
    }

    const saved = await createInvoiceOnceByFileHash(baseData, { vendor: true, invoice_lines: true });
    const invoice = saved.invoice;
    if (!saved.created) {
      const reason = saved.duplicateType === 'BUSINESS_KEY'
        ? `Duplicate invoice ${invoice.invoice_number} for the same vendor was already captured; existing record reused.`
        : 'Identical PDF was already captured by another intake worker; existing record reused.';
      safeMove(currentProcessingPath, DUPLICATES_DIR);
      await recordWatcherIntakeEvent(runIntakeId, {
        source: 'POWER_AUTOMATE', stage: 'DUPLICATE', status: 'BLOCKED', fileName,
        invoiceId: invoice.id, error: reason,
        metadata: { duplicate_level: saved.duplicateType || 'FILE_HASH', existing_invoice_id: invoice.id, file_hash: fileHash },
      });
      return { fileName, terminalStage: 'DUPLICATE', invoiceId: invoice.id, invoiceNumber: invoice.invoice_number };
    }
    // Set this immediately after the invoice row is committed. If a later
    // non-critical step fails, the catch block can still reconcile the PDF
    // path instead of moving the file away and leaving a stale processing path
    // in the invoice row (the cause of the blank-PDF incident for 254616).
    invoiceId = invoice.id;
    if (replacementParentId) {
      await supersedeInvoiceForReplacement(replacementParentId, invoice.id, 'file_watcher');
    }
    try {
      await ensureInvoiceBankSnapshot(invoice.id, 'power-automate-watcher');
    } catch (snapshotError) {
      const detail = snapshotError instanceof Error ? snapshotError.message : String(snapshotError);
      logger.error(`[File Watcher] Bank snapshot capture failed for ${invoice.invoice_number}; keeping invoice visible for review: ${detail}`);
      try {
        await prisma.invoice.update({
          where: { id: invoice.id },
          data: { status: InvoiceStatus.EXCEPTION_FLAGGED as any },
        });
        await prisma.exception.create({
          data: {
            invoice_id: invoice.id,
            reason: ExceptionReason.MISSING_BANK_INFO as any,
            detail: `Bank snapshot capture pending; invoice was saved and routed for review. ${detail}`,
          },
        });
      } catch (flagError) {
        logger.warn(`[File Watcher] Could not flag bank snapshot failure for ${invoice.invoice_number}:`, flagError);
      }
    }

    if (duplicateCandidate) {
      await createDuplicateRevisionReviewFromCandidate({
        invoiceId: invoice.id,
        candidateInvoiceId: duplicateCandidate.id,
        incoming: {
          vendor_id: effectiveVendorId,
          invoice_number: ocrResult.invoice_number,
          mpo_number: ocrResult.mpo_number,
          customer_po_number: ocrResult.customer_po_number,
          invoice_date: ocrResult.invoice_date ? new Date(ocrResult.invoice_date) : null,
          total_amount: ocrResult.total_amount,
          currency: ocrResult.currency,
          invoice_hash: fileHash,
          line_items_signature: Array.isArray((ocrResult as any).line_items) ? JSON.stringify((ocrResult as any).line_items) : null,
          document_layout_fingerprint: (ocrResult as any).document_layout_fingerprint || null,
        },
        reason: `Incoming invoice ${ocrResult.invoice_number} resembles ${duplicateCandidate.invoice_number}; Purchasing classification required before approval or payment.`,
      });
      await prisma.invoice.update({ where: { id: invoice.id }, data: { status: InvoiceStatus.EXCEPTION_FLAGGED } });
    }

    logger.info(`[File Watcher] Saved invoice ${invoice.invoice_number} with ${invoice.invoice_lines?.length || 0} line items`);
    await recordWatcherIntakeEvent(runIntakeId, {
      source: 'POWER_AUTOMATE',
      stage: 'CREATED',
      fileName,
      invoiceId: invoice.id,
      metadata: { invoiceNumber: invoice.invoice_number, documentType: ocrResult.document_type, currency: ocrResult.currency, ...provenance },
    });

    // If multiple MPOs in one invoice, add a MULTI_PO_CONSOLIDATED exception for manual review
    if (hasMultipleMpos) {
      // Check if line totals match invoice total
      const lineTotalSum = ocrLineItems.reduce((sum: number, l: any) => sum + (Number(l.total_amount || l.line_amount) || 0), 0);
      const invoiceTotal = Number(ocrResult.total_amount) || 0;
      const totalsMatch = Math.abs(lineTotalSum - invoiceTotal) < 0.01;

      await prisma.exception.create({
        data: {
          invoice_id: invoice.id,
          reason: ExceptionReason.MULTI_PO_CONSOLIDATED as any,
          detail: `Invoice contains ${lineMpos.length} different MPOs: ${lineMpos.join(', ')}. ${totalsMatch ? 'Line totals match invoice total.' : `WARNING: Line totals ($${lineTotalSum.toFixed(2)}) do NOT match invoice total ($${invoiceTotal.toFixed(2)}) — manual review required.`} Each MPO will be exported separately during posting.`,
        },
      });
      logger.info(`[File Watcher] Added MULTI_PO_CONSOLIDATED exception for invoice ${invoice.invoice_number} (totals match: ${totalsMatch})`);
    }

    // Create signature records
    if (ocrResult.signatures && ocrResult.signatures.length > 0) {
      for (const sig of ocrResult.signatures) {
        await prisma.signature.create({
          data: {
            invoice_id: invoice.id,
            signatory_name: sig.signatory_name,
            signed_at: sig.signed_at ? new Date(sig.signed_at) : null,
            signatory_role: sig.signatory_role as any,
            signature_type: (sig.signature_type || SignatureType.DIGITAL) as any,
            ocr_detected: sig.ocr_detected ?? false,
          },
        });
      }
    }

    // For split invoices (multi-invoice PDF), upload the split buffer to Supabase
    // since safeMoveAndUpdatePdfPath is only called for single (non-split) invoices
    if (splitIndex !== undefined) {
      try {
        const splitFileName = `${fileName}.pdf`;
        const storagePath = await uploadToStorage(fileBuffer, splitFileName, 'application/pdf');
        if (storagePath) {
          await prisma.invoice.update({
            where: { id: invoice.id },
            data: { pdf_path: storagePath, raw_file_url: storagePath },
          });
          logger.info(`[File Watcher] Split PDF uploaded to Supabase: ${storagePath}`);
        } else {
          logger.warn(`[File Watcher] Split PDF Supabase upload returned null for ${invoice.invoice_number}`);
        }
      } catch (splitUploadErr) {
        logger.warn(`[File Watcher] Split PDF upload failed for ${invoice.invoice_number}:`, splitUploadErr);
      }
    }

    // Audit log
    await prisma.auditLog.create({
      data: {
        invoice_id: invoice.id,
        action: 'FILE_WATCHER_INTAKE',
        performed_by: 'file_watcher',
        note: `Auto-processed from SFTP incoming folder: ${fileName}${provenance.fromAddress ? `; from ${provenance.fromAddress}` : ''}${provenance.toMailbox ? `; to ${provenance.toMailbox}` : ''}${provenance.receivedBy ? `; receivedBy ${provenance.receivedBy}` : ''}${provenance.receivedDateTime ? `; received ${provenance.receivedDateTime}` : ''}`,
        metadata: {
          source: 'POWER_AUTOMATE_SFTP',
          fileName,
          ...provenance,
        },
      },
    });

    // Create exception when no canonical vendor/alias matched. The supplier
    // text remains on vendor_name_raw and Accounting maps it later.
    if (isVendorUnknown) {
      await prisma.exception.create({
        data: {
          invoice_id: invoice.id,
          reason: ExceptionReason.VENDOR_NOT_FOUND as any,
          detail: `No vendor match found for "${ocrResult.vendor_name}". Manual vendor assignment required.`,
        },
      });
    }

    // Currency policy: non-USD invoices created under 'exception'/'auto' mode
    // carry an explicit exception so accounting reviews the settlement currency
    // before posting. Allowlisted vendors/currencies skip this entirely.
    const currencyPolicy = (ocrResult as any)._currencyPolicy;
    if (currencyPolicy?.needsException) {
      await prisma.exception.create({
        data: {
          invoice_id: invoice.id,
          reason: ExceptionReason.AMOUNT_MISMATCH as any,
          detail: `Non-USD intake (${currencyPolicy.currency}): ${currencyPolicy.reason}. Verify the settlement amount before posting.`,
        },
      });
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: InvoiceStatus.EXCEPTION_FLAGGED as any },
      });
      logger.info(`[File Watcher] Non-USD invoice ${invoice.invoice_number} (${currencyPolicy.currency}) created with currency exception`);
    }

    // Notify coordinator about new invoice
    await inAppNotificationService.create({
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      vendor_name: ocrResult.vendor_name || 'Unknown',
      title: isVendorUnknown ? 'New Invoice Needs Review' : 'New Invoice Received',
      message: isVendorUnknown
        ? `Invoice ${invoice.invoice_number} from "${ocrResult.vendor_name}" was auto-processed via SFTP but vendor could not be matched. Please review and assign the correct vendor.`
        : `Invoice ${invoice.invoice_number} from ${ocrResult.vendor_name} ($${ocrResult.total_amount?.toFixed(2) || '0.00'} ${ocrResult.currency || 'USD'}) was auto-processed via SFTP and is ready for validation.`,
      type: isVendorUnknown ? 'warning' : 'info',
      category: 'upload',
      target_role: UserRole.PURCHASING_COORDINATOR,
    });
    logger.info(`[File Watcher] Notification sent to coordinator for ${invoice.invoice_number}`);

    // Step 8: Auto-trigger validation
    if (vendorId && invoice.status === InvoiceStatus.RECEIVED as any) {
      try {
        const validationResult = await validateInvoice(invoice.id);
        logger.info(
          `[File Watcher] Validation for ${invoice.invoice_number}: ` +
          `${validationResult.passed ? 'PASSED' : 'FAILED'} (${validationResult.exceptions.length} exceptions)`
        );

        if (!validationResult.passed && validationResult.exceptions.length > 0) {
          await safeMoveAndUpdatePdfPath(currentProcessingPath, MANUAL_REVIEW_DIR, invoiceId);
          logger.info(`[File Watcher] ${fileName}${partLabel} → ManualReview (validation exceptions)`);
          return { fileName, terminalStage: 'CREATED', invoiceId: invoice.id, invoiceNumber: invoice.invoice_number };
        }
      } catch (validationError) {
        logger.error(`[File Watcher] Validation failed for ${invoice.invoice_number}${partLabel}:`, validationError);
        // Flag as exception so it's visible in the system, not stuck in RECEIVED
        await prisma.invoice.update({
          where: { id: invoice.id },
          data: { status: InvoiceStatus.EXCEPTION_FLAGGED as any },
        });
        await prisma.exception.create({
          data: {
            invoice_id: invoice.id,
            reason: ExceptionReason.OCR_LOW_CONFIDENCE as any,
            detail: `Validation error during file watcher processing: ${validationError instanceof Error ? validationError.message : String(validationError)}`,
          },
        });
        await safeMoveAndUpdatePdfPath(currentProcessingPath, MANUAL_REVIEW_DIR, invoiceId);
        return { fileName, terminalStage: 'CREATED', invoiceId: invoice.id, invoiceNumber: invoice.invoice_number };
      }
    }

    // No vendor match → ManualReview (but invoice is saved in DB with EXCEPTION_FLAGGED)
    if (isVendorUnknown) {
      await safeMoveAndUpdatePdfPath(currentProcessingPath, MANUAL_REVIEW_DIR, invoiceId);
      logger.info(`[File Watcher] ${fileName}${partLabel} → ManualReview (vendor not found, invoice saved as EXCEPTION_FLAGGED)`);
      return { fileName, terminalStage: 'CREATED', invoiceId: invoice.id, invoiceNumber: invoice.invoice_number };
    }

    // Step 9: Move the processed source. For split invoices the child was
    // already uploaded to storage above; move only the local child here to
    // avoid creating a second storage object. The parent PDF is archived by
    // processFileInternal after all children finish.
    if (splitIndex !== undefined) {
      const finalSplitPath = safeMove(currentProcessingPath, PROCESSED_DIR);
      if (finalSplitPath && invoiceId) {
        const stored = await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { pdf_path: true } });
        if (!stored?.pdf_path || stored.pdf_path === currentProcessingPath) {
          await prisma.invoice.update({ where: { id: invoiceId }, data: { pdf_path: finalSplitPath } });
        }
      }
    } else {
      await safeMoveAndUpdatePdfPath(currentProcessingPath, PROCESSED_DIR, invoiceId);
    }
    logger.info(`[File Watcher] ${fileName}${partLabel} → Processed ✅`);
    return { fileName, terminalStage: 'CREATED', invoiceId: invoice.id, invoiceNumber: invoice.invoice_number };
  } catch (err) {
    logger.error(`[File Watcher] DB save failed for ${fileName}${partLabel}:`, err);
    const detail = err instanceof Error ? err.message : String(err);
    if (invoiceId) {
      // The invoice row may already exist even when a downstream write fails.
      // Always move-and-reconcile the PDF path before returning so the UI can
      // still open the original document and the next recovery scan has a
      // durable reference to it.
      const reconciledPath = await safeMoveAndUpdatePdfPath(currentProcessingPath, FAILED_DIR, invoiceId, fileName);
      if (!reconciledPath) {
        logger.warn(`[File Watcher] Could not move/reconcile source PDF for ${fileName}; retaining current path for retry`);
      }
      await createAuditLog(invoiceId, 'WATCHER_DB_FAILED', `Database save failed for ${fileName}: ${err}`);
      // The invoice row already exists and a CREATED event was emitted. Keep
      // the child classified as created so a non-critical downstream failure
      // cannot make the parent look unsaved.
      return { fileName, terminalStage: 'CREATED', invoiceId, invoiceNumber: effectiveInvoiceNumber, error: detail };
    }
    await createAuditLog(null, 'WATCHER_DB_FAILED', `Database save failed for ${fileName}${partLabel}: ${detail}`);
    await recordWatcherIntakeEvent(runIntakeId, {
      source: 'POWER_AUTOMATE',
      stage: 'FAILED',
      status: 'FAILED',
      fileName,
      error: `Database save failed: ${detail}`,
      metadata: { failure_boundary: 'database_save', split_index: splitIndex ?? null, invoice_number: effectiveInvoiceNumber },
    });
    await alertEmailIntakeFailure({ source: 'Power Automate SFTP intake', fileName, error: `Database save failed: ${detail}` });
    return { fileName, terminalStage: 'FAILED', invoiceNumber: effectiveInvoiceNumber, error: detail };
  }
}

const AUTO_REVIEW_RETRY_DELAY_MS = Math.max(60_000, Number(process.env.INTAKE_REVIEW_RETRY_DELAY_MINUTES || 60) * 60_000);
const MAX_AUTO_REVIEW_RETRIES = Math.max(0, Math.min(3, Number(process.env.INTAKE_REVIEW_RETRY_MAX_ATTEMPTS || 2)));

function isRetryableQueueReason(reason: string): boolean {
  if (!reason) return false;
  if (/shipping|non[- ]invoice|packing|airway|air\s*way\s*bill|delivery|debit\s+note|credit\s+note|document type .*not eligible|currency .*requires manual review|currency blank requires/i.test(reason)) return false;
  return /ocr|confidence|could not be extracted|valid .* amount|provider|timeout|rate limit|429|5\d\d|network|connection|temporary|quota|not a function|undefined is not a function/i.test(reason);
}

function isLikelyInvoiceFilename(fileName: string): boolean {
  // Normalize separators so `Packing_List` / `AWB-123` behave like spaced words.
  const normalized = fileName.replace(/[_-]+/g, ' ');
  if (isObviouslyNonInvoiceFilename(fileName)) return false;
  if (/\b(?:debit|credit)\s+note\b|装箱明细/i.test(normalized)) return false;
  if (NON_INVOICE_HINTS.test(normalized)
    || /\b(?:PL|AWB|BL|DO|ML)\b/i.test(normalized)
    || /artwork|care\s*label|hangtag|barcode|tech\s*pack|trim\s*(?:received|sample)/i.test(normalized)) return false;
  return /invoice|\binv\b|debit|credit|commercial|proforma|sales\s*invoice|\bpi\b|\bci\b|\bsi\b|\bpci\b|bsninv|sic\d|ujdb|ujcr|invp\d|hkws[o0]\d+|ia\d{4,}|sc[-_ ]?\d{4,}/i.test(normalized);
}

function findWatcherFile(fileName: string): string | null {
  for (const directory of [INCOMING_DIR, PROCESSING_DIR, PROCESSED_DIR, FAILED_DIR, MANUAL_REVIEW_DIR, DUPLICATES_DIR]) {
    try {
      if (fs.existsSync(path.join(directory, fileName))) return directory;
    } catch {
      // A missing/unavailable watcher directory is handled as not found.
    }
  }
  return null;
}

function findWatcherPath(fileName: string): string | null {
  for (const directory of [INCOMING_DIR, PROCESSING_DIR, PROCESSED_DIR, FAILED_DIR, MANUAL_REVIEW_DIR, DUPLICATES_DIR]) {
    const candidate = path.join(directory, fileName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // A missing/unavailable directory is handled as not found.
    }
  }
  return null;
}

/**
 * Repair legacy rows whose PDF was moved after a partial intake failure but
 * whose database path still points at processing/. This is idempotent and
 * runs periodically with the watcher, so old records are healed without a
 * manual SQL fix.
 */
async function reconcileStalePdfPaths(): Promise<void> {
  const now = Date.now();
  if (now - lastPdfPathReconcileAt < PDF_PATH_RECONCILE_INTERVAL_MS) return;
  lastPdfPathReconcileAt = now;
  try {
    const invoices = await prisma.invoice.findMany({
      where: { pdf_path: { contains: '/processing/' } },
      select: { id: true, invoice_number: true, pdf_path: true, raw_file_url: true },
      take: 200,
    });
    for (const invoice of invoices) {
      if (!invoice.pdf_path || fs.existsSync(invoice.pdf_path)) continue;
      const recoveredPath = findWatcherPath(path.basename(invoice.pdf_path));
      if (!recoveredPath || recoveredPath === invoice.pdf_path) continue;
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          pdf_path: recoveredPath,
          ...(invoice.raw_file_url === invoice.pdf_path || !invoice.raw_file_url ? { raw_file_url: recoveredPath } : {}),
        },
      });
      await createAuditLog(invoice.id, 'PDF_PATH_RECONCILED', `Recovered PDF reference from ${invoice.pdf_path} to ${recoveredPath}`);
      logger.info(`[File Watcher] Reconciled stale PDF path for ${invoice.invoice_number || invoice.id}: ${recoveredPath}`);
    }
  } catch (error) {
    logger.warn('[File Watcher] Stale PDF path reconciliation failed:', error);
  }
}

/**
 * Detect the historical failure mode where the watcher recorded UPLOADED but
 * never emitted OCR/REVIEW/CREATED/FAILED. If the source file is still local,
 * the normal queue can recover it; if it is gone, create one durable failure
 * event so it cannot silently disappear again. This is intentionally an audit
 * and alert path, not an automatic invoice creator.
 */
async function auditUploadOnlyIntake(): Promise<void> {
  const now = Date.now();
  if (now - lastUploadOnlyAuditAt < UPLOAD_ONLY_AUDIT_INTERVAL_MS) return;
  lastUploadOnlyAuditAt = now;

  try {
    const events = await prisma.emailIntakeEvent.findMany({
      where: {
        source: 'POWER_AUTOMATE',
        created_at: { gte: new Date(now - UPLOAD_ONLY_LOOKBACK_MS) },
        stage: { in: ['UPLOADED', 'EXTRACTED', 'REVIEW_REQUIRED', 'PDF_REPLACED', 'DUPLICATE', 'CREATED', 'FAILED', 'RETRY_QUEUED'] },
      },
      select: { file_name: true, stage: true, created_at: true, message_id: true, metadata: true },
      orderBy: { created_at: 'asc' },
    }) as IntakeEventSummary[];

    const latestUploads = new Map<string, { uploadedAt: Date; intakeId?: string }>();
    for (const event of events) {
      if (event.stage !== 'UPLOADED' || !event.file_name) continue;
      const previous = latestUploads.get(event.file_name);
      if (!previous || event.created_at > previous.uploadedAt) {
        latestUploads.set(event.file_name, { uploadedAt: event.created_at, intakeId: eventIntakeId(event) });
      }
    }

    for (const [fileName, upload] of latestUploads) {
      const { uploadedAt, intakeId } = upload;
      if (now - uploadedAt.getTime() < UPLOAD_ONLY_MIN_AGE_MS) continue;
      if (hasUploadCompletionEvent(fileName, uploadedAt, events, intakeId)) continue;

      const location = findWatcherFile(fileName);
      // Files still in incoming/processing are handled by the normal poll and
      // stale-file recovery. Do not race the active pipeline here.
      if (location === INCOMING_DIR || location === PROCESSING_DIR) continue;

      const reason = location
        ? `Upload event has no subsequent intake completion event; file is parked in ${location}.`
        : 'Upload event has no subsequent intake completion event and the source file is no longer in the watcher folders.';
      await createAuditLog(null, 'WATCHER_UPLOAD_ONLY', `${fileName}: ${reason}`);
      await recordEmailIntakeEvent({
        source: 'POWER_AUTOMATE',
        stage: 'FAILED',
        status: 'FAILED',
        fileName,
        messageId: intakeId,
        error: `Upload-only intake recovery required: ${reason}`,
        metadata: {
          upload_only_intake: true,
          recovery_required: true,
          uploaded_at: uploadedAt.toISOString(),
          watcher_location: location,
          ...(intakeId ? { intake_id: intakeId } : {}),
        },
      });
      logger.error(`[File Watcher] ${fileName}: ${reason}`);
    }
  } catch (error) {
    logger.warn('[File Watcher] Upload-only intake audit failed:', error);
  }
}

/**
 * Retry only failed/ambiguous files that may recover with another OCR/AI pass.
 * Non-invoice documents and non-USD documents stay parked permanently for
 * Accounting review and are never churned through the AI providers.
 */
async function queueRetryableFiles(): Promise<void> {
  if (MAX_AUTO_REVIEW_RETRIES <= 0) return;
  const queues = [
    { directory: MANUAL_REVIEW_DIR, stages: ['REVIEW_REQUIRED'] },
    { directory: FAILED_DIR, stages: ['FAILED'] },
  ];
  let queued = 0;

  for (const queue of queues) {
    if (queued >= 10 || !fs.existsSync(queue.directory)) continue;
    let files: string[];
    try { files = fs.readdirSync(queue.directory).filter(isSupportedWatcherFile); } catch { continue; }

    for (const fileName of files) {
      if (queued >= 10) break;
      const filePath = path.join(queue.directory, fileName);
      let stat: fs.Stats;
      try { stat = fs.statSync(filePath); } catch { continue; }
      if (!stat.isFile() || Date.now() - stat.mtimeMs < AUTO_REVIEW_RETRY_DELAY_MS) continue;

      if (!isLikelyInvoiceFilename(fileName)) continue;

      const latest = await prisma.emailIntakeEvent.findFirst({
        where: { source: 'POWER_AUTOMATE', file_name: fileName },
        orderBy: { created_at: 'desc' },
        select: { stage: true, error: true, created_at: true, message_id: true, metadata: true },
      });
      if (latest?.stage === 'CREATED') continue;
      const latestMetadata = latest?.metadata && typeof latest.metadata === 'object'
        ? latest.metadata as Record<string, unknown>
        : {};
      const latestReason = String(latest?.error || latestMetadata.reason || '');
      if (latestReason && !isRetryableQueueReason(latestReason)) continue;

      const retryCount = await prisma.emailIntakeEvent.count({
        where: { source: 'POWER_AUTOMATE', file_name: fileName, stage: 'RETRY_QUEUED' as any },
      });
      if (retryCount >= MAX_AUTO_REVIEW_RETRIES) continue;

      const targetPath = path.join(INCOMING_DIR, fileName);
      if (fs.existsSync(targetPath)) continue;
      try {
        fs.renameSync(filePath, targetPath);
        const retryReason = latest?.error || 'Legacy invoice-like queue file without a completed intake event';
        // Older watcher events may not have a message/intake ID. Give the
        // retry a stable key so the monitor can collapse repeated attempts;
        // the new file run still performs the normal exact-file duplicate gate.
        const retryIntakeId = String(latest?.message_id || latestMetadata.intake_id || `watcher:${crypto.createHash('sha256').update(fileName).digest('hex').slice(0, 32)}`);
        await recordEmailIntakeEvent({
          source: 'POWER_AUTOMATE', stage: 'RETRY_QUEUED', messageId: retryIntakeId, fileName,
          metadata: { retry_count: retryCount + 1, reason: retryReason, from: queue.directory, intake_id: retryIntakeId },
        });
        await createAuditLog(null, 'WATCHER_RETRY_QUEUED', `${fileName}: queued for OCR/AI retry ${retryCount + 1}/${MAX_AUTO_REVIEW_RETRIES}`);
        queued += 1;
        logger.info(`[File Watcher] Queued ${fileName} for OCR/AI retry ${retryCount + 1}/${MAX_AUTO_REVIEW_RETRIES}`);
      } catch (error) {
        logger.warn(`[File Watcher] Could not queue ${fileName} for retry:`, error);
      }
    }
  }
}

/**
 * Poll cycle: scan incoming directory for new PDFs.
 */
async function pollIncomingDirectory(): Promise<void> {
  if (isProcessing) return;
  isProcessing = true;

  try {
    // Recover stuck files from processing/ (files older than 10 minutes)
    recoverStuckFilesPeriodic();
    await auditUploadOnlyIntake();
    await reconcileStalePdfPaths();
    await queueRetryableFiles();

    if (!fs.existsSync(INCOMING_DIR)) {
      return;
    }

    const files = fs.readdirSync(INCOMING_DIR);
    const supportedFiles = files.filter(
      (f) => isSupportedWatcherFile(f) && !processedFiles.has(f)
    );
    // Clear invoice-like filenames first so a large queue of supplier files is
    // not held behind unrelated offers, packing lists, or other support docs.
    supportedFiles.sort((left, right) => Number(isLikelyInvoiceFilename(right)) - Number(isLikelyInvoiceFilename(left)));

    if (supportedFiles.length === 0) return;

    logger.info(`[File Watcher] Found ${supportedFiles.length} new supported document(s) in ${INCOMING_DIR}`);

    for (const fileName of supportedFiles) {
      const filePath = path.join(INCOMING_DIR, fileName);

      // Skip directories
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }

      // Mark as processed to avoid reprocessing
      processedFiles.add(fileName);

      try {
        await processFile(filePath, fileName, readIntakeSidecar(filePath, fileName));
      } catch (err) {
        logger.error(`[File Watcher] Unhandled error for ${fileName}:`, err);
      } finally {
        // The file is normally moved out of incoming during processing. Remove
        // the transient guard so a later email using the same supplier filename
        // is not skipped forever. If moving failed, the next poll may retry it.
        processedFiles.delete(fileName);
      }
    }

    // Clean up processed set periodically (keep last 200 entries)
    if (processedFiles.size > 200) {
      const toRemove = Array.from(processedFiles).slice(0, 100);
      for (const f of toRemove) processedFiles.delete(f);
    }
  } catch (err) {
    logger.error('[File Watcher] Poll cycle error:', err);
  } finally {
    isProcessing = false;
  }
}

/**
 * Safely move a file to a target directory, handling name collisions.
 * Returns the final target path, or null if the move failed.
 */
function safeMove(sourcePath: string, targetDir: string): string | null {
  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const fileName = path.basename(sourcePath);
    let targetPath = path.join(targetDir, fileName);

    // Handle name collision by appending timestamp
    if (fs.existsSync(targetPath)) {
      const ext = path.extname(fileName);
      const base = path.basename(fileName, ext);
      targetPath = path.join(targetDir, `${base}_${Date.now()}${ext}`);
    }

    fs.renameSync(sourcePath, targetPath);
    return targetPath;
  } catch (err) {
    logger.error(`[File Watcher] Failed to move ${sourcePath} → ${targetDir}:`, err);
    return null;
  }
}

/**
 * Move a file and update the invoice's pdf_path with the final destination.
 * Also uploads the PDF to Supabase Storage so it's accessible from the dashboard.
 */
async function safeMoveAndUpdatePdfPath(
  sourcePath: string,
  targetDir: string,
  invoiceId: string | null,
  fileName?: string
): Promise<string | null> {
  const finalPath = safeMove(sourcePath, targetDir);
  if (finalPath && invoiceId) {
    // Upload to Supabase Storage (best-effort — don't fail if upload fails)
    try {
      const fileBuffer = fs.readFileSync(finalPath);
      const baseName = fileName || path.basename(finalPath);
      const storagePath = await uploadToStorage(fileBuffer, baseName, watcherContentType(baseName) || 'application/octet-stream');
      if (storagePath) {
        // Save both Supabase storage path and raw_file_url
        await prisma.invoice.update({
          where: { id: invoiceId },
          data: { pdf_path: storagePath, raw_file_url: storagePath },
        });
        logger.info(`[File Watcher] PDF uploaded to Supabase storage: ${storagePath}`);
      } else {
        // Upload failed — keep local path
        await prisma.invoice.update({
          where: { id: invoiceId },
          data: { pdf_path: finalPath },
        });
      }
    } catch (err) {
      logger.warn(`[File Watcher] Supabase upload failed, keeping local path for invoice ${invoiceId}:`, err);
      try {
        await prisma.invoice.update({
          where: { id: invoiceId },
          data: { pdf_path: finalPath },
        });
      } catch (updateErr) {
        logger.warn(`[File Watcher] Failed to update pdf_path for invoice ${invoiceId}:`, updateErr);
      }
    }
  }
  return finalPath;
}

/**
 * Create audit log entry (best-effort).
 */
async function createAuditLog(invoiceId: string | null, action: string, note: string): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        invoice_id: invoiceId as any,
        action,
        performed_by: 'file_watcher',
        note,
      },
    });
  } catch {
    // Non-critical
  }
}

/**
 * Start the local file watcher.
 * Polls the incoming directory every `intervalSeconds` (default 30).
 */
export async function startFileWatcher(intervalSeconds: number = 30): Promise<void> {
  logger.info(`[File Watcher] Starting with ${intervalSeconds}s poll interval`);
  logger.info(`[File Watcher] Incoming dir: ${INCOMING_DIR}`);

  ensureDirectories();

  // Recover any stuck files from processing/ before starting
  recoverStuckFiles();

  // Initial poll after 5 seconds
  setTimeout(async () => {
    await pollIncomingDirectory();
  }, 5_000);

  // Set up recurring poll
  watcherInterval = setInterval(async () => {
    await pollIncomingDirectory();
  }, intervalSeconds * 1000);
}

/**
 * Stop the file watcher.
 */
export function stopFileWatcher(): void {
  if (watcherInterval) {
    clearInterval(watcherInterval);
    watcherInterval = null;
    logger.info('[File Watcher] Stopped');
  }
}

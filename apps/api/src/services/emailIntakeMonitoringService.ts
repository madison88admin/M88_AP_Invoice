import { UserRole, InvoiceType, InvoiceStatus } from '@ap-invoice/shared';
import prisma from '../config/database';
import { logger } from '../utils/logger';
import { inAppNotificationService } from './inAppNotificationService';
import fs from 'fs';
import crypto from 'crypto';
import { createInvoiceOnceByFileHash } from './exactFileIntakeService';
import { getPayableBlockReason, hasStrongInvoiceEvidence } from './payableDocumentGuard';

export type EmailIntakeStage =
  | 'POLL_SUCCESS'
  | 'POLL_FAILED'
  | 'RECEIVED'
  | 'ATTACHMENT_DETECTED'
  | 'UPLOADED'
  | 'EXTRACTED'
  | 'RETRY_ATTEMPT'
  | 'RETRY_QUEUED'
  | 'RECOVERY_REQUIRED'
  | 'REVIEW_REQUIRED'
  | 'PDF_REPLACED'
  | 'DUPLICATE'
  | 'CREATED'
  | 'SPLIT_COMPLETED'
  | 'FAILED';

type IntakeEventInput = {
  source: 'GRAPH' | 'POWER_AUTOMATE' | 'SHAREPOINT' | 'MANUAL_UPLOAD' | string;
  stage: EmailIntakeStage;
  /** REVIEW_REQUIRED and BLOCKED are terminal routing outcomes, not system failures. */
  status?: 'SUCCESS' | 'COMPLETED' | 'REVIEW_REQUIRED' | 'FAILED' | 'BLOCKED';
  mailbox?: string;
  messageId?: string;
  attachmentId?: string;
  fileName?: string;
  invoiceId?: string;
  error?: string;
  metadata?: Record<string, unknown>;
};

export type IntakeReviewRecordInput = {
  intakeId?: string;
  source: string;
  messageId?: string;
  attachmentId?: string;
  fileName?: string;
  storagePath?: string;
  documentType?: string;
  invoiceNumber?: string;
  reason: string;
  metadata?: Record<string, unknown>;
};

export type IntakeRecoveryCaseInput = {
  intakeId: string;
  source: string;
  messageId?: string;
  attachmentId?: string;
  fileName?: string;
  storagePath?: string;
  reason: string;
  metadata?: Record<string, unknown>;
};

/**
 * Decide whether a REVIEW_REQUIRED attachment should also be searchable in the
 * Invoice Repository.  Explicit non-invoices stay in Intake Review.  For an
 * UNKNOWN/OTHER classification, a narrow evidence fallback is allowed when
 * OCR extracted all core invoice fields and the filename/header is invoice-like.
 * The resulting row is still EXCEPTION_FLAGGED and cannot be paid or posted
 * until a reviewer resolves it.
 */
export function isInvoiceReviewCandidate(metadata: Record<string, unknown> = {}): boolean {
  const classification = metadata.document_classification && typeof metadata.document_classification === 'object'
    ? metadata.document_classification as Record<string, unknown> : {};
  if (metadata.suppressed_before_ocr === true) return false;
  const guardInput = {
    document_type: typeof metadata.document_type === 'string' ? metadata.document_type : undefined,
    source_document_type: typeof metadata.source_document_type === 'string' ? metadata.source_document_type : undefined,
    invoice_type: typeof metadata.invoice_type === 'string' ? metadata.invoice_type : undefined,
    document_classification: Object.keys(classification).length > 0 ? classification as any : undefined,
    raw_text: typeof metadata.raw_text === 'string' ? metadata.raw_text : undefined,
    fileName: typeof metadata.file_name === 'string' ? metadata.file_name : undefined,
    invoice_number: typeof metadata.invoice_number === 'string' ? metadata.invoice_number : undefined,
    vendor_name: typeof metadata.vendor_name === 'string' ? metadata.vendor_name : undefined,
    total_amount: metadata.total_amount ?? metadata.amount,
    currency: typeof metadata.currency === 'string' ? metadata.currency : undefined,
    invoice_date: typeof metadata.invoice_date === 'string' ? metadata.invoice_date : undefined,
  };
  const blocked = getPayableBlockReason(guardInput);
  const type = String(classification.document_type || metadata.source_document_type
    || metadata.document_type || metadata.invoice_type || '').trim().toUpperCase().replace(/[ -]+/g, '_');
  const positiveType = new Set([
    'INVOICE', 'PROFORMA', 'PRO_FORMA', 'PROFORMA_INVOICE', 'COMMERCIAL',
    'COMMERCIAL_INVOICE', 'SALES', 'SALES_INVOICE', 'TAX_INVOICE', 'FAKTUR_PAJAK',
    'PREPAID', 'PREPAID_INVOICE', 'PROTO_SAMPLE', 'PROTO_SAMPLE_INVOICE',
  ]).has(type);
  const unknownLike = !type || type === 'UNKNOWN' || type === 'OTHER';
  const evidenceFallback = unknownLike && hasStrongInvoiceEvidence({
    ...guardInput,
    fileName: typeof metadata.file_name === 'string' ? metadata.file_name : undefined,
  });
  // A false payable_candidate is authoritative for an explicitly classified
  // document. For UNKNOWN/OTHER, it means the classifier did not find a
  // heading; strong invoice evidence can safely route it to exception review.
  if (metadata.payable_candidate === false && !evidenceFallback) return false;
  if (classification.payable_candidate === false && !evidenceFallback) return false;
  if (blocked && !evidenceFallback) return false;
  return positiveType || evidenceFallback;
}

/**
 * Materialize a positively identified invoice needing review as a repository record.
 * Review records deliberately use EXCEPTION_FLAGGED and a review workflow
 * status, so they are searchable in Invoice Repository but cannot be posted
 * or selected for payment until a reviewer resolves them.
 */
async function createReviewInvoiceRecord(input: {
  source: string;
  intakeId: string;
  messageId?: string;
  attachmentId?: string;
  fileName?: string;
  storagePath: string;
  reason: string;
  metadata?: Record<string, unknown>;
}): Promise<{ id: string } | null> {
  if (!isInvoiceReviewCandidate(input.metadata)) return null;
  try {
    const unknownVendor = await prisma.vendor.findFirst({
      where: { name: 'UNKNOWN VENDOR' },
      select: { id: true },
    });
    if (!unknownVendor?.id) {
      logger.warn('[EmailIntakeMonitor] UNKNOWN VENDOR placeholder is missing; review row not materialized');
      return null;
    }

    const metadata = input.metadata || {};
    const identityFilters = [
      ...(input.attachmentId ? [{ source_attachment_id: input.attachmentId }] : []),
      { pdf_path: input.storagePath },
      { raw_file_url: input.storagePath },
      ...(!input.attachmentId && input.messageId ? [{ source_message_id: input.messageId }] : []),
    ];
    const existing = await prisma.invoice.findFirst({
      where: { OR: identityFilters },
      select: { id: true },
    });
    if (existing) return existing;

    let fileHash = String(metadata.attachment_file_hash || metadata.file_hash || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(fileHash)) {
      fileHash = '';
      if (fs.existsSync(input.storagePath) && fs.statSync(input.storagePath).isFile()) {
        const hash = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(input.storagePath)) hash.update(chunk);
        fileHash = hash.digest('hex');
      }
    }
    if (!fileHash) {
      logger.warn('[EmailIntakeMonitor] Content hash unavailable; attachment retained in Intake Review only');
      return null;
    }

    const rawType = String(metadata.invoice_type || metadata.document_type || '').toUpperCase();
    const evidenceFallback = hasStrongInvoiceEvidence({
      document_type: typeof metadata.document_type === 'string' ? metadata.document_type : undefined,
      source_document_type: typeof metadata.source_document_type === 'string' ? metadata.source_document_type : undefined,
      invoice_type: typeof metadata.invoice_type === 'string' ? metadata.invoice_type : undefined,
      document_classification: typeof metadata.document_classification === 'object' && metadata.document_classification
        ? metadata.document_classification as any : undefined,
      raw_text: typeof metadata.raw_text === 'string' ? metadata.raw_text : undefined,
      fileName: input.fileName,
      invoice_number: typeof metadata.invoice_number === 'string' ? metadata.invoice_number : undefined,
      vendor_name: typeof metadata.vendor_name === 'string' ? metadata.vendor_name : undefined,
      total_amount: metadata.total_amount ?? metadata.amount,
      currency: typeof metadata.currency === 'string' ? metadata.currency : undefined,
      invoice_date: typeof metadata.invoice_date === 'string' ? metadata.invoice_date : undefined,
    });
    const invoiceType = (Object.values(InvoiceType) as string[]).includes(rawType)
      ? rawType as InvoiceType
      : InvoiceType.INVOICE;
    const invoiceNumber = String(metadata.invoice_number || '').trim();
    // A synthetic REVIEW-* value is an intake case identifier, not an invoice
    // number. Keep attachments without a usable invoice number in Intake Review
    // so they remain discoverable by filename/intake ID without polluting the
    // Invoice Repository or appearing to be payable invoices.
    if (!invoiceNumber || /^REVIEW(?:[-_ ]|$)/i.test(invoiceNumber)) {
      logger.warn(`[EmailIntakeMonitor] Invoice number unavailable; kept in Intake Review only (intake ${input.intakeId})`);
      return null;
    }
    const vendorName = String(metadata.vendor_name || metadata.vendor_name_raw || '').trim()
      || 'UNKNOWN VENDOR';
    const parsedAmount = Number(metadata.amount ?? metadata.total_amount);
    const totalAmount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;
    const currency = String(metadata.currency || 'USD').trim().toUpperCase() || 'USD';
    const lowerType = rawType.toLowerCase();
    const workflowStatus = lowerType.includes('proforma')
      ? 'PROFORMA_REVIEW'
      : ['statement', 'debit_note', 'credit_note'].some((value) => lowerType.includes(value))
        ? 'NON_PAYABLE_REVIEW'
        : 'PURCHASING_REVIEW';
    // The intake channel (GRAPH/POWER_AUTOMATE/SHAREPOINT) is retained in
    // the review metadata, while Invoice.source must stay within the Prisma
    // InvoiceSource enum.
    const invoiceSource = ['EMAIL', 'MANUAL_UPLOAD', 'PORTAL'].includes(String(input.source).toUpperCase())
      ? String(input.source).toUpperCase()
      : 'EMAIL';
    const retentionUntil = new Date();
    retentionUntil.setFullYear(retentionUntil.getFullYear() + 7);
    const extractedDate = metadata.invoice_date ? new Date(String(metadata.invoice_date)) : null;
    const invoiceDate = extractedDate && !Number.isNaN(extractedDate.getTime()) ? extractedDate : null;

    const originalClassification = metadata.document_classification;
    const normalizedClassification = evidenceFallback
      ? {
          ...(typeof originalClassification === 'object' && originalClassification ? originalClassification as any : {}),
          document_type: 'INVOICE',
          payable_candidate: true,
          confidence: Math.max(Number((originalClassification as any)?.confidence || metadata.confidence || 0), 0.60),
          reasons: [
            ...((originalClassification as any)?.reasons || []),
            'Strong invoice evidence fallback: core AP fields plus invoice-like filename/header',
          ],
        }
      : originalClassification;
    const saved = await createInvoiceOnceByFileHash({
        invoice_number: invoiceNumber,
        vendor_id: unknownVendor.id,
        vendor_name_raw: vendorName,
        total_amount: totalAmount,
        currency,
        invoice_type: invoiceType,
        status: InvoiceStatus.EXCEPTION_FLAGGED,
        workflow_status: workflowStatus,
        source: invoiceSource as any,
        source_document_type: evidenceFallback ? 'INVOICE' : (rawType || null),
        invoice_hash: fileHash,
        source_message_id: input.messageId || input.intakeId,
        source_attachment_id: input.attachmentId || null,
        source_received_at: new Date(),
        pdf_path: input.storagePath,
        raw_file_url: input.storagePath,
        payment_terms: typeof metadata.payment_terms === 'string' ? metadata.payment_terms : null,
        invoice_date: invoiceDate,
        mpo_number: typeof metadata.mpo_number === 'string' ? metadata.mpo_number : null,
        customer_po_number: typeof metadata.customer_po_number === 'string' ? metadata.customer_po_number : null,
        ocr_confidence_score: Number.isFinite(Number(metadata.confidence)) ? Number(metadata.confidence) : null,
        ocr_raw_data: {
          review_required: true,
          ocr_score_method: metadata.ocr_score_method || 'legacy_or_unspecified',
          attachment_file_hash: fileHash,
          intake_id: input.intakeId,
          reason: input.reason,
          ...(metadata as any),
          ...(evidenceFallback ? {
            original_invoice_type: rawType || 'UNKNOWN',
            original_document_classification: originalClassification || null,
            document_classification: normalizedClassification,
            classification_fallback: 'STRONG_INVOICE_EVIDENCE',
          } : {}),
        },
        retention_until: retentionUntil,
      } as any);
    return { id: saved.invoice.id };
  } catch (error) {
    logger.error('[EmailIntakeMonitor] Failed to materialize review invoice:', error);
    return null;
  }
}

/** Backfill historical terminal review events that already have a PDF path. */
export async function backfillReviewInvoiceRecords(limit = 500): Promise<{ scanned: number; materialized: number }> {
  const events = await prisma.emailIntakeEvent.findMany({
    where: { stage: 'REVIEW_REQUIRED', status: 'REVIEW_REQUIRED', invoice_id: null },
    orderBy: { created_at: 'asc' },
    take: Math.max(1, Math.min(limit, 2000)),
  });
  let materialized = 0;
  for (const event of events) {
    const metadata = (event.metadata && typeof event.metadata === 'object' ? event.metadata : {}) as Record<string, unknown>;
    const storagePath = typeof metadata.storage_path === 'string' ? metadata.storage_path : undefined;
    if (!storagePath) continue;
    const reviewInvoice = await createReviewInvoiceRecord({
      source: event.source,
      intakeId: event.intake_id || event.message_id || event.id,
      messageId: event.message_id || undefined,
      attachmentId: event.attachment_id || undefined,
      fileName: event.file_name || undefined,
      storagePath,
      reason: event.error || 'Manual review required',
      metadata: { ...metadata, file_name: event.file_name || '' },
    });
    if (reviewInvoice?.id) {
      await prisma.emailIntakeEvent.update({
        where: { id: event.id },
        data: { invoice_id: reviewInvoice.id, metadata: { ...metadata, review_invoice_id: reviewInvoice.id, review_record: true } as any },
      });
      materialized += 1;
    }
  }
  return { scanned: events.length, materialized };
}

export async function recordIntakeRecoveryCase(input: IntakeRecoveryCaseInput): Promise<void> {
  try {
    const metadataJson = JSON.stringify(input.metadata || {});
    await prisma.$executeRawUnsafe(
      `INSERT INTO "APInvoice_IntakeRecoveryCase" (id, intake_id, source, message_id, attachment_id, file_name, storage_path, status, reason, last_error, metadata, created_at, updated_at)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, 'SOURCE_RECOVERY_REQUIRED', $7, $7, $8::jsonb, NOW(), NOW())
       ON CONFLICT (intake_id) DO UPDATE SET source=EXCLUDED.source, message_id=EXCLUDED.message_id, attachment_id=EXCLUDED.attachment_id, file_name=EXCLUDED.file_name, storage_path=EXCLUDED.storage_path, status='SOURCE_RECOVERY_REQUIRED', reason=EXCLUDED.reason, last_error=EXCLUDED.last_error, metadata=EXCLUDED.metadata, updated_at=NOW()`,
      input.intakeId,
      input.source,
      input.messageId || null,
      input.attachmentId || null,
      input.fileName || '',
      input.storagePath || null,
      input.reason.slice(0, 2000),
      metadataJson,
    );
  } catch (error) {
    logger.error('[EmailIntakeMonitor] Failed to persist recovery case:', error);
  }
}

/**
 * Persist a searchable review record even when the attachment is deliberately
 * not converted into a payable Invoice row (for example a pro-forma, debit
 * note, statement, or an incomplete OCR result).
 */
export async function recordIntakeReviewRecord(input: IntakeReviewRecordInput): Promise<void> {
  try {
    const reviewModel = (prisma as any).intakeReviewRecord;
    if (!reviewModel?.upsert) return;
    const intakeId = input.intakeId || input.messageId || input.attachmentId || `manual-${Date.now()}`;
    const fileName = input.fileName || '';
    const documentType = input.metadata?.suppressed_before_ocr === true
      ? 'NON_INVOICE' : input.documentType || null;
    await reviewModel.upsert({
      where: { intake_id_file_name: { intake_id: intakeId, file_name: fileName } },
      create: {
        intake_id: intakeId,
        source: input.source,
        message_id: input.messageId || null,
        attachment_id: input.attachmentId || null,
        file_name: fileName,
        storage_path: input.storagePath || null,
        document_type: documentType,
        invoice_number: input.invoiceNumber || null,
        reason: input.reason.slice(0, 2000),
        status: 'OPEN',
        metadata: input.metadata as any,
      },
      update: {
        source: input.source,
        message_id: input.messageId || null,
        attachment_id: input.attachmentId || null,
        storage_path: input.storagePath || null,
        document_type: documentType,
        invoice_number: input.invoiceNumber || null,
        reason: input.reason.slice(0, 2000),
        metadata: input.metadata as any,
        status: 'OPEN',
        reviewed_by: null,
        reviewed_at: null,
      },
    });
  } catch (error) {
    // Review persistence is best-effort and must never block intake.
    logger.error('[EmailIntakeMonitor] Failed to persist review record:', error);
  }
}

export async function recordEmailIntakeEvent(input: IntakeEventInput): Promise<void> {
  try {
    const event = await prisma.emailIntakeEvent.create({
      data: {
        source: input.source,
        intake_id: typeof input.metadata?.intake_id === 'string'
          ? input.metadata.intake_id
          : input.messageId,
        stage: input.stage,
        status: input.status || (
          input.stage === 'FAILED' || input.stage === 'POLL_FAILED'
            ? 'FAILED'
            : input.stage === 'REVIEW_REQUIRED'
              ? 'REVIEW_REQUIRED'
              : 'SUCCESS'
        ),
        mailbox: input.mailbox,
        message_id: input.messageId,
        attachment_id: input.attachmentId,
        file_name: input.fileName,
        invoice_id: input.invoiceId,
        error: input.error?.slice(0, 2000),
        metadata: input.metadata as any,
      } as any,
    });
    if (input.stage === 'REVIEW_REQUIRED') {
      await recordIntakeReviewRecord({
        intakeId: typeof input.metadata?.intake_id === 'string' ? input.metadata.intake_id : input.messageId,
        source: input.source,
        messageId: input.messageId,
        attachmentId: input.attachmentId,
        fileName: input.fileName,
        storagePath: typeof input.metadata?.storage_path === 'string' ? input.metadata.storage_path : undefined,
        documentType: typeof input.metadata?.invoice_type === 'string'
          ? input.metadata.invoice_type
          : typeof input.metadata?.document_type === 'string' ? input.metadata.document_type : undefined,
        invoiceNumber: typeof input.metadata?.invoice_number === 'string' ? input.metadata.invoice_number : undefined,
        reason: input.error || 'Manual review required',
        metadata: { ...(input.metadata || {}), file_name: input.fileName || '' },
      });

      // Only invoice candidates get a repository review row. Suppressed,
      // non-payable, and unclassified attachments remain in Intake Review;
      // having a stored PDF must never turn them into synthetic invoices.
      const storagePath = typeof input.metadata?.storage_path === 'string'
        ? input.metadata.storage_path
        : undefined;
      if (!input.invoiceId && storagePath) {
        const reviewInvoice = await createReviewInvoiceRecord({
          source: input.source,
          intakeId: typeof input.metadata?.intake_id === 'string' ? input.metadata.intake_id : (input.messageId || `review-${event.id}`),
          messageId: input.messageId,
          attachmentId: input.attachmentId,
          fileName: input.fileName,
          storagePath,
          reason: input.error || 'Manual review required',
          metadata: { ...(input.metadata || {}), file_name: input.fileName || '' },
        });
        if (reviewInvoice?.id) {
          await prisma.emailIntakeEvent.update({
            where: { id: event.id },
            data: {
              invoice_id: reviewInvoice.id,
              metadata: { ...(input.metadata || {}), review_invoice_id: reviewInvoice.id, review_record: true } as any,
            } as any,
          });
        }
      }
    }
  } catch (error) {
    // Monitoring must never block invoice intake.
    logger.error('[EmailIntakeMonitor] Failed to persist event:', error);
  }
}

async function sendOperationalAlert(title: string, message: string): Promise<void> {
  try {
    const recent = await prisma.notification.findFirst({
      where: {
        title,
        category: 'upload',
        created_at: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    if (recent) return;

    await Promise.all([
      inAppNotificationService.create({ title, message, type: 'error', category: 'upload', target_role: UserRole.IT_ADMIN }),
      inAppNotificationService.create({ title, message, type: 'error', category: 'upload', target_role: UserRole.PURCHASING_MANAGER }),
    ]);
  } catch (error) {
    // Alert persistence is best-effort and must not stop invoice intake.
    logger.error('[EmailIntakeMonitor] Failed to create operational alert:', error);
  }
}

export async function alertEmailIntakeFailure(input: { source: string; fileName?: string; error: string }): Promise<void> {
  await sendOperationalAlert(
    'Invoice intake failed',
    `${input.source}${input.fileName ? ` · ${input.fileName}` : ''}: ${input.error}`,
  );
}

export async function checkEmailPollHealth(): Promise<void> {
  const thresholdMinutes = Math.max(10, Number(process.env.EMAIL_POLLER_ALERT_AFTER_MINUTES || 15));
  const latestSuccess = await prisma.emailIntakeEvent.findFirst({
    where: { source: 'GRAPH', stage: 'POLL_SUCCESS', status: 'SUCCESS' },
    orderBy: { created_at: 'desc' },
  });
  if (!latestSuccess || latestSuccess.created_at < new Date(Date.now() - thresholdMinutes * 60 * 1000)) {
    await sendOperationalAlert(
      'Mailbox polling delayed',
      `No successful Microsoft Graph mailbox poll has been recorded within ${thresholdMinutes} minutes. Power Automate remains primary, but the backup intake requires attention.`,
    );
  }
}

export async function getEmailIntakeMonitor(limit = 100) {
  const safeLimit = Math.min(500, Math.max(1, limit));
  // Read a larger recent window so repeated retry events can be collapsed by
  // intake ID before the recovery queue is presented. Returning every retry
  // attempt made the UI look like hundreds of active stuck intakes even when
  // most had already reached a terminal review/created/duplicate outcome.
  const [allRecentEvents, latestPoll, failures24h, reviewRecords] = await Promise.all([
    prisma.emailIntakeEvent.findMany({ orderBy: { created_at: 'desc' }, take: Math.min(5000, safeLimit * 10) }),
    prisma.emailIntakeEvent.findFirst({ where: { source: 'GRAPH', stage: 'POLL_SUCCESS' }, orderBy: { created_at: 'desc' } }),
    prisma.emailIntakeEvent.count({ where: { status: 'FAILED', created_at: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } }),
    (prisma as any).intakeReviewRecord?.findMany
      ? (prisma as any).intakeReviewRecord.findMany({ where: { status: 'OPEN' }, orderBy: { created_at: 'desc' }, take: safeLimit })
      : Promise.resolve([]),
  ]);
  const events = allRecentEvents.slice(0, safeLimit);
  const terminalStages = new Set(['CREATED', 'REVIEW_REQUIRED', 'PDF_REPLACED', 'DUPLICATE', 'SPLIT_COMPLETED']);
  const intakeKey = (event: any) => String(
    event.intake_id
      || event.message_id
      // Legacy watcher retry events did not carry an intake/message ID. Use
      // the filename as their stable grouping key so 3 retry attempts for one
      // parked file do not appear as 3 separate active backlogs.
      || ((event.stage === 'RETRY_QUEUED' || event.stage === 'RETRY_ATTEMPT') && event.file_name ? `file:${event.file_name}` : '')
      || event.id
      || '',
  );
  const latestByIntake = new Map<string, any>();
  const terminalFiles = new Set<string>();
  for (const event of allRecentEvents) {
    const key = intakeKey(event);
    if (key && !latestByIntake.has(key)) latestByIntake.set(key, event);
    if (terminalStages.has(event.stage) && event.file_name) terminalFiles.add(String(event.file_name));
  }
  const recovery_queue = Array.from(latestByIntake.values())
    .filter((event: any) => {
      // REVIEW_REQUIRED is an intentional routing outcome (including
      // non-invoices), not an operationally stuck recovery item.
      if (terminalStages.has(event.stage)) return false;
      // Legacy retry events had no intake/message ID. If the same filename
      // already has a terminal outcome, do not surface that old retry as a
      // second active backlog item.
      if (!event.intake_id && !event.message_id && event.file_name && terminalFiles.has(String(event.file_name))) return false;
      return ['FAILED', 'RECOVERY_REQUIRED', 'UPLOADED', 'RETRY_QUEUED', 'RETRY_ATTEMPT'].includes(String(event.stage));
    })
    .map((event: any) => {
      const text = `${event.error || ''}`.toLowerCase();
      const category = event.stage === 'RECOVERY_REQUIRED' ? 'SOURCE_RECOVERY_REQUIRED'
        : event.metadata?.upload_only_intake ? 'UPLOAD_ONLY'
        : /ocr|provider|timeout|rate limit|429|object/.test(text) ? 'OCR_FAILED'
          : /invoice number|amount|confidence/.test(text) ? 'EXTRACTION_REVIEW'
            : /proforma|non-invoice|shipping|statement/.test(text) ? 'NON_INVOICE_REVIEW'
              : /duplicate/.test(text) ? 'DUPLICATE_REVIEW' : 'FAILED';
      return { ...event, category };
    });
  return { latest_poll_at: latestPoll?.created_at || null, failures_24h: failures24h, events, recovery_queue, review_records: reviewRecords };
}

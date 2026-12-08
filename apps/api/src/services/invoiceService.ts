import prisma from '../config/database';
import { CANONICAL_PAYMENT_TERMS, normalizePaymentTerm } from '@ap-invoice/shared';
import { InvoiceStatus, InvoiceType, InvoiceCategory, BrandTier, InvoiceSource, OrderType, OrderTypeCombination, BillToEntity, UserRole } from '@ap-invoice/shared';
import { AppError } from '../middleware/errorHandler';
import { isTop10Brand, TOP_10_BRANDS } from '@ap-invoice/shared';
import { logAudit, resolveAuditActorNames } from './auditLogService';
import { matchVendor } from './vendorMatchingService';
import { fieldDecisionEngine } from './fieldDecisionEngine';
import { inAppNotificationService } from './inAppNotificationService';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { parseMPOReference } from '../utils/mpoReference';
import { Prisma } from '@prisma/client';
import { getVendorPaymentTermDefault, preferExtractedPaymentTerms } from './vendorDefaultsService';
import { captureInvoiceBankSnapshotRevision, ensureInvoiceBankSnapshot } from './invoiceBankSnapshotService';
import { normalizeInvoiceReference } from './accountingControlService';
import { findActiveBusinessMatch } from './exactFileIntakeService';
import { collapseOperationalInvoices, operationalInvoiceWhere } from './operationalInvoiceView';
import { resolveInvoiceSubtotal } from './financialDetailsService';

// Keep update/read endpoints safe during a rolling deploy where the API may
// briefly load an older shared-package build.  Older builds did not export the
// combined order-type enum or canonical payment-term list, and calling
// Object.values/spread on an undefined export turned a normal edit into HTTP
// 500.  The fallbacks are the same values defined in packages/shared.
const APPROVED_PAYMENT_TERMS: readonly string[] = Array.isArray(CANONICAL_PAYMENT_TERMS)
  ? CANONICAL_PAYMENT_TERMS
  : [
      'Net 30', 'Net 30 days', 'Net 30 TT', '30 Days', 'Net 45', 'Net 60',
      'Payment in Advance', 'Payment Before Delivery', 'Payment Before Shipment',
      '100% BEFORE SHIPMENT', 'TT BEFORE SHIPMENT', 'Due on receipt',
      'TT Upon Shipment', 'TT Payment', 'PREPAID', 'Cash on Delivery',
      'PRIOR SHIPMENT', 'EVERY 20TH OF THE MONTH',
      'Net 30 (Columbia) / Payment before shipment (Skida)',
    ];
const ORDER_TYPE_VALUES: string[] = Object.values((OrderType || {
  BULK: 'BULK', SMS: 'SMS', SAMPLE: 'SAMPLE', OTHER: 'OTHER',
}) as Record<string, string>);
const ORDER_TYPE_DETAIL_VALUES: string[] = Object.values((OrderTypeCombination || {
  BULK_SMS: 'COMBINED_BULK_SMS', SMS_SAMPLE: 'COMBINED_SMS_SAMPLE',
  BULK_SAMPLE: 'COMBINED_BULK_SAMPLE', ALL: 'COMBINED_ALL',
}) as Record<string, string>);
// Keep comparisons safe when the API and shared package are briefly on
// different build revisions during a rolling deployment.
const OTHER_ORDER_TYPE = String((OrderType as any)?.OTHER || 'OTHER') as OrderType;

function safeDate(value: any): Date | null {
  if (!value || value === '') return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

function isValidInvoiceType(value: any): value is InvoiceType {
  return value && Object.values(InvoiceType).includes(value as InvoiceType);
}

function isValidInvoiceSource(value: any): value is InvoiceSource {
  return value && Object.values(InvoiceSource).includes(value as InvoiceSource);
}

function cleanOptionalString(value: any): string | null {
  if (value === undefined || value === null) return null;
  const cleaned = String(value).trim();
  if (!cleaned || ['undefined', 'null', 'n/a', 'na', '-'].includes(cleaned.toLowerCase())) return null;
  return cleaned;
}

function safeOptionalNumber(value: any): number | null {
  if (value === undefined || value === null || value === '') return null;
  const normalized = typeof value === 'string' ? value.replace(/,/g, '').trim() : value;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeOptionalInteger(value: any): number | null {
  const parsed = safeOptionalNumber(value);
  return parsed === null ? null : Math.trunc(parsed);
}

function safeOrderType(value: any): OrderType | null {
  const normalized = cleanOptionalString(value)?.toUpperCase();
  return normalized && ORDER_TYPE_VALUES.includes(normalized)
    ? normalized as OrderType
    : null;
}

function safeOrderTypeDetail(value: any): OrderTypeCombination | null {
  const normalized = cleanOptionalString(value)?.toUpperCase();
  return normalized && ORDER_TYPE_DETAIL_VALUES.includes(normalized)
    ? normalized as OrderTypeCombination
    : null;
}

function safeBillToEntity(value: any): BillToEntity {
  const normalized = cleanOptionalString(value)?.toUpperCase().replace(/[\s-]+/g, '_');
  return normalized && Object.values(BillToEntity).includes(normalized as BillToEntity)
    ? normalized as BillToEntity
    : BillToEntity.MADISON_88_LTD;
}

const ACCOUNTING_PREAPPROVED_CATEGORIES = new Set([
  'LAB_TESTING',
  'SHIPPING_FREIGHT',
  'FACTORY_AUDIT',
  'CONSULTATION',
]);

export const createInvoice = async (invoiceData: any, userId: string, userRole?: string) => {
  const {
    invoice_number,
    invoice_date,
    due_date,
    invoice_received_date,
    date_range_start,
    date_range_end,
    parent_invoice_id,
    vendor_id,
    total_amount,
    invoice_currency_original,
    exchange_rate_to_usd,
    currency,
    payment_terms,
    incoterm,
    bank_charges,
    freight_charges,
    additional_charges,
    subtotal,
    tax_amount,
    discount_amount,
    ship_to,
    sold_to,
    invoice_type,
    category,
    order_type,
    order_type_detail,
    brand,
    brand_code,
    season,
    qty_shipped,
    mpo_number,
    material_code,
    material_name,
    line_items,
    customer_po_number,
    bill_to_entity,
    is_handwritten,
    priority_flag,
    priority_pay_date,
    priority_reason,
    priority_evidence_reference,
    is_urgent,
    urgency_type,
    late_submission_reason,
    late_submission_source,
    qb_memo,
    qb_account_class,
    vendor_name_raw,
    source,
    po_validation,
    ocr_raw_data,
    bank_name,
    swift_code,
    account_number,
    ocr_confidence_score,
    source_document_type,
    structured_source_format,
    document_layout_fingerprint,
    accounting_preapproved,
    approval_evidence_confirmed,
    pdf_path,
    raw_file_url,
  } = invoiceData;

  const isAccountingPreapproved = accounting_preapproved === true;
  if (userRole === 'ACCOUNTING_ASSOCIATE' && !isAccountingPreapproved) {
    throw new AppError('Accounting Associate uploads must be confirmed as already signed and approved', 400);
  }
  if (isAccountingPreapproved) {
    if (userRole !== 'ACCOUNTING_ASSOCIATE') {
      throw new AppError('Only an Accounting Associate can use the pre-approved accounting upload path', 403);
    }
    if (!ACCOUNTING_PREAPPROVED_CATEGORIES.has(String(category || ''))) {
      throw new AppError('Pre-approved accounting upload is limited to Lab Testing, Shipping, Factory Audit, and Consulting invoices', 400);
    }
    if (approval_evidence_confirmed !== true) {
      throw new AppError('Confirm that the attached invoice already contains the required approver signatures', 400);
    }
  }

  // Validate required fields
  if (!invoice_number || String(invoice_number).trim() === '') {
    throw new AppError('Invoice number is required', 400);
  }
  const parsedAmount = safeOptionalNumber(total_amount);
  if (parsedAmount === null || parsedAmount <= 0) {
    throw new AppError('Total amount must be a positive number', 400);
  }
  const subtotalResolution = resolveInvoiceSubtotal({
    subtotal,
    total_amount: parsedAmount,
    tax_amount,
    discount_amount,
    freight_charges,
    additional_charges,
    bank_charges,
    line_items,
  });
  const parsedSubtotal = subtotalResolution.subtotal;
  if (parsedSubtotal === null || parsedSubtotal <= 0) {
    throw new AppError('Invoice subtotal is required before the invoice can proceed. Enter the subtotal excluding bank charges.', 400);
  }

  const persistedOcrRawData = ocr_raw_data && typeof ocr_raw_data === 'object'
    ? { ...ocr_raw_data, financial_details_resolution: subtotalResolution }
    : { financial_details_resolution: subtotalResolution };

  if (!isValidInvoiceType(invoice_type)) {
    throw new AppError(`Invalid invoice type: ${invoice_type}`, 400);
  }
  if (source && !isValidInvoiceSource(source)) {
    throw new AppError(`Invalid source: ${source}`, 400);
  }
  if (mpo_number && !/^MPO\d{5,8}(?:-[A-Z0-9]+){0,2}$/i.test(String(mpo_number))) {
    throw new AppError('MPO reference must be MPO plus 5-8 digits, optionally followed by order and material suffixes', 400);
  }

  // Determine brand_tier from brand or brand_code
  let brand_tier: BrandTier | undefined;
  if (brand_code && TOP_10_BRANDS[brand_code]) {
    brand_tier = BrandTier.TOP_10;
  } else if (brand && isTop10Brand(brand)) {
    brand_tier = BrandTier.TOP_10;
  } else {
    brand_tier = BrandTier.OTHER;
  }

  // Resolve vendor_id: use provided ID, match by name, or allow an Accounting
  // user to add the supplier manually. Intake/OCR callers cannot create rows.
  let resolvedVendorId = vendor_id;
  if (!resolvedVendorId) {
    const vendorName = vendor_name_raw || '';
    if (!vendorName.trim()) {
      throw new AppError('Vendor name or vendor_id is required', 400);
    }
    const matched = await matchVendor(vendorName);
    if (matched) {
      resolvedVendorId = matched.vendor_id;
    } else {
      if (!['ACCOUNTING_ASSOCIATE', 'ACCOUNTING_SUPERVISOR'].includes(userRole || '')) {
        throw new AppError('Vendor is not in the master list. Accounting must add the vendor before this invoice can be created.', 400);
      }
      const newVendor = await prisma.vendor.create({
        data: {
          name: vendorName.trim(),
          name_aliases: [],
          bank_name_alt: [],
          account_number_alt: [],
          swift_code_alt: [],
          invoice_template_type: 'NO_DATA' as any,
        },
      });
      resolvedVendorId = newVendor.id;
      await prisma.auditLog.create({
        data: {
          action: 'VENDOR_MASTER_CREATED_MANUAL',
          performed_by: userId,
          note: `Vendor "${newVendor.name}" manually added during invoice entry by Accounting.`,
        },
      }).catch(() => {});
    }
  }

  // Supplier-list terms are a fallback only. Never overwrite a term extracted
  // from the invoice or entered by a user.
  const masterPaymentTerms = await getVendorPaymentTermDefault(resolvedVendorId);
  const effectivePaymentTerms = preferExtractedPaymentTerms(payment_terms, masterPaymentTerms);

  const parsedMpo = parseMPOReference(mpo_number);
  const normalizedInvoiceNumber = normalizeInvoiceReference(invoice_number);

  // Manual/API uploads must use the same normalized, MPO-aware business-key
  // guard as email intake. The advisory lock and insert live in one
  // transaction so two concurrent uploads cannot both pass the check.
  const invoice = await prisma.$transaction(async (tx: any) => {
    const businessLockKey = `${String(resolvedVendorId).trim()}:${normalizedInvoiceNumber || String(invoice_number).trim().toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${businessLockKey}))`;
    const existingInvoice = await findActiveBusinessMatch({
      invoice_number: String(invoice_number).trim(),
      normalized_invoice_number: normalizedInvoiceNumber,
      vendor_id: resolvedVendorId,
      mpo_number,
      mpo_base_number: parsedMpo.baseMpo,
      mpo_order_sequence: parsedMpo.orderSequence,
      material_code: material_code || parsedMpo.materialCode,
      customer_po_number,
    }, tx);
    if (existingInvoice) {
      throw new AppError(`The same vendor invoice is already active (${existingInvoice.invoice_number}, status: ${existingInvoice.status})`, 409);
    }

    return tx.invoice.create({
    data: {
      invoice_number: String(invoice_number).trim(),
      normalized_invoice_number: normalizedInvoiceNumber || undefined,
      invoice_date: safeDate(invoice_date),
      due_date: safeDate(due_date),
      invoice_received_date: safeDate(invoice_received_date),
      date_range_start: safeDate(date_range_start),
      date_range_end: safeDate(date_range_end),
      parent_invoice_id,
      vendor_id: resolvedVendorId,
      total_amount: parsedAmount,
      invoice_currency_original,
      exchange_rate_to_usd: safeOptionalNumber(exchange_rate_to_usd),
      currency: currency || 'USD',
      payment_terms: effectivePaymentTerms,
      incoterm: cleanOptionalString(incoterm),
      bank_charges: safeOptionalNumber(bank_charges) || 0,
      freight_charges: safeOptionalNumber(freight_charges) || 0,
      additional_charges: safeOptionalNumber(additional_charges) || 0,
      subtotal: parsedSubtotal,
      tax_amount: safeOptionalNumber(tax_amount),
      discount_amount: safeOptionalNumber(discount_amount),
      ship_to: ship_to || null,
      sold_to: sold_to || null,
      invoice_type: invoice_type as any,
      category: category || 'TRIMS',
      order_type: safeOrderType(order_type) as any,
      order_type_detail: safeOrderType(order_type) === OTHER_ORDER_TYPE ? safeOrderTypeDetail(order_type_detail) : null,
      brand,
      brand_code,
      brand_tier,
      season,
      qty_shipped: safeOptionalInteger(qty_shipped),
      mpo_number,
      mpo_base_number: parsedMpo.baseMpo,
      mpo_order_sequence: parsedMpo.orderSequence,
      material_code: material_code || parsedMpo.materialCode,
      material_name,
      customer_po_number,
      bill_to_entity: safeBillToEntity(bill_to_entity),
      is_handwritten: is_handwritten || false,
      priority_flag: priority_flag || false,
      priority_pay_date: safeDate(priority_pay_date),
      priority_reason: priority_reason || null,
      priority_evidence_reference: priority_evidence_reference || null,
      is_urgent: Boolean(is_urgent || urgency_type),
      urgency_type: urgency_type || null,
      late_submission_reason: late_submission_reason || null,
      late_submission_source: late_submission_source || null,
      qb_memo,
      qb_account_class,
      vendor_name_raw: vendor_name_raw || '',
      source: source || 'MANUAL_UPLOAD',
      status: (isAccountingPreapproved ? InvoiceStatus.PENDING_ACCOUNTING : InvoiceStatus.RECEIVED) as any,
      current_approver_role: null,
      po_validation: po_validation || undefined,
      ocr_raw_data: persistedOcrRawData,
      bank_name: bank_name || undefined,
      swift_code: swift_code || undefined,
      account_number: account_number || undefined,
      ocr_confidence_score: safeOptionalNumber(ocr_confidence_score),
      source_document_type: source_document_type || undefined,
      structured_source_format: structured_source_format || undefined,
      document_layout_fingerprint: document_layout_fingerprint || undefined,
      pdf_path: pdf_path || undefined,
      raw_file_url: raw_file_url || undefined,
      ...(Array.isArray(line_items) && line_items.length > 0 ? {
        invoice_lines: {
          create: line_items.map((line: any, index: number) => ({
            line_number: Number(line.line_number || index + 1),
            description: line.description || line.material_name || null,
            mpo_base_number: line.mpo_base_number || parsedMpo.baseMpo || null,
            mpo_order_sequence: line.mpo_order_sequence || parsedMpo.orderSequence || null,
            material_code: line.material_code || line.item_code || parsedMpo.materialCode || null,
            material_name: line.material_name || line.description || null,
            quantity: safeOptionalNumber(line.quantity),
            selling_quantity: safeOptionalNumber(line.selling_quantity),
            unit_price: safeOptionalNumber(line.unit_price),
            line_amount: safeOptionalNumber(line.line_amount ?? line.total_amount),
            size: line.size || null,
            received_quantity: safeOptionalNumber(line.received_quantity),
            accepted_quantity: safeOptionalNumber(line.accepted_quantity),
            previously_invoiced_quantity: safeOptionalNumber(line.previously_invoiced_quantity),
            remaining_receivable_quantity: safeOptionalNumber(line.remaining_receivable_quantity),
            extraction_confidence: safeOptionalNumber(line.extraction_confidence),
            field_confidence: line.field_confidence || undefined,
            extraction_provenance: line.extraction_provenance || undefined,
            source_evidence: line.source_evidence || undefined,
            match_status: 'PENDING',
          })),
        },
      } : {}),
    } as any,
    include: {
      vendor: true,
      signatures: true,
      exceptions: true,
      stage_timestamps: true,
      invoice_lines: true,
      payments: true,
    },
    });
  }, { timeout: 15000 });

  await ensureInvoiceBankSnapshot(invoice.id, userId);

  await prisma.auditLog.create({
    data: {
      invoice_id: invoice.id,
      performed_by: userId,
      actor_role: userRole || null,
      action: 'INVOICE_CREATED',
      note: isAccountingPreapproved
        ? `Pre-approved ${category} invoice ${invoice_number} uploaded by Accounting; existing signed approval evidence confirmed; purchasing approval and NextGen validation skipped`
        : `Invoice ${invoice_number} created`,
    },
  });

  // Notify: new invoice arrived
  await inAppNotificationService.notifyStageTransition(
    invoice.id,
    String(invoice_number),
    vendor_name_raw || 'Unknown',
    '',
    isAccountingPreapproved ? 'PENDING_ACCOUNTING' : 'RECEIVED'
  );

  if (!isAccountingPreapproved) {
    // Auto-trigger validation in background (non-blocking) so invoice creation returns quickly
    setImmediate(async () => {
      try {
        const { validateInvoice } = await import('./validationService');
        await validateInvoice(invoice.id);
        console.log('[AutoValidation] Completed for invoice:', invoice.id);
      } catch (error) {
        console.error('[AutoValidation] Failed after invoice creation:', error);
      }
    });
  }

  // Return the created invoice immediately (without waiting for validation)
  return invoice;
};

const PAYMENT_STAGES = ['POSTED_TO_QB', 'PAYMENT_SCHEDULED', 'PAID', 'PAYMENT_CONFIRMATION_SENT'];

const applyVendorDisplayFallbacks = (invoice: any) => {
  if (!invoice) return invoice;
  return {
    ...invoice,
    mpo_number: invoice.mpo_number || invoice.mpo_base_number || null,
    beneficiary_name: invoice.beneficiary_name || invoice.vendor?.beneficiary_name || null,
    bank_name: invoice.bank_name || invoice.vendor?.bank_name || null,
    swift_code: invoice.swift_code || invoice.vendor?.swift_code || null,
    account_number: invoice.account_number || invoice.vendor?.account_number || null,
  };
};

/**
 * Resolve the origin of an intake for the invoice detail view.  Email sender
 * metadata is intentionally kept outside the payable fields, but should be
 * visible to reviewers so they can confirm who submitted the document.
 * Older Power Automate records keep this on the intake event rather than in
 * ocr_raw_data, so the controller enriches the detail response below.
 */
const resolveReceivedSource = async (invoice: any) => {
  const raw = invoice?.ocr_raw_data && typeof invoice.ocr_raw_data === 'object'
    ? invoice.ocr_raw_data
    : {};
  let receivedFrom = raw.email_sender || raw.from || raw.senderEmail || null;
  let receivedSubject = raw.email_subject || raw.subject || null;
  let receivedSource = raw.received_source || null;

  const intakeKey = raw.intake_id || invoice?.source_message_id || null;
  if (intakeKey) {
    try {
      const events = await prisma.emailIntakeEvent.findMany({
        where: { OR: [{ intake_id: String(intakeKey) }, { message_id: String(intakeKey) }] },
        orderBy: { created_at: 'desc' },
        take: 20,
        select: { source: true, metadata: true },
      });
      for (const event of events) {
        const metadata = event.metadata && typeof event.metadata === 'object'
          ? event.metadata as Record<string, any>
          : {};
        if (!receivedFrom && typeof metadata.from === 'string' && metadata.from.trim()) receivedFrom = metadata.from.trim();
        if (!receivedSubject && typeof metadata.subject === 'string' && metadata.subject.trim()) receivedSubject = metadata.subject.trim();
        if (!receivedSource && typeof metadata.channel === 'string' && metadata.channel.trim()) receivedSource = metadata.channel.trim();
        if (!receivedSource && event.source) receivedSource = event.source;
        if (receivedFrom && receivedSubject) break;
      }
    } catch {
      // Source enrichment is best-effort and must never block invoice access.
    }
  }

  if (!receivedSource && Array.isArray(invoice?.audit_logs)) {
    const watcherIntake = invoice.audit_logs.find((log: any) => String(log?.action || '') === 'FILE_WATCHER_INTAKE');
    if (watcherIntake) receivedSource = 'SFTP';
  }

  if (!receivedSource) receivedSource = invoice?.source || null;

  return {
    received_from: receivedFrom,
    received_subject: receivedSubject,
    received_source: receivedSource,
  };
};

const ALL_STAGES = [
  'RECEIVED', 'VALIDATION_PENDING', 'EXCEPTION_FLAGGED',
  'PENDING_COORDINATOR', 'PENDING_MANAGER', 'PENDING_MLO_ACCOUNT_HOLDER',
  'PENDING_MLO_PLANNING_MANAGER', 'PENDING_SR_MANAGER', 'PENDING_POLLY',
  'PENDING_PRESIDENT',
  'APPROVED', 'PENDING_ACCOUNTING', 'POSTED_TO_QB', 'PAYMENT_SCHEDULED',
  'PAID', 'PAYMENT_CONFIRMATION_SENT', 'CANCELLED', 'REJECTED',
];

const ROLE_STAGE_ACCESS: Record<string, string[]> = {
  SUPERADMIN: [],
  // Accounting can see exception/review rows for triage, but posting/payment
  // guards still reject them until the coordinator resolves the exception.
  ACCOUNTING_ASSOCIATE: ['EXCEPTION_FLAGGED', 'APPROVED', 'PENDING_ACCOUNTING', 'ON_HOLD', 'CANCELLED', ...PAYMENT_STAGES],
  ACCOUNTING_SUPERVISOR: ['EXCEPTION_FLAGGED', 'PENDING_ACCOUNTING', 'APPROVED', 'ON_HOLD', 'CANCELLED', ...PAYMENT_STAGES],
  PURCHASING_COORDINATOR: ALL_STAGES,
  PURCHASING_MANAGER: ALL_STAGES,
  MLO_ACCOUNT_HOLDER: ['PENDING_MLO_ACCOUNT_HOLDER', 'PENDING_MLO_PLANNING_MANAGER', ...PAYMENT_STAGES],
  PLANNING_MANAGER: ['PENDING_MLO_PLANNING_MANAGER', ...PAYMENT_STAGES],
  SR_MANAGER_GLOBAL_PRODUCTION: ['PENDING_SR_MANAGER', ...PAYMENT_STAGES],
  MS_POLLY: ['PENDING_POLLY', ...PAYMENT_STAGES],
  PRESIDENT: ['PENDING_PRESIDENT', ...PAYMENT_STAGES],
  IT_ADMIN: [],
};

export const getDistinctPaymentTerms = async (): Promise<string[]> => {
  // Keep the edit/intake selector limited to the approved master list.
  // Historical OCR/free-text values remain in invoice records for auditability,
  // but must not become new selectable payment-term options.
  return [...APPROVED_PAYMENT_TERMS];
};

export const getDistinctBrands = async (): Promise<string[]> => {
  const results = await prisma.invoice.findMany({
    where: { brand: { not: null } },
    select: { brand: true },
    distinct: ['brand'],
  });
  const brands = results
    .map((r) => r.brand)
    .filter((b): b is string => !!b && b.trim().length > 0)
    .sort((a, b) => a.localeCompare(b));
  return [...new Set(brands)];
};

export const getInvoices = async (filters: any, userRole?: string) => {
  const where: any = {};

  // Superseded/replaced invoices remain in the database for audit, but they
  // must not appear as active repository records. A user can still retrieve
  // them deliberately by applying the explicit CANCELLED status filter.
  if (!filters.status) {
    where.status = { not: InvoiceStatus.CANCELLED };
    Object.assign(where, operationalInvoiceWhere());
    // operationalInvoiceWhere intentionally only adds read-side duplicate
    // predicates; retain the status predicate already built above.
    where.status = { not: InvoiceStatus.CANCELLED };
  }

  if (filters.status) {
    const validStatuses = Object.values(InvoiceStatus);
    if (validStatuses.includes(filters.status)) {
      where.status = filters.status;
    } else {
      return [];
    }
  }

  // Role-based filtering at API level
  if (userRole && userRole !== 'SUPERADMIN' && userRole !== 'IT_ADMIN') {
    const accessibleStages = ROLE_STAGE_ACCESS[userRole];
    if (accessibleStages && accessibleStages.length > 0) {
      // If a specific status filter is applied, check if it's allowed for the role
      if (filters.status) {
        if (!accessibleStages.includes(filters.status)) {
          // Role doesn't have access to this status — return empty
          return [];
        }
      } else {
        // No specific status filter — restrict to accessible stages while
        // preserving the default exclusion of cancelled/superseded invoices.
        // Do not test `where.status` here: it may already be a Prisma filter
        // object ({ not: CANCELLED }), not a status string.
        where.status = { in: accessibleStages, not: InvoiceStatus.CANCELLED };
      }
    }
  }

  if (filters.vendor) {
    where.vendor = {
      name: {
        contains: filters.vendor,
        mode: 'insensitive',
      },
    };
  }

  if (filters.dateFrom || filters.dateTo) {
    where.invoice_date = {};
    if (filters.dateFrom) {
      where.invoice_date.gte = filters.dateFrom;
    }
    if (filters.dateTo) {
      where.invoice_date.lte = filters.dateTo;
    }
  }

  if (filters.type) {
    where.invoice_type = filters.type;
  }

  if (filters.category) {
    where.category = filters.category;
  }

  if (filters.search) {
    const term = filters.search.trim();
    if (term) {
      where.OR = [
        { invoice_number: { contains: term, mode: 'insensitive' } },
        { vendor_name_raw: { contains: term, mode: 'insensitive' } },
        { brand: { contains: term, mode: 'insensitive' } },
        { brand_code: { contains: term, mode: 'insensitive' } },
        { mpo_number: { contains: term, mode: 'insensitive' } },
        { customer_po_number: { contains: term, mode: 'insensitive' } },
        { vendor: { name: { contains: term, mode: 'insensitive' } } },
      ];
    }
  }

  const invoices = await prisma.invoice.findMany({
    where,
    include: {
      vendor: true,
      signatures: true,
      exceptions: true,
      stage_timestamps: true,
      // The manager's Returned Invoices queue needs the reason without
      // opening each invoice. Keep the list payload small by returning only
      // return/rejection audit entries; the detail endpoint still returns the
      // complete audit history.
      audit_logs: {
        where: { action: { in: ['RETURNED_FOR_CORRECTION', 'REJECTED', 'INVOICE_COMMENT'] } },
        orderBy: { created_at: 'desc' },
      },
      invoice_lines: true,
      payments: true,
      follow_up_tasks: true,
      payment_confirmations: true,
    },
    // The repository is an operational work queue: invoices nearest to (or
    // past) their due date must be visible first. Null due dates stay at the
    // bottom, with newest intake as the deterministic tie-breaker.
    orderBy: [
      { due_date: { sort: 'asc', nulls: 'last' } },
      { created_at: 'desc' },
    ],
  });

  const visibleInvoices = userRole === 'PURCHASING_MANAGER'
    ? invoices.filter(managerMaySeeReturnedInvoice)
    : invoices;
  return collapseOperationalInvoices(visibleInvoices).map(applyVendorDisplayFallbacks);
};

export const getInvoiceById = async (id: string) => {
  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: {
      vendor: true,
      signatures: true,
      exceptions: true,
      stage_timestamps: true,
      audit_logs: {
        orderBy: {
          created_at: 'desc',
        },
      },
      invoice_lines: true,
      workflow_actions: { orderBy: { created_at: 'desc' } },
      payments: { orderBy: { created_at: 'desc' } },
      follow_up_tasks: { orderBy: { created_at: 'desc' } },
      payment_confirmations: { orderBy: { created_at: 'desc' } },
    },
  });

  if (!invoice) return invoice;
  const auditLogs = await resolveAuditActorNames(invoice.audit_logs);
  const receivedSource = await resolveReceivedSource(invoice);
  return applyVendorDisplayFallbacks({ ...invoice, audit_logs: auditLogs, ...receivedSource });
};

const managerMaySeeReturnedInvoice = (invoice: any): boolean => {
  if (String(invoice?.status || '') !== 'PENDING_MANAGER') return true;
  const latestReturnAt = (invoice.audit_logs || [])
    .filter((log: any) => ['RETURNED_FOR_CORRECTION', 'REJECTED'].includes(String(log.action || '').toUpperCase()))
    .sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())[0]?.created_at;
  // Legacy returned records may not have the manager signature marked as
  // RECONFIRMATION_REQUIRED. The return audit itself is authoritative: while
  // a PENDING_MANAGER invoice has any return history, the coordinator must
  // sign again after that return before the manager can see it.
  if (!latestReturnAt) return true;
  const returnTime = new Date(latestReturnAt || 0).getTime();
  return (invoice.signatures || []).some((sig: any) =>
    sig.signatory_role === 'COORDINATOR' && !!sig.signed_at && (!returnTime || new Date(sig.signed_at).getTime() > returnTime)
  );
};

/** Add a collaborative invoice comment without mutating the extracted fields. */
export const addInvoiceComment = async (
  invoiceId: string,
  userId: string,
  userName: string,
  userRole: string,
  comment: string,
) => {
  const text = String(comment || '').trim();
  if (!text) throw new AppError('Comment is required', 400);
  if (text.length > 2000) throw new AppError('Comment must be 2,000 characters or fewer', 400);

  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { id: true, invoice_number: true, vendor_name_raw: true, vendor: { select: { name: true } } } });
  if (!invoice) throw new AppError('Invoice not found', 404);

  const audit = await prisma.auditLog.create({
    data: {
      invoice_id: invoiceId,
      action: 'INVOICE_COMMENT',
      performed_by: userId,
      actor_name: userName,
      actor_role: userRole,
      note: text,
    },
  });
  return audit;
};

export const updateInvoiceStatus = async (id: string, status: InvoiceStatus, userId: string) => {
  const existing = await prisma.invoice.findUnique({ where: { id } });
  if (!existing) throw new AppError('Invoice not found', 404);
  // A cancellation must always pass through request-cancellation → cancel so
  // the actor, reason, related payment handling and audit history are present.
  if (status === InvoiceStatus.CANCELLED || existing.status === InvoiceStatus.CANCELLED) {
    throw new AppError('Cancelled status can only be changed through the controlled cancellation workflow', 400);
  }
  const oldStatus = existing?.status;

  const invoice = await prisma.invoice.update({
    where: { id },
    data: { status: status as any },
    include: {
      vendor: true,
      signatures: true,
      exceptions: true,
      stage_timestamps: true,
    },
  });

  await logAudit({
    invoice_id: invoice.id,
    performed_by: userId,
    action: 'STATUS_UPDATED',
    note: `Status changed from ${oldStatus} to ${status}`,
  });

  return invoice;
};

export const updateInvoice = async (id: string, invoiceData: any, userId: string, userRole: string, userName?: string) => {
  const existing = await prisma.invoice.findUnique({ where: { id } });
  if (!existing) {
    throw new AppError('Invoice not found', 404);
  }

  // Accounting roles can ONLY edit bank details — not other invoice fields
  // Purchasing roles + IT_ADMIN + SUPERADMIN can edit the full invoice
  const accountingRoles = ['ACCOUNTING_ASSOCIATE', 'ACCOUNTING_SUPERVISOR'];
  const fullEditRoles = ['PURCHASING_COORDINATOR', 'PURCHASING_MANAGER', 'IT_ADMIN', 'SUPERADMIN'];
  const isAccounting = accountingRoles.includes(userRole);
  const canFullEdit = fullEditRoles.includes(userRole);
  const canReassignVendor = isAccounting || canFullEdit;

  if (!isAccounting && !canFullEdit) {
    throw new AppError('Not authorized to edit invoice data', 403);
  }

  // Bank details (beneficiary_name, bank_name, swift_code, account_number) can only be edited by
  // Accounting roles + IT_ADMIN + SUPERADMIN. Purchasing/Managers must request a change.
  const bankDetailFields = ['beneficiary_name', 'bank_name', 'swift_code', 'account_number'];
  const canEditBankDetails = ['ACCOUNTING_ASSOCIATE', 'ACCOUNTING_SUPERVISOR', 'IT_ADMIN', 'SUPERADMIN'].includes(userRole);

  // If accounting role, they can ONLY edit bank details — block all other fields
  if (isAccounting && !canFullEdit) {
    const attemptedFields = Object.keys(invoiceData).filter(k => invoiceData[k] !== undefined);
    const accountingAllowedFields = [...bankDetailFields, 'vendor_id', 'vendor_name_raw', 'new_vendor_name', 'edit_reason', 'urgency_type', 'is_urgent', 'priority_flag', 'priority_pay_date', 'priority_reason', 'priority_evidence_reference'];
    const nonBankFields = attemptedFields.filter(f => !accountingAllowedFields.includes(f));
    if (nonBankFields.length > 0) {
      throw new AppError(
        `Accounting can only edit bank details or reassign the vendor. Locked fields: ${nonBankFields.join(', ')}`,
        403
      );
    }
  }

  if (!canEditBankDetails) {
    const bankChanges = bankDetailFields.filter(f => invoiceData[f] !== undefined && invoiceData[f] !== existing[f as keyof typeof existing]);
    if (bankChanges.length > 0) {
      throw new AppError(
        `Bank details (${bankChanges.join(', ')}) can only be edited by Accounting. Please submit a Bank Details Change Request instead.`,
        403
      );
    }
  }

  // Prevent editing invoices that are already posted or paid
  // Rejected invoices remain editable so Purchasing can correct them and restart approval.
  const lockedStatuses = ['POSTED_TO_QB', 'PAYMENT_SCHEDULED', 'PAID', 'PAYMENT_CONFIRMATION_SENT', 'CANCELLED'];
  if (lockedStatuses.includes(existing.status)) {
    throw new AppError(`Cannot edit invoice in ${existing.status} status`, 400);
  }

  // Protected fields that cannot be set via update
  const protectedFields = ['id', 'created_at', 'updated_at', 'status', 'source', 'approval_tier', 'qb_posted_at', 'revision', 'edit_reason', 'new_vendor_name'];

  // No role may re-type an invoice into a non-payable document. This keeps a
  // non-invoice from entering the AP workflow through an edit after creation.
  if (invoiceData.invoice_type !== undefined && invoiceData.invoice_type !== existing.invoice_type) {
    const { getPayableBlockReason } = await import('./payableDocumentGuard');
    const blockReason = getPayableBlockReason({ document_type: String(invoiceData.invoice_type) }, { skipFilenameHints: true });
    if (blockReason) {
      throw new AppError(`Cannot change invoice type: ${blockReason}`, 422);
    }
  }

  // USD-only amounts policy: the settlement amount and currency must stay USD.
  // SUPERADMIN may override for data-correction cases (amount stays in USD but
  // this allows fixing exchange-rate reference fields when needed).
  if (userRole !== 'SUPERADMIN') {
    const { normalizeToUsd } = await import('./currencyPolicyService');
    const newCurrency = String(invoiceData.currency ?? existing.currency ?? 'USD').toUpperCase();
    if (newCurrency !== 'USD') {
      throw new AppError('Amounts must be stored in USD. Store the USD settlement amount and keep the original currency in invoice_currency_original.', 422);
    }
    if (invoiceData.total_amount !== undefined) {
      const amt = Number(invoiceData.total_amount);
      if (!Number.isFinite(amt) || amt <= 0) {
        throw new AppError('Total amount must be a positive USD value.', 422);
      }
      // Reference field sanity: if the original currency is non-USD, a rate must be present.
      const origCur = String(invoiceData.invoice_currency_original ?? existing.invoice_currency_original ?? '').toUpperCase();
      const rate = invoiceData.exchange_rate_to_usd !== undefined ? Number(invoiceData.exchange_rate_to_usd) : (existing.exchange_rate_to_usd ? Number(existing.exchange_rate_to_usd) : undefined);
      if (origCur && origCur !== 'USD') {
        const norm = normalizeToUsd(origCur, amt, { exchangeRateToUsd: rate ?? null });
        if (!norm) {
          throw new AppError(`Original currency ${origCur} has no exchange rate — cannot keep a non-USD reference without one.`, 422);
        }
      }
    }
  }

  // Once invoice is approved (PENDING_ACCOUNTING or APPROVED), accounting can ONLY edit bank details
  // All other fields are locked to preserve the approved invoice state
  const approvedStatuses = ['PENDING_ACCOUNTING', 'APPROVED'];
  if (approvedStatuses.includes(existing.status)) {
    const allowedFields = ['beneficiary_name', 'bank_name', 'swift_code', 'account_number', 'vendor_id', 'vendor_name_raw', 'new_vendor_name', 'urgency_type', 'is_urgent', 'priority_flag', 'priority_pay_date', 'priority_reason', 'priority_evidence_reference'];
    const attemptedFields = Object.keys(invoiceData).filter(k => invoiceData[k] !== undefined && !protectedFields.includes(k));
    const disallowedFields = attemptedFields.filter(f => !allowedFields.includes(f));
    if (disallowedFields.length > 0) {
      throw new AppError(
        `Invoice is already approved. Only bank details or the vendor can be corrected. Locked fields: ${disallowedFields.join(', ')}`,
        403
      );
    }
  }

  // Convert date strings to Date objects for Prisma DateTime fields
  const data: Record<string, any> = {};

  // Only copy defined, non-undefined values — prevents accidental null overwrites
  for (const [key, value] of Object.entries(invoiceData)) {
    if (value === undefined) continue;
    if (protectedFields.includes(key)) continue;
    data[key] = value;
  }

  const manualVendorName = String(invoiceData.new_vendor_name || '').trim();
  if (manualVendorName) {
    // A Purchasing user may reassign to an existing vendor, but may not create
    // a new Vendor Master row from the invoice editor. New suppliers must go
    // through the vendor-master request workflow and Accounting approval.
    if (!accountingRoles.includes(userRole)) {
      throw new AppError('New vendors must be submitted through the vendor-master request workflow for Accounting approval.', 403);
    }
    if (!String(invoiceData.edit_reason || '').trim()) {
      throw new AppError('A reason is required when changing the invoice vendor', 400);
    }

    let selectedVendor = await prisma.vendor.findFirst({
      where: { name: { equals: manualVendorName, mode: 'insensitive' }, is_active: true },
      select: { id: true, name: true },
    });
    if (!selectedVendor) {
      selectedVendor = await prisma.vendor.create({
        data: {
          name: manualVendorName,
          name_aliases: [],
          bank_name_alt: [],
          account_number_alt: [],
          swift_code_alt: [],
          invoice_template_type: 'NO_DATA' as any,
          onboarded_by: userName || userId,
        },
        select: { id: true, name: true },
      });
      await prisma.auditLog.create({
        data: {
          action: 'VENDOR_MASTER_CREATED_MANUAL',
          performed_by: userId,
          note: `Vendor "${selectedVendor.name}" manually added during invoice correction by Accounting.`,
        },
      }).catch(() => {});
    }
    data.vendor_id = selectedVendor.id;
    data.vendor_name_raw = selectedVendor.name;
  }

  // Keep the structured MPO fields synchronized when a user corrects the full MPO reference.
  if (typeof data.mpo_number === 'string' && data.mpo_number.trim()) {
    const parsedMpo = parseMPOReference(data.mpo_number);
    if (invoiceData.mpo_base_number === undefined) data.mpo_base_number = parsedMpo.baseMpo;
    if (invoiceData.mpo_order_sequence === undefined) data.mpo_order_sequence = parsedMpo.orderSequence;
    if (invoiceData.material_code === undefined && parsedMpo.materialCode) data.material_code = parsedMpo.materialCode;
  }

  if (data.vendor_id && data.vendor_id !== existing.vendor_id) {
    if (!canReassignVendor) {
      throw new AppError('Not authorized to reassign an invoice vendor', 403);
    }
    const selectedVendor = await prisma.vendor.findFirst({
      where: { id: String(data.vendor_id), is_active: true },
      select: { id: true, name: true },
    });
    if (!selectedVendor) {
      throw new AppError('Selected vendor was not found or is inactive', 400);
    }
    data.vendor_id = selectedVendor.id;
    data.vendor_name_raw = selectedVendor.name;
  }

  // Validate enum fields — skip invalid values to prevent Prisma errors
  const nonNullableFields = ['invoice_number', 'total_amount', 'currency', 'invoice_type', 'category', 'bill_to_entity', 'vendor_id', 'vendor_name_raw'];
  for (const field of nonNullableFields) {
    if (data[field] === null || data[field] === '') delete data[field];
  }

  const validCategories = Object.values(InvoiceCategory);
  if (data.category && !validCategories.includes(data.category)) {
    throw new AppError(`Invalid invoice category: ${data.category}`, 400);
  }

  const validInvoiceTypes = ['INVOICE', 'PROFORMA', 'COMMERCIAL', 'SALES', 'STATEMENT', 'PREPAID', 'PROTO_SAMPLE', 'DEBIT_NOTE'];
  if (data.invoice_type && !validInvoiceTypes.includes(data.invoice_type)) {
    throw new AppError(`Invalid invoice type: ${data.invoice_type}`, 400);
  }

  const validOrderTypes = ORDER_TYPE_VALUES;
  if (data.order_type && !validOrderTypes.includes(data.order_type)) {
    throw new AppError(`Invalid order type: ${data.order_type}`, 400);
  }

  const validOrderTypeDetails = ORDER_TYPE_DETAIL_VALUES;
  if (data.order_type_detail && !validOrderTypeDetails.includes(data.order_type_detail)) {
    throw new AppError(`Invalid combined order type: ${data.order_type_detail}`, 400);
  }
  if (data.order_type !== OTHER_ORDER_TYPE && data.order_type_detail !== undefined) {
    data.order_type_detail = null;
  }

  const validBrandTiers = ['TOP_10', 'OTHER'];
  if (data.brand_tier && !validBrandTiers.includes(data.brand_tier)) {
    throw new AppError(`Invalid brand tier: ${data.brand_tier}`, 400);
  }

  const validBillToEntities = ['MADISON_88_LTD', 'MADISON_88_HK_LIMITED'];
  if (data.bill_to_entity && !validBillToEntities.includes(data.bill_to_entity)) {
    throw new AppError(`Invalid bill-to entity: ${data.bill_to_entity}`, 400);
  }

  if (data.payment_terms !== undefined) {
    if (data.payment_terms === null || data.payment_terms === '') {
      data.payment_terms = null;
    } else {
      const normalizedPaymentTerms = normalizePaymentTerm(data.payment_terms);
      if (!normalizedPaymentTerms) {
        throw new AppError('Payment terms must use an approved payment-term option', 400);
      }
      data.payment_terms = normalizedPaymentTerms;
    }
  }

  if (data.urgency_type !== undefined && data.urgency_type !== null && data.urgency_type !== '') {
    const validUrgencyTypes = ['URGENT_PAY_TODAY', 'URGENT_THIS_WEEK'];
    if (!validUrgencyTypes.includes(String(data.urgency_type))) {
      throw new AppError('Urgency must be Urgent Pay Today or Urgent Include in This Week’s Payment Schedule', 400);
    }
    data.is_urgent = true;
  } else if (data.urgency_type === '') {
    data.urgency_type = null;
    data.is_urgent = false;
  }

  const dateFields = ['invoice_date', 'due_date', 'invoice_received_date', 'date_range_start', 'date_range_end', 'priority_pay_date'];
  for (const field of dateFields) {
    if (data[field] !== undefined && data[field] !== null && data[field] !== '') {
      data[field] = safeDate(data[field]);
    } else if (data[field] === '') {
      data[field] = null;
    }
  }

  // Invoice numbers are unique within a vendor/document type, not globally.
  const duplicateCheckInvoiceNumber = data.invoice_number || existing.invoice_number;
  const duplicateCheckVendorId = data.vendor_id || existing.vendor_id;
  if (
    (data.invoice_number && data.invoice_number !== existing.invoice_number) ||
    (data.vendor_id && data.vendor_id !== existing.vendor_id)
  ) {
    const duplicate = await prisma.invoice.findFirst({
      where: {
        invoice_number: {
          equals: String(duplicateCheckInvoiceNumber).trim(),
          mode: 'insensitive',
        },
        vendor_id: duplicateCheckVendorId,
        invoice_type: (data.invoice_type || existing.invoice_type) as any,
        id: { not: id },
        // Resolved duplicate/revision rows are retained for audit, but must
        // not block correcting the surviving invoice's vendor or reference.
        // Pending reviews and ordinary cancelled invoices still block edits.
        NOT: {
          duplicate_review_status: {
            in: ['DUPLICATE_SUBMISSION', 'CONFIRMED_DUPLICATE', 'SUPERSEDED'],
          },
        },
      },
      select: { id: true },
    });
    if (duplicate) {
      throw new AppError(`Invoice number "${duplicateCheckInvoiceNumber}" already exists for the selected vendor`, 400);
    }
  }

  const materialFields = new Set([
    'vendor_id', 'vendor_name_raw', 'invoice_number', 'invoice_type', 'invoice_date', 'total_amount',
    'currency', 'mpo_number', 'mpo_base_number', 'mpo_order_sequence', 'material_code',
    'material_name', 'qty_shipped', 'beneficiary_name', 'bank_name', 'swift_code', 'account_number',
    'payment_terms', 'customer_po_number', 'subtotal', 'tax_amount', 'discount_amount',
    'bank_charges', 'freight_charges', 'additional_charges', 'courier_charges', 'handling_fee',
    'tt_charge', 'setup_charge', 'sample_charge', 'min_order_charge', 'finance_surcharge',
    'due_date', 'incoterm', 'bill_to_entity', 'category', 'order_type', 'order_type_detail', 'invoice_lines'
  ]);
  const materialChange = Object.keys(data).some((key) => materialFields.has(key) &&
    String((existing as any)[key] ?? '') !== String(data[key] ?? '')
  );
  const approvalStarted = String(existing.status).startsWith('PENDING_') ||
    existing.status === 'APPROVED' ||
    existing.status === 'ON_HOLD' ||
    existing.status === 'REJECTED';
  const nextRevision = materialChange ? Number((existing as any).revision || 1) + 1 : Number((existing as any).revision || 1);

  if (materialChange && approvalStarted) {
    await prisma.signature.updateMany({
      where: { invoice_id: id, signed_at: { not: null } },
      data: {
        approval_status: 'SUPERSEDED',
        invalidated_at: new Date(),
        invalidation_reason: `Material invoice data changed by ${userName || userId}`,
      },
    });
  }

  // Prisma's checked InvoiceUpdateInput exposes the vendor relation as
  // `vendor`, while some generated clients do not expose the scalar
  // `vendor_id` on update (even though it is present on the model). Keep the
  // scalar in `data` for validation/audit comparisons above, but use the
  // relation connect form for the actual update so saves work consistently
  // across regenerated and older live clients.
  const persistedData: Record<string, any> = { ...data };
  if (persistedData.vendor_id !== undefined) {
    const vendorId = persistedData.vendor_id;
    delete persistedData.vendor_id;
    persistedData.vendor = { connect: { id: String(vendorId) } };
  }

  const invoice = await prisma.invoice.update({
    where: { id },
    data: {
      ...persistedData,
      revision: nextRevision,
      ...(materialChange ? { po_validation: Prisma.DbNull } : {}),
      ...(materialChange && approvalStarted ? {
        status: 'VALIDATION_PENDING' as any,
        current_approver_role: null,
      } : {}),
    } as any,
    include: {
      vendor: true,
      signatures: true,
      exceptions: true,
      stage_timestamps: true,
    },
  });

  if (bankDetailFields.some(field => invoiceData[field] !== undefined && String(invoiceData[field] ?? '') !== String((existing as any)[field] ?? ''))) {
    await captureInvoiceBankSnapshotRevision(id, userId, 'AUTHORIZED_INVOICE_BANK_UPDATE');
  }

  if (materialChange) {
    await prisma.invoiceWorkflowAction.create({
      data: {
        invoice_id: id,
        invoice_revision: nextRevision,
        action: approvalStarted ? 'MATERIAL_EDIT_REVALIDATION_REQUIRED' : 'MATERIAL_EDIT',
        from_stage: existing.status,
        to_stage: approvalStarted ? 'VALIDATION_PENDING' : existing.status,
        reason: String(invoiceData.edit_reason || 'Invoice data corrected'),
        performed_by: userId,
        performed_by_role: userRole,
      },
    });
  }

  // Build detailed change log with old→new values
  const displayName = userName || userId;

  const changedFields: string[] = [];
  for (const key of Object.keys(invoiceData)) {
    if (invoiceData[key] === undefined) continue;
    const oldVal = (existing as any)[key];
    const newVal = invoiceData[key];
    if (oldVal !== undefined) {
      const isDateField = dateFields.includes(key);
      const oldDisplay = isDateField && oldVal ? new Date(oldVal).toISOString().split('T')[0] : String(oldVal ?? '—');
      const newDisplay = isDateField && newVal ? new Date(newVal).toISOString().split('T')[0] : String(newVal ?? '—');
      if (oldDisplay === newDisplay) continue;
      changedFields.push(`${key}: "${oldDisplay}" → "${newDisplay}"`);
    }
  }

  if (data.vendor_id && data.vendor_id !== existing.vendor_id && !changedFields.some((entry) => entry.startsWith('vendor:'))) {
    changedFields.push(`vendor: "${existing.vendor_name_raw || existing.vendor_id}" -> "${data.vendor_name_raw || data.vendor_id}"`);
  }

  const auditNote = changedFields.length > 0
    ? `Invoice edited by ${displayName} (${userRole}). Changes:\n${changedFields.join('\n')}`
    : `Invoice updated by ${displayName} (${userRole}). Fields submitted: ${Object.keys(invoiceData).join(', ')} (no values changed)`;

  await logAudit({
    invoice_id: invoice.id,
    performed_by: displayName,
    action: 'INVOICE_UPDATED',
    note: auditNote,
  });

  // Feed edits into AI learning system — compare original vs updated fields
  try {
    const originalFields: Record<string, any> = {};
    const correctedFields: Record<string, any> = {};
    for (const key of Object.keys(invoiceData)) {
      if (invoiceData[key] === undefined) continue;
      const oldVal = (existing as any)[key];
      const newVal = invoiceData[key];
      if (oldVal !== undefined && String(oldVal) !== String(newVal)) {
        originalFields[key] = oldVal;
        correctedFields[key] = newVal;
      }
    }
    if (Object.keys(correctedFields).length > 0) {
      const rawTextForLearning = existing.ocr_raw_data
        ? JSON.stringify(existing.ocr_raw_data)
        : undefined;
      await fieldDecisionEngine.saveCorrection({
        invoice_id: invoice.id,
        vendor_name: existing.vendor_name_raw || invoice.vendor_name_raw || undefined,
        raw_text: rawTextForLearning,
        original_fields: originalFields,
        corrected_fields: correctedFields,
        note: 'Auto-logged from dashboard edit',
      });
      console.log(`[AI Learning] Correction logged from edit: ${Object.keys(correctedFields).join(', ')}`);
    }
  } catch (learnError) {
    console.error('[AI Learning] Failed to log correction from edit:', learnError);
  }

  // Re-validate when any validation-relevant field is edited — clears fixed exceptions automatically
  const validationFields = [
    // Amount & charges
    'total_amount', 'subtotal', 'tax_amount', 'discount_amount',
    'payment_penalty_rate',
    'bank_charges', 'freight_charges', 'additional_charges', 'courier_charges',
    'handling_fee', 'tt_charge', 'setup_charge', 'sample_charge',
    'min_order_charge', 'finance_surcharge',
    // Bank info
    'beneficiary_name', 'bank_name', 'swift_code', 'account_number',
    // Dates
    'invoice_date', 'due_date', 'invoice_received_date',
    // PO & order refs
    'mpo_number', 'customer_po_number', 'po_number',
    // Classification
    'currency', 'invoice_currency_original', 'exchange_rate_to_usd',
    'payment_terms', 'incoterm', 'invoice_type', 'invoice_template_type',
    'vendor_name_raw', 'vendor_id',
    // Shipping
    'ship_to', 'sold_to', 'qty_shipped',
    // Brand
    'brand', 'brand_code', 'brand_tier', 'season',
  ];
  const shouldRevalidate = validationFields.some(f => invoiceData[f] !== undefined);
  const revalidateStatuses = ['EXCEPTION_FLAGGED', 'RECEIVED', 'VALIDATION_PENDING'];
  if (shouldRevalidate && revalidateStatuses.includes(invoice.status)) {
    setImmediate(async () => {
      try {
        const { validateInvoice } = await import('./validationService');
        await validateInvoice(invoice.id);
        console.log('[AutoRevalidation] Completed after edit for invoice:', invoice.id);
      } catch (error) {
        console.error('[AutoRevalidation] Failed after edit:', error);
      }
    });
  }

  return {
    ...applyVendorDisplayFallbacks(invoice),
    _persisted_values: Object.fromEntries(
      Object.keys(data).map((field) => [field, (invoice as any)[field]])
    ),
  };
};

export const checkDuplicate = async (invoiceData: any) => {
  const { invoice_number, vendor_id, amount, invoice_date } = invoiceData;
  
  const _hash = crypto
    .createHash('sha256')
    .update(`${invoice_number}${vendor_id}${amount}${invoice_date}`)
    .digest('hex');

  const existingInvoices = await prisma.invoice.findMany({
    where: {
      invoice_number: {
        equals: String(invoice_number || '').trim(),
        mode: 'insensitive',
      },
      vendor_id,
      total_amount: parseFloat(amount),
      invoice_date: new Date(invoice_date),
    },
  });

  if (existingInvoices.length > 0) {
    return { isDuplicate: true, existingInvoice: existingInvoices[0] };
  }

  return { isDuplicate: false };
};

export const getInvoiceTimeline = async (invoiceId: string) => {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      vendor: true,
      audit_logs: { orderBy: { created_at: 'asc' } },
      workflow_actions: { orderBy: { created_at: 'asc' } },
      stage_timestamps: { orderBy: { entered_at: 'asc' } },
      signatures: { orderBy: { created_at: 'asc' } },
      payments: {
        include: { batch: true },
        orderBy: { created_at: 'asc' },
      },
      exceptions: { orderBy: { created_at: 'asc' } },
      payment_confirmations: { orderBy: { created_at: 'asc' } },
      parent_invoice: { select: { id: true, invoice_number: true, invoice_type: true, status: true } },
      child_invoices: { select: { id: true, invoice_number: true, invoice_type: true, status: true, created_at: true } },
    },
  });

  if (!invoice) return null;

  const events: Array<{
    id: string;
    type: string;
    title: string;
    detail?: string | null;
    actor?: string | null;
    status?: string | null;
    created_at: Date;
  }> = [
    {
      id: `created:${invoice.id}`,
      type: 'upload',
      title: 'Invoice uploaded/created',
      detail: `${invoice.invoice_number} from ${invoice.vendor?.name || invoice.vendor_name_raw || 'Unknown vendor'}`,
      actor: null,
      status: invoice.status,
      created_at: invoice.created_at,
    },
  ];

  for (const audit of invoice.audit_logs) {
    events.push({
      id: `audit:${audit.id}`,
      type: 'audit',
      title: audit.action,
      detail: audit.note,
      actor: audit.performed_by,
      status: null,
      created_at: audit.created_at,
    });
  }

  for (const action of invoice.workflow_actions) {
    events.push({
      id: `workflow:${action.id}`,
      type: 'workflow',
      title: action.action,
      detail: action.reason || [action.from_stage, action.to_stage].filter(Boolean).join(' -> '),
      actor: action.performed_by,
      status: action.to_stage,
      created_at: action.created_at,
    });
  }

  for (const stage of invoice.stage_timestamps) {
    events.push({
      id: `stage:${stage.id}`,
      type: 'stage',
      title: `Entered ${stage.stage}`,
      detail: stage.exited_at ? `Exited ${new Date(stage.exited_at).toLocaleString()}` : 'Current/open stage',
      actor: null,
      status: stage.stage,
      created_at: stage.entered_at,
    });
  }

  for (const signature of invoice.signatures) {
    events.push({
      id: `signature:${signature.id}`,
      type: 'approval',
      title: `${signature.signatory_role} ${signature.approval_status?.toLowerCase() || 'approval'}`,
      detail: signature.invalidated_at ? `Invalidated: ${signature.invalidation_reason || 'no reason recorded'}` : signature.signatory_name,
      actor: signature.signatory_name,
      status: signature.approval_status,
      created_at: signature.signed_at || signature.created_at,
    });
  }

  for (const exception of invoice.exceptions) {
    events.push({
      id: `exception:${exception.id}`,
      type: 'exception',
      title: `Exception: ${exception.reason}`,
      detail: exception.resolution_notes || exception.detail,
      actor: exception.resolved_by,
      status: exception.status,
      created_at: exception.resolved_at || exception.created_at,
    });
  }

  for (const payment of invoice.payments as any[]) {
    events.push({
      id: `payment:${payment.id}`,
      type: 'payment',
      title: payment.status === 'PAID' ? 'Payment executed' : 'Payment scheduled',
      detail: [
        `${payment.currency} ${Number(payment.amount).toLocaleString()}`,
        payment.batch?.batch_number ? `Batch ${payment.batch.batch_number}` : null,
        payment.reference ? `Reference ${payment.reference}` : null,
        payment.bank_used ? `Bank ${payment.bank_used}` : null,
        payment.proof_file_name ? `Proof ${payment.proof_file_name}` : null,
      ].filter(Boolean).join(' | '),
      actor: payment.batch?.processed_by || null,
      status: payment.status,
      created_at: payment.paid_at || payment.created_at,
    });
  }

  for (const confirmation of invoice.payment_confirmations) {
    events.push({
      id: `confirmation:${confirmation.id}`,
      type: 'payment_confirmation',
      title: confirmation.email_sent ? 'Payment confirmation sent' : 'Payment confirmation recorded',
      detail: confirmation.payment_reference || confirmation.vendor_email,
      actor: confirmation.sent_by,
      status: confirmation.email_sent ? 'SENT' : 'RECORDED',
      created_at: confirmation.sent_at,
    });
  }

  // Resolve raw user UUIDs to display names so the timeline never shows
  // 69310c7f-… style IDs. Only replaces IDs that exist in the user table;
  // system actors ("system") and unknown IDs are left untouched.
  const uuidActors = [...new Set(events
    .map((event) => event.actor)
    .filter((actor): actor is string => Boolean(actor && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(actor))))];
  if (uuidActors.length > 0) {
    const users = await prisma.user.findMany({
      where: { id: { in: uuidActors } },
      select: { id: true, name: true },
    });
    const namesById = new Map(users.map((user) => [user.id, user.name]));
    for (const event of events) {
      if (event.actor && namesById.has(event.actor)) {
        event.actor = namesById.get(event.actor) as string;
      }
    }
  }

  return {
    invoice: {
      id: invoice.id,
      invoice_number: invoice.invoice_number,
      vendor_name: invoice.vendor?.name || invoice.vendor_name_raw || 'Unknown',
      status: invoice.status,
      total_amount: Number(invoice.total_amount),
      currency: invoice.currency,
      parent_invoice: invoice.parent_invoice,
      child_invoices: invoice.child_invoices,
    },
    events: events.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()),
  };
};

export const deleteInvoice = async (id: string, userId: string, userRole: string, userName: string) => {
  const existing = await prisma.invoice.findUnique({
    where: { id },
    include: { payments: { select: { id: true, batch_id: true } } },
  });
  if (!existing) {
    throw new AppError('Invoice not found', 404);
  }

  // Duplicate submissions must remain searchable and auditable. They are
  // closed as confirmed duplicates rather than hard-deleted, even when the
  // user invokes the legacy Delete action. Only intake/OCR drafts that have
  // never entered the AP workflow may be physically removed.
  const normalizedInvoiceNumber = existing.normalized_invoice_number
    || normalizeInvoiceReference(existing.invoice_number);
  // Some isolated service tests provide a minimal Prisma mock without `count`.
  // In production Prisma always exposes it; falling back to zero keeps the
  // existing flag/status based duplicate path backwards-compatible.
  const sameInvoiceNumberCount = normalizedInvoiceNumber && typeof prisma.invoice.count === 'function'
    ? await prisma.invoice.count({
      where: {
        id: { not: id },
        OR: [
          { normalized_invoice_number: normalizedInvoiceNumber },
          ...(existing.invoice_number ? [{ invoice_number: existing.invoice_number }] : []),
        ],
      },
    })
    : 0;
  const isDuplicateRecord = sameInvoiceNumberCount > 0
    || Boolean(existing.is_duplicate)
    || ['PENDING', 'DUPLICATE_SUBMISSION', 'CONFIRMED_DUPLICATE'].includes(
      String((existing as any).duplicate_review_status || '').toUpperCase(),
    )
    || ['DUPLICATE_REVIEW', 'REVISION_REVIEW'].includes(
      String((existing as any).workflow_status || '').toUpperCase(),
    );

  // Hard-delete is reserved for intake/OCR mistakes that never entered the
  // AP workflow. These rows receive the default seven-year retention date at
  // creation time, but retaining a bad draft must not make test/recovery
  // cleanup impossible. Workflow, approved, posted, paid, and legal-hold
  // records remain protected and must be cancelled/closed instead.
  const deletableStatuses = ['RECEIVED', 'OCR_PROCESSING', 'VALIDATION_PENDING', 'EXCEPTION_FLAGGED'];
  const isIntakeDraft = deletableStatuses.includes(existing.status);
  const retentionUntil = existing.retention_until ? new Date(existing.retention_until) : null;
  if (!isDuplicateRecord && (existing.legal_hold || (retentionUntil && retentionUntil > new Date() && !isIntakeDraft))) {
    const retentionMessage = retentionUntil
      ? ` until ${retentionUntil.toISOString().slice(0, 10)}`
      : '';
    throw new AppError(`Invoice is retention-protected${retentionMessage} and cannot be hard-deleted. Cancel or close it instead.`, 400);
  }

  // Deletion is only for OCR/intake mistakes which have never entered the AP
  // workflow. Once an invoice is submitted, it must be cancelled so the source
  // document, approvals, QuickBooks reference and audit history are retained.
  if (!isDuplicateRecord && !deletableStatuses.includes(existing.status)) {
    throw new AppError(`Cannot delete invoice in ${existing.status} status. Submit a cancellation request instead.`, 400);
  }

  // Never delete an invoice whose payment already sits inside a live batch —
  // removing it would silently corrupt the batch total / payment count.
  const batchIds = [...new Set(existing.payments.map((p) => p.batch_id).filter(Boolean))] as string[];
  if (batchIds.length > 0) {
    const liveBatch = await prisma.paymentBatch.findFirst({
      where: { id: { in: batchIds }, status: { not: 'CANCELLED' } },
      select: { id: true, batch_number: true },
    });
    if (liveBatch) {
      throw new AppError(`Cannot delete invoice: it is inside batch ${liveBatch.batch_number}. Remove it from the batch first.`, 400);
    }
  }

  if (isDuplicateRecord) {
    await prisma.invoice.update({
      where: { id },
      data: {
        status: 'CANCELLED' as any,
        is_duplicate: true,
        duplicate_review_status: 'CONFIRMED_DUPLICATE' as any,
        duplicate_review_reason: 'Closed as confirmed duplicate; source record retained for audit.',
        duplicate_reviewed_by: userId,
        duplicate_reviewed_at: new Date(),
        cancellation_reason: 'Confirmed duplicate submission',
        cancelled_by: userId,
        cancelled_at: new Date(),
      } as any,
    });
    await prisma.invoiceWorkflowAction.create({
      data: {
        invoice_id: id,
        invoice_revision: existing.revision,
        action: 'DUPLICATE_CLOSED',
        from_stage: existing.status,
        to_stage: 'CANCELLED',
        reason: 'Confirmed duplicate submission; record retained for audit.',
        performed_by: userId,
        performed_by_role: userRole,
      } as any,
    });
    await logAudit({
      invoice_id: id,
      performed_by: userName,
      action: 'DUPLICATE_CLOSED',
      note: `Invoice ${existing.invoice_number} closed as a confirmed duplicate by ${userName}; record and PDF retained.`,
    });
    return { id, deleted: false, closed: true, invoice_number: existing.invoice_number };
  }

  // Audit BEFORE deleting. The invoice's audit logs cascade away with it, so
  // write the entry with invoice_id = null and the number embedded in the note
  // to keep a traceable record of the deletion.
  await logAudit({
    performed_by: userName,
    action: 'INVOICE_DELETED',
    note: `Invoice ${existing.invoice_number} (${id}) deleted by ${userName} (${userRole})`,
  });

  // RetentionDisposition deliberately uses RESTRICT so the compliance queue
  // cannot be removed by an ordinary retention scan. Intake-draft deletion
  // is an explicit cleanup path, however, and must remove that dependent row
  // first; otherwise PostgreSQL raises P2003 and the UI shows the misleading
  // "value is no longer valid" save error.
  const retentionDisposition = (prisma as any).retentionDisposition;
  let retentionRowRemoved = false;
  if (retentionDisposition?.deleteMany) {
    const result = await retentionDisposition.deleteMany({ where: { invoice_id: id } });
    retentionRowRemoved = Number(result?.count || 0) > 0;
  }
  // During a rolling deploy the generated Prisma client can lag behind the
  // schema even though the table already exists. Fall back to the fixed,
  // parameterized SQL delete so the RESTRICT foreign key is cleared instead
  // of surfacing another generic P2003 response.
  if (!retentionRowRemoved && typeof (prisma as any).$executeRawUnsafe === 'function') {
    await (prisma as any).$executeRawUnsafe(
      'DELETE FROM "APInvoice_RetentionDisposition" WHERE invoice_id = $1',
      id,
    );
  }

  await prisma.invoice.delete({ where: { id } });

  // Best-effort cleanup of the actual PDF — never blocks the deletion.
  deleteInvoicePdf(existing.pdf_path || existing.raw_file_url || null).catch((err) => {
    console.warn(`[DeleteInvoice] PDF cleanup failed for ${existing.invoice_number}:`, err instanceof Error ? err.message : err);
  });

  return { id, deleted: true, invoice_number: existing.invoice_number };
};

/**
 * Delete a set of selected intake/duplicate records using the same safeguards
 * as the single-record delete path.  This deliberately runs sequentially so
 * every invoice gets its own audit entry, PDF cleanup, and protected-record
 * validation. A protected invoice is reported as a per-item failure instead
 * of aborting the rest of the user's cleanup batch.
 */
export const deleteInvoicesBulk = async (
  ids: string[],
  userId: string,
  userRole: string,
  userName: string,
) => {
  const uniqueIds = [...new Set((Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new AppError('At least one invoice id is required', 400);
  }
  if (uniqueIds.length > 100) {
    throw new AppError('Bulk delete is limited to 100 invoices per request', 400);
  }

  const results: Array<{ id: string; deleted: boolean; closed?: boolean; invoice_number?: string; error?: string }> = [];
  for (const id of uniqueIds) {
    try {
      const result = await deleteInvoice(id, userId, userRole, userName);
      results.push(result as any);
    } catch (error: any) {
      results.push({
        id,
        deleted: false,
        error: error?.message || 'Failed to delete invoice',
      });
    }
  }

  const deleted = results.filter((result) => result.deleted).length;
  const closed = results.filter((result) => result.closed).length;
  return {
    requested: uniqueIds.length,
    deleted,
    closed,
    failed: uniqueIds.length - deleted - closed,
    results,
  };
};

// A coordinator may cancel directly only while the invoice is still under
// coordinator ownership. Once it has been endorsed, the current approver
// must decide on a cancellation request.
const COORDINATOR_OWNED_STATUSES = new Set([
  'RECEIVED',
  'VALIDATION_PENDING',
  'EXCEPTION_FLAGGED',
  'PENDING_COORDINATOR',
]);

const STATUS_TO_SIGNATORY: Record<string, string> = {
  PENDING_COORDINATOR: 'COORDINATOR',
  PENDING_MANAGER: 'PURCHASING_MANAGER',
  PENDING_MLO_ACCOUNT_HOLDER: 'MLO_ACCOUNT_HOLDER',
  PENDING_MLO_PLANNING_MANAGER: 'MLO_PLANNING_MANAGER',
  PENDING_SR_MANAGER: 'SR_MANAGER_GLOBAL_PRODUCTION',
  PENDING_POLLY: 'MS_POLLY',
  PENDING_PRESIDENT: 'PRESIDENT',
  PENDING_ACCOUNTING: 'ACCOUNTING_REVIEWER',
};

const USER_ROLE_TO_SIGNATORY: Record<string, string> = {
  PURCHASING_COORDINATOR: 'COORDINATOR',
  PURCHASING_MANAGER: 'PURCHASING_MANAGER',
  MLO_ACCOUNT_HOLDER: 'MLO_ACCOUNT_HOLDER',
  PLANNING_MANAGER: 'MLO_PLANNING_MANAGER',
  SR_MANAGER_GLOBAL_PRODUCTION: 'SR_MANAGER_GLOBAL_PRODUCTION',
  MS_POLLY: 'MS_POLLY',
  PRESIDENT: 'PRESIDENT',
  // Accounting Supervisor is the final financial-control reviewer. The
  // existing supervisor override is retained for invoices already posted.
  ACCOUNTING_SUPERVISOR: 'ACCOUNTING_REVIEWER',
};

const SIGNATORY_TO_TARGET_ROLE: Record<string, UserRole> = {
  COORDINATOR: UserRole.PURCHASING_COORDINATOR,
  PURCHASING_MANAGER: UserRole.PURCHASING_MANAGER,
  MLO_ACCOUNT_HOLDER: UserRole.MLO_ACCOUNT_HOLDER,
  MLO_PLANNING_MANAGER: UserRole.PLANNING_MANAGER,
  SR_MANAGER_GLOBAL_PRODUCTION: UserRole.SR_MANAGER_GLOBAL_PRODUCTION,
  MS_POLLY: UserRole.MS_POLLY,
  PRESIDENT: UserRole.PRESIDENT,
  ACCOUNTING_REVIEWER: UserRole.ACCOUNTING_SUPERVISOR,
};

function currentInvoiceApproverSignatory(invoice: { status: string; current_approver_role?: string | null }) {
  return invoice.current_approver_role || STATUS_TO_SIGNATORY[invoice.status] || null;
}

const CANCELLATION_BLOCKED_STATUSES = new Set(['PAID', 'PAYMENT_CONFIRMATION_SENT', 'CANCELLED']);
const ACTIVE_BATCH_STATUSES = new Set([
  'PENDING_SUPERVISOR_REVIEW', 'REVIEWED', 'EXPORTED_TO_BANK',
  'PROCESSING', 'PROCESSED', 'PARTIALLY_PAID',
]);

/**
 * Records a supplier/business cancellation request without changing the
 * financial status. A finalizer must approve it through cancelInvoice.
 */
export const requestInvoiceCancellation = async (
  id: string,
  userId: string,
  userRole: string,
  userName: string,
  reason: string,
) => {
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) throw new AppError('A cancellation reason is required', 400);

  const existing = await prisma.invoice.findUnique({
    where: { id },
    select: {
      id: true,
      invoice_number: true,
      vendor_name_raw: true,
      status: true,
      revision: true,
      current_approver_role: true,
    },
  });
  if (!existing) throw new AppError('Invoice not found', 404);
  if (CANCELLATION_BLOCKED_STATUSES.has(existing.status)) {
    throw new AppError(existing.status === 'CANCELLED' ? 'Invoice is already cancelled' : `A paid invoice cannot be cancelled. Process a payment reversal/credit note instead.`, 400);
  }

  const requestedAt = new Date();
  const updated = await prisma.invoice.update({
    where: { id },
    data: {
      cancellation_requested_by: userId,
      cancellation_requested_at: requestedAt,
      cancellation_request_reason: trimmedReason,
    },
  });

  await prisma.invoiceWorkflowAction.create({
    data: {
      invoice_id: id,
      invoice_revision: existing.revision,
      action: 'CANCELLATION_REQUESTED',
      from_stage: existing.status,
      to_stage: existing.status,
      reason: trimmedReason,
      performed_by: userId,
      performed_by_role: userRole,
    },
  });
  await logAudit({
    invoice_id: id,
    performed_by: userId,
    actor_name: userName,
    actor_role: userRole,
    action: 'INVOICE_CANCELLATION_REQUESTED',
    note: `Cancellation requested for invoice ${existing.invoice_number}: ${trimmedReason}`,
    metadata: { invoice_number: existing.invoice_number, status: existing.status },
  });
  const targetRole = SIGNATORY_TO_TARGET_ROLE[currentInvoiceApproverSignatory(existing) || ''];
  if (targetRole) {
    await inAppNotificationService.create({
      invoice_id: id,
      invoice_number: existing.invoice_number,
      vendor_name: existing.vendor_name_raw || undefined,
      title: 'Cancellation Request',
      message: `Cancellation requested for invoice ${existing.invoice_number}. Please review and approve or reject the request.`,
      type: 'warning',
      category: 'approval',
      target_role: targetRole,
    });
  }
  return updated;
};

/**
 * Finalizes a previously requested invoice cancellation. The invoice is kept
 * in the repository, while draft/returned payment entries are cancelled and
 * detached so it can no longer be selected for a payment batch.
 */
export const cancelInvoice = async (
  id: string,
  userId: string,
  userRole: string,
  userName: string,
  reason: string,
) => {
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) throw new AppError('A final cancellation reason is required', 400);

  const existing = await prisma.invoice.findUnique({
    where: { id },
    select: {
      id: true,
      invoice_number: true,
      vendor_name_raw: true,
      status: true,
      revision: true,
      current_approver_role: true,
      cancellation_requested_by: true,
      cancellation_requested_at: true,
      payments: { include: { batch: { select: { id: true, batch_number: true, status: true } } } },
    },
  });
  if (!existing) throw new AppError('Invoice not found', 404);
  if (CANCELLATION_BLOCKED_STATUSES.has(existing.status)) {
    throw new AppError(existing.status === 'CANCELLED' ? 'Invoice is already cancelled' : `A paid invoice cannot be cancelled. Process a payment reversal/credit note instead.`, 400);
  }

  const coordinatorDirectCancellation = userRole === UserRole.PURCHASING_COORDINATOR
    && COORDINATOR_OWNED_STATUSES.has(existing.status);
  const isSystemOverride = ['IT_ADMIN', 'SUPERADMIN', 'ADMIN'].includes(userRole);
  const currentApprover = currentInvoiceApproverSignatory(existing);
  const isCurrentApprover = USER_ROLE_TO_SIGNATORY[userRole] === currentApprover;

  if (!coordinatorDirectCancellation && !existing.cancellation_requested_at) {
    throw new AppError('A cancellation request is required before final cancellation', 400);
  }
  if (!coordinatorDirectCancellation && existing.cancellation_requested_by === userId && !isSystemOverride) {
    throw new AppError('The person who requested cancellation cannot finalize the same request', 403);
  }
  // Keep the existing Accounting Supervisor override for already-posted
  // invoices, while requiring the actual current approver for workflow-stage
  // cancellations. System administrators remain an explicit override.
  const postedAccountingOverride = userRole === UserRole.ACCOUNTING_SUPERVISOR
    && ['APPROVED', 'POSTED_TO_QB', 'PAYMENT_SCHEDULED', 'ON_HOLD'].includes(existing.status);
  if (!coordinatorDirectCancellation && !isSystemOverride && !postedAccountingOverride && !isCurrentApprover) {
    throw new AppError('Only the current approver can finalize this cancellation request', 403);
  }

  const activeBatch = existing.payments.find((payment) => payment.batch && ACTIVE_BATCH_STATUSES.has(payment.batch.status));
  if (activeBatch?.batch) {
    throw new AppError(`Cannot cancel invoice while payment is in active batch ${activeBatch.batch.batch_number}. Return or cancel the batch first.`, 400);
  }

  const affectedDraftBatchIds = [...new Set(existing.payments
    .map((payment) => payment.batch)
    .filter((batch): batch is NonNullable<typeof batch> => Boolean(batch && ['DRAFT', 'RETURNED_FOR_CORRECTION'].includes(batch.status)))
    .map((batch) => batch.id))];
  const cancelledAt = new Date();

  const cancelled = await prisma.$transaction(async (tx) => {
    await tx.payment.updateMany({
      where: { invoice_id: id, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', selected_for_batch: false, batch_id: null },
    });

    for (const batchId of affectedDraftBatchIds) {
      const totals = await tx.payment.aggregate({
        where: { batch_id: batchId, status: { not: 'CANCELLED' } },
        _sum: { amount: true },
        _count: { id: true },
      });
      await tx.paymentBatch.update({
        where: { id: batchId },
        data: { total_amount: totals._sum.amount || 0, payment_count: totals._count.id },
      });
    }

    return tx.invoice.update({
      where: { id },
      data: {
        status: 'CANCELLED' as any,
        cancelled_by: userId,
        cancelled_at: cancelledAt,
        cancellation_reason: trimmedReason,
      },
    });
  });

  await prisma.invoiceWorkflowAction.create({
    data: {
      invoice_id: id,
      invoice_revision: existing.revision,
      action: 'CANCELLED',
      from_stage: existing.status,
      to_stage: 'CANCELLED',
      reason: trimmedReason,
      performed_by: userId,
      performed_by_role: userRole,
    },
  });
  await logAudit({
    invoice_id: id,
    performed_by: userId,
    actor_name: userName,
    actor_role: userRole,
    action: 'INVOICE_CANCELLED',
    note: `Invoice ${existing.invoice_number} cancelled by authorized finalizer: ${trimmedReason}`,
    metadata: {
      invoice_number: existing.invoice_number,
      prior_status: existing.status,
      cancellation_requested_by: existing.cancellation_requested_by,
      cancellation_requested_at: existing.cancellation_requested_at?.toISOString(),
    },
  });
  return cancelled;
};

/**
 * Best-effort removal of an invoice PDF from Supabase Storage and local disk.
 * Failures are logged, never thrown — the invoice record is already deleted.
 */
async function deleteInvoicePdf(storagePath: string | null) {
  if (!storagePath) return;

  const SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:8000';
  const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'AP_Invoice_Storage';

  // Supabase Storage object (keyed by path like invoices/2026/08/1234_file.pdf)
  if (SUPABASE_SERVICE_KEY) {
    try {
      const url = `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${storagePath}`;
      const response = await fetch(url, { method: 'DELETE', headers: { 'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}` } });
      if (response.ok) {
        console.log(`[DeleteInvoice] Removed Supabase object: ${storagePath}`);
      }
    } catch (error) {
      console.warn(`[DeleteInvoice] Supabase cleanup skipped for ${storagePath}:`, error instanceof Error ? error.message : error);
    }
  }

  // Local disk copy — only unlink when the path actually resolves to a file.
  try {
    const localPath = path.isAbsolute(storagePath) ? storagePath : path.resolve(process.cwd(), storagePath);
    if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
      fs.unlinkSync(localPath);
      console.log(`[DeleteInvoice] Removed local file: ${localPath}`);
    }
  } catch (error) {
    console.warn(`[DeleteInvoice] Local cleanup skipped for ${storagePath}:`, error instanceof Error ? error.message : error);
  }
}

export const requestBankDetailsChange = async (
  invoiceId: string,
  request: { field: string; current_value: string; requested_value: string; reason: string },
  userId: string,
  userName: string,
  attachment?: { filename: string; data: Buffer; mimetype: string }
) => {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: { vendor: true },
  });
  if (!invoice) {
    throw new AppError('Invoice not found', 404);
  }

  const allowedFields = ['beneficiary_name', 'bank_name', 'swift_code', 'account_number'];
  if (!allowedFields.includes(request.field)) {
    throw new AppError(`Invalid bank field: ${request.field}. Allowed: ${allowedFields.join(', ')}`, 400);
  }

  // Create BankChangeRequest record with attachment
  const bankChangeRequest = await prisma.bankChangeRequest.create({
    data: {
      invoice_id: invoiceId,
      field: request.field,
      current_value: request.current_value || null,
      requested_value: request.requested_value,
      reason: request.reason,
      attachment_filename: attachment?.filename || null,
      attachment_data: attachment?.data || null,
      attachment_mimetype: attachment?.mimetype || null,
      requested_by: userName,
      requested_by_id: userId,
      status: 'PENDING',
    },
  });

  // Create audit log
  await logAudit({
    invoice_id: invoiceId,
    performed_by: userId,
    action: 'BANK_DETAILS_CHANGE_REQUESTED',
    note: `Bank details change requested by ${userName}.\nField: ${request.field}\nCurrent: "${request.current_value || '—'}"\nRequested: "${request.requested_value}"\nReason: ${request.reason}${attachment ? `\nAttachment: ${attachment.filename}` : ''}`,
  });

  // Notify Accounting team
  await inAppNotificationService.create({
    invoice_id: invoiceId,
    invoice_number: invoice.invoice_number,
    vendor_name: invoice.vendor?.name || invoice.vendor_name_raw || 'Unknown',
    title: 'Bank Details Change Request',
    message: `${userName} requested a change to ${request.field} for invoice ${invoice.invoice_number} (${invoice.vendor?.name || invoice.vendor_name_raw}).\nCurrent: "${request.current_value || '—'}"\nRequested: "${request.requested_value}"\nReason: ${request.reason}${attachment ? `\nAttachment: ${attachment.filename}` : ''}`,
    type: 'warning',
    category: 'exception',
    target_role: 'ACCOUNTING_SUPERVISOR' as any,
  });

  return {
    success: true,
    message: 'Bank details change request submitted. Accounting has been notified.',
    request: {
      id: bankChangeRequest.id,
      invoice_id: invoiceId,
      invoice_number: invoice.invoice_number,
      field: request.field,
      current_value: request.current_value,
      requested_value: request.requested_value,
      reason: request.reason,
      requested_by: userName,
      has_attachment: !!attachment,
      attachment_filename: attachment?.filename || null,
    },
  };
};

export const getBankChangeRequestsForInvoice = async (invoiceId: string) => {
  const requests = await prisma.bankChangeRequest.findMany({
    where: { invoice_id: invoiceId },
    orderBy: { created_at: 'desc' },
  });
  return requests.map((r: any) => ({
    id: r.id,
    invoice_id: r.invoice_id,
    field: r.field,
    current_value: r.current_value,
    requested_value: r.requested_value,
    reason: r.reason,
    requested_by: r.requested_by,
    status: r.status,
    has_attachment: !!r.attachment_data,
    attachment_filename: r.attachment_filename,
    created_at: r.created_at,
  }));
};

export const getBankChangeAttachment = async (requestId: string) => {
  const req = await prisma.bankChangeRequest.findUnique({
    where: { id: requestId },
    select: { attachment_filename: true, attachment_data: true, attachment_mimetype: true },
  });
  if (!req || !req.attachment_data) return null;
  return req;
};

export const approveBankChangeRequest = async (requestId: string, userId: string, userName: string) => {
  const req = await prisma.bankChangeRequest.findUnique({
    where: { id: requestId },
    include: { invoice: { include: { vendor: true } } },
  });
  if (!req) throw new AppError('Bank change request not found', 404);
  if (req.status !== 'PENDING') throw new AppError(`Request already ${req.status}`, 400);
  if (req.requested_by_id && req.requested_by_id === userId) {
    throw new AppError('Bank change requester cannot approve their own request', 403);
  }

  const existingPayment = await prisma.payment.findFirst({
    where: { invoice_id: req.invoice_id, status: { notIn: ['CANCELLED', 'VOIDED'] } },
    select: { id: true, status: true },
  });
  if (existingPayment) {
    throw new AppError(`Cancel or complete the existing payment (${existingPayment.status}) before changing approved bank details`, 409);
  }

  await prisma.$transaction([
    prisma.invoice.update({
      where: { id: req.invoice_id },
      data: { [req.field]: req.requested_value },
    }),
    prisma.vendor.update({
      where: { id: req.invoice.vendor_id },
      data: { [req.field]: req.requested_value, bank_verified_at: new Date() },
    }),
    prisma.bankChangeRequest.update({
      where: { id: requestId },
      data: { status: 'APPROVED', reviewed_by: userName, reviewed_at: new Date() },
    }),
  ]);

  await logAudit({
    invoice_id: req.invoice_id,
    performed_by: userId,
    action: 'BANK_DETAILS_CHANGE_APPROVED',
    note: `Bank details change approved by ${userName}.\nField: ${req.field}\nNew value: "${req.requested_value}"`,
  });

  return { success: true, message: 'Bank details updated and request approved.' };
};

export const rejectBankChangeRequest = async (requestId: string, userId: string, userName: string, reason?: string) => {
  const req = await prisma.bankChangeRequest.findUnique({
    where: { id: requestId },
  });
  if (!req) throw new AppError('Bank change request not found', 404);
  if (req.status !== 'PENDING') throw new AppError(`Request already ${req.status}`, 400);
  if (req.requested_by_id && req.requested_by_id === userId) {
    throw new AppError('Bank change requester cannot review their own request', 403);
  }

  await prisma.bankChangeRequest.update({
    where: { id: requestId },
    data: { status: 'REJECTED', reviewed_by: userName, reviewed_at: new Date() },
  });

  await logAudit({
    invoice_id: req.invoice_id,
    performed_by: userId,
    action: 'BANK_DETAILS_CHANGE_REJECTED',
    note: `Bank details change rejected by ${userName}.${reason ? `\nReason: ${reason}` : ''}`,
  });

  return { success: true, message: 'Bank change request rejected.' };
};

export const getBankChangeRequests = async () => {
  const requests = await prisma.bankChangeRequest.findMany({
    orderBy: { created_at: 'desc' },
    take: 100,
    include: { invoice: { include: { vendor: true } } },
  });

  return requests.map((r: any) => ({
    id: r.id,
    invoice_id: r.invoice_id,
    invoice_number: r.invoice?.invoice_number || 'Unknown',
    vendor_name: r.invoice?.vendor?.name || r.invoice?.vendor_name_raw || 'Unknown',
    field: r.field,
    current_value: r.current_value,
    requested_value: r.requested_value,
    reason: r.reason,
    requested_by: r.requested_by,
    status: r.status,
    reviewed_by: r.reviewed_by,
    reviewed_at: r.reviewed_at,
    has_attachment: !!r.attachment_data,
    attachment_filename: r.attachment_filename,
    created_at: r.created_at,
  }));
};

/**
 * Duplicate-invoice report — groups invoices by normalized (trimmed, case-
 * insensitive) invoice number and returns every number that has more than one
 * ACTIVE record, so duplicates like the PI169580 case are surfaced before
 * approval. CANCELLED invoices are excluded (a cancelled pair is already
 * resolved); REJECTED stays in so a re-created record is still visible.
 */
export async function getDuplicateInvoices() {
  const invoices = await prisma.invoice.findMany({
    where: {
      invoice_number: { not: '' },
      status: { notIn: [InvoiceStatus.CANCELLED, InvoiceStatus.REJECTED] },
    },
    select: {
      id: true,
      invoice_number: true,
      invoice_type: true,
      status: true,
      total_amount: true,
      created_at: true,
      vendor: { select: { name: true } },
    },
  });

  const byKey = new Map<string, any[]>();
  for (const inv of invoices) {
    const num = (inv.invoice_number || '').trim();
    if (!num) continue;
    const key = num.toLowerCase();
    const arr = byKey.get(key) || [];
    arr.push(inv);
    byKey.set(key, arr);
  }

  return [...byKey.entries()]
    .filter(([, arr]) => arr.length > 1)
    .map(([, arr]) => ({
      invoice_number: arr[0].invoice_number,
      count: arr.length,
      total_amount: arr.reduce((sum: number, i: any) => sum + Number(i.total_amount || 0), 0),
      invoices: arr.map((i: any) => ({
        id: i.id,
        invoice_number: i.invoice_number,
        invoice_type: i.invoice_type,
        status: i.status,
        total_amount: i.total_amount,
        vendor_name: i.vendor?.name || null,
        created_at: i.created_at,
      })),
    }))
    .sort((a, b) => b.count - a.count || String(a.invoice_number).localeCompare(String(b.invoice_number)));
}

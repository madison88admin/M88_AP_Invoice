/**
 * Payable Document Guard
 *
 * Single source of truth for deciding whether a document is a *payable*
 * invoice (can enter the AP workflow as an invoice record).
 *
 * Why this exists:
 * - Non-invoice documents (packing lists, AWBs, statements of account, receipts,
 *   payment advices, layouts) have historically leaked into the invoice table
 *   through the manual upload path — e.g. HKWSO DHL AWBs, ATX Freight Packing
 *   Lists, and HSBC statements all appear as invoice records (2026-08/09).
 * - The file watcher and email intake both had their own ad-hoc checks
 *   (intakeReviewReason / NON_INVOICE_HINTS). The manual upload path (POST
 *   /api/invoices and confirm-ocr) had none — that was the loophole.
 *
 * Usage:
 * - Intake paths (watcher/email): call `getPayableBlockReason(ocrResult, fileName)`
 *   before creating an invoice record.
 * - Validation: `validatePayableDocument(invoice)` is RULE 20 and runs on every
 *   validateInvoice() so even manually-created records get caught.
 * - Proforma invoices are allowed into the AP system for review and tracking,
 *   but remain blocked from direct posting to QuickBooks by the posting guard.
 */

import { hasStrongNonInvoiceHeading } from './nonInvoiceSuppression';

/** Document types that can never become an AP invoice record. */
export const NON_PAYABLE_DOCUMENT_TYPES = new Set<string>([
  'PACKING_LIST',
  'PACKING_SLIP',
  'AIRWAY_BILL',
  'AWB',
  'DELIVERY_RECEIPT',
  'DELIVERY_NOTE',
  'SHIPMENT_RECEIPT',
  'GOODS_RECEIPT',
  'BILL_OF_LADING',
  'CARGO_MANIFEST',
  'SHIPPING_DOCUMENT',
  'SHIPMENT_DOCUMENT',
  'PURCHASE_ORDER',
  'PAYMENT_ADVICE',
  'BILL_PAYMENT',
  'PAYMENT_BILL',
  'PAYMENT_RECEIPT',
  'REMITTANCE_ADVICE',
  'RECEIPT',
  'STATEMENT',
  'STATEMENT_OF_ACCOUNT',
  'DEBIT_NOTE',
  'CREDIT_NOTE',
  'CREDIT_MEMO',
  'OTHER',
  'UNKNOWN',
  'EXPORT_INVOICE',
  'TECH_PACK',
  'TRIM_RECEIPT',
  'FORWARDER_BILLING_INVOICE',
  'FORWARDERS_BILLING_INVOICE',
  'EXPEDITOR_BILLING_INVOICE',
  'EXPEDITORS_BILLING_INVOICE',
  'FORWARDER_INVOICE',
  'EXPEDITOR_INVOICE',
  'EXPEDITORS_INVOICE',
  'WAYBILL',
  'WAYBILL_DOC',
]);

/**
 * Filename hints that indicate a non-invoice document. Mirrors the intent of
 * nonInvoiceSuppression.ts but WITHOUT the over-broad "layout" and "quote"
 * terms that caused valid invoices to be parked (see 30d log: 672 parked with
 * "invoice number could not be extracted", many were LAYOUT files that are
 * genuinely non-invoices, but the same rule also caught valid invoices).
 *
 * Generic invoice filenames remain allowed; the explicit excluded document
 * names below are blocked before they can create an AP invoice record.
 */
export const NON_INVOICE_FILENAME_HINTS =
  /(?:^|[^a-z0-9]|packinglist)(statement(?:\s*of\s*account)?|account\s*statement|packing\s*(?:list|slip)|packinglist|p_?list|delivery\s*(?:note|receipt)|goods\s*received?|purchase\s*order|sales\s*order|order\s*confirmation|remittance|payment\s*advice|shipping\s*document|shipment\s*document|air\s*way\s*bill|airway\s*bill|awb|waybill|bill\s*of\s*lading|cargo\s*manifest|do\s*madison|transport\s*label|bill\s*stub|account\s*information|shipment\s*receipt|tech\s*pack|trim\s*(?:received|receipt|sample)|forwarder(?:['’]s|s)?\s+billing\s+invoice|expeditors?\s+billing\s+invoice|forwarder(?:['’]s|s)?\s+invoice|expeditors?\s+invoice)/i;

/**
 * Explicit shipment/supporting-document names are hard blocks even when an
 * OCR engine incorrectly labels the attachment as a normal INVOICE. Commercial
 * and tax-invoice filenames are intentionally excluded here so the AI/header
 * classifier can decide whether they are payable supplier invoices.
 */
const HARD_EXCLUDED_FILENAME_HINTS =
  /(?:air\s*way\s*bill|airway\s*bill|\bawb\b|waybill|packing\s*(?:list|slip)|packinglist|shipment\s+receipt|shipmentreceipt|bill\s+payment|billpayment|payment\s+bill|paymentbill|payment\s+receipt|paymentreceipt|tech\s*pack|techpack|trim\s*(?:received|receipt|sample)|trimreceived|trimreceipt|forwarder(?:['’]s|s)?\s+billing\s+invoice|forwarders?billinginvoice|expeditors?\s+billing\s+invoice|expeditors?billinginvoice|forwarder(?:['’]s|s)?\s+invoice|forwarders?invoice|expeditors?\s+invoice|expeditors?invoice)/i;

/** Strong headings for payment/shipment paperwork, even when OCR labels it INVOICE. */
const NON_PAYABLE_TEXT_HINTS =
  /(?:\b(?:shipment\s+receipt|bill\s+payment|payment\s+bill|payment\s+receipt)\b|(?:^|\n)\s*\*?waybill\s+doc\*?|(?:^|\n)\s*waybill\s*[:#]?\s*[A-Z0-9-]{4,})/i;

/** Debit notes are never payable AP invoice records, even when OCR misses the document type. */
const DEBIT_NOTE_HINTS = /\bDEBIT\s+(?:NOTE|MEMO)\b/i;
const CREDIT_NOTE_HINTS = /\bCREDIT\s+(?:NOTE|MEMO)\b/i;
// Suppliers commonly abbreviate Debit Note as `DN` in the filename (for
// example `...-DN-IX-2026.pdf`) even when OCR returns the generic INVOICE type.
const DEBIT_NOTE_FILENAME_HINTS = /(?:^|[^A-Z0-9])(?:DEBIT[\s_-]*NOTE|DN)(?:[^A-Z0-9]|$)/i;

/** Shipping/customs paperwork can contain complete invoice-like fields but is
 * explicitly not the supplier's payable bill. These declarations must beat
 * the generic commercial-invoice escape hatch. */
const CUSTOMS_ONLY_HINTS = /\b(?:for\s+customs\s+(?:purpose|clearance)\s+only|customs\s+clearance\s+only|commercial\s+invoice\s+will\s+be\s+issued\s+for\s+billing\s+purpose)\b/i;
// An "EXPORT INVOICE" header is a customs/shipping document, not the
// supplier payable invoice. This must win even when OCR also returns complete
// invoice-like fields or labels it as COMMERCIAL_INVOICE.
const EXPORT_INVOICE_HEADING = /(?:^|\n)\s*export\s*invoice\b/i;

// Business rule: these headers identify supporting/customs paperwork, not the
// supplier payable invoice. They must remain blocked even if an OCR engine
// also extracts a complete invoice number/date/amount or incorrectly labels
// the document as INVOICE.
const STRICT_NON_PAYABLE_HEADER = /\b(?:export\s*invoice|tech\s*pack|trim\s*(?:receipt|received|sample)|(?:forwarder|expeditor)(?:['’]s|s)?\s*(?:billing\s*)?invoice)\b/i;

function compactEntityName(value: unknown): string {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Madison88-issued commercial/export documents are not supplier payables.
 * Older OCR rows sometimes used the issuer (Madison88) as `vendor_name`,
 * which then created an UNKNOWN VENDOR record. Block only an exact internal
 * entity identity plus invoice/commercial header evidence; do not infer from
 * a generic ship-to or customer name.
 */
function isInternalMadisonIssuer(doc: PayableCheckInput): boolean {
  const vendorKey = compactEntityName(doc.vendor_name);
  const billToKey = compactEntityName(doc.bill_to_entity);
  const internalKeys = new Set(['MADISON88', 'MADISON88LTD', 'MADISON88LIMITED', 'MADISON88HKLIMITED', 'MADISONLIMITED']);
  const firstPage = String(doc.raw_text || '').slice(0, 1800);
  const hasInvoiceHeader = /\b(?:commercial\s+invoice|sales\s+invoice|invoice)\b/i.test(firstPage);
  return Boolean(hasInvoiceHeader && (internalKeys.has(vendorKey) || (billToKey && vendorKey === billToKey)));
}

function hasStrictNonPayableHeader(doc: PayableCheckInput, docType: string): boolean {
  if (['EXPORT_INVOICE', 'TECH_PACK', 'TRIM_RECEIPT', 'FORWARDER_BILLING_INVOICE', 'EXPEDITOR_BILLING_INVOICE', 'FORWARDER_INVOICE', 'EXPEDITOR_INVOICE'].includes(docType)) return true;
  return STRICT_NON_PAYABLE_HEADER.test(String(doc.raw_text || '').slice(0, 1600));
}

/**
 * Commercial Invoice is a payable subtype, but only with core invoice data.
 *
 * Some OCR engines incorrectly set `is_non_invoice_document` or
 * `payable_candidate=false` when they see shipping language in the body of a
 * commercial invoice.  The legal heading and core invoice fields are a
 * stronger signal than that noisy flag, so use them as a narrow escape hatch.
 */
export function isValidCommercialInvoice(doc: PayableCheckInput, docType: string): boolean {
  // OCR engines occasionally call a real commercial invoice a STATEMENT when
  // the page contains account/balance language.  Allow the stronger
  // invoice-header evidence to correct that label, but only when all core
  // payable fields are present.
  // Indonesian Faktur Pajak documents are tax invoices issued by the supplier.
  // They are only payable when the OCR contains strong tax-invoice evidence and
  // the normal AP fields are present; a bare classification/filename remains
  // blocked by the non-payable guard below.
  if (!['COMMERCIAL', 'COMMERCIAL_INVOICE', 'INVOICE', 'SALES', 'STATEMENT', 'OTHER', 'UNKNOWN', 'FAKTUR_PAJAK'].includes(docType)) return false;
  const invoiceNumber = String(doc.invoice_number || '').trim();
  const vendorName = String(doc.vendor_name || '').trim();
  const invoiceDate = String(doc.invoice_date || '').trim();
  const totalAmount = Number(String(doc.total_amount ?? '').replace(/[^0-9.-]/g, ''));
  const firstPage = String(doc.raw_text || '').replace(/\r\n?/g, '\n').slice(0, 1600);
  const hasCommercialHeading = /\b(?:commercial\s+invoice|tax\s+invoice|sales\s+invoice|invoice)\b/i.test(firstPage);
  const hasTaxInvoiceHeading = /\b(?:faktur\s+pajak|tax\s+invoice)\b/i.test(firstPage);
  const hasInvoiceFieldLabels = /\b(?:invoice\s*(?:no|number)|invoice\s*date|total(?:\s+amount)?|amount\s+due|faktur\s+pajak|harga\s+jual|jumlah\s+ppn|dpp)\b/i.test(firstPage);
  const filename = String(doc.fileName || '');
  const hasInvoiceFilename = /(?:^|[^a-z])(?:invoice|inv|a\/?ci|ci)\s*[-_]?\s*[a-z0-9]/i.test(filename);
  const dateRequirementSatisfied = Boolean(invoiceDate) || (docType === 'FAKTUR_PAJAK' && hasTaxInvoiceHeading);
  return Boolean(invoiceNumber && vendorName && dateRequirementSatisfied && Number.isFinite(totalAmount) && totalAmount > 0
    && hasInvoiceFieldLabels && (hasCommercialHeading || hasTaxInvoiceHeading || hasInvoiceFilename));
}

/** Focused guard used by legacy intake review paths for the newly requested exclusions. */
export function getShipmentBillBlockReason(doc: PayableCheckInput): string | null {
  const classification = doc.document_classification || undefined;
  const docType = String(classification?.document_type || doc.document_type || doc.source_document_type || doc.invoice_type || '').toUpperCase();
  const isProforma = docType === 'PROFORMA' || docType === 'PROFORMA_INVOICE';
  const validCommercialInvoice = !hasStrictNonPayableHeader(doc, docType) && isValidCommercialInvoice(doc, docType);
  if (classification && classification.payable_candidate === false && !validCommercialInvoice && !isProforma) {
    return `Document classification ${String(classification.document_type || docType || 'UNKNOWN').toUpperCase()} is not eligible for invoice creation`;
  }
  if (docType === 'SHIPMENT_RECEIPT' || docType === 'BILL_PAYMENT' || docType === 'PAYMENT_BILL' || docType === 'PAYMENT_RECEIPT') {
    return `Document type ${docType} is not eligible for invoice creation`;
  }
  const text = String(doc.raw_text || '');
  if (NON_PAYABLE_TEXT_HINTS.test(text)) {
    return 'Document heading identifies a shipment receipt or bill payment document — not eligible for invoice creation';
  }
  const fileName = String(doc.fileName || '').replace(/[_-]+/g, ' ');
  if (fileName && /\b(?:shipment\s+receipt|bill\s+payment|payment\s+bill|payment\s+receipt)\b/i.test(fileName)) {
    return `Filename identifies a shipment receipt or bill payment document (${doc.fileName}) — not eligible for invoice creation`;
  }
  return null;
}

export function filenameIsHardExcluded(fileName: string): boolean {
  return HARD_EXCLUDED_FILENAME_HINTS.test(String(fileName || '').replace(/[_-]+/g, ' '));
}

/**
 * Filename-only decisive block, evaluated by intake paths BEFORE upload/OCR.
 *
 * Only signals that getPayableBlockReason treats as decisive AFTER OCR are
 * allowed here (currently: debit notes). Parking on these hints pre-OCR can
 * therefore never change an end state — the same filenames are decisive after
 * extraction regardless of OCR results — it only skips the OCR/retry cycle
 * the guard would deterministically undo anyway (e.g. the Fjall Raven debit
 * notes that paid two full OCR runs per delivery before parking).
 */
export function getFilenameOnlyBlockReason(fileName: string): string | null {
  const normalized = String(fileName || '').replace(/[_-]+/g, ' ');
  if (DEBIT_NOTE_HINTS.test(normalized) || DEBIT_NOTE_FILENAME_HINTS.test(String(fileName || ''))) {
    return 'Debit notes are not eligible for invoice creation';
  }
  return null;
}

/**
 * Substring-level test used by the guard. Compromise between the strict word-
 * boundary regex above (avoids false positives like "recipient") and the need
 * to catch concatenated names like "ATXFreightPackingList_THK.pdf".
 */
export function filenameLooksNonInvoice(fileName: string): boolean {
  const normalized = String(fileName || '').replace(/[_-]+/g, ' ');
  // Fast path: concatenated forms (PackingList, AirwayBill, StatementOfAccount)
  if (/(packinglist|airwaybill|statementofaccount|deliverynote|waybillcopy|commercialinvoice|fakturpajak|techpack|trimreceived|trimreceipt|forwarders?billinginvoice|expeditors?billinginvoice|forwarders?invoice|expeditors?invoice)/i.test(normalized)) return true;
  return NON_INVOICE_FILENAME_HINTS.test(normalized);
}

/** Filename hints that POSITIVELY identify an invoice document. */
const _INVOICE_FILENAME_HINTS =
  /\b(?:invoice|inv\b|debit\s*note|credit\s*note|commercial|proforma|sales\s*invoice)\b|\b(?:invp|si|ci|pi)\d{4,}\b/i;

/**
 * Strong text signals from the document body (raw_text) that it is a statement
 * of account rather than a single payable invoice — multiple balance lines.
 */
const STATEMENT_TEXT_HINTS =
  /\b(?:statement\s+of\s+account|account\s+statement|opening\s+balance|closing\s+balance|balance\s+brought\s+forward|balance\s+carried\s+forward)\b/i;

export interface PayableCheckInput {
  document_type?: string | null;
  invoice_type?: string | null;
  source_document_type?: string | null;
  is_non_invoice_document?: boolean | null;
  raw_text?: string | null;
  fileName?: string | null;
  invoice_number?: string | null;
  vendor_name?: string | null;
  bill_to_entity?: string | null;
  total_amount?: unknown;
  currency?: string | null;
  invoice_date?: string | Date | null;
  document_classification?: {
    document_type?: string | null;
    payable_candidate?: boolean | null;
    confidence?: number | null;
    reasons?: string[] | null;
  } | null;
}

/**
 * Evidence-based fallback for OCR classifications that are UNKNOWN/OTHER.
 *
 * OCR providers can extract every payable field correctly while missing the
 * first-page heading (this is what happened for IA00512138 and IA00512129).
 * Those files must become reviewable exception invoices instead of being
 * silently left only in Intake Review.  This helper is deliberately narrow:
 * it only applies to unknown-like classifications, requires all core AP
 * fields, and rejects explicit non-invoice headers/filenames.
 */
export function hasStrongInvoiceEvidence(doc: PayableCheckInput): boolean {
  const classificationType = String(
    doc.document_classification?.document_type || doc.document_type || doc.source_document_type || doc.invoice_type || '',
  ).trim().toUpperCase().replace(/[ -]+/g, '_');
  if (classificationType && !['UNKNOWN', 'OTHER'].includes(classificationType)) return false;

  const fileName = String(doc.fileName || '');
  const rawText = String(doc.raw_text || '');
  const firstPage = rawText.replace(/\r\n?/g, '\n').slice(0, 2000);
  if (filenameIsHardExcluded(fileName) || filenameLooksNonInvoice(fileName)) return false;
  if (hasStrictNonPayableHeader(doc, classificationType)
    || CUSTOMS_ONLY_HINTS.test(firstPage)
    || EXPORT_INVOICE_HEADING.test(firstPage)
    || hasStrongNonInvoiceHeading(firstPage)
    || STATEMENT_TEXT_HINTS.test(firstPage)
    || DEBIT_NOTE_HINTS.test(firstPage)
    || CREDIT_NOTE_HINTS.test(firstPage)) return false;

  const invoiceNumber = String(doc.invoice_number || '').trim();
  const vendorName = String(doc.vendor_name || '').trim();
  const invoiceDate = String(doc.invoice_date || '').trim();
  const amount = Number(String(doc.total_amount ?? '').replace(/[^0-9.-]/g, ''));
  const currency = String(doc.currency || '').trim().toUpperCase();
  if (!invoiceNumber || !vendorName || !invoiceDate || !currency || !Number.isFinite(amount) || amount <= 0) return false;

  const invoiceFileName = _INVOICE_FILENAME_HINTS.test(fileName);
  const invoiceHeader = /\b(?:invoice|tax\s+invoice|sales\s+invoice|commercial\s+invoice)\b/i.test(firstPage);
  const invoiceFieldLabels = /\b(?:invoice\s*(?:no|number)|invoice\s*date|total(?:\s+amount)?|amount\s+due)\b/i.test(firstPage);
  return invoiceFileName || (invoiceHeader && invoiceFieldLabels);
}

/**
 * Returns a reason string if the document must NOT be created as an invoice
 * record; null when the document is payable/allowed.
 */
export function getPayableBlockReason(
  doc: PayableCheckInput,
  options?: { skipFilenameHints?: boolean }
): string | null {
  const classification = doc.document_classification || undefined;
  // OCR classification is the strongest signal. Do not let a caller relabel
  // a packing list/AWB as INVOICE after classification has already rejected it.
  const docType = String(
    classification?.document_type || doc.document_type || doc.source_document_type || doc.invoice_type || ''
  ).toUpperCase();
  const isProforma = docType === 'PROFORMA' || docType === 'PROFORMA_INVOICE';
  const rawText = String(doc.raw_text || '');
  if (isInternalMadisonIssuer(doc)) {
    return 'Document issuer matches the Madison88 bill-to entity; it is a commercial/sales document, not a supplier payable invoice';
  }
  if (hasStrictNonPayableHeader(doc, docType)) {
    return `Document header identifies ${docType || 'a non-invoice document'} and is not eligible for payable invoice creation`;
  }
  if (docType === 'EXPORT_INVOICE' || EXPORT_INVOICE_HEADING.test(rawText.slice(0, 1600))) {
    return 'Export Invoice documents are customs/shipping purposes only and are not eligible for payable invoice creation';
  }
  if (CUSTOMS_ONLY_HINTS.test(rawText)) {
    return 'Document is for customs/shipping purposes only and is not the supplier payable invoice';
  }
  const validCommercialInvoice = isValidCommercialInvoice(doc, docType);

  if (classification && classification.payable_candidate === false && !isProforma) {
    const label = String(classification.document_type || docType || 'UNKNOWN').toUpperCase();
    return `Document classification ${label} is not payable — debit notes and supporting documents cannot enter the AP workflow`;
  }

  // 1. Explicit non-invoice flag from OCR (DHL AWB detector etc.)
  if (doc.is_non_invoice_document && !validCommercialInvoice && !isProforma) {
    return 'Document is a shipping/non-invoice document (OCR detection) — not eligible for invoice creation';
  }

  // 2. Hard-blocked document types
  if (NON_PAYABLE_DOCUMENT_TYPES.has(docType) && !validCommercialInvoice && !isProforma) {
    return `Document type ${docType} is not eligible for invoice creation`;
  }

  // A debit-note heading is decisive even when structured OCR classification is missing.
  const fileNameText = String(doc.fileName || '').replace(/[_-]+/g, ' ');
  if (DEBIT_NOTE_HINTS.test(rawText)
    || DEBIT_NOTE_HINTS.test(fileNameText)
    || DEBIT_NOTE_FILENAME_HINTS.test(String(doc.fileName || ''))) {
    return 'Debit notes are not eligible for invoice creation';
  }
  if (CREDIT_NOTE_HINTS.test(rawText) || /(?:^|[^A-Z0-9])(?:CREDIT[\s_-]*(?:NOTE|MEMO))/.test(String(doc.fileName || '').toUpperCase())) {
    return 'Credit memos are not standalone payable invoices; link them to the original invoice for accounting review';
  }

  // 3. Statement-of-account text signals (even if type extraction failed)
  const text = rawText;
  if (text && hasStrongNonInvoiceHeading(text) && !validCommercialInvoice) {
    return 'Document heading identifies an excluded non-invoice document';
  }
  if (text && STATEMENT_TEXT_HINTS.test(text) && !validCommercialInvoice) {
    return 'Document contains statement-of-account markers (opening/closing balance) — not eligible for invoice creation';
  }
  const shipmentBillReason = getShipmentBillBlockReason(doc);
  if (shipmentBillReason) return shipmentBillReason;

  // 4. Filename hints — decisive ONLY when the extracted document type is
  //    missing/unknown (avoid re-parking valid invoices whose filename merely
  //    contains a hint word). When the type is clearly INVOICE/PROFORMA/etc.,
  //    trust the document body over the filename.
  //    Underscores/hyphens are normalized to spaces (same as
  //    nonInvoiceSuppression.ts) so `AWB_543505` and `PackingList_THK` match.
  const fileName = String(doc.fileName || '');
  if (fileName && filenameIsHardExcluded(fileName) && !validCommercialInvoice) {
    return `Filename identifies an excluded non-invoice document (${fileName}) — not eligible for invoice creation`;
  }
  if (fileName && !options?.skipFilenameHints) {
    const typeLooksPayable =
      docType.startsWith('INVOICE') ||
      docType === 'PROFORMA' ||
      docType === 'PROFORMA_INVOICE' ||
      docType === 'COMMERCIAL' ||
      docType === 'COMMERCIAL_INVOICE' ||
      docType === 'SALES' ||
      docType === 'DEBIT_NOTE' ||
      docType === 'CREDIT_NOTE';

    const normalizedFileName = fileName.replace(/[_-]+/g, ' ');
    if (!typeLooksPayable && filenameLooksNonInvoice(normalizedFileName)) {
      return `Filename indicates a non-invoice document (${fileName}) — not eligible for invoice creation`;
    }
  }

  return null;
}

/**
 * Validation rule (RULE 20) — runs inside validateInvoice() so that even
 * manually-created invoice records are caught. Returns a ValidationResult
 * shape compatible with the validation rules engine.
 */
export function validatePayableDocument(invoice: {
  invoice_number?: string | null;
  vendor_name_raw?: string | null;
  total_amount?: unknown;
  invoice_date?: string | Date | null;
  invoice_type?: string | null;
  source_document_type?: string | null;
  pdf_path?: string | null;
  raw_file_url?: string | null;
  source?: string | null;
  ocr_raw_data?: any;
}): { passed: boolean; message: string; detail?: string } {
  // Reconstruct the filename from the stored PDF path (last segment).
  const pdfRef = invoice.pdf_path || invoice.raw_file_url || '';
  const fileName = pdfRef ? decodeURIComponent(String(pdfRef).split('/').pop() || '') : '';

  const ocrRaw = invoice.ocr_raw_data || {};
  const doc: PayableCheckInput = {
    document_type: ocrRaw.document_type,
    source_document_type: invoice.source_document_type,
    invoice_type: invoice.invoice_type,
    is_non_invoice_document: ocrRaw.is_non_invoice_document,
    raw_text: typeof ocrRaw.raw_text === 'string' ? ocrRaw.raw_text.slice(0, 20000) : '',
    fileName,
    invoice_number: invoice.invoice_number,
    vendor_name: invoice.vendor_name_raw,
    bill_to_entity: (invoice as any).bill_to_entity,
    total_amount: invoice.total_amount == null ? null : String(invoice.total_amount),
    invoice_date: invoice.invoice_date,
    document_classification: ocrRaw.document_classification,
  };

  const reason = getPayableBlockReason(doc);

  if (reason) {
    return {
      passed: false,
      message: 'Document is not a payable invoice',
      detail: reason,
    };
  }

  return { passed: true, message: 'Document is a payable invoice type' };
}

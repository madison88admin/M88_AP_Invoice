import { describe, it, expect } from 'vitest';
import {
  filenameIsHardExcluded,
  getFilenameOnlyBlockReason,
  getPayableBlockReason,
  hasStrongInvoiceEvidence,
  validatePayableDocument,
} from './payableDocumentGuard';

describe('payableDocumentGuard — getFilenameOnlyBlockReason (pre-OCR gate)', () => {
  it('blocks the exact debit-note attachment class that leaked (Fjall Raven)', () => {
    expect(getFilenameOnlyBlockReason('DEBIT NOTE- Fjall Raven F26 Bulk + F27 SMS trims UJDB26-964_1791879995189.pdf'))
      .toBe('Debit notes are not eligible for invoice creation');
  });

  it('blocks the filename forms the decisive post-OCR branch also blocks', () => {
    expect(getFilenameOnlyBlockReason('Debit Note ABC.pdf')).toBe('Debit notes are not eligible for invoice creation');
    expect(getFilenameOnlyBlockReason('DEBIT_NOTE_Acme.pdf')).toBe('Debit notes are not eligible for invoice creation');
    expect(getFilenameOnlyBlockReason('V2026-DN-IX-00123.pdf')).toBe('Debit notes are not eligible for invoice creation');
  });

  it('never blocks payables — gate keeps every non-debit filename advisory', () => {
    expect(getFilenameOnlyBlockReason('INVOICE-25-00700 - Madison 88.pdf')).toBeNull();
    expect(getFilenameOnlyBlockReason('銷售發票_ Invoice- (1609178)- Madison 88.pdf')).toBeNull();
    expect(getFilenameOnlyBlockReason('SPPB - 002487 - PAXAR.pdf')).toBeNull();
    expect(getFilenameOnlyBlockReason('BC40 - 002487 - PAXAR.pdf')).toBeNull();
    expect(getFilenameOnlyBlockReason('')).toBeNull();
  });

  it('is consistent with the decisive post-OCR branch for the same filenames', () => {
    const fileName = 'DEBIT NOTE- Fjall Raven F26 Bulk + F27 SMS trims UJDB26-964.pdf';
    expect(getPayableBlockReason({ fileName, document_type: 'INVOICE' }))
      .toBe(getFilenameOnlyBlockReason(fileName));
  });
});

describe('payableDocumentGuard — getPayableBlockReason', () => {
  it('allows a plain INVOICE', () => {
    expect(getPayableBlockReason({ document_type: 'INVOICE' })).toBeNull();
  });

  it('blocks a Madison88-issued commercial document from AP payable intake', () => {
    expect(getPayableBlockReason({
      document_type: 'COMMERCIAL',
      vendor_name: 'Madison 88',
      bill_to_entity: 'MADISON_88_LTD',
      invoice_number: 'DB-NO1130-1',
      invoice_date: '2026-12-04',
      total_amount: 2542,
      raw_text: 'Madison88\nCOMMERCIAL INVOICE\nInvoice No: DB-NO1130-1\nSHIP TO: DB Equipment AS\nTOTAL USD 2542.00',
    })).toMatch(/Madison88|supplier payable/i);
  });

  it('allows proforma and SALES but blocks DEBIT_NOTE documents', () => {
    expect(getPayableBlockReason({ document_type: 'PROFORMA_INVOICE' })).toBeNull();
    expect(getPayableBlockReason({ document_type: 'PROFORMA' })).toBeNull();
    expect(getPayableBlockReason({ document_type: 'SALES' })).toBeNull();
    expect(getPayableBlockReason({ document_type: 'DEBIT_NOTE' })).toMatch(/DEBIT_NOTE/);
    expect(getPayableBlockReason({
      document_type: 'COMMERCIAL',
      invoice_number: 'CI-123',
      vendor_name: 'Avery Dennison RIS Vietnam Co. Limited',
      invoice_date: '2026-09-25',
      total_amount: 7.47,
      raw_text: 'COMMERCIAL INVOICE\nInvoice No: CI-123\nTOTAL USD 7.47',
      fileName: 'Commercial_Invoice_CI-123.pdf',
    })).toBeNull();
    expect(getPayableBlockReason({ document_type: 'TECH_PACK' })).toMatch(/TECH_PACK/);
    expect(getPayableBlockReason({ document_type: 'TRIM_RECEIPT' })).toMatch(/TRIM_RECEIPT/);
    expect(getPayableBlockReason({ document_type: 'FAKTUR_PAJAK' })).toBeNull();
    expect(getPayableBlockReason({
      document_type: 'FAKTUR_PAJAK',
      invoice_number: 'SIC261000032',
      vendor_name: 'PT SUPER DRY MARINE',
      invoice_date: '2026-10-20',
      total_amount: 2899320,
      fileName: 'PT Super Dry_ SIC261000032_Dry Sac.pdf',
      raw_text: 'DRAFT FAKTUR PAJAK\nPT SUPER DRY MARINE\nNo. Faktur Pajak: SIC261000032\nTanggal: 20/10/2026\nHarga Jual: 2.899.320,00\nJumlah PPN: 289.932,00',
    })).toBeNull();
    expect(getPayableBlockReason({ document_type: 'FORWARDER_BILLING_INVOICE' })).toMatch(/FORWARDER_BILLING_INVOICE/);
    expect(getPayableBlockReason({ document_type: 'EXPEDITORS_BILLING_INVOICE' })).toMatch(/EXPEDITORS_BILLING_INVOICE/);
  });

  it('blocks packing lists, AWBs, statements, payment advices', () => {
    expect(getPayableBlockReason({ document_type: 'PACKING_LIST' })).toMatch(/PACKING_LIST/);
    expect(getPayableBlockReason({ document_type: 'AIRWAY_BILL' })).toMatch(/AIRWAY_BILL/);
    expect(getPayableBlockReason({ document_type: 'STATEMENT' })).toMatch(/STATEMENT/);
    expect(getPayableBlockReason({ document_type: 'PAYMENT_ADVICE' })).toMatch(/PAYMENT_ADVICE/);
    expect(getPayableBlockReason({ document_type: 'SHIPMENT_RECEIPT' })).toMatch(/SHIPMENT_RECEIPT/);
    expect(getPayableBlockReason({ document_type: 'BILL_PAYMENT' })).toMatch(/BILL_PAYMENT/);
    expect(getPayableBlockReason({ document_type: 'UNKNOWN' })).toMatch(/UNKNOWN/);
  });

  it('blocks customs-only paperwork even when it has complete invoice fields', () => {
    expect(getPayableBlockReason({
      document_type: 'INVOICE',
      invoice_number: '3109D246096',
      vendor_name: 'SML (HONG KONG) LIMITED',
      invoice_date: '2026-09-04',
      total_amount: 4.68,
      raw_text: 'INVOICE\nInvoice ID: 3109D246096\nTHIS IS FOR CUSTOMS PURPOSE ONLY.\nTotal amount: HKD 4.68',
    })).toMatch(/customs\/shipping purposes only|not eligible/);

    expect(getPayableBlockReason({
      document_type: 'COMMERCIAL_INVOICE',
      invoice_number: 'HDH26091670',
      vendor_name: 'PAXAR (CHINA) LIMITED',
      invoice_date: '2026-09-16',
      total_amount: 107.43,
      raw_text: 'EXPORT INVOICE\nCOMMERCIAL INVOICE WILL BE ISSUED FOR BILLING PURPOSE\nTotal USD 107.43',
    })).toMatch(/not eligible/);
  });

  it('allows an OCR-misclassified statement when the header is a complete commercial invoice', () => {
    expect(getPayableBlockReason({
      document_type: 'STATEMENT',
      fileName: 'menryACI26003712-ACI26003712.pdf',
      raw_text: 'AVERY DENNISON\nCOMMERCIAL INVOICE\nInvoice No: A/CI-26-003712\nInvoice Date: 10/06/2026\nTotal Amount: USD 1214.45',
      invoice_number: 'A/CI-26-003712',
      vendor_name: 'AVERY DENNISON (PT. AVERY INDONESIA.)',
      invoice_date: '2026-10-06',
      total_amount: 1214.45,
    })).toBeNull();
  });

  it('blocks an Export Invoice header even when OCR returns payable fields', () => {
    expect(getPayableBlockReason({
      document_type: 'COMMERCIAL_INVOICE',
      raw_text: 'EXPORT INVOICE\nInvoice No: EX-26001\nInvoice Date: 2026-10-14\nTotal Amount: USD 1200',
      invoice_number: 'EX-26001',
      vendor_name: 'Supplier Limited',
      invoice_date: '2026-10-14',
      total_amount: 1200,
    })).toMatch(/not eligible/i);
  });

  it('blocks an explicit EXPORT_INVOICE document classification', () => {
    expect(getPayableBlockReason({ document_type: 'EXPORT_INVOICE' })).toMatch(/EXPORT_INVOICE|Export Invoice/);
    expect(getPayableBlockReason({ document_type: 'COMMERCIAL_INVOICE', raw_text: 'EXPORTINVOICE\nCustoms value USD 100' })).toMatch(/Export Invoice|not eligible/i);
  });

  it('blocks a WAYBILL DOC header even when OCR classified the document as commercial', () => {
    expect(getPayableBlockReason({
      document_type: 'COMMERCIAL',
      invoice_number: '1951068348',
      vendor_name: 'PAXAR (CHINA) LIMITED',
      invoice_date: '2026-11-23',
      total_amount: 280.61,
      raw_text: '*WAYBILL DOC*\nDHL\nNot to be attached to package - Hand to Courier\nExport Invoice\nCOMMERCIAL INVOICE WILL BE ISSUED FOR BILLING PURPOSE',
    })).toMatch(/not eligible|shipping|non-invoice/i);
  });

  it('blocks debit-note text or filenames when OCR misses the document type', () => {
    expect(getPayableBlockReason({ raw_text: 'DEBIT NOTE DN-42 TOTAL USD 100.00' })).toMatch(/Debit notes/);
    expect(getPayableBlockReason({ fileName: 'debit-note-DN-42.pdf' })).toMatch(/Debit notes/);
    expect(getPayableBlockReason({ document_type: 'INVOICE', fileName: '044-UJI-DN-IX-2026_REVISE.pdf' })).toMatch(/Debit notes/);
  });

  it('blocks when OCR flags is_non_invoice_document', () => {
    const reason = getPayableBlockReason({ document_type: 'INVOICE', is_non_invoice_document: true });
    expect(reason).toMatch(/shipping\/non-invoice/);
  });

  it('blocks a commercial invoice when AI explicitly marks the header non-payable', () => {
    expect(getPayableBlockReason({
      document_type: 'INVOICE',
      is_non_invoice_document: true,
      document_classification: { document_type: 'INVOICE', payable_candidate: false, confidence: 0.92 },
      invoice_number: 'PL00000263849',
      vendor_name: 'Nilorn East Asia Limited',
      invoice_date: '2026-09-28',
      total_amount: 133.56,
      raw_text: 'Nilorn East Asia Limited\nCommercial Invoice\nCustoms Invoice No. PL00000263849\nDocument Date 28/09/2026\nTotal Declared Value USD 133.56',
      fileName: 'HKWSO1237147_CI.pdf',
    })).toMatch(/not payable/i);
  });

  it('trusts the OCR document classification over a relabeled INVOICE type', () => {
    expect(getPayableBlockReason({
      document_type: 'INVOICE',
      document_classification: {
        document_type: 'PACKING_LIST',
        payable_candidate: false,
        confidence: 0.99,
      },
    })).toMatch(/classification PACKING_LIST/);
  });

  it('blocks an unknown classification before an invoice record can be created', () => {
    expect(getPayableBlockReason({
      document_type: 'INVOICE',
      document_classification: {
        document_type: 'UNKNOWN',
        payable_candidate: false,
        confidence: 0.30,
      },
    })).toMatch(/classification UNKNOWN/);
  });

  it('blocks statement-of-account text markers even when type extraction failed', () => {
    const reason = getPayableBlockReason({
      document_type: '',
      raw_text: 'ACME Corp\nStatement of Account\nOpening Balance 1,000\nClosing Balance 2,000',
    });
    expect(reason).toMatch(/statement-of-account/);
  });

  it('hard-excluded filename blocks even when document type is clearly payable', () => {
    // Type unknown + AWB filename → blocked
    expect(
      getPayableBlockReason({ document_type: '', fileName: 'HKWSO1233291_DHL_AWB.pdf' })
    ).toMatch(/non-invoice document/);

    // The customer-specified AWB exclusion remains blocked even if OCR says INVOICE.
    expect(
      getPayableBlockReason({ document_type: 'INVOICE', fileName: 'HKWSO1233291_DHL_AWB.pdf' })
    ).toMatch(/excluded non-invoice/);
  });

  it('does not re-park valid invoices whose filename merely contains hint words', () => {
    // These were over-blocked by the old NON_INVOICE_HINTS regex
    expect(
      getPayableBlockReason({ document_type: 'INVOICE', fileName: 'INV MADISON88 TO UWU - HELLY HANSEN 6 BOX DS 2.pdf' })
    ).toBeNull();
    expect(
      getPayableBlockReason({ document_type: 'INVOICE', fileName: 'Layout approval sheet with INV-100.pdf' })
    ).toBeNull();
  });

  it('blocks classic non-invoice filenames with unknown type', () => {
    expect(getPayableBlockReason({ fileName: 'ATXFreightPackingList_THK-164107.pdf' })).toMatch(/non-invoice/);
    expect(getPayableBlockReason({ fileName: 'statement_of_account_sep.pdf' })).toMatch(/non-invoice/);
    expect(getPayableBlockReason({ fileName: 'WAYBILL_18_8168_2423.pdf' })).toMatch(/non-invoice/);
    expect(getPayableBlockReason({ fileName: 'Commercial_Invoice_2026-01.pdf' })).toBeNull();
    expect(getPayableBlockReason({ fileName: 'Faktur_Pajak_E832798169.pdf' })).toBeNull();
    expect(getPayableBlockReason({ fileName: 'TechPack_SS27.pdf' })).toMatch(/non-invoice/);
    expect(getPayableBlockReason({ fileName: 'Trim_Receipt_PO-123.pdf' })).toMatch(/non-invoice/);
  });

  it('hard-blocks all customer-specified filenames even when OCR says INVOICE', () => {
    const fileNames = [
      'Air_Way_Bill_123.pdf',
      'Packing_List_123.pdf',
      'TechPack_SS27.pdf',
      'Trim_Receipt_PO-123.pdf',
      "Forwarder's_Billing_Invoice_Expeditors_123.pdf",
      'EXPEDITORS_BILLING_INVOICE_123.pdf',
    ];
    for (const fileName of fileNames) {
      expect(filenameIsHardExcluded(fileName)).toBe(true);
      expect(getPayableBlockReason({ document_type: 'INVOICE', fileName }, { skipFilenameHints: true })).toMatch(/excluded non-invoice/);
    }
  });

  it('hard-blocks forwarder billing invoices even when OCR says INVOICE', () => {
    const fileNames = [
      "Forwarder's Billing Invoice.pdf",
      'Forwarders_Billing_Invoice_Expeditors.pdf',
      'EXPEDITOR_BILLING_INVOICE_123.pdf',
    ];
    for (const fileName of fileNames) {
      expect(filenameIsHardExcluded(fileName)).toBe(true);
      expect(getPayableBlockReason({ document_type: 'INVOICE', fileName }, { skipFilenameHints: true })).toMatch(/excluded non-invoice/);
    }
  });

  it('blocks forwarder billing invoice headings even when OCR labels the type as invoice', () => {
    const reason = getPayableBlockReason({
      document_type: 'INVOICE',
      raw_text: "FORWARDER'S BILLING INVOICE\nInvoice No: FWD-123\nTOTAL USD 100.00",
    });
    expect(reason).toMatch(/not eligible/);
  });

  it('blocks shipment receipt and bill payment headings even when OCR labels them as invoices', () => {
    expect(getPayableBlockReason({ document_type: 'INVOICE', raw_text: 'SHIPMENT RECEIPT\nOrder: PO-123' })).toMatch(/shipment receipt/i);
    expect(getPayableBlockReason({ document_type: 'INVOICE', raw_text: 'BILL PAYMENT\nPayment Reference: BP-123' })).toMatch(/bill payment/i);
    expect(getPayableBlockReason({ document_type: 'INVOICE', fileName: 'Shipment_Receipt_123.pdf' }, { skipFilenameHints: true })).toMatch(/shipment receipt/i);
    expect(getPayableBlockReason({ document_type: 'INVOICE', fileName: 'Bill_Payment_123.pdf' }, { skipFilenameHints: true })).toMatch(/bill payment/i);
  });
});

describe('payableDocumentGuard — strong invoice evidence fallback', () => {
  it('recognizes an UNKNOWN OCR type when all core fields and an invoice filename are present', () => {
    expect(hasStrongInvoiceEvidence({
      document_type: 'UNKNOWN',
      invoice_number: 'IA00512138',
      vendor_name: 'CHECKPOINT SYSTEMS LIMITED',
      invoice_date: '2026-11-09',
      currency: 'USD',
      total_amount: 5006.65,
      fileName: 'Invoice - IA00512138.pdf',
    })).toBe(true);
  });

  it('rejects explicit non-invoice filenames even when the fields look complete', () => {
    expect(hasStrongInvoiceEvidence({
      document_type: 'UNKNOWN',
      invoice_number: 'IA00512139',
      vendor_name: 'CHECKPOINT SYSTEMS LIMITED',
      invoice_date: '2026-11-09',
      currency: 'USD',
      total_amount: 5006.65,
      fileName: 'Packing_List_IA00512139.pdf',
    })).toBe(false);
  });
});

describe('payableDocumentGuard — validatePayableDocument (RULE 20 input shape)', () => {
  it('passes a normal invoice record', () => {
    const result = validatePayableDocument({
      invoice_type: 'INVOICE',
      source_document_type: 'INVOICE',
      pdf_path: 'invoices/2026/09/123_INV-100.pdf',
      ocr_raw_data: {},
    });
    expect(result.passed).toBe(true);
  });

  it('passes a proforma invoice record for review and tracking', () => {
    const result = validatePayableDocument({
      invoice_type: 'PROFORMA',
      source_document_type: 'PROFORMA_INVOICE',
      pdf_path: 'invoices/2026/09/PI-100.pdf',
      ocr_raw_data: { document_type: 'PROFORMA_INVOICE', is_non_invoice_document: true },
    });
    expect(result.passed).toBe(true);
  });

  it('passes a complete commercial invoice record for AI/header review', () => {
    const result = validatePayableDocument({
      invoice_number: 'CI-123',
      vendor_name_raw: 'Avery Dennison RIS Vietnam Co. Limited',
      invoice_type: 'COMMERCIAL',
      pdf_path: 'invoices/2026/09/Commercial_Invoice_CI-123.pdf',
      invoice_date: '2026-09-25',
      total_amount: 7.47,
      ocr_raw_data: { raw_text: 'COMMERCIAL INVOICE\nInvoice No: CI-123\nTOTAL USD 7.47' },
    });
    expect(result.passed).toBe(true);
  });

  it('fails a record whose source document type is PACKING_LIST', () => {
    const result = validatePayableDocument({
      invoice_type: 'INVOICE',
      source_document_type: 'PACKING_LIST',
      pdf_path: 'invoices/2026/08/123_ATXFreightPackingList.pdf',
      ocr_raw_data: {},
    });
    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/PACKING_LIST/);
  });

  it('fails a record with ocr_raw_data.is_non_invoice_document set', () => {
    const result = validatePayableDocument({
      invoice_type: 'INVOICE',
      pdf_path: 'invoices/2026/08/123.pdf',
      ocr_raw_data: { is_non_invoice_document: true },
    });
    expect(result.passed).toBe(false);
  });

  it('uses invoice_type when source_document_type is absent', () => {
    const result = validatePayableDocument({
      invoice_type: 'STATEMENT',
      pdf_path: 'invoices/2026/08/123_HSBC_statement.pdf',
      ocr_raw_data: {},
    });
    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/STATEMENT/);
  });

  it('honors an AI non-payable decision even when OCR calls the document an invoice', () => {
    const result = validatePayableDocument({
      invoice_type: 'INVOICE',
      raw_file_url: 'invoices/2026/09/commercial-invoice.pdf',
      ocr_raw_data: {
        raw_text: 'COMMERCIAL INVOICE\nInvoice No: CI-123\nTOTAL 10.00',
        document_classification: { document_type: 'COMMERCIAL_INVOICE', payable_candidate: false },
      },
    });
    expect(result.passed).toBe(false);
  });
});

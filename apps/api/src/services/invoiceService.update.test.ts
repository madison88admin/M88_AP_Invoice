import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoiceFindUnique, invoiceFindFirst, vendorFindFirst, invoiceUpdate, signatureUpdateMany, workflowActionCreate, logAuditMock, saveCorrection } = vi.hoisted(() => ({
  invoiceFindUnique: vi.fn(),
  invoiceFindFirst: vi.fn(),
  vendorFindFirst: vi.fn(),
  invoiceUpdate: vi.fn(),
  signatureUpdateMany: vi.fn(),
  workflowActionCreate: vi.fn(),
  logAuditMock: vi.fn(),
  saveCorrection: vi.fn(),
}));

vi.mock('../config/database', () => ({
  default: {
    invoice: { findUnique: invoiceFindUnique, update: invoiceUpdate, findFirst: invoiceFindFirst },
    signature: { updateMany: signatureUpdateMany },
    invoiceWorkflowAction: { create: workflowActionCreate },
    vendor: { findFirst: vendorFindFirst, create: vi.fn() },
  },
}));

vi.mock('./auditLogService', () => ({
  logAudit: logAuditMock,
  resolveAuditActorNames: vi.fn(),
}));

vi.mock('./fieldDecisionEngine', () => ({
  fieldDecisionEngine: { saveCorrection },
}));

vi.mock('./vendorMatchingService', () => ({ matchVendor: vi.fn() }));
vi.mock('./inAppNotificationService', () => ({ inAppNotificationService: {} }));

import { updateInvoice } from './invoiceService';

function existingInvoice(overrides: Record<string, any> = {}) {
  return {
    id: 'inv-edit',
    invoice_number: 'PCI-26031623',
    invoice_type: 'INVOICE',
    invoice_date: new Date('2026-08-01'),
    due_date: new Date('2026-08-31'),
    total_amount: 100,
    currency: 'USD',
    category: 'TRIMS',
    bill_to_entity: 'MADISON_88_LTD',
    vendor_id: 'vendor-1',
    vendor_name_raw: 'Test Vendor',
    status: 'REJECTED',
    revision: 2,
    ocr_raw_data: null,
    mpo_number: null,
    mpo_base_number: null,
    beneficiary_name: null,
    bank_name: null,
    swift_code: null,
    account_number: null,
    ...overrides,
  };
}

beforeEach(() => {
  invoiceFindUnique.mockReset();
  invoiceFindFirst.mockReset();
  vendorFindFirst.mockReset();
  invoiceUpdate.mockReset();
  signatureUpdateMany.mockReset();
  workflowActionCreate.mockReset();
  logAuditMock.mockReset();
  saveCorrection.mockReset();
  signatureUpdateMany.mockResolvedValue({ count: 1 });
  workflowActionCreate.mockResolvedValue({});
  logAuditMock.mockResolvedValue({});
  saveCorrection.mockResolvedValue({});
  invoiceFindFirst.mockResolvedValue(null);
  vendorFindFirst.mockResolvedValue({ id: 'vendor-avery', name: 'Avery Dennison (PT. Paxar INDONESIA.)' });
});

describe('updateInvoice persistence and re-approval controls', () => {
  it('allows vendor correction when the only matching record is already a resolved duplicate', async () => {
    const existing = existingInvoice({ vendor_id: 'unknown-vendor', status: 'REJECTED' });
    invoiceFindUnique.mockResolvedValue(existing);
    invoiceUpdate.mockImplementation(async ({ data }: any) => ({
      ...existing,
      ...data,
      vendor: null,
      signatures: [],
      exceptions: [],
      stage_timestamps: [],
      status: 'REJECTED',
    }));

    await updateInvoice(
      'inv-edit',
      { vendor_id: 'vendor-avery', edit_reason: 'Correct vendor from matching invoice PDF' },
      'coordinator-1',
      'PURCHASING_COORDINATOR',
      'Sarah'
    );

    expect(invoiceFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        vendor_id: 'vendor-avery',
        NOT: {
          duplicate_review_status: {
            in: ['DUPLICATE_SUBMISSION', 'CONFIRMED_DUPLICATE', 'SUPERSEDED'],
          },
        },
      }),
    }));
    expect(invoiceUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ vendor: { connect: { id: 'vendor-avery' } } }),
    }));
  });

  it('continues to block an active matching invoice from the same vendor', async () => {
    const existing = existingInvoice({ vendor_id: 'unknown-vendor', status: 'REJECTED' });
    invoiceFindUnique.mockResolvedValue(existing);
    invoiceFindFirst.mockResolvedValue({ id: 'active-match' });

    await expect(updateInvoice(
      'inv-edit',
      { vendor_id: 'vendor-avery', edit_reason: 'Correct vendor' },
      'coordinator-1',
      'PURCHASING_COORDINATOR',
      'Sarah'
    )).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invoice number "PCI-26031623" already exists for the selected vendor',
    });
    expect(invoiceUpdate).not.toHaveBeenCalled();
  });

  it('persists a rejected-invoice correction, increments revision, and restarts validation', async () => {
    const existing = existingInvoice();
    invoiceFindUnique.mockResolvedValue(existing);
    invoiceUpdate.mockImplementation(async ({ data }: any) => ({
      ...existing,
      ...data,
      vendor: null,
      signatures: [],
      exceptions: [],
      stage_timestamps: [],
      // Avoid launching the asynchronous validator inside this focused unit test.
      status: 'REJECTED',
    }));

    const result = await updateInvoice(
      'inv-edit',
      { total_amount: 125, edit_reason: 'Corrected amount from supplier invoice' },
      'coordinator-1',
      'PURCHASING_COORDINATOR',
      'April Joy Diasanta'
    );

    expect(invoiceUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'inv-edit' },
      data: expect.objectContaining({
        total_amount: 125,
        revision: 3,
        status: 'VALIDATION_PENDING',
        current_approver_role: null,
      }),
    }));
    expect(signatureUpdateMany).toHaveBeenCalled();
    expect(workflowActionCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        invoice_revision: 3,
        action: 'MATERIAL_EDIT_REVALIDATION_REQUIRED',
      }),
    }));
    expect(logAuditMock).toHaveBeenCalledWith(expect.objectContaining({
      performed_by: 'April Joy Diasanta',
      action: 'INVOICE_UPDATED',
      note: expect.stringContaining('total_amount: "100" → "125"'),
    }));
    expect(result._persisted_values.total_amount).toBe(125);
  });

  it('rejects Debit Note as an editable document type', async () => {
    const existing = existingInvoice({ status: 'RECEIVED' });
    invoiceFindUnique.mockResolvedValue(existing);
    invoiceUpdate.mockImplementation(async ({ data }: any) => ({
      ...existing,
      ...data,
      vendor: null,
      signatures: [],
      exceptions: [],
      stage_timestamps: [],
      status: 'PENDING_COORDINATOR',
    }));

    await expect(updateInvoice(
      'inv-edit',
      { invoice_type: 'DEBIT_NOTE', edit_reason: 'Correct document classification' },
      'coordinator-1',
      'PURCHASING_COORDINATOR',
      'April Joy Diasanta'
    )).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining('DEBIT_NOTE') });
  });

  it('accepts Proforma as an editable document type', async () => {
    const existing = existingInvoice({ status: 'RECEIVED' });
    invoiceFindUnique.mockResolvedValue(existing);
    invoiceUpdate.mockImplementation(async ({ data }: any) => ({
      ...existing,
      ...data,
      vendor: null,
      signatures: [],
      exceptions: [],
      stage_timestamps: [],
      status: 'PENDING_COORDINATOR',
    }));

    await expect(updateInvoice(
      'inv-edit',
      { invoice_type: 'PROFORMA', edit_reason: 'Correct document classification' },
      'coordinator-1',
      'PURCHASING_COORDINATOR',
      'April Joy Diasanta'
    )).resolves.toMatchObject({ invoice_type: 'PROFORMA' });
  });

  it('blocks Purchasing from creating a new Vendor Master row in the invoice editor', async () => {
    invoiceFindUnique.mockResolvedValue(existingInvoice({ status: 'RECEIVED' }));

    await expect(updateInvoice(
      'inv-edit',
      { new_vendor_name: 'Unapproved Supplier', edit_reason: 'Supplier correction' },
      'coordinator-1',
      'PURCHASING_COORDINATOR',
      'April Joy Diasanta'
    )).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('vendor-master request workflow'),
    });
    expect(invoiceUpdate).not.toHaveBeenCalled();
  });
});

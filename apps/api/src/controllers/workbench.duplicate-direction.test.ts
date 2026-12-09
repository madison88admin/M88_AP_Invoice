import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoiceFindMany: vi.fn(),
  invoiceFindUnique: vi.fn(),
  invoiceUpdate: vi.fn(),
  reviewFindFirst: vi.fn(),
  reviewUpdateMany: vi.fn(),
  exceptionUpdateMany: vi.fn(),
  auditCreate: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('../config/database', () => ({
  default: {
    invoice: { findMany: mocks.invoiceFindMany, findUnique: mocks.invoiceFindUnique, update: mocks.invoiceUpdate },
    duplicateRevisionReview: { findFirst: mocks.reviewFindFirst },
    $transaction: mocks.transaction,
  },
}));
vi.mock('../services/auditLogService', () => ({ logAudit: vi.fn() }));
vi.mock('../services/fieldDecisionEngine', () => ({ fieldDecisionEngine: {} }));
vi.mock('../services/correctionLogService', () => ({ correctionLogService: {} }));
vi.mock('../utils/mpoLineMatching', () => ({ matchMPOLines: vi.fn() }));
vi.mock('../services/accountingControlService', () => ({
  normalizeInvoiceReference: (value: unknown) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
  resolveDuplicateRevisionReview: vi.fn(),
}));

import { duplicates, resolveDuplicate } from './workbench';

const canonical = {
  id: 'canonical-1', invoice_number: 'PCI-10881864', normalized_invoice_number: 'PCI10881864',
  vendor_id: 'paxar-id', vendor_name_raw: 'Avery Dennison (PT. Paxar Indonesia.)',
  vendor: { name: 'Avery Dennison (PT. Paxar Indonesia.)' }, source: 'MANUAL_UPLOAD',
  total_amount: 101.91, invoice_hash: 'same-pdf-hash', invoice_type: 'INVOICE',
  status: 'EXCEPTION_FLAGGED', workflow_status: 'DUPLICATE_REVIEW', duplicate_review_status: 'PENDING',
  duplicate_reviews: [{ id: 'review-1', status: 'PENDING', candidate_invoice_id: 'unknown-1', reason: 'Matched invoice reference' }],
  exceptions: [], payments: [], legal_hold: false,
};

const unknownCopy = {
  ...canonical, id: 'unknown-1', vendor_id: 'unknown-vendor-id', vendor_name_raw: 'UNKNOWN VENDOR',
  vendor: { name: 'UNKNOWN VENDOR' }, source: 'EMAIL', duplicate_reviews: [],
  exceptions: [{ id: 'exception-1', reason: 'DUPLICATE_INVOICE', status: 'PENDING' }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.invoiceFindMany.mockResolvedValue([canonical]);
  mocks.invoiceFindUnique.mockResolvedValue(unknownCopy);
  mocks.invoiceUpdate.mockImplementation(({ where, data }: any) => Promise.resolve({ id: where.id, ...data }));
  mocks.reviewFindFirst.mockResolvedValue({ ...canonical.duplicate_reviews[0], invoice: canonical });
  mocks.reviewUpdateMany.mockResolvedValue({ count: 1 });
  mocks.exceptionUpdateMany.mockResolvedValue({ count: 1 });
  mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
  const tx = {
    duplicateRevisionReview: { updateMany: mocks.reviewUpdateMany },
    invoice: { update: mocks.invoiceUpdate },
    exception: { updateMany: mocks.exceptionUpdateMany },
    auditLog: { create: mocks.auditCreate },
  };
  mocks.transaction.mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx));
});

describe('UNKNOWN VENDOR exact-hash duplicate direction', () => {
  it('presents the UNKNOWN VENDOR email copy as the duplicate target', async () => {
    const res = { json: vi.fn() } as any;
    await duplicates({} as any, res, vi.fn());

    expect(res.json).toHaveBeenCalledWith([expect.objectContaining({
      invoice: expect.objectContaining({ id: 'unknown-1' }),
      match: expect.objectContaining({ id: 'canonical-1' }),
      resolution_mode: 'UNKNOWN_VENDOR_EXACT_PDF_DUPLICATE',
      resolution_target_invoice_id: 'unknown-1',
    })]);
  });

  it('closes only the UNKNOWN VENDOR copy and clears duplicate hold on the mapped invoice atomically', async () => {
    const req = {
      params: { id: 'unknown-1' },
      body: { resolution: 'MARK_DUPLICATE', related_invoice_id: 'canonical-1', note: 'Same file confirmed' },
      user: { id: 'reviewer-1' },
    } as any;
    const res = { json: vi.fn() } as any;
    await resolveDuplicate(req, res, vi.fn());

    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.invoiceUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'unknown-1' },
      data: expect.objectContaining({ status: 'CANCELLED', duplicate_review_status: 'DUPLICATE_SUBMISSION', is_duplicate: true }),
    }));
    expect(mocks.invoiceUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'canonical-1' },
      data: expect.objectContaining({ duplicate_review_status: 'RESOLVED', workflow_status: 'RECEIVED', is_duplicate: false }),
    }));
    expect(mocks.auditCreate).toHaveBeenCalledTimes(2);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 'unknown-1' }));
  });
});

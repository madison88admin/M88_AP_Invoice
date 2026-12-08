import { describe, expect, it } from 'vitest';
import { getPendingApprovalsForUser, getReturnedInvoicesForUser } from './approvalQueue';

const returnedInvoice = (stage: string, coordinatorApproved: boolean) => ({
  id: 'invoice-1',
  invoice_number: 'INV-001',
  vendor_id: 'vendor-1',
  vendor_name: 'ACG INTERNATIONAL CO., LTD',
  total_amount: 100,
  currency: 'USD',
  invoice_date: '2026-10-01',
  invoice_received_date: '2026-10-01',
  payment_terms: 'NET_30',
  invoice_type: 'INVOICE',
  category: 'TRIMS',
  status: stage === 'COORDINATOR' ? 'PENDING_COORDINATOR' : 'PENDING_MANAGER',
  current_stage: stage,
  signatures: [
    {
      id: 'coordinator-signature',
      signatory_role: 'COORDINATOR',
      signatory_name: 'Sarah',
      signatory_user_id: 'coordinator-1',
      signed_at: coordinatorApproved ? '2026-10-05T09:00:00.000Z' : undefined,
      approval_status: coordinatorApproved ? 'APPROVED' : 'RECONFIRMATION_REQUIRED',
      ocr_detected: false,
      invalidated_at: '2026-10-05T08:00:00.000Z',
      invalidation_reason: 'Correct MPO and vendor details',
    },
    {
      id: 'manager-signature',
      signatory_role: 'PURCHASING_MANAGER',
      signatory_name: 'Maricar',
      signatory_user_id: 'manager-1',
      signed_at: undefined,
      approval_status: 'RECONFIRMATION_REQUIRED',
      ocr_detected: false,
      invalidated_at: '2026-10-05T08:00:00.000Z',
      invalidation_reason: 'Correct MPO and vendor details',
    },
  ],
  exceptions: [],
  stage_timestamps: [],
  audit_logs: [{
    id: 'return-log',
    invoice_id: 'invoice-1',
    action: 'RETURNED_FOR_CORRECTION',
    performed_by: 'manager-1',
    note: 'Reason: Correct MPO and vendor details',
    created_at: '2026-10-05T08:00:00.000Z',
  }],
} as any);

describe('returned invoice routing visibility', () => {
  it('shows a manager-returned invoice only to the coordinator while it is in coordinator stage', () => {
    const invoice = returnedInvoice('COORDINATOR', false);

    expect(getReturnedInvoicesForUser([invoice], { id: 'coordinator-1', name: 'Sarah', role: 'PURCHASING_COORDINATOR' })).toHaveLength(1);
    expect(getReturnedInvoicesForUser([invoice], { id: 'manager-1', name: 'Maricar', role: 'PURCHASING_MANAGER' })).toHaveLength(0);
  });

  it('routes legacy pending-stage payloads to the exact coordinator who signed', () => {
    const invoice = returnedInvoice('COORDINATOR', false);
    invoice.current_stage = 'PENDING_COORDINATOR';

    expect(getReturnedInvoicesForUser([invoice], { id: 'coordinator-1', name: 'Sarah', role: 'PURCHASING_COORDINATOR' })).toHaveLength(1);
    expect(getReturnedInvoicesForUser([invoice], { id: 'another-coordinator', name: 'Another Coordinator', role: 'PURCHASING_COORDINATOR' })).toHaveLength(0);
  });

  it('shows the returned invoice to the manager only after coordinator approval advances the stage', () => {
    const invoice = returnedInvoice('PURCHASING_MANAGER', true);

    expect(getReturnedInvoicesForUser([invoice], { id: 'coordinator-1', name: 'Sarah', role: 'PURCHASING_COORDINATOR' })).toHaveLength(0);
    expect(getReturnedInvoicesForUser([invoice], { id: 'manager-1', name: 'Maricar', role: 'PURCHASING_MANAGER' })).toHaveLength(1);
  });

  it('hides legacy manager-stage returns even when the manager signature lacks reconfirmation metadata', () => {
    const invoice = returnedInvoice('PURCHASING_MANAGER', false);
    (invoice.signatures as any[])[1].approval_status = undefined;

    expect(getReturnedInvoicesForUser([invoice], { id: 'manager-1', name: 'Maricar', role: 'PURCHASING_MANAGER' })).toHaveLength(0);
  });
});

describe('approval queue revision alignment', () => {
  it('moves a manager queue item into the inbox after coordinator submission advances its status', () => {
    const invoice = {
      id: 'invoice-handoff',
      invoice_number: 'TVN-SO-019996-2',
      vendor_id: 'vendor-1',
      vendor_name: 'TRIMCO GROUP (VIETNAM CO LTD)',
      total_amount: 54.16,
      currency: 'USD',
      invoice_date: '2026-08-17',
      invoice_received_date: '2026-08-18',
      payment_terms: 'NET_30',
      invoice_type: 'INVOICE',
      category: 'TRIMS',
      revision: 1,
      status: 'PENDING_COORDINATOR',
      signatures: [
        { signatory_role: 'COORDINATOR', signed_at: undefined, approval_status: 'PENDING', invoice_revision: 1, ocr_detected: false },
        { signatory_role: 'PURCHASING_MANAGER', signed_at: undefined, approval_status: 'PENDING', invoice_revision: 1, ocr_detected: false },
      ],
      exceptions: [],
      stage_timestamps: [],
      audit_logs: [],
    } as any;
    const manager = { id: 'manager-1', name: 'Maricar', role: 'PURCHASING_MANAGER' };

    expect(getPendingApprovalsForUser([invoice], manager)).toHaveLength(0);

    invoice.signatures[0].signed_at = '2026-08-18T02:59:54.000Z';
    invoice.signatures[0].approval_status = 'APPROVED';
    invoice.status = 'PENDING_MANAGER';
    invoice.current_approver_role = 'PURCHASING_MANAGER';

    expect(getPendingApprovalsForUser([invoice], manager).map((row) => row.invoice_number)).toEqual(['TVN-SO-019996-2']);
  });

  it('does not show an invoice whose only pending signature belongs to an old revision', () => {
    const invoice = {
      id: 'invoice-revised',
      invoice_number: 'HK29785699',
      vendor_id: 'vendor-1',
      vendor_name: 'PAXAR (CHINA) LTD',
      total_amount: 148.85,
      currency: 'USD',
      invoice_date: '2026-08-28',
      invoice_received_date: '2026-08-28',
      payment_terms: 'NET_30',
      invoice_type: 'INVOICE',
      category: 'TRIMS',
      revision: 3,
      status: 'PENDING_MANAGER',
      signatures: [{
        id: 'stale-manager-signature',
        signatory_role: 'PURCHASING_MANAGER',
        signatory_name: 'Maricar',
        signatory_user_id: 'manager-1',
        signed_at: undefined,
        approval_status: 'RECONFIRMATION_REQUIRED',
        invoice_revision: 2,
        ocr_detected: false,
      }],
      exceptions: [],
      stage_timestamps: [],
      audit_logs: [],
    } as any;

    expect(getPendingApprovalsForUser([invoice], {
      id: 'manager-1',
      name: 'Maricar',
      role: 'PURCHASING_MANAGER',
    })).toHaveLength(0);
  });

  it('keeps a pending signature from the current revision in the manager queue', () => {
    const invoice = {
      id: 'invoice-current',
      invoice_number: 'HK29785699',
      vendor_id: 'vendor-1',
      vendor_name: 'PAXAR (CHINA) LTD',
      total_amount: 148.85,
      currency: 'USD',
      invoice_date: '2026-08-28',
      invoice_received_date: '2026-08-28',
      payment_terms: 'NET_30',
      invoice_type: 'INVOICE',
      category: 'TRIMS',
      revision: 3,
      status: 'PENDING_MANAGER',
      signatures: [{
        id: 'current-manager-signature',
        signatory_role: 'PURCHASING_MANAGER',
        signatory_name: 'Maricar',
        signatory_user_id: 'manager-1',
        signed_at: undefined,
        approval_status: 'PENDING',
        invoice_revision: 3,
        ocr_detected: false,
      }],
      exceptions: [],
      stage_timestamps: [],
      audit_logs: [],
    } as any;

    expect(getPendingApprovalsForUser([invoice], {
      id: 'manager-1',
      name: 'Maricar',
      role: 'PURCHASING_MANAGER',
    })).toHaveLength(1);
  });
});

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth';
import {
  createApprovalRequest,
  approveInvoice,
  rejectInvoice,
  getPendingApprovals,
  batchApproveInvoices,
  returnInvoice,
} from '../services/approvalService';
import { logAudit } from '../services/auditLogService';

export const requestApproval = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { id } = req.params;
    const approvals = await createApprovalRequest(id, req.user!.id);
    res.json({ message: 'Approval request created', approvals });
  } catch (error) {
    next(error);
  }
};

export const returnInvoiceController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { id } = req.params;
    const { reason, targetRole } = req.body;
    const result = await returnInvoice(id, req.user!.id, req.user!.role, reason, targetRole);
    res.json(result);
  } catch (error) {
    next(error);
  }
};

export const approveInvoiceController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { id } = req.params;
    // Signer identity must come from the authenticated session, never request data.
    const effectiveSignerName = req.user!.name || req.user!.email;
    const result = await approveInvoice(
      id,
      req.user!.id,
      req.user!.role,
      effectiveSignerName
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
};

export const rejectInvoiceController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const result = await rejectInvoice(
      id,
      req.user!.id,
      req.user!.role,
      reason
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
};

export const getPendingApprovalsController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const query = req.query as Record<string, string | undefined>;
    const parsedLimit = Number(query.limit);
    const parsedOffset = Number(query.offset);
    const approvals = await getPendingApprovals(req.user!.role, {
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      offset: Number.isFinite(parsedOffset) ? parsedOffset : undefined,
      search: query.search,
      filter: ['all', 'urgent', 'returned', 'issues', 'due_soon'].includes(String(query.filter))
        ? query.filter as 'all' | 'urgent' | 'returned' | 'issues' | 'due_soon'
        : undefined,
      sort: query.sort === 'newest' ? 'newest' : 'oldest',
      withMeta: query.meta === '1' || query.meta === 'true',
    });
    res.json(approvals);
  } catch (error) {
    next(error);
  }
};

export const batchApproveController = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { invoiceIds, signerName } = req.body;
    if (!Array.isArray(invoiceIds) || invoiceIds.length === 0) {
      return res.status(400).json({ error: 'invoiceIds must be a non-empty array' });
    }
    if (invoiceIds.length > 50) {
      return res.status(400).json({ error: 'Maximum 50 invoices per batch' });
    }
    const result = await batchApproveInvoices(
      invoiceIds,
      req.user!.id,
      req.user!.role,
      signerName
    );
    await logAudit({
      performed_by: req.user!.id,
      action: 'INVOICE_BATCH_APPROVED',
      note: `Batch approved ${invoiceIds.length} invoice(s) by ${req.user!.role}`,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
};

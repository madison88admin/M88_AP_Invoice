import { useState, useEffect, useRef } from 'react';
import { apiInvoiceToMock, useMockData } from '../contexts/MockDataContext';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import { CheckCircle, XCircle, Clock, Loader2, FileText, Upload, X, Search, RotateCcw, PanelRightOpen, PanelRightClose } from 'lucide-react';
import { MockInvoice } from '../lib/mockData';
import { approvalApi, invoiceApi } from '../lib/api';
import { Skeleton } from './ui/Skeleton';
import {
  orderedSignatures,
  getCoordinatorSubmissionDate,
  getPendingApprovalsForUser,
} from '../lib/approvalQueue';

type QuickViewField = {
  label: string;
  field: keyof MockInvoice | string;
  format?: 'date' | 'amount' | 'boolean' | 'percent' | 'heuristic_score';
};

const QUICK_VIEW_SECTIONS: Array<{ title: string; fields: QuickViewField[] }> = [
  {
    title: 'Invoice Details',
    fields: [
      { label: 'Invoice Number', field: 'invoice_number' },
      { label: 'Vendor', field: 'vendor_name' },
      { label: 'Vendor Name (OCR)', field: 'vendor_name_raw' },
      { label: 'Invoice Date', field: 'invoice_date', format: 'date' },
      { label: 'Due Date', field: 'due_date', format: 'date' },
      { label: 'Received Date', field: 'invoice_received_date', format: 'date' },
      { label: 'Amount', field: 'total_amount', format: 'amount' },
      { label: 'Currency', field: 'currency' },
      { label: 'Document Type', field: 'invoice_type' },
      { label: 'AI Header Label', field: '__document_classification_type' },
      { label: 'AI Header Evidence', field: '__document_type_evidence' },
      { label: 'AI Payable Candidate', field: '__payable_candidate' },
      { label: 'Payment Terms', field: 'payment_terms' },
      { label: 'Incoterm', field: 'incoterm' },
    ],
  },
  {
    title: 'Classification',
    fields: [
      { label: 'Brand', field: 'brand' },
      { label: 'Brand Code', field: 'brand_code' },
      { label: 'Brand Tier', field: 'brand_tier' },
      { label: 'Season', field: 'season' },
      { label: 'Order Type', field: 'order_type' },
      { label: 'Combined Shipment Type', field: 'order_type_detail' },
      { label: 'Category', field: 'category' },
      { label: 'Bill To Entity', field: 'bill_to_entity' },
    ],
  },
  {
    title: 'PO & Material',
    fields: [
      { label: 'PO Number', field: 'po_number' },
      { label: 'M88 PO Number', field: 'customer_po_number' },
      { label: 'MPO Number', field: 'mpo_number' },
      { label: 'Base MPO', field: 'mpo_base_number' },
      { label: 'Order Sequence', field: 'mpo_order_sequence' },
      { label: 'Material Code', field: 'material_code' },
      { label: 'Material Name', field: 'material_name' },
      { label: 'QTY Shipped', field: 'qty_shipped' },
    ],
  },
  {
    title: 'Financial Details',
    fields: [
      { label: 'Subtotal', field: 'subtotal', format: 'amount' },
      { label: 'Tax Amount', field: 'tax_amount', format: 'amount' },
      { label: 'Discount', field: 'discount_amount', format: 'amount' },
      { label: 'Bank Charges', field: 'bank_charges', format: 'amount' },
      { label: 'Freight Charges', field: 'freight_charges', format: 'amount' },
      { label: 'Additional Charges', field: 'additional_charges', format: 'amount' },
      { label: 'Exchange Rate', field: 'exchange_rate_to_usd' },
      { label: 'Original Currency', field: 'invoice_currency_original' },
    ],
  },
  {
    title: 'Bank Details',
    fields: [
      { label: 'Beneficiary Name', field: 'beneficiary_name' },
      { label: 'Bank Name', field: 'bank_name' },
      { label: 'SWIFT Code', field: 'swift_code' },
      { label: 'Account Number', field: 'account_number' },
    ],
  },
  {
    title: 'Shipping & Dates',
    fields: [
      { label: 'Ship To', field: 'ship_to' },
      { label: 'Sold To', field: 'sold_to' },
      { label: 'Date Range Start', field: 'date_range_start', format: 'date' },
      { label: 'Date Range End', field: 'date_range_end', format: 'date' },
      { label: 'Priority Pay Date', field: 'priority_pay_date', format: 'date' },
    ],
  },
  {
    title: 'Flags & Processing',
    fields: [
      { label: 'Status', field: 'status' },
      { label: 'Current Stage', field: 'current_stage' },
      { label: 'Initial OCR score (heuristic)', field: 'ocr_confidence_score', format: 'heuristic_score' },
      { label: 'Handwritten flag', field: 'is_handwritten', format: 'boolean' },
      { label: 'Urgent', field: 'is_urgent', format: 'boolean' },
      { label: 'Priority Flag', field: 'priority_flag', format: 'boolean' },
    ],
  },
];

function formatQuickViewValue(invoice: MockInvoice, field: QuickViewField): string {
  if (field.field === '__document_classification_type') {
    return String(invoice.document_classification?.document_type || invoice.source_document_type || invoice.invoice_type || 'UNKNOWN').replace(/_/g, ' ');
  }
  if (field.field === '__document_type_evidence') {
    return invoice.document_type_evidence || invoice.document_classification?.reasons?.[0] || 'No header evidence returned';
  }
  if (field.field === '__payable_candidate') {
    const value = typeof invoice.payable_candidate === 'boolean'
      ? invoice.payable_candidate
      : invoice.document_classification?.payable_candidate;
    return value === undefined ? 'Needs review' : value ? 'Yes — eligible for AP review' : 'No — retained outside AP';
  }
  const value = (invoice as any)[field.field];
  if (value === undefined || value === null || value === '') return 'N/A';
  if (field.format === 'boolean') return value ? 'Yes' : 'No';
  if (field.format === 'date') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString();
  }
  if (field.format === 'percent') {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return String(value);
    return `${numeric <= 1 ? numeric * 100 : numeric}%`;
  }
  if (field.format === 'heuristic_score') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? `${Math.round(numeric <= 1 ? numeric * 100 : numeric)} / 100` : String(value);
  }
  if (field.format === 'amount') {
    const numeric = Number(value);
    return Number.isFinite(numeric)
      ? `${invoice.currency || ''} ${numeric.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim()
      : String(value);
  }
  if (field.field === 'order_type' && value === 'OTHER') return 'Others';
  if (field.field === 'order_type_detail') {
    const labels: Record<string, string> = {
      COMBINED_BULK_SMS: 'Combined - bulk & sms',
      COMBINED_SMS_SAMPLE: 'Combined - sms & sample',
      COMBINED_BULK_SAMPLE: 'Combined - bulk & sample',
      COMBINED_ALL: 'Combined - all',
    };
    return labels[String(value)] || String(value).replace(/_/g, ' ');
  }
  return String(value).replace(/_/g, ' ');
}

type ApprovalActionBarProps = {
  approving: boolean;
  canReturn: boolean;
  canReject: boolean;
  onReturn: () => void;
  onReject: () => void;
  onApprove: () => void;
  onApproveAndNext: () => void;
};

function ApprovalActionBar({
  approving,
  canReturn,
  canReject,
  onReturn,
  onReject,
  onApprove,
  onApproveAndNext,
}: ApprovalActionBarProps) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {canReturn && (
        <button type="button" onClick={onReturn} className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold" style={{ background: 'color-mix(in srgb, var(--accent-amber) 12%, transparent)', color: 'var(--accent-amber)', border: '1px solid color-mix(in srgb, var(--accent-amber) 28%, transparent)' }}>
          <RotateCcw className="h-4 w-4" /> Return
        </button>
      )}
      {canReject && (
        <button type="button" onClick={onReject} disabled={approving} className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50" style={{ background: 'color-mix(in srgb, var(--accent-red) 10%, transparent)', color: 'var(--accent-red)', border: '1px solid color-mix(in srgb, var(--accent-red) 24%, transparent)' }}>
          <XCircle className="h-4 w-4" /> Reject
        </button>
      )}
      <button type="button" onClick={onApprove} disabled={approving} className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50" style={{ background: 'var(--accent-lime)', color: 'var(--bg-base)' }}>
        {approving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle className="h-4 w-4" />}
        {approving ? 'Approving…' : 'Approve'}
      </button>
      <button type="button" onClick={onApproveAndNext} disabled={approving} className="inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50" style={{ background: 'var(--accent-purple)', color: 'var(--text-inverse)' }}>
        {approving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle className="h-4 w-4" />}
        {approving ? 'Approving…' : 'Approve & next'}
      </button>
    </div>
  );
}

export default function ApprovalInbox() {
  const { invoices, approveInvoice, rejectInvoice } = useMockData();
  const { user } = useAuth();
  const { showToast } = useToast();
  const [loading, setLoading] = useState(true);
  const [selectedInvoice, setSelectedInvoice] = useState<MockInvoice | null>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const [replacingPdf, setReplacingPdf] = useState(false);
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [openingDocument, setOpeningDocument] = useState(false);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfPreviewError, setPdfPreviewError] = useState<string | null>(null);
  const [showPdfModal, setShowPdfModal] = useState(false);
  const [showSystemInvoiceSideBySide, setShowSystemInvoiceSideBySide] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [returnReason, setReturnReason] = useState('');
  const [showReturnModal, setShowReturnModal] = useState(false);
  const [returning, setReturning] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [approvalFilter, setApprovalFilter] = useState<'all' | 'urgent' | 'returned' | 'issues' | 'due_soon'>('all');
  const [approvalOrder, setApprovalOrder] = useState<'oldest' | 'newest'>('oldest');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [serverQueue, setServerQueue] = useState<MockInvoice[] | null>(null);
  const [serverQueueTotal, setServerQueueTotal] = useState<number | null>(null);
  const [serverQueueLoading, setServerQueueLoading] = useState(false);
  const [queueRefreshToken, setQueueRefreshToken] = useState(0);
  
  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  useEffect(() => {
    setLoading(false);
  }, [invoices]);

  // Filter invoices to show only pending approvals for the current user's role
  // (shared with the sidebar badge so the counts always agree)
  const pendingApprovals = getPendingApprovalsForUser(invoices, user);

  const filteredPendingApprovals = pendingApprovals.filter((invoice) => {
    const query = searchQuery.trim().toLowerCase();
    const matchesSearch = !query || [invoice.invoice_number, invoice.vendor_name, invoice.brand, invoice.po_number, invoice.mpo_number]
      .filter(Boolean).join(' ').toLowerCase().includes(query);
    const exceptionText = (invoice.exceptions || []).map((exception: any) => `${exception.code || ''} ${exception.message || ''}`).join(' ').toLowerCase();
    const dueTime = invoice.due_date ? new Date(invoice.due_date).getTime() : Number.NaN;
    const dueSoon = Number.isFinite(dueTime) && dueTime <= Date.now() + (7 * 24 * 60 * 60 * 1000);
    const matchesFilter = approvalFilter === 'all'
      || (approvalFilter === 'urgent' && Boolean(invoice.is_urgent || invoice.priority_flag))
      || (approvalFilter === 'returned' && (String(invoice.status).includes('RETURNED') || exceptionText.includes('return')))
      || (approvalFilter === 'issues' && (invoice.exceptions || []).some((exception: any) => ['OPEN', 'PENDING'].includes(String(exception.status).toUpperCase())))
      || (approvalFilter === 'due_soon' && dueSoon);
    return matchesSearch && matchesFilter;
  });

  const getCoordinatorName = (invoice: MockInvoice) => {
    const coordinator = orderedSignatures(invoice).find(sig =>
      sig.signatory_role === 'COORDINATOR' && !!sig.signatory_name
    );
    return coordinator?.signatory_name || 'Not yet approved';
  };

  const formatSubmissionDate = (invoice: MockInvoice) => {
    const submittedAt = getCoordinatorSubmissionDate(invoice);
    return submittedAt ? new Date(submittedAt).toLocaleString() : 'Not yet submitted';
  };



  // Pagination logic
  const orderedPendingApprovals = [...filteredPendingApprovals].sort((a, b) => {
    const receivedAt = (invoice: MockInvoice) => {
      const managerSubmission = user?.role === 'PURCHASING_MANAGER' ? getCoordinatorSubmissionDate(invoice) : undefined;
      const rawDate = managerSubmission || invoice.source_received_at || invoice.invoice_received_date || invoice.created_at || invoice.invoice_date;
      const parsedDate = rawDate ? new Date(rawDate).getTime() : 0;
      return Number.isFinite(parsedDate) ? parsedDate : 0;
    };
    const aTime = receivedAt(a);
    const bTime = receivedAt(b);
    return approvalOrder === 'newest' ? bTime - aTime : aTime - bTime;
  });
  const totalPages = Math.max(1, Math.ceil((serverQueueTotal ?? orderedPendingApprovals.length) / itemsPerPage));
  const startIndex = (currentPage - 1) * itemsPerPage;
  const endIndex = startIndex + itemsPerPage;
  const displayedInvoices = serverQueue ?? orderedPendingApprovals.slice(startIndex, endIndex);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, approvalFilter, approvalOrder]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearchQuery(searchQuery), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Keep the approval inbox server-driven so large queues do not require the
  // browser to download and filter every invoice before showing page one.
  useEffect(() => {
    if (!user || !['PURCHASING_COORDINATOR', 'PURCHASING_MANAGER'].includes(user.role)) return;
    let cancelled = false;
    setServerQueueLoading(true);
    void approvalApi.getPending({
      limit: itemsPerPage,
      offset: (currentPage - 1) * itemsPerPage,
      search: debouncedSearchQuery.trim() || undefined,
      filter: approvalFilter,
      sort: approvalOrder,
      meta: true,
    }).then((response) => {
      if (cancelled) return;
      const payload = response.data || {};
      const items = Array.isArray(payload.items) ? payload.items : Array.isArray(payload) ? payload : [];
      setServerQueue(items.map(apiInvoiceToMock));
      setServerQueueTotal(typeof payload.total === 'number' ? payload.total : items.length);
    }).catch(() => {
      if (!cancelled) {
        setServerQueue(null);
        setServerQueueTotal(null);
      }
    }).finally(() => {
      if (!cancelled) setServerQueueLoading(false);
    });
    return () => { cancelled = true; };
  // The shared invoice store refreshes from SSE (and a polling fallback). Keep
  // this separately server-paginated queue in sync too; otherwise an open
  // manager inbox can retain the pre-submission page until a manual reload or
  // filter change even though the coordinator handoff has already completed.
  }, [user?.role, currentPage, debouncedSearchQuery, approvalFilter, approvalOrder, queueRefreshToken, invoices]);

  useEffect(() => {
    if (!showPdfModal || !selectedInvoice) {
      setOpeningDocument(false);
      setPdfPreviewUrl(null);
      setPdfPreviewError(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setOpeningDocument(true);
    setPdfPreviewError(null);
    void invoiceApi.getDocument(selectedInvoice.id).then((response) => {
      if (cancelled) return;
      const contentType = String(response.headers['content-type'] || 'application/pdf');
      objectUrl = URL.createObjectURL(new Blob([response.data], { type: contentType }));
      setPdfPreviewUrl(objectUrl);
    }).catch((error: any) => {
      if (cancelled) return;
      const message = error?.response?.data?.message || 'The actual invoice PDF is not available for this record.';
      setPdfPreviewError(message);
    }).finally(() => {
      if (!cancelled) setOpeningDocument(false);
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [showPdfModal, selectedInvoice]);

  const handleApprove = async () => {
    if (!selectedInvoice || !user) return;

    try {
      setApproving(true);
      await approveInvoice(selectedInvoice.id, user.name);
      showToast('Invoice approved successfully', 'success');
      setSelectedInvoice(null);
      setShowPdfModal(false);
      setShowSystemInvoiceSideBySide(false);
      setQueueRefreshToken((value) => value + 1);
    } catch (error: any) {
      console.error('Failed to approve invoice:', error);
      const msg = error?.response?.data?.error?.message || error?.response?.data?.message || 'Failed to approve invoice';
      showToast(msg, 'error');
    } finally {
      setApproving(false);
    }
  };

  const handleApproveAndNext = async () => {
    if (!selectedInvoice || !user) return;
    try {
      setApproving(true);
      await approveInvoice(selectedInvoice.id, user.name);
      showToast('Invoice approved successfully', 'success');

      // Refresh the current server page after approval before selecting the
      // next item. This avoids reopening a stale row or skipping an invoice
      // when the queue changes while the reviewer is working.
      try {
        const query = {
          limit: itemsPerPage,
          offset: (currentPage - 1) * itemsPerPage,
          search: debouncedSearchQuery.trim() || undefined,
          filter: approvalFilter,
          sort: approvalOrder,
          meta: true,
        } as const;
        let response = await approvalApi.getPending(query);
        let payload = response.data || {};
        let nextItems = Array.isArray(payload.items) ? payload.items : Array.isArray(payload) ? payload : [];
        let nextPage = currentPage;

        // If approval removed the last row on this page, step back one page.
        if (nextItems.length === 0 && currentPage > 1) {
          nextPage = currentPage - 1;
          response = await approvalApi.getPending({ ...query, offset: (nextPage - 1) * itemsPerPage });
          payload = response.data || {};
          nextItems = Array.isArray(payload.items) ? payload.items : Array.isArray(payload) ? payload : [];
          setCurrentPage(nextPage);
        }

        const refreshedItems = nextItems.map(apiInvoiceToMock).filter((invoice: MockInvoice) => invoice.id !== selectedInvoice.id);
        setServerQueue(refreshedItems);
        setServerQueueTotal(typeof payload.total === 'number' ? payload.total : refreshedItems.length);
        const nextInvoice = refreshedItems[0];

        if (nextInvoice) {
          setSelectedInvoice(nextInvoice);
          setShowSystemInvoiceSideBySide(true);
          setShowPdfModal(true);
        } else {
          setSelectedInvoice(null);
          setShowPdfModal(false);
          setShowSystemInvoiceSideBySide(false);
        }
      } catch (refreshError) {
        // Approval is already committed. Do not describe the action as failed
        // just because the follow-up queue read was temporarily unavailable.
        console.error('Approved invoice, but failed to refresh the next queue item:', refreshError);
        setSelectedInvoice(null);
        setShowPdfModal(false);
        setShowSystemInvoiceSideBySide(false);
        showToast('Invoice approved. Refresh the queue to continue.', 'error');
      }
      setQueueRefreshToken((value) => value + 1);
    } catch (error: any) {
      console.error('Failed to approve invoice:', error);
      const msg = error?.response?.data?.error?.message || error?.response?.data?.message || 'Failed to approve invoice';
      showToast(msg, 'error');
    } finally {
      setApproving(false);
    }
  };

  const handleReject = async () => {
    if (!selectedInvoice || !rejectReason.trim() || !user) return;

    try {
      setRejecting(true);
      await rejectInvoice(selectedInvoice.id, rejectReason);
      showToast('Invoice rejected successfully', 'success');
      setSelectedInvoice(null);
      setShowPdfModal(false);
      setShowSystemInvoiceSideBySide(false);
      setShowRejectModal(false);
      setQueueRefreshToken((value) => value + 1);
      setRejectReason('');
    } catch (error: any) {
      console.error('Failed to reject invoice:', error);
      const msg = error?.response?.data?.error?.message || error?.response?.data?.message || 'Failed to reject invoice';
      showToast(msg, 'error');
    } finally {
      setRejecting(false);
    }
  };

  const openInvoicePdf = (invoice: MockInvoice, sideBySide = false) => {
    setSelectedInvoice(invoice);
    setShowSystemInvoiceSideBySide(sideBySide);
    setShowPdfModal(true);
  };

  const openInvoiceReview = (invoice: MockInvoice) => {
    setSelectedInvoice(invoice);
    setShowSystemInvoiceSideBySide(true);
    setShowPdfModal(true);
  };

  const handleViewDocument = () => { if (selectedInvoice) openInvoicePdf(selectedInvoice, true); };

  const openReturnModal = () => {
    setShowPdfModal(false);
    setShowSystemInvoiceSideBySide(false);
    setShowReturnModal(true);
  };

  const handleReturn = async () => {
    if (!selectedInvoice || !returnReason.trim() || !user) return;
    try {
      setReturning(true);
      await invoiceApi.returnForCorrection(selectedInvoice.id, returnReason.trim(), 'PURCHASING_COORDINATOR');
      showToast('Invoice returned for correction', 'success');
      setShowReturnModal(false);
      setShowPdfModal(false);
      setShowSystemInvoiceSideBySide(false);
      setSelectedInvoice(null);
      setReturnReason('');
      setQueueRefreshToken((value) => value + 1);
    } catch (error: any) {
      showToast(error?.response?.data?.message || 'Failed to return invoice', 'error');
    } finally {
      setReturning(false);
    }
  };

  const handleReplacePdf = async (file: File) => {
    if (!selectedInvoice) return;
    try {
      setReplacingPdf(true);
      await invoiceApi.uploadPdf(selectedInvoice.id, file);
      showToast('Actual invoice PDF updated', 'success');
    } catch (error: any) {
      console.error('Failed to replace invoice PDF:', error);
      const msg = error?.response?.data?.error?.message || error?.response?.data?.message || 'Failed to replace invoice PDF';
      showToast(msg, 'error');
    } finally {
      setReplacingPdf(false);
      if (pdfInputRef.current) pdfInputRef.current.value = '';
    }
  };

  const getApprovalStatus = (invoice: MockInvoice) => {
    const workflowSignatures = orderedSignatures(invoice);
    if (workflowSignatures.length === 0) return 'No approvals';
    
    const approved = workflowSignatures.filter(s => s.signed_at != null).length;
    const total = workflowSignatures.length;
    const pending = workflowSignatures.find(s => !s.signed_at);
    
    if (pending) {
      return `Awaiting: ${pending.signatory_role}`;
    }
    
    return `${approved}/${total} approved`;
  };

  const canReturn = user?.role === 'PURCHASING_MANAGER';
  const canReject = user?.role === 'PURCHASING_COORDINATOR' || user?.role === 'PURCHASING_MANAGER';

  return (
    <div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Invoice List */}
            <div className="lg:col-span-2">
              <div className="rounded-2xl overflow-hidden" style={{ border: '1px solid var(--border-color)', background: 'var(--bg-card)', boxShadow: '0 8px 32px rgba(0,0,0,0.08)' }}>
                <div className="px-4 md:px-6 py-4 flex items-center justify-between" style={{ borderBottom: '1px solid var(--border-color)' }}>
                  <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Pending Approvals
                  </h2>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{serverQueueTotal ?? filteredPendingApprovals.length} pending items</span>
                </div>
                <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--text-subtle)' }} />
                    <input
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder="Search invoice, vendor, PO/MPO..."
                      className="w-full rounded-xl py-2 pl-9 pr-3 text-sm focus:outline-none"
                      style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select value={approvalFilter} onChange={(event) => setApprovalFilter(event.target.value as typeof approvalFilter)} className="rounded-xl px-3 py-2 text-sm focus:outline-none" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}>
                      <option value="all">All pending</option>
                      <option value="urgent">Urgent</option>
                      <option value="returned">Returned</option>
                      <option value="issues">With issues</option>
                      <option value="due_soon">Due within 7 days</option>
                    </select>
                    <div className="flex items-center gap-1 rounded-xl p-1" style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-color)' }}>
                      <button type="button" onClick={() => setApprovalOrder('newest')} className="rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors" style={{ background: approvalOrder === 'newest' ? 'var(--accent-blue)' : 'transparent', color: approvalOrder === 'newest' ? 'var(--text-inverse)' : 'var(--text-muted)' }} title="Show the most recently submitted approvals first">Latest first</button>
                      <button type="button" onClick={() => setApprovalOrder('oldest')} className="rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors" style={{ background: approvalOrder === 'oldest' ? 'var(--accent-purple)' : 'transparent', color: approvalOrder === 'oldest' ? 'var(--text-inverse)' : 'var(--text-muted)' }} title="Show the oldest submitted approvals first">Oldest first</button>
                    </div>
                  </div>
                </div>
                {loading || serverQueueLoading ? (
                  <div className="px-4 md:px-6 py-4 space-y-4">
                    {[...Array(3)].map((_, i) => (
                      <div key={i} className="flex items-center gap-4 p-4 rounded-xl" style={{ background: 'var(--bg-elevated)' }}>
                        <Skeleton className="h-10 w-10 rounded-xl" />
                        <div className="flex-1 space-y-2">
                          <Skeleton className="h-4 w-32" />
                          <Skeleton className="h-3 w-48" />
                        </div>
                        <Skeleton className="h-6 w-20 rounded-lg" />
                      </div>
                    ))}
                  </div>
                ) : displayedInvoices.length === 0 ? (
                  <div className="px-6 py-12 text-center">
                    <div className="inline-flex p-4 rounded-2xl mb-3" style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-color)' }}>
                      <CheckCircle className="h-8 w-8" style={{ color: 'var(--text-subtle)' }} strokeWidth={1.75} />
                    </div>
                    <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>No pending approvals</p>
                  </div>
                ) : (
                  <>
                    <div>
                      {displayedInvoices.map((invoice, idx) => (
                      <div
                        key={invoice.id}
                        onClick={() => openInvoiceReview(invoice)}
                        className="px-4 md:px-6 py-4 cursor-pointer transition-colors"
                        style={{
                          borderTop: idx > 0 ? '1px solid var(--border-subtle)' : 'none',
                          background: selectedInvoice?.id === invoice.id ? 'var(--bg-card-hover)' : undefined,
                        }}
                        onMouseEnter={(e) => { if (selectedInvoice?.id !== invoice.id) e.currentTarget.style.background = 'var(--bg-card-hover)'; }}
                        onMouseLeave={(e) => { if (selectedInvoice?.id !== invoice.id) e.currentTarget.style.background = ''; }}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-4">
                            <div className="p-2 rounded-xl" style={{ background: 'color-mix(in srgb, var(--accent-amber) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-amber) 20%, transparent)' }}>
                              <Clock className="h-5 w-5" style={{ color: 'var(--accent-amber)' }} strokeWidth={1.75} />
                            </div>
                            <div>
                              <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                                {invoice.invoice_number}
                              </p>
                              <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                                {invoice.vendor_name}
                              </p>
                            <p className="text-xs" style={{ color: 'var(--text-subtle)' }}>
                              Coordinator: {getCoordinatorName(invoice)}
                            </p>
                            {user?.role === 'PURCHASING_MANAGER' && (
                              <p className="text-xs" style={{ color: 'var(--text-subtle)' }}>
                                Submitted by Coordinator: {formatSubmissionDate(invoice)}
                              </p>
                            )}
                            </div>
                          </div>
                          <div className="text-right">
                            <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}>
                              {invoice.currency} {Number(invoice.total_amount).toFixed(2)}
                            </p>
                            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                              {getApprovalStatus(invoice)}
                            </p>
                            <button
                              onClick={(e) => { e.stopPropagation(); openInvoicePdf(invoice); }}
                              className="mt-2 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors"
                              title="View actual invoice PDF"
                              style={{ background: 'var(--bg-elevated)', color: 'var(--accent-blue)', border: '1px solid var(--border-color)' }}
                              onMouseEnter={(e) => { e.currentTarget.style.background = 'color-mix(in srgb, var(--accent-blue) 10%, transparent)'; }}
                              onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--bg-elevated)'; }}
                            >
                              <FileText className="h-3.5 w-3.5" strokeWidth={1.75} />
                              PDF
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  {/* Pagination Controls */}
                  <div className="px-4 md:px-6 py-4 flex items-center justify-between" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                    <button
                      onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                      disabled={currentPage === 1}
                      className="px-4 py-2 rounded-xl text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)', border: '1px solid var(--border-color)' }}
                      onMouseEnter={(e) => { if (currentPage !== 1) { e.currentTarget.style.background = 'var(--bg-card-hover)'; e.currentTarget.style.color = 'var(--text-primary)'; } }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--bg-elevated)'; e.currentTarget.style.color = 'var(--text-secondary)'; }}
                    >
                      Previous
                    </button>
                    <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Page {currentPage} of {totalPages}
                    </span>
                    <button
                      onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
                      disabled={currentPage === totalPages}
                      className="px-4 py-2 rounded-xl text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)', border: '1px solid var(--border-color)' }}
                      onMouseEnter={(e) => { if (currentPage !== totalPages) { e.currentTarget.style.background = 'var(--bg-card-hover)'; e.currentTarget.style.color = 'var(--text-primary)'; } }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--bg-elevated)'; e.currentTarget.style.color = 'var(--text-secondary)'; }}
                    >
                      Next
                    </button>
                  </div>
                </>
                )}
              </div>
            </div>

            {/* Invoice Detail Panel */}
            {selectedInvoice && (
              <div className="lg:col-span-1">
                <div className="rounded-2xl overflow-hidden" style={{ border: '1px solid var(--border-color)', background: 'var(--bg-card)', boxShadow: '0 8px 32px rgba(0,0,0,0.08)' }}>
                  <div className="px-4 md:px-6 py-4" style={{ borderBottom: '1px solid var(--border-color)' }}>
                    <h3 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Invoice Details
                    </h3>
                  </div>
                  <div className="p-6 space-y-4">
                    <div>
                      <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Invoice Number</p>
                      <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                        {selectedInvoice.invoice_number}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Coordinator</p>
                      <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                        {getCoordinatorName(selectedInvoice)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Vendor</p>
                      <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                        {selectedInvoice.vendor_name}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Amount</p>
                      <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}>
                        {selectedInvoice.currency} {Number(selectedInvoice.total_amount).toFixed(2)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Invoice Date</p>
                      <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                        {selectedInvoice.invoice_date
                          ? new Date(selectedInvoice.invoice_date).toLocaleDateString()
                          : 'N/A'}
                      </p>
                    </div>

                    {user?.role === 'PURCHASING_MANAGER' && (
                      <div>
                        <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Coordinator Submission Date</p>
                        <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                          {formatSubmissionDate(selectedInvoice)}
                        </p>
                      </div>
                    )}

                    <button type="button" onClick={handleViewDocument} className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border transition-all text-sm font-semibold" style={{ borderColor: 'var(--border-color)', color: 'var(--accent-blue)', background: 'var(--bg-elevated)' }}>
                      <FileText className="h-4 w-4" /> Open review workspace
                    </button>

                    {user && ['ACCOUNTING_ASSOCIATE', 'ACCOUNTING_SUPERVISOR', 'PURCHASING_COORDINATOR', 'IT_ADMIN'].includes(user.role) && (
                      <>
                        <button
                          type="button"
                          onClick={() => pdfInputRef.current?.click()}
                          disabled={replacingPdf}
                          title="Upload the correct PDF if the attached document is wrong"
                          className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border transition-all text-sm font-medium"
                          style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)', background: 'var(--bg-card)' }}
                        >
                          {replacingPdf ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                          {replacingPdf ? 'Uploading...' : 'Replace PDF'}
                        </button>
                        <input
                          ref={pdfInputRef}
                          type="file"
                          accept=".pdf,application/pdf"
                          className="hidden"
                          onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleReplacePdf(f); }}
                        />
                      </>
                    )}

                    {/* Approval Progress */}
                    {orderedSignatures(selectedInvoice).length > 0 && (
                      <div className="pt-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                        <p className="text-sm font-medium mb-3" style={{ color: 'var(--text-primary)' }}>
                          Approval Progress
                        </p>
                        <div className="space-y-2">
                          {orderedSignatures(selectedInvoice)
                            .map((sig) => (
                              <div
                                key={sig.id}
                                className="flex items-center justify-between text-sm"
                              >
                                <div className="flex flex-col">
                                  <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                                    {sig.signatory_name || sig.signatory_role}
                                  </span>
                                  {sig.signatory_name && (
                                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{sig.signatory_role}</span>
                                  )}
                                </div>
                                <div className="flex items-center">
                                  {sig.signed_at && (
                                    <CheckCircle className="h-4 w-4 mr-1" style={{ color: 'var(--accent-lime)' }} strokeWidth={1.75} />
                                  )}
                                  {!sig.signed_at && (
                                    <Clock className="h-4 w-4 mr-1" style={{ color: 'var(--accent-amber)' }} strokeWidth={1.75} />
                                  )}
                                  <span
                                    style={{
                                      color: sig.signed_at ? 'var(--accent-lime)' : 'var(--accent-amber)',
                                    }}
                                  >
                                    {sig.signed_at ? 'Signed' : 'Pending'}
                                  </span>
                                </div>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                  </div>
                </div>
              </div>
            )}
      </div>

      {/* Quick view for managers: keep approval context visible without sending
          them to the repository and making them click through another page. */}
      {showPdfModal && selectedInvoice && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/65 p-3 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="approval-pdf-title" onMouseDown={(event) => { if (event.target === event.currentTarget) { setShowPdfModal(false); setShowSystemInvoiceSideBySide(false); } }}>
          <div className={`flex h-[92vh] w-full ${showSystemInvoiceSideBySide ? 'max-w-7xl' : 'max-w-5xl'} flex-col overflow-hidden rounded-2xl`} style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', boxShadow: '0 24px 80px rgba(0,0,0,0.45)' }}>
            <div className="flex items-center justify-between gap-3 px-5 py-3" style={{ borderBottom: '1px solid var(--border-color)' }}>
              <div className="min-w-0"><h3 id="approval-pdf-title" className="truncate text-base font-semibold" style={{ color: 'var(--text-primary)' }}>Actual invoice PDF</h3><p className="truncate text-xs" style={{ color: 'var(--text-muted)' }}>{selectedInvoice.invoice_number} · {selectedInvoice.vendor_name}</p></div>
              <button type="button" onClick={() => { setShowPdfModal(false); setShowSystemInvoiceSideBySide(false); }} aria-label="Close PDF preview" className="rounded-xl p-2" style={{ color: 'var(--text-muted)' }}><X className="h-5 w-5" /></button>
            </div>
            <div className={`grid min-h-0 flex-1 ${showSystemInvoiceSideBySide ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
              <div className="min-h-0 bg-white">{pdfPreviewUrl ? <iframe title={`Invoice PDF ${selectedInvoice.invoice_number}`} src={pdfPreviewUrl} className="h-full w-full" /> : <div className="flex h-full items-center justify-center p-6 text-center text-sm" style={{ color: pdfPreviewError ? 'var(--accent-red)' : 'var(--text-muted)' }}>{pdfPreviewError || (openingDocument ? 'Loading invoice PDF…' : 'No PDF preview available')}</div>}</div>
              {showSystemInvoiceSideBySide && (
                <div className="min-h-0 overflow-y-auto p-4" style={{ background: 'var(--bg-card)', borderLeft: '1px solid var(--border-color)' }}>
                  <div className="mb-4 flex items-center justify-between gap-3">
                    <div><h4 className="text-base font-semibold" style={{ color: 'var(--text-primary)' }}>System invoice</h4><p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>Extracted and system-recorded values</p></div>
                    <span className="rounded-full px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide" style={{ background: 'color-mix(in srgb, var(--accent-purple) 12%, transparent)', color: 'var(--accent-purple)' }}>Side by side</span>
                  </div>
                  <div className="rounded-xl p-3" style={{ background: 'color-mix(in srgb, var(--accent-blue) 7%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-blue) 20%, transparent)' }}>
                    <p className="mb-2 text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--accent-blue)' }}>Decision summary</p>
                    <div className="grid grid-cols-2 gap-2">
                      {[
                        ['Invoice number', selectedInvoice.invoice_number],
                        ['Vendor', selectedInvoice.vendor_name],
                        ['Invoice date', formatQuickViewValue(selectedInvoice, { label: 'Invoice Date', field: 'invoice_date', format: 'date' })],
                        ['Due date', formatQuickViewValue(selectedInvoice, { label: 'Due Date', field: 'due_date', format: 'date' })],
                        ['Amount', formatQuickViewValue(selectedInvoice, { label: 'Amount', field: 'total_amount', format: 'amount' })],
                        ['PO / MPO', [selectedInvoice.po_number, selectedInvoice.mpo_number].filter(Boolean).join(' / ') || 'N/A'],
                        ['Header', formatQuickViewValue(selectedInvoice, { label: 'Header', field: '__document_classification_type' })],
                        ['Status', selectedInvoice.status],
                      ].map(([label, value]) => (
                        <div key={label} className="rounded-lg p-2" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}>
                          <p className="text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{label}</p>
                          <p className="mt-1 break-words text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>{value || 'N/A'}</p>
                        </div>
                      ))}
                    </div>
                  </div>

                  {selectedInvoice.exceptions?.some((exception: any) => ['OPEN', 'PENDING'].includes(String(exception.status).toUpperCase())) && (
                    <div className="rounded-xl p-3" style={{ background: 'color-mix(in srgb, var(--accent-amber) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-amber) 25%, transparent)' }}>
                      <p className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--accent-amber)' }}>Review before approval</p>
                      <div className="mt-2 space-y-2">
                        {selectedInvoice.exceptions.filter((exception: any) => ['OPEN', 'PENDING'].includes(String(exception.status).toUpperCase())).map((exception: any) => (
                          <div key={exception.id || exception.code} className="flex items-start justify-between gap-2 text-xs" style={{ color: 'var(--text-primary)' }}>
                            <span>{exception.message || exception.description || exception.code || 'Review required'}</span>
                            <span className="shrink-0 rounded-full px-2 py-0.5 font-semibold" style={{ background: 'color-mix(in srgb, var(--accent-amber) 18%, transparent)', color: 'var(--accent-amber)' }}>Review</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    {QUICK_VIEW_SECTIONS.filter((section) => section.title !== 'Invoice Details').map((section) => (
                      <details key={section.title} className="overflow-hidden rounded-xl" style={{ border: '1px solid var(--border-color)' }}>
                        <summary className="cursor-pointer px-3 py-2.5 text-xs font-semibold" style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)' }}>{section.title}</summary>
                        <div className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-2">
                          {section.fields.map((field) => <div key={field.field} className="rounded-lg p-2.5" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}><p className="text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{field.label}</p><p className="mt-1 break-words text-xs font-medium" style={{ color: 'var(--text-primary)' }}>{formatQuickViewValue(selectedInvoice, field)}</p></div>)}
                        </div>
                      </details>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-2 px-5 py-3" style={{ borderTop: '1px solid var(--border-color)', background: 'var(--bg-card)' }}>
              <button type="button" onClick={() => setShowSystemInvoiceSideBySide((current) => !current)} className="inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold" style={{ background: 'color-mix(in srgb, var(--accent-blue) 10%, transparent)', color: 'var(--accent-blue)', border: '1px solid color-mix(in srgb, var(--accent-blue) 24%, transparent)' }}>
                {showSystemInvoiceSideBySide ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
                {showSystemInvoiceSideBySide ? 'Hide system invoice' : 'View system invoice'}
              </button>
              <ApprovalActionBar
                approving={approving}
                canReturn={canReturn}
                canReject={canReject}
                onReturn={openReturnModal}
                onReject={() => setShowRejectModal(true)}
                onApprove={() => void handleApprove()}
                onApproveAndNext={() => void handleApproveAndNext()}
              />
            </div>
          </div>
        </div>
      )}

      {showReturnModal && selectedInvoice && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', boxShadow: '0 20px 60px rgba(0,0,0,0.15)' }}>
            <div className="p-6">
              <h3 className="mb-4 text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>Return for correction</h3>
              <textarea value={returnReason} onChange={(event) => setReturnReason(event.target.value)} placeholder="Explain what needs to be corrected…" className="w-full rounded-xl px-3 py-2 text-sm focus:outline-none" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} rows={4} autoFocus />
              <div className="mt-4 flex justify-end gap-3">
                <button type="button" onClick={() => { setShowReturnModal(false); setReturnReason(''); }} className="px-4 py-2 text-sm" style={{ color: 'var(--text-secondary)' }}>Cancel</button>
                <button type="button" onClick={handleReturn} disabled={!returnReason.trim() || returning} className="rounded-xl px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50" style={{ background: 'var(--accent-amber)', color: '#fff' }}>{returning ? 'Returning…' : 'Confirm return'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Reject Modal */}
      {showRejectModal && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm flex items-center justify-center z-50">
          <div className="max-w-md w-full mx-4 rounded-2xl" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', boxShadow: '0 20px 60px rgba(0,0,0,0.15)' }}>
            <div className="p-6">
              <h3 className="text-lg font-semibold mb-4" style={{ color: 'var(--text-primary)' }}>
                Reject Invoice
              </h3>
              <textarea
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="Please provide a reason for rejection..."
                className="w-full px-3 py-2 rounded-xl focus:outline-none text-sm"
                style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
                rows={4}
              />
              <div className="mt-4 flex justify-end space-x-3">
                <button
                  onClick={() => {
                    setShowRejectModal(false);
                    setRejectReason('');
                  }}
                  className="px-4 py-2 transition-colors text-sm"
                  style={{ color: 'var(--text-secondary)' }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--text-primary)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-secondary)'; }}
                >
                  Cancel
                </button>
                <button
                  onClick={handleReject}
                  disabled={!rejectReason.trim() || rejecting}
                  className="px-4 py-2 rounded-xl transition-colors disabled:cursor-not-allowed text-sm font-medium"
                  style={!rejectReason.trim() || rejecting
                    ? { background: 'var(--bg-card-hover)', color: 'var(--text-muted)', cursor: 'not-allowed' }
                    : { background: 'var(--accent-red)', color: '#fff' }
                  }
                  onMouseEnter={(e) => { if (rejectReason.trim() && !rejecting) e.currentTarget.style.opacity = '0.9'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.opacity = '1'; }}
                >
                  {rejecting ? 'Rejecting...' : 'Confirm Rejection'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

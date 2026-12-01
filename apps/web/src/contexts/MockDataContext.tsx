// Real-data provider that replaces the previous mock-data context.
// It fetches live data from the backend API and delegates mutations to the API.

import { createContext, useContext, useState, ReactNode, useCallback, useEffect, useRef } from 'react';
import {
  MOCK_INVOICES,
  MOCK_VENDORS,
  MOCK_PAYMENT_BATCHES,
  MOCK_REPORTS,
  MockInvoice,
  MockVendor,
  MockPaymentBatch,
} from '../lib/mockData';
import { InvoiceStatus } from '@ap-invoice/shared';
import { invoiceApi, vendorApi, paymentBatchApi, exceptionApi } from '../lib/api';
import { useAuth } from './AuthContext';

interface MockDataContextType {
  invoices: MockInvoice[];
  vendors: MockVendor[];
  paymentBatches: MockPaymentBatch[];
  reports: typeof MOCK_REPORTS;
  loading: boolean;
  isRefreshing: boolean;
  error: string | null;
  refresh: (silent?: boolean) => Promise<void>;
  updateInvoice: (id: string, updates: Partial<MockInvoice>) => void;
  approveInvoice: (id: string, signerName: string) => Promise<void>;
  rejectInvoice: (id: string, reason: string) => Promise<void>;
  postToQuickBooks: (id: string) => Promise<void>;
  resolveException: (invoiceId: string, exceptionId: string, resolution: string) => Promise<ExceptionActionResult | void>;
  createPaymentBatch: (paymentIds: string[]) => Promise<void>;
  getInvoicesByStatus: (status: InvoiceStatus) => MockInvoice[];
  getInvoicesByStage: (stage: string) => MockInvoice[];
  getInvoicesByBrandTier: (brandTier: string) => MockInvoice[];
}

interface ExceptionActionResult {
  approvalWarning?: string;
  revalidation?: {
    triggered: boolean;
    passed: boolean;
    status: string;
    exception_count: number;
    message: string;
  };
}

const MockDataContext = createContext<MockDataContextType | undefined>(undefined);

const liveDataCacheKey = (userId: string) => `ap-invoice:live-data:${userId}`;

type LiveDataCache = {
  invoices?: MockInvoice[];
  vendors?: MockVendor[];
  paymentBatches?: MockPaymentBatch[];
};

const readLiveDataCache = (userId?: string): LiveDataCache | null => {
  if (!userId || typeof window === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(liveDataCacheKey(userId));
    return raw ? JSON.parse(raw) as LiveDataCache : null;
  } catch {
    return null;
  }
};

const writeLiveDataCache = (userId: string | undefined, data: LiveDataCache) => {
  if (!userId || typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(liveDataCacheKey(userId), JSON.stringify(data));
  } catch {
    // Storage can be unavailable/private; live fetching still works normally.
  }
};

export const useMockData = () => {
  const context = useContext(MockDataContext);
  if (context === undefined) {
    throw new Error('useMockData must be used within a MockDataProvider');
  }
  return context;
};

interface MockDataProviderProps {
  children: ReactNode;
}

const dateToString = (d: Date | string | null | undefined): string =>
  d ? new Date(d).toISOString() : new Date().toISOString();

const apiVendorToMock = (vendor: any): MockVendor => ({
  id: vendor.id || '',
  name: vendor.name || '',
  name_aliases: vendor.name_aliases || [],
  supplier_location: vendor.supplier_location || '',
  expected_template: vendor.invoice_template_type || 'STANDARD',
  bank_name: vendor.bank_name || undefined,
  bank_name_alt: vendor.bank_name_alt || [],
  bank_address: vendor.bank_address || undefined,
  account_number: vendor.account_number || undefined,
  account_number_alt: vendor.account_number_alt || [],
  swift_code: vendor.swift_code || undefined,
  swift_code_alt: vendor.swift_code_alt || [],
  iban: vendor.iban || undefined,
  sort_code: vendor.sort_code || undefined,
  aba_routing_number: vendor.aba_routing_number || undefined,
  intermediary_bank_name: vendor.intermediary_bank_name || undefined,
  intermediary_bank_swift: vendor.intermediary_bank_swift || undefined,
  has_multiple_accounts: vendor.has_multiple_accounts || false,
  bank_verified_at: vendor.bank_verified_at ? dateToString(vendor.bank_verified_at) : undefined,
  contact_email: vendor.contact_email || undefined,
  vat_number: vendor.vat_number || undefined,
  bir_tin: vendor.bir_tin || undefined,
  eori_number: vendor.eori_number || undefined,
  gstin_number: vendor.gstin_number || undefined,
  brand_code: vendor.brand_code || undefined,
  brand_name: vendor.brand_name || undefined,
  brand_tier: vendor.brand_tier || undefined,
  beneficiary_name: vendor.beneficiary_name || undefined,
  classification: vendor.classification || undefined,
  is_active: vendor.is_active ?? true,
});

export const apiInvoiceToMock = (invoice: any): MockInvoice => {
  const vendor = invoice.vendor || {};
  const ocrRaw = invoice.ocr_raw_data && typeof invoice.ocr_raw_data === 'object' ? invoice.ocr_raw_data : {};
  const documentClassification = invoice.document_classification || ocrRaw.document_classification;
  return {
    id: invoice.id || '',
    invoice_number: invoice.invoice_number || '',
    vendor_id: invoice.vendor_id || vendor.id || '',
    vendor_name: vendor.name || invoice.vendor_name_raw || '',
    total_amount: Number(invoice.total_amount || 0),
    currency: invoice.currency || 'USD',
    invoice_date: dateToString(invoice.invoice_date),
    invoice_received_date: dateToString(invoice.invoice_received_date || invoice.created_at),
    source_received_at: invoice.source_received_at ? dateToString(invoice.source_received_at) : undefined,
    payment_terms: invoice.payment_terms || '',
    invoice_type: invoice.invoice_type || 'INVOICE',
    source_document_type: invoice.source_document_type || ocrRaw.document_type || undefined,
    document_classification: documentClassification || undefined,
    document_type_evidence: invoice.document_type_evidence || ocrRaw.document_type_evidence || undefined,
    payable_candidate: typeof invoice.payable_candidate === 'boolean'
      ? invoice.payable_candidate
      : typeof ocrRaw.payable_candidate === 'boolean' ? ocrRaw.payable_candidate : documentClassification?.payable_candidate,
    category: invoice.category || 'TRIMS',
    brand: invoice.brand || undefined,
    brand_code: invoice.brand_code || undefined,
    brand_tier: invoice.brand_tier || undefined,
    season: invoice.season || undefined,
    order_type: invoice.order_type || undefined,
    order_type_detail: invoice.order_type_detail || undefined,
    po_number: invoice.customer_po_number || invoice.po_number || undefined,
    customer_po_number: invoice.customer_po_number || invoice.po_number || undefined,
    mpo_number: invoice.mpo_number || invoice.mpo_base_number || undefined,
    mpo_base_number: invoice.mpo_base_number || undefined,
    mpo_order_sequence: invoice.mpo_order_sequence || undefined,
    material_code: invoice.material_code || undefined,
    material_name: invoice.material_name || undefined,
    qty_shipped: invoice.qty_shipped || undefined,
    status: invoice.status || 'VALIDATION_PENDING',
    current_stage: invoice.current_approver_role || undefined,
    bank_name: vendor.bank_name || invoice.bank_name || undefined,
    account_number: vendor.account_number || invoice.account_number || undefined,
    swift_code: vendor.swift_code || invoice.swift_code || undefined,
    beneficiary_name: (invoice as any).beneficiary_name || vendor.beneficiary_name || undefined,
    signatures: (invoice.signatures || []).map((s: any) => ({
      id: s.id || '',
      signatory_role: s.signatory_role || '',
      signatory_name: s.signatory_name || '',
      signatory_user_id: s.signatory_user_id || undefined,
      signed_at: s.signed_at ? dateToString(s.signed_at) : undefined,
      signature_type: s.signature_type || 'DIGITAL',
      approval_status: s.approval_status || 'PENDING',
      ocr_detected: Boolean(s.ocr_detected),
      invalidated_at: s.invalidated_at ? dateToString(s.invalidated_at) : undefined,
      invalidation_reason: s.invalidation_reason || undefined,
    })),
    exceptions: (invoice.exceptions || []).map((e: any) => ({
      id: e.id || '',
      invoice_id: e.invoice_id || invoice.id || '',
      reason: e.reason || 'OTHER',
      description: e.detail || '',
      detail: e.detail || '',
      status: e.status === 'RESOLVED' || e.status === 'WAIVED' ? e.status : 'OPEN',
      resolution_notes: e.resolution_notes || undefined,
      resolved_at: e.resolved_at ? dateToString(e.resolved_at) : undefined,
      resolved_by: e.resolved_by || undefined,
      created_at: dateToString(e.created_at),
    })),
    stage_timestamps: (invoice.stage_timestamps || []).map((st: any) => ({
      id: st.id || '',
      stage: st.stage || '',
      entered_at: dateToString(st.entered_at),
      exited_at: st.exited_at ? dateToString(st.exited_at) : undefined,
      sla_hours: Number(st.sla_hours || 0),
      is_breached: st.is_breached || false,
    })),
    audit_logs: (invoice.audit_logs || []).map((al: any) => ({
      id: al.id || '',
      invoice_id: al.invoice_id || invoice.id || '',
      action: al.action || '',
      performed_by: al.performed_by || '',
      note: al.note || '',
      actor_name: al.actor_name || undefined,
      actor_role: al.actor_role || undefined,
      created_at: dateToString(al.created_at),
    })),
    due_date: invoice.due_date ? dateToString(invoice.due_date) : undefined,
    updated_at: invoice.updated_at ? dateToString(invoice.updated_at) : undefined,
    created_at: invoice.created_at ? dateToString(invoice.created_at) : undefined,
    confirmation_sent_at: invoice.confirmation_sent_at ? dateToString(invoice.confirmation_sent_at) : undefined,
    uploaded_by: invoice.uploaded_by || undefined,
    vendor: vendor.name ? { name: vendor.name, contact_email: vendor.contact_email || undefined } : undefined,
    incoterm: invoice.incoterm || undefined,
    bill_to_entity: invoice.bill_to_entity || undefined,
    priority_flag: invoice.priority_flag || false,
    is_urgent: invoice.is_urgent || false,
    urgency_type: invoice.urgency_type || null,
    is_handwritten: invoice.is_handwritten || false,
    ocr_confidence_score: invoice.ocr_confidence_score || undefined,
    ocr_raw_data: invoice.ocr_raw_data || undefined,
    approval_tier: invoice.approval_tier || undefined,
    po_validation: invoice.po_validation || undefined,
    vendor_name_raw: invoice.vendor_name_raw || undefined,
    ship_to: invoice.ship_to || undefined,
    sold_to: invoice.sold_to || undefined,
    subtotal: invoice.subtotal !== null ? Number(invoice.subtotal) : undefined,
    tax_amount: invoice.tax_amount !== null ? Number(invoice.tax_amount) : undefined,
    discount_amount: invoice.discount_amount !== null ? Number(invoice.discount_amount) : undefined,
    bank_charges: invoice.bank_charges !== null ? Number(invoice.bank_charges) : undefined,
    freight_charges: invoice.freight_charges !== null ? Number(invoice.freight_charges) : undefined,
    additional_charges: invoice.additional_charges !== null ? Number(invoice.additional_charges) : undefined,
    exchange_rate_to_usd: invoice.exchange_rate_to_usd !== null ? Number(invoice.exchange_rate_to_usd) : undefined,
    invoice_currency_original: invoice.invoice_currency_original || undefined,
    date_range_start: invoice.date_range_start ? dateToString(invoice.date_range_start) : undefined,
    date_range_end: invoice.date_range_end ? dateToString(invoice.date_range_end) : undefined,
    priority_pay_date: invoice.priority_pay_date ? dateToString(invoice.priority_pay_date) : undefined,
    payments: (invoice.payments || []).map((p: any) => ({
      id: p.id || '',
      status: p.status || 'SCHEDULED',
      payment_date: p.payment_date ? dateToString(p.payment_date) : undefined,
      amount: Number(p.amount || 0),
      currency: p.currency || 'USD',
      reference: p.reference || undefined,
      bank_used: p.bank_used || undefined,
      batch_id: p.batch_id || undefined,
    })),
    follow_up_tasks: (invoice.follow_up_tasks || []).map((task: any) => ({
      id: task.id || '',
      invoice_id: task.invoice_id || invoice.id || '',
      task_type: task.task_type || '',
      assigned_to: task.assigned_to || '',
      due_date: dateToString(task.due_date),
      status: task.status === 'COMPLETED' ? 'COMPLETED' : 'PENDING',
      reminder_count: Number(task.reminder_count || 0),
      last_reminded_at: task.last_reminded_at ? dateToString(task.last_reminded_at) : undefined,
      completed_at: task.completed_at ? dateToString(task.completed_at) : undefined,
      notes: task.notes || undefined,
      created_at: dateToString(task.created_at),
    })),
    payment_confirmations: (invoice.payment_confirmations || []).map((confirmation: any) => ({
      id: confirmation.id || '',
      invoice_id: confirmation.invoice_id || invoice.id || '',
      email_sent: Boolean(confirmation.email_sent),
      sent_at: confirmation.sent_at ? dateToString(confirmation.sent_at) : undefined,
      created_at: dateToString(confirmation.created_at),
    })),
  };
};

const apiBatchToMock = (batch: any): MockPaymentBatch => ({
  id: batch.id || '',
  batch_name: batch.batch_number || batch.batch_name || batch.name || '',
  status: batch.status || 'DRAFT',
  total_amount: Number(batch.total_amount || 0),
  currency: batch.currency || 'USD',
  due_date: batch.due_date ? dateToString(batch.due_date) : dateToString(new Date()),
  invoice_count: batch.payment_count || batch.invoice_count || 0,
  invoices: (batch.payments || batch.invoice_ids || []).map((p: any) => p.invoice_id || p.invoice?.id || p.id || ''),
  created_at: dateToString(batch.created_at),
  submitted_at: batch.submitted_at ? dateToString(batch.submitted_at) : undefined,
  approved_at: batch.approved_at ? dateToString(batch.approved_at) : undefined,
  approved_by: batch.approved_by || batch.processed_by || undefined,
  processed_at: batch.processed_at ? dateToString(batch.processed_at) : undefined,
  confirmation_pdf: batch.confirmation_pdf || undefined,
});

export const MockDataProvider = ({ children }: MockDataProviderProps) => {
  const { user, isAuthenticated } = useAuth();
  const [invoices, setInvoices] = useState<MockInvoice[]>(MOCK_INVOICES);
  const [vendors, setVendors] = useState<MockVendor[]>(MOCK_VENDORS);
  const [paymentBatches, setPaymentBatches] = useState<MockPaymentBatch[]>(MOCK_PAYMENT_BATCHES);
  const [reports] = useState(MOCK_REPORTS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshInFlight = useRef(false);

  // Restore the last successfully retrieved data immediately after a browser
  // reload. This prevents transient proxy/API errors from presenting an empty
  // dashboard as real zero workload.
  useEffect(() => {
    const cached = readLiveDataCache(user?.id);
    if (!cached) return;
    if (Array.isArray(cached.invoices)) setInvoices(cached.invoices);
    if (Array.isArray(cached.vendors)) setVendors(cached.vendors);
    if (Array.isArray(cached.paymentBatches)) setPaymentBatches(cached.paymentBatches);
  }, [user?.id]);

  // Only fetch payment batches for roles that have permission
  const canFetchPaymentBatches = user && ['ACCOUNTING_SUPERVISOR', 'IT_ADMIN'].includes(user.role);
  // SUPERADMIN: no invoice/vendor data needed (system maintenance only)
  const skipInvoiceFetch = user?.role === 'SUPERADMIN';

  const refresh = useCallback(async (silent = false) => {
    if (!isAuthenticated) return;
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    try {
      if (silent) setIsRefreshing(true); else setLoading(true);
      setError(null);
      const fetches: Promise<any>[] = [];
      if (!skipInvoiceFetch) {
        // Preserve the last known good data when a background refresh fails.
        // Replacing it with [] makes the dashboard briefly show zero records.
        fetches.push(invoiceApi.getAll().catch(() => ({ data: null, _failed: true })));
        fetches.push(vendorApi.getAll().catch(() => ({ data: null, _failed: true })));
      }
      if (canFetchPaymentBatches) {
        fetches.push(paymentBatchApi.getAll().catch(() => ({ data: null, _failed: true })));
      }
      const results = await Promise.all(fetches);
      let hadFailure = false;
      let nextInvoices: MockInvoice[] | undefined;
      let nextVendors: MockVendor[] | undefined;
      let nextBatches: MockPaymentBatch[] | undefined;
      if (!skipInvoiceFetch) {
        const [invoiceRes, vendorRes] = results;
        hadFailure ||= Boolean(invoiceRes?._failed || vendorRes?._failed);
        if (Array.isArray(invoiceRes?.data)) {
          const mappedInvoices = invoiceRes.data.map(apiInvoiceToMock);
          nextInvoices = mappedInvoices;
          setInvoices(mappedInvoices);
        }
        if (Array.isArray(vendorRes?.data)) {
          const mappedVendors = vendorRes.data.map(apiVendorToMock);
          nextVendors = mappedVendors;
          setVendors(mappedVendors);
        }
      }
      if (canFetchPaymentBatches) {
        const batchRes = skipInvoiceFetch ? results[0] : results[2];
        hadFailure ||= Boolean(batchRes?._failed);
        if (Array.isArray(batchRes?.data)) {
          const mappedBatches = batchRes.data.map(apiBatchToMock);
          nextBatches = mappedBatches;
          setPaymentBatches(mappedBatches);
        }
      }
      if (hadFailure) {
        setError('Live data could not be refreshed. Showing the last successfully loaded data.');
      } else {
        writeLiveDataCache(user?.id, {
          invoices: nextInvoices,
          vendors: nextVendors,
          paymentBatches: nextBatches,
        });
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load data');
    } finally {
      setLoading(false);
      setIsRefreshing(false);
      refreshInFlight.current = false;
    }
  }, [isAuthenticated, canFetchPaymentBatches, skipInvoiceFetch, user?.id]);

  useEffect(() => {
    if (!isAuthenticated) return;
    refresh();
    const interval = setInterval(() => refresh(true), 30000);
    const syncWhenVisible = () => {
      if (document.visibilityState === 'visible') refresh(true);
    };
    window.addEventListener('focus', syncWhenVisible);
    document.addEventListener('visibilitychange', syncWhenVisible);

    // ─── SSE: real-time updates from backend ───
    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const token = localStorage.getItem('auth_token');
    const sseUrl = `${(import.meta as any).env.VITE_API_URL || ''}/api/events/stream?token=${encodeURIComponent(token || '')}`;

    const connectSSE = () => {
      try {
        eventSource = new EventSource(sseUrl);
        eventSource.onmessage = (ev) => {
          try {
            const event = JSON.parse(ev.data);
            if (event.type === 'CONNECTED') return;
            if (event.type?.startsWith('INVOICE_') || event.type === 'BATCH_UPDATED') {
              // Debounce: wait 500ms after last event before refreshing
              if (debounceTimer) clearTimeout(debounceTimer);
              debounceTimer = setTimeout(() => refresh(true), 500);
            }
          } catch {
            // ignore parse errors
          }
        };
        eventSource.onerror = () => {
          eventSource?.close();
          eventSource = null;
          // Expired session: the axios 401 interceptor already cleared the token.
          // Stop the reconnect loop and send the user back to login instead of
          // hammering the server with a stale token every 5 seconds.
          if (!localStorage.getItem('auth_token')) {
            if (reconnectTimer) clearTimeout(reconnectTimer);
            if (window.location.pathname !== '/login') {
              window.location.href = '/login?expired=1';
            }
            return;
          }
          reconnectTimer = setTimeout(connectSSE, 5000);
        };
      } catch {
        // SSE not supported — polling fallback covers this
      }
    };
    connectSSE();

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', syncWhenVisible);
      document.removeEventListener('visibilitychange', syncWhenVisible);
      eventSource?.close();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [refresh, isAuthenticated]);

  const updateInvoice = useCallback((id: string, updates: Partial<MockInvoice>) => {
    setInvoices(prev => prev.map(inv => (inv.id === id ? { ...inv, ...updates } : inv)));
  }, []);

  const approveInvoice = useCallback(
    async (id: string, signerName: string) => {
      await invoiceApi.approve(id, signerName);
      await refresh();
    },
    [refresh]
  );

  const rejectInvoice = useCallback(
    async (id: string, reason: string) => {
      await invoiceApi.reject(id, reason);
      await refresh();
    },
    [refresh]
  );

  const postToQuickBooks = useCallback(
    async (id: string) => {
      await invoiceApi.post(id);
      await refresh();
    },
    [refresh]
  );

  const resolveException = useCallback(
    async (_invoiceId: string, exceptionId: string, resolution: string): Promise<ExceptionActionResult | void> => {
      const res = await exceptionApi.resolve(exceptionId, resolution);
      await refresh();
      return res.data;
    },
    [refresh]
  );

  const createPaymentBatch = useCallback(
    async (invoiceIds: string[]) => {
      await paymentBatchApi.create(invoiceIds);
      await refresh();
    },
    [refresh]
  );

  const getInvoicesByStatus = useCallback(
    (status: InvoiceStatus) => invoices.filter(inv => inv.status === status),
    [invoices]
  );

  const getInvoicesByStage = useCallback(
    (stage: string) => invoices.filter(inv => inv.current_stage === stage),
    [invoices]
  );

  const getInvoicesByBrandTier = useCallback(
    (brandTier: string) => invoices.filter(inv => inv.brand_tier === brandTier),
    [invoices]
  );

  return (
    <MockDataContext.Provider
      value={{
        invoices,
        vendors,
        paymentBatches,
        reports,
        loading,
        isRefreshing,
        error,
        refresh,
        updateInvoice,
        approveInvoice,
        rejectInvoice,
        postToQuickBooks,
        resolveException,
        createPaymentBatch,
        getInvoicesByStatus,
        getInvoicesByStage,
        getInvoicesByBrandTier,
      }}
    >
      {children}
    </MockDataContext.Provider>
  );
};

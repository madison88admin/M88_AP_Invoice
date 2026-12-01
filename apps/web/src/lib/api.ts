import axios from 'axios';

// Use empty base URL since endpoints already include /api
const API_BASE_URL = (import.meta as any).env.VITE_API_URL || '';

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('auth_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Session-expiry handling: a 401 on anything except the login endpoints means
// the stored token expired. Clear it once and bounce to /login with a notice
// instead of letting every request spam 401s with a stale token.
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error?.response?.status === 401 && typeof window !== 'undefined') {
      const url = error?.config?.url || '';
      const isLoginCall = url.includes('/api/auth/login') || url.includes('/api/auth/demo-login');
      if (!isLoginCall) {
        const wasLoggedIn = !!localStorage.getItem('auth_token');
        localStorage.removeItem('auth_token');
        if (wasLoggedIn && window.location.pathname !== '/login') {
          window.location.href = '/login?expired=1';
        }
      }
    }
    return Promise.reject(error);
  }
);

export const invoiceApi = {
  getAll: (filters?: any) => api.get('/api/invoices', { params: filters }),
  getById: (id: string) => api.get(`/api/invoices/${id}`),
  getTimeline: (id: string) => api.get(`/api/invoices/${id}/timeline`),
  getDuplicateInvoices: () => api.get('/api/invoices/duplicates'),
  getDocument: (id: string) => api.get(`/api/invoices/${id}/document`, { responseType: 'blob' }),
  addComment: (id: string, comment: string) => api.post(`/api/invoices/${id}/comments`, { comment }),
  uploadPdf: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post(`/api/invoices/${id}/upload-pdf`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  getPaymentTerms: () => api.get('/api/invoices/metadata/payment-terms'),
  create: (data: any) => api.post('/api/invoices', data),
  updateStatus: (id: string, status: string) => api.patch(`/api/invoices/${id}/status`, { status }),
  update: (id: string, data: any) => api.patch(`/api/invoices/${id}`, data),
  requestBankChange: (id: string, data: { field: string; current_value: string; requested_value: string; reason: string; attachment?: File }) => {
    const formData = new FormData();
    formData.append('field', data.field);
    formData.append('current_value', data.current_value);
    formData.append('requested_value', data.requested_value);
    formData.append('reason', data.reason);
    if (data.attachment) {
      formData.append('attachment', data.attachment);
    }
    return api.post(`/api/invoices/${id}/request-bank-change`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  requestDueDateChange: (id: string, data: { requested_due_date: string; reason: string }) =>
    api.post(`/api/invoices/${id}/request-due-date-change`, data),
  getDueDateChangeRequests: (status?: string) => api.get('/api/invoices/due-date-change-requests', { params: status ? { status } : undefined }),
  getDueDateChangeRequestsForInvoice: (id: string) => api.get(`/api/invoices/${id}/due-date-change-requests`),
  approveDueDateChange: (requestId: string, approvalImpactReview: string) => api.post(`/api/invoices/due-date-change-requests/${requestId}/approve`, { approval_impact_review: approvalImpactReview }),
  rejectDueDateChange: (requestId: string, reason?: string) => api.post(`/api/invoices/due-date-change-requests/${requestId}/reject`, reason ? { reason } : {}),
  getBankChangeRequests: () => api.get('/api/invoices/bank-change-requests'),
  getBankChangeRequestsForInvoice: (id: string) => api.get(`/api/invoices/${id}/bank-change-requests`),
  downloadBankChangeAttachment: (requestId: string) => api.get(`/api/invoices/bank-change-requests/${requestId}/attachment`, { responseType: 'blob' }),
  approveBankChangeRequest: (requestId: string) => api.post(`/api/invoices/bank-change-requests/${requestId}/approve`),
  rejectBankChangeRequest: (requestId: string, reason?: string) => api.post(`/api/invoices/bank-change-requests/${requestId}/reject`, { reason }),
  upload: async (file: File) => {
    const formData = new FormData();
    formData.append('file', file);

    // Use async upload endpoint to avoid Netlify 30s proxy timeout
    const uploadRes = await api.post('/api/invoices/upload-madison-async', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 30000,
    });

    const jobId = uploadRes.data.jobId;
    if (!jobId) throw new Error('No job ID returned from upload');

    // Poll for completion (up to 5 minutes)
    const maxAttempts = 60;
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      let pollRes;
      try {
        pollRes = await api.get(`/api/invoices/upload-jobs/${jobId}`, { timeout: 10000 });
      } catch (error: any) {
        if (error?.response?.status === 404) {
          throw new Error('The OCR job is no longer available. The API may have restarted; please upload the file again.');
        }
        throw error;
      }
      const job = pollRes.data;

      if (job.status === 'completed') {
        return { data: job.result };
      }
      if (job.status === 'failed') {
        throw new Error(job.error || 'OCR extraction failed');
      }
    }
    throw new Error('OCR extraction timed out after 5 minutes');
  },
  confirmOCR: (id: string, data: any) => api.post(`/api/invoices/${id}/confirm-ocr`, data),
  saveCorrection: (id: string, data: any) => api.post(`/api/invoices/${id}/correct-extraction`, data),
  saveStandaloneCorrection: (data: any) => api.post('/api/invoices/corrections', data),
  validate: async (id: string) => {
    const res = await api.post(`/api/invoices/${id}/validate`, {}, { timeout: 30000 });
    const jobId = res.data.jobId;
    if (!jobId) return res;
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const poll = await api.get(`/api/invoices/jobs/${jobId}`, { timeout: 10000 });
      if (poll.data.status === 'completed') return { data: poll.data.result };
      if (poll.data.status === 'failed') throw new Error(poll.data.error || 'Validation failed');
    }
    throw new Error('Validation timed out');
  },
  requestApproval: (id: string) => api.post(`/api/invoices/${id}/request-approval`),
  approve: (id: string, signerName: string) => api.post(`/api/invoices/${id}/approve`, { signerName }),
  reject: (id: string, reason: string) => api.post(`/api/invoices/${id}/reject`, { reason }),
  returnForCorrection: (id: string, reason: string, targetRole?: string) => api.post(`/api/invoices/${id}/return`, { reason, targetRole }),
  post: (id: string, bypassVarianceCheck: boolean = false) => {
    // Posting can take a while (auto-batch + notifications). In local dev the
    // Vite proxy serves /api; on Netlify the long-running call goes through the
    // proxy-api function directly so it is not cut off.
    const postBase = (import.meta as any).env.DEV ? '/api' : '/.netlify/functions/proxy-api';
    return api.post(`${postBase}/invoices/${id}/post`, { bypassVarianceCheck }, { timeout: 300000 });
  },
  releaseHold: (id: string) => api.post(`/api/invoices/${id}/release-hold`),
  holdForBatchThreshold: (id: string, data: { reason: string; evidenceReference: string; reviewDate: string }) => api.post(`/api/invoices/${id}/hold`, data),
  checkNextGenSync: async (id: string) => {
    const res = await api.post(`/api/invoices/${id}/check-nextgen-sync`, {}, { timeout: 30000 });
    return res;
  },
  checkNextGen: async (id: string) => {
    const res = await api.post(`/api/invoices/${id}/check-nextgen`, {}, { timeout: 30000 });
    const jobId = res.data.jobId;
    if (!jobId) return res;
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const poll = await api.get(`/api/invoices/jobs/${jobId}`, { timeout: 10000 });
      if (poll.data.status === 'completed') return { data: poll.data.result };
      if (poll.data.status === 'failed') throw new Error(poll.data.error || 'NextGen check failed');
    }
    throw new Error('NextGen check timed out');
  },
  schedulePayment: (id: string, paymentDate?: string) => api.post(`/api/invoices/${id}/schedule-payment`, paymentDate ? { paymentDate } : {}),
  sendPaymentConfirmation: (id: string) => api.post(`/api/invoices/${id}/send-payment-confirmation`),
  reExtract: async (id: string) => {
    const res = await api.post(`/api/reprocess/${id}/re-extract`, {}, { timeout: 300000 });
    return res;
  },
  reExtractBulk: (invoiceIds: string[]) => api.post('/api/reprocess/bulk-re-extract', { invoiceIds }, { timeout: 600000 }),
  requestCancellation: (id: string, reason: string) => api.post(`/api/invoices/${id}/request-cancellation`, { reason }),
  cancel: (id: string, reason: string) => api.post(`/api/invoices/${id}/cancel`, { reason }),
  delete: (id: string) => api.delete(`/api/invoices/${id}`),
  deleteBulk: (ids: string[]) => api.delete('/api/invoices/bulk', { data: { ids } }),
};

export const approvalApi = {
  getPending: (params?: {
    limit?: number;
    offset?: number;
    search?: string;
    filter?: 'all' | 'urgent' | 'returned' | 'issues' | 'due_soon';
    sort?: 'oldest' | 'newest';
    meta?: boolean;
  }) => api.get('/api/approvals/pending', { params: { ...params, meta: params?.meta ? '1' : undefined } }),
};

export const paymentApi = {
  getScheduled: () => api.get('/api/payments/scheduled'),
  process: (paymentId: string) => api.post(`/api/payments/${paymentId}/process`),
};

export const exceptionApi = {
  getPending: () => api.get('/api/exceptions/pending'),
  getByInvoice: (invoiceId: string) => api.get(`/api/exceptions/invoice/${invoiceId}`),
  resolve: (exceptionId: string, resolution: string) => api.post(`/api/exceptions/${exceptionId}/resolve`, { resolution }),
  waive: (exceptionId: string, waiverReason: string) => api.post(`/api/exceptions/${exceptionId}/waive`, { waiverReason }),
};

export const aliasApi = {
  list: (entityType?: string) => api.get('/api/aliases', { params: entityType ? { entity_type: entityType } : {} }),
  create: (entity_type: string, canonical: string, alias: string) => api.post('/api/aliases', { entity_type, canonical, alias }),
  remove: (id: string) => api.delete(`/api/aliases/${id}`),
};

export const paymentBatchApi = {
  getAll: () => api.get('/api/payment-batches'),
  getStuckBatches: (days?: number) => api.get('/api/payment-batches/stuck', { params: days ? { days } : {} }),
  getById: (batchId: string) => api.get(`/api/payment-batches/${batchId}`),
  previewAmounts: (batchId: string) => api.get(`/api/payment-batches/${batchId}/amount-reconciliation`),
  reconcileAmounts: (batchId: string, reason: string, previewToken: string) => api.post(`/api/payment-batches/${batchId}/amount-reconciliation`, { reason, previewToken }),
  create: (paymentIds: string[], weeklyContext?: { cutoffDate?: string; asOfDate?: string; scheduleRef?: string }) =>
    api.post('/api/payment-batches', { paymentIds, ...weeklyContext }),
  submit: (batchId: string) => api.post(`/api/payment-batches/${batchId}/submit`),
  review: (batchId: string, note?: string) => api.post(`/api/payment-batches/${batchId}/review`, { note }),
  returnForCorrection: (batchId: string, reason: string) => api.post(`/api/payment-batches/${batchId}/return`, { reason }),
  approveCfo: (batchId: string, note?: string) => api.post(`/api/payment-batches/${batchId}/cfo-approve`, { note }),
  rejectCfo: (batchId: string, reason: string) => api.post(`/api/payment-batches/${batchId}/cfo-reject`, { reason }),
  returnInvoices: (batchId: string, paymentIds: string[], reason: string) => api.post(`/api/payment-batches/${batchId}/return-invoices`, { paymentIds, reason }),
  updatePaymentBillsSetup: (batchId: string, data: { paymentMethod?: string | null; bankAccount?: string | null; paymentDate?: string | null }) => api.post(`/api/payment-batches/${batchId}/payment-setup`, data),
  applyBankCharge: (batchId: string, paymentId: string, amount: number, note?: string) => api.post(`/api/payment-batches/${batchId}/bank-charge`, { paymentId, amount, note }),
  removeBankCharge: (batchId: string, paymentId: string) => api.delete(`/api/payment-batches/${batchId}/bank-charge/${paymentId}`),
  endorseBillStub: (batchId: string, paymentId: string, data: { stubDate?: string; type?: string; reference?: string; originalAmount?: number; balance?: number; discount?: number; paidAmount?: number; stubFile?: File | null }) => {
    if (data.stubFile) {
      const form = new FormData();
      if (data.stubDate) form.append('stubDate', data.stubDate);
      if (data.type) form.append('type', data.type);
      if (data.reference) form.append('reference', data.reference);
      if (data.originalAmount != null) form.append('originalAmount', String(data.originalAmount));
      if (data.balance != null) form.append('balance', String(data.balance));
      if (data.discount != null) form.append('discount', String(data.discount));
      if (data.paidAmount != null) form.append('paidAmount', String(data.paidAmount));
      form.append('stubFile', data.stubFile);
      return api.post(`/api/payment-batches/${batchId}/payments/${paymentId}/endorse`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
    }
    return api.post(`/api/payment-batches/${batchId}/payments/${paymentId}/endorse`, data);
  },
  endorseBillStubForBatch: (batchId: string, data: { stubDate?: string; type?: string; reference?: string; originalAmount?: number; paidAmount?: number; stubFile?: File | null }) => {
    const form = new FormData();
    if (data.stubDate) form.append('stubDate', data.stubDate);
    if (data.type) form.append('type', data.type);
    if (data.reference) form.append('reference', data.reference);
    if (data.originalAmount != null) form.append('originalAmount', String(data.originalAmount));
    if (data.paidAmount != null) form.append('paidAmount', String(data.paidAmount));
    if (data.stubFile) form.append('stubFile', data.stubFile);
    return api.post(`/api/payment-batches/${batchId}/endorse-bill-stub`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  matchConfirmation: (batchId: string, data: { reference?: string; amount?: number; paidDate?: string; currency?: string; beneficiary?: string; accountMask?: string; paymentIds?: string[] }) => api.post(`/api/payment-batches/${batchId}/match-confirmation`, data),
  bulkConfirmations: (file: File) => { const form = new FormData(); form.append('file', file); return api.post('/api/payment-batches/bulk-confirmations', form, { headers: { 'Content-Type': 'multipart/form-data' } }); },
  markExported: (batchId: string) => api.post(`/api/payment-batches/${batchId}/export`),
  exportPerVendor: (batchId: string) => api.get(`/api/payment-batches/${batchId}/export-per-vendor`, { responseType: 'blob' }),
  exportReconciliation: (params?: { status?: string; dateFrom?: string; dateTo?: string }) => api.get('/api/payment-batches/reconciliation', { params, responseType: 'blob' }),
  process: (batchId: string, data?: { paidDate?: string; reference?: string; bankUsed?: string; remarks?: string; proof?: File | null }) => {
    if (data?.proof) {
      const form = new FormData();
      if (data.paidDate) form.append('paidDate', data.paidDate);
      if (data.reference) form.append('reference', data.reference);
      if (data.bankUsed) form.append('bankUsed', data.bankUsed);
      if (data.remarks) form.append('remarks', data.remarks);
      form.append('proof', data.proof);
      return api.post(`/api/payment-batches/${batchId}/process`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
    }
    return api.post(`/api/payment-batches/${batchId}/process`, data || {});
  },
  cancel: (batchId: string, reason: string) => api.post(`/api/payment-batches/${batchId}/cancel`, { reason }),
  getScheduledPayments: (filters?: any) => api.get('/api/payment-batches/scheduled-payments', { params: filters }),
  belowThresholdDecision: (paymentIds: string[], decision: 'PROCEED' | 'HOLD' | 'NO_RESPONSE', reason?: string) => api.post('/api/payment-batches/payments/below-threshold-decision', { paymentIds, decision, reason }),
  selectPayments: (paymentIds: string[]) => api.post('/api/payment-batches/select', { paymentIds }),
  deselectPayments: (paymentIds: string[]) => api.post('/api/payment-batches/deselect', { paymentIds }),
  setPaymentRemarks: (paymentId: string, remarks: string) => api.post(`/api/payment-batches/payments/${paymentId}/remarks`, { remarks }),
  markForPayment: (paymentId: string) => api.post(`/api/payment-batches/payments/${paymentId}/for-payment`),
  approveForPayment: (paymentId: string, note?: string) => api.post(`/api/payment-batches/payments/${paymentId}/approve-for-payment`, note ? { note } : {}),
  rejectForPayment: (paymentId: string, reason: string) => api.post(`/api/payment-batches/payments/${paymentId}/reject-for-payment`, { reason }),
  holdPayment: (paymentId: string, data: { reason: string; evidenceReference: string; reviewDate: string }) => api.post(`/api/payment-batches/payments/${paymentId}/hold`, data),
  bulkApproveForPayment: (paymentIds: string[], note?: string) => api.post('/api/payment-batches/payments/bulk-approve-for-payment', { paymentIds, note }),
  approveHeld: (paymentId: string) => api.post(`/api/payment-batches/payments/${paymentId}/approve-held`),
};

export const dashboardApi = {
  getRoleDashboard: () => api.get('/api/dashboard/role'),
};

export const qbApi = {
  exportBills: (params?: { status?: string; dateFrom?: string; dateTo?: string }) =>
    api.get('/api/qb/export', { params, responseType: 'blob' }),
  listReconciliations: (params?: { result?: string; resolution_status?: string; invoice_id?: string }) =>
    api.get('/api/qb/reconciliation', { params }),
  recordReconciliation: (data: any) => api.post('/api/qb/reconciliation', data),
  importFile: (file: File, asOfDate?: string) => { const form = new FormData(); form.append('file', file); if (asOfDate) form.append('asOfDate', asOfDate); return api.post('/api/qb/reconciliation/import-file', form, { headers: { 'Content-Type': 'multipart/form-data' } }); },
  validateFile: (file: File, asOfDate?: string, cutoffDate?: string) => { const form = new FormData(); form.append('file', file); if (asOfDate) form.append('asOfDate', asOfDate); if (cutoffDate) form.append('cutoffDate', cutoffDate); return api.post('/api/qb/reconciliation/validate-file', form, { headers: { 'Content-Type': 'multipart/form-data' } }); },
  resolveReconciliation: (id: string, comments?: string) => api.patch(`/api/qb/reconciliation/${id}/resolve`, { comments }),
};

export const reportApi = {
  getOperational: () => api.get('/api/reports/operational'),
  getKPI: (params?: { brand?: string; startDate?: string; endDate?: string }) =>
    api.get('/api/reports/kpi', { params }),
  getInvoiceVolume: (params: { startDate: string; endDate: string; brand?: string }) =>
    api.get('/api/reports/invoice-volume', { params }),
  getPaymentStatus: (params?: { brand?: string; startDate?: string; endDate?: string }) =>
    api.get('/api/reports/payment-status', { params }),
  getVendorSpending: (params?: { limit?: number; brand?: string; startDate?: string; endDate?: string }) =>
    api.get('/api/reports/vendor-spending', { params }),
  getExceptionRate: (params: { startDate: string; endDate: string; brand?: string }) =>
    api.get('/api/reports/exception-rate', { params }),
  getForecast: () => api.get('/api/reports/forecast'),
  getBrands: () => api.get('/api/invoices/metadata/brands'),
};

export const vendorApi = {
  getAll: (params?: { search?: string; limit?: number }) => api.get('/api/vendors', { params }),
  getById: (id: string) => api.get(`/api/vendors/${id}`),
  create: (data: any) => api.post('/api/vendors', data),
  uploadVendorDocuments: (vendorId: string, files: File[]) => {
    const form = new FormData();
    files.forEach((file) => form.append('files', file));
    return api.post(`/api/vendors/${vendorId}/vendor-documents`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  getVendorDocuments: (vendorId: string) => api.get(`/api/vendors/${vendorId}/vendor-documents`),
  getMasterRequests: (status?: string) => api.get('/api/vendors/master-requests', { params: status ? { status } : undefined }),
  createMasterRequest: (requestType: 'NEW_VENDOR' | 'BANK_UPDATE', proposedData: Record<string, any>, reason: string, attachment?: File) => {
    const form = new FormData();
    form.append('request_type', requestType);
    form.append('proposed_data', JSON.stringify(proposedData));
    form.append('reason', reason);
    if (attachment) form.append('attachment', attachment);
    return api.post('/api/vendors/master-requests', form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
  downloadMasterRequestAttachment: (requestId: string) => api.get(`/api/vendors/master-requests/${requestId}/attachment`, { responseType: 'blob' }),
  approveMasterRequest: (requestId: string) => api.post(`/api/vendors/master-requests/${requestId}/approve`),
  rejectMasterRequest: (requestId: string, reason?: string) => api.post(`/api/vendors/master-requests/${requestId}/reject`, reason ? { reason } : {}),
  update: (id: string, data: any) => api.patch(`/api/vendors/${id}`, data),
  delete: (id: string) => api.delete(`/api/vendors/${id}`),
  bulkDelete: (ids: string[]) => api.delete('/api/vendors/bulk', { data: { ids } }),
  getSuggestions: (search: string, limit?: number) =>
    api.get('/api/vendors/suggestions', { params: { search, limit } }),
  requestBankUpdate: (id: string, data: { bank_name?: string; swift_code?: string; account_number?: string; reason: string }) =>
    api.post(`/api/vendors/${id}/request-bank-update`, data),
  getBankDetails: () => api.get('/api/vendors/bank-details/masterlist'),
  getBankDetailsById: (id: string) => api.get(`/api/vendors/${id}/bank-details`),
  updateBankDetails: (id: string, data: any) => api.patch(`/api/vendors/${id}/bank-details`, data),
  uploadBankChangeEvidence: (vendorId: string, requestId: string, file: File) => {
    const form = new FormData();
    form.append('request_id', requestId);
    form.append('file', file);
    return api.post(`/api/vendors/${vendorId}/bank-change-evidence`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  },
};

export const auditLogApi = {
  getAll: (params?: any) => api.get('/api/audit-logs', { params }),
};

export const analyticsApi = {
  getDashboard: (days?: number) => api.get('/api/analytics/dashboard', { params: { days } }),
  getConfidence: (days?: number) => api.get('/api/analytics/confidence', { params: { days } }),
  getVendors: (days?: number) => api.get('/api/analytics/vendors', { params: { days } }),
  getErrors: (days?: number) => api.get('/api/analytics/errors', { params: { days } }),
  getTimeline: (days?: number) => api.get('/api/analytics/timeline', { params: { days } }),
  getPerformance: (days?: number) => api.get('/api/analytics/performance', { params: { days } }),
  getExtractionPolicies: () => api.get('/api/analytics/extraction-policies'),
  runExtractionBenchmark: (cases: any[]) => api.post('/api/analytics/extraction-benchmark', { cases }),
  runExtractionABBenchmark: (baselineCases: any[], challengerCases: any[]) => api.post('/api/analytics/extraction-ab', { baseline_cases: baselineCases, challenger_cases: challengerCases }),
};

export const notificationApi = {
  getAll: (limit?: number) => api.get('/api/notifications', { params: { limit } }),
  getUnreadCount: () => api.get('/api/notifications/unread-count'),
  markAsRead: (id: string) => api.patch(`/api/notifications/${id}/read`),
  markAllAsRead: () => api.patch('/api/notifications/mark-all-read'),
};

export const slaAnalyticsApi = {
  getSummary: (days?: number) => api.get('/api/sla-analytics/summary', { params: { days } }),
  getCycleTimes: (days?: number) => api.get('/api/sla-analytics/cycle-times', { params: { days } }),
  getBreaches: () => api.get('/api/sla-analytics/breaches'),
  getBottlenecks: () => api.get('/api/sla-analytics/bottlenecks'),
};

export const onHoldQueueApi = {
  getAll: (status?: string, vendorId?: string) => api.get('/api/on-hold-queue', { params: { status, vendorId } }),
  getStats: () => api.get('/api/on-hold-queue/stats'),
};

export const auditExportApi = {
  exportCsv: (params?: any) => api.get('/api/audit-logs/export', { params, responseType: 'blob' }),
};

export const userApi = {
  getAll: () => api.get('/api/users'),
  getById: (id: string) => api.get(`/api/users/${id}`),
  create: (data: { name: string; email: string; role: string; password: string; active?: boolean }) =>
    api.post('/api/users', data),
  update: (id: string, data: Partial<{ name: string; email: string; role: string; password: string; active: boolean }>) =>
    api.patch(`/api/users/${id}`, data),
  delete: (id: string) => api.delete(`/api/users/${id}`),
  getRoles: () => api.get('/api/users/roles/list'),
};

export default api;

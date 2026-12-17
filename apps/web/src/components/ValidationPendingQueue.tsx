import { useEffect, useMemo, useState } from 'react';
import { Navigate, Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, Clock3, FileText, RefreshCw, Search, UserRound, Zap } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useMockData } from '../contexts/MockDataContext';
import { MockInvoice } from '../lib/mockData';
import { isCoordinatorQueueStatus } from '../lib/coordinatorQueue';

/**
 * Shared visibility into the coordinator hand-off queue. Validation and
 * exception states remain distinct internally, but are shown as one queue so
 * users do not have to triage three labels for the same next owner.
 */
export function getCoordinatorDisplayName(invoice: MockInvoice): string {
  const coordinatorSignature = (invoice.signatures || []).find((signature) =>
    ['COORDINATOR', 'PURCHASING_COORDINATOR'].includes(String(signature.signatory_role).toUpperCase()) &&
    !signature.ocr_detected &&
    Boolean(signature.signatory_name),
  );

  if (coordinatorSignature?.signatory_name) return coordinatorSignature.signatory_name;

  const coordinatorAudit = (invoice.audit_logs || []).find((log) =>
    ['COORDINATOR', 'PURCHASING_COORDINATOR'].includes(String(log.actor_role || '').toUpperCase()) &&
    Boolean(log.actor_name),
  );

  return coordinatorAudit?.actor_name || invoice.uploaded_by || 'Not assigned';
}

const formatDate = (value?: string) => {
  if (!value) return 'Date unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Date unavailable'
    : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
};

export type CoordinatorQueueFilter = 'all' | 'urgent' | 'issues' | 'due_soon';
export type CoordinatorQueueSort = 'oldest' | 'newest';

export function getValidationPendingInvoices(
  invoices: MockInvoice[],
  search = '',
  filter: CoordinatorQueueFilter = 'all',
  sort: CoordinatorQueueSort = 'oldest',
  now = Date.now(),
): MockInvoice[] {
  const query = search.trim().toLowerCase();
  return invoices
    .filter((invoice) => isCoordinatorQueueStatus(String(invoice.status)))
    .filter((invoice) => {
      if (filter === 'urgent') return Boolean(invoice.is_urgent || invoice.priority_flag);
      if (filter === 'issues') return (invoice.exceptions || []).some((exception: any) => ['OPEN', 'PENDING'].includes(String(exception.status || '').toUpperCase()));
      if (filter === 'due_soon') {
        const dueAt = new Date(invoice.due_date || '').getTime();
        return Number.isFinite(dueAt) && dueAt <= now + 7 * 24 * 60 * 60 * 1000;
      }
      return true;
    })
    .filter((invoice) => {
      if (!query) return true;
      const coordinator = getCoordinatorDisplayName(invoice);
      return [
        invoice.invoice_number,
        invoice.vendor_name,
        invoice.vendor_name_raw,
        invoice.brand,
        invoice.po_number,
        invoice.mpo_number,
        coordinator,
      ].filter(Boolean).join(' ').toLowerCase().includes(query);
    })
    .sort((a, b) => {
      const aDate = new Date(a.invoice_received_date || a.created_at || 0).getTime();
      const bDate = new Date(b.invoice_received_date || b.created_at || 0).getTime();
      const comparison = (Number.isFinite(aDate) ? aDate : 0) - (Number.isFinite(bDate) ? bDate : 0);
      return sort === 'newest' ? -comparison : comparison;
    });
}

export default function ValidationPendingQueue() {
  const { user } = useAuth();
  const { invoices, refresh, loading, isRefreshing } = useMockData();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<CoordinatorQueueFilter>('all');
  const [sort, setSort] = useState<CoordinatorQueueSort>('oldest');
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 25;

  const validationPending = useMemo(() => getValidationPendingInvoices(invoices, search, filter, sort), [invoices, search, filter, sort]);
  const totalPages = Math.max(1, Math.ceil(validationPending.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const visibleInvoices = validationPending.slice((safePage - 1) * pageSize, safePage * pageSize);

  const totalPending = invoices.filter((invoice) => isCoordinatorQueueStatus(String(invoice.status))).length;

  useEffect(() => { setCurrentPage(1); }, [search, filter, sort]);
  useEffect(() => { if (currentPage > totalPages) setCurrentPage(totalPages); }, [currentPage, totalPages]);

  if (!['PURCHASING_COORDINATOR', 'PURCHASING_MANAGER', 'IT_ADMIN'].includes(user?.role || '')) {
    return <Navigate to="/approvals" replace />;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-3">
          <div
            className="rounded-xl p-2"
            style={{
              background: 'color-mix(in srgb, var(--accent-blue) 12%, transparent)',
              border: '1px solid color-mix(in srgb, var(--accent-blue) 28%, transparent)',
            }}
          >
            <Clock3 className="h-5 w-5" style={{ color: 'var(--accent-blue)' }} strokeWidth={1.75} />
          </div>
          <div>
            <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>Pending Coordinator</h2>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Invoices requiring Purchasing Coordinator review, validation, correction, or submission to the next approval step.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void refresh(true)}
          disabled={isRefreshing}
          className="inline-flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium transition-colors"
          style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}
        >
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          Refresh
        </button>
      </div>

      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="relative w-full sm:max-w-md">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--text-subtle)' }} strokeWidth={1.75} />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search invoice, vendor, coordinator, PO..."
            className="w-full rounded-xl py-2 pl-9 pr-3 text-sm focus:outline-none"
            style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Filter coordinator queue" value={filter} onChange={(event) => setFilter(event.target.value as CoordinatorQueueFilter)} className="rounded-xl px-3 py-2 text-sm focus:outline-none" style={{ background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }}>
            <option value="all">All pending</option>
            <option value="urgent">Urgent</option>
            <option value="issues">With issues</option>
            <option value="due_soon">Due soon / overdue</option>
          </select>
          <div className="flex items-center gap-1 rounded-xl p-1" style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-color)' }}>
            <button type="button" onClick={() => setSort('newest')} aria-pressed={sort === 'newest'} className="rounded-lg px-2.5 py-1.5 text-xs font-semibold" style={{ background: sort === 'newest' ? 'var(--accent-blue)' : 'transparent', color: sort === 'newest' ? 'var(--text-inverse)' : 'var(--text-muted)' }}>Latest first</button>
            <button type="button" onClick={() => setSort('oldest')} aria-pressed={sort === 'oldest'} className="rounded-lg px-2.5 py-1.5 text-xs font-semibold" style={{ background: sort === 'oldest' ? 'var(--accent-purple)' : 'transparent', color: sort === 'oldest' ? 'var(--text-inverse)' : 'var(--text-muted)' }}>Oldest first</button>
          </div>
        </div>
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
          {validationPending.length} match · {totalPending} pending coordinator
        </span>
      </div>

      {loading && invoices.length === 0 ? (
        <div className="rounded-2xl p-12 text-center" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
          Loading validation queue...
        </div>
      ) : validationPending.length === 0 ? (
        <div className="rounded-2xl p-12 text-center" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)' }}>
          <Clock3 className="mx-auto mb-3 h-8 w-8" style={{ color: 'var(--text-subtle)' }} strokeWidth={1.75} />
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            {totalPending === 0 ? 'No invoices are waiting for coordinator action.' : 'No pending coordinator invoices match your search.'}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl" style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)' }}>
          <div className="overflow-x-auto">
            <table className="min-w-[900px] w-full">
              <thead style={{ background: 'var(--bg-elevated)', borderBottom: '1px solid var(--border-subtle)' }}>
                <tr>
                  {['Invoice', 'Vendor', 'Amount', 'Coordinator', 'Received', 'Next step'].map((heading) => (
                    <th key={heading} className="px-5 py-3 text-left text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>{heading}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleInvoices.map((invoice) => {
                  const coordinator = getCoordinatorDisplayName(invoice);
                  return (
                    <tr key={invoice.id} role="link" tabIndex={0} aria-label={`Open invoice ${invoice.invoice_number || 'details'}`} className="cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500" style={{ borderTop: '1px solid var(--border-subtle)' }} onClick={() => navigate(`/repository?invoiceId=${encodeURIComponent(invoice.id)}`)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); navigate(`/repository?invoiceId=${encodeURIComponent(invoice.id)}`); } }} onMouseEnter={(event) => { event.currentTarget.style.background = 'var(--bg-card-hover)'; }} onMouseLeave={(event) => { event.currentTarget.style.background = 'transparent'; }}>
                      <td className="px-5 py-4 align-top">
                        <Link onClick={(event) => event.stopPropagation()} to={`/repository?invoiceId=${encodeURIComponent(invoice.id)}`} className="inline-flex items-center gap-2 text-sm font-semibold hover:underline" style={{ color: 'var(--accent-purple)' }}>
                          <FileText className="h-4 w-4" strokeWidth={1.75} />
                          {invoice.invoice_number || 'Unnamed invoice'}
                        </Link>
                        <p className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>{invoice.invoice_type || 'Invoice'}</p>
                      </td>
                      <td className="max-w-[260px] px-5 py-4 align-top text-sm" style={{ color: 'var(--text-secondary)' }}>{invoice.vendor_name || invoice.vendor_name_raw || 'Unknown vendor'}</td>
                      <td className="whitespace-nowrap px-5 py-4 align-top text-sm font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>{invoice.currency || ''} {Number(invoice.total_amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                      <td className="px-5 py-4 align-top">
                        <span className="inline-flex items-center gap-1.5 text-sm" style={{ color: 'var(--text-primary)' }}><UserRound className="h-4 w-4" style={{ color: 'var(--accent-blue)' }} strokeWidth={1.75} />{coordinator}</span>
                        <p className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>Purchasing Coordinator</p>
                      </td>
                      <td className="whitespace-nowrap px-5 py-4 align-top text-xs" style={{ color: 'var(--text-muted)' }}>{formatDate(invoice.invoice_received_date || invoice.created_at)}</td>
                      <td className="px-5 py-4 align-top">
                        <span className="inline-flex whitespace-nowrap rounded-full px-2.5 py-1 text-[10px] font-semibold" style={{ background: 'color-mix(in srgb, var(--accent-blue) 12%, transparent)', color: 'var(--accent-blue)' }}>{String(invoice.status) === 'EXCEPTION_FLAGGED' ? 'Review issue' : 'Coordinator review'}</span>
                        {(invoice.exceptions || []).some((exception: any) => ['OPEN', 'PENDING'].includes(String(exception.status || '').toUpperCase())) && <p className="mt-1 inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--accent-amber)' }}><AlertTriangle className="h-3 w-3" />Open issue</p>}
                        {(invoice.is_urgent || invoice.priority_flag) && <p className="mt-1 inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--accent-red)' }}><Zap className="h-3 w-3" />Urgent</p>}
                        <p className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>Click row to review PDF and details</p>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between gap-3 px-5 py-3" style={{ borderTop: '1px solid var(--border-subtle)' }}>
            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Showing {validationPending.length ? (safePage - 1) * pageSize + 1 : 0}–{Math.min(safePage * pageSize, validationPending.length)} of {validationPending.length} matching invoices</span>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} disabled={safePage === 1} className="rounded-lg px-3 py-1.5 text-xs disabled:opacity-40" style={{ border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>Previous</button>
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Page {safePage} of {totalPages}</span>
              <button type="button" onClick={() => setCurrentPage((page) => Math.min(totalPages, page + 1))} disabled={safePage === totalPages} className="rounded-lg px-3 py-1.5 text-xs disabled:opacity-40" style={{ border: '1px solid var(--border-color)', color: 'var(--text-secondary)' }}>Next</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

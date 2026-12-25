import { Fragment, useState } from 'react';
import { RecordFiles } from '../../components/Files';
import { invoiceApi, mailApi, poApi } from '../../api/services';
import { DocumentsPanel } from '../../components/MailViews';
import { confirmVendorEmail, emailLabel, reportSentEmails, useOutboundEmail } from '../../components/outboundEmail';
import { askReason, Modal } from '../../components/overlays';
import { LockBanner, PriceBreakdown } from '../../components/Workflow';
import { Card, Empty, ErrorBanner, Page, StatusBadge } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { useAction, useApi } from '../../hooks/useApi';
import type { Invoice, PurchaseOrder } from '../../types';
import { formatDate, formatMoney, productName } from '../../utils/format';
import { SubmitInvoiceForm } from './SubmitInvoiceForm';

const OPEN = ['SUBMITTED', 'EXCEPTION', 'MATCHED'];

export function InvoicesPage() {
  const { user, hasRole } = useAuth();
  const isFinance = hasRole('FINANCE');
  // Vendors submit invoices from each PO on Purchase Orders; Finance still keys paper invoices here.
  const canSubmit = hasRole('FINANCE');
  const [showForm, setShowForm] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const { data, error, reload } = useApi(() => invoiceApi.list(statusFilter ? { status: statusFilter } : undefined), [statusFilter]);
  const action = useAction(reload);
  const email = useOutboundEmail();

  const financeActions = (inv: Invoice) => {
    const out: JSX.Element[] = [];
    if (OPEN.includes(inv.status)) {
      out.push(
        <button
          key="b"
          className="btn btn-sm btn-primary"
          disabled={action.busy || inv.status !== 'MATCHED'}
          title={inv.status !== 'MATCHED' ? 'Only a matched invoice can be booked' : ''}
          onClick={() => void action.run(() => invoiceApi.book(inv._id), `Liability booked for ${inv.internalRef}`)}
        >
          Book liability
        </button>,
        <button
          key="r"
          className="btn btn-sm btn-danger"
          disabled={action.busy}
          onClick={async () => {
            const reason = await askReason(`Reject ${inv.internalRef}`, 3, emailLabel(email, 'Reject', 'Continue'));
            if (!reason || !user) return;
            const files = await confirmVendorEmail({ kind: 'invoice', id: inv._id, title: `Reject ${inv.internalRef} and email the vendor`, confirmLabel: 'Reject & Email Vendor', user, status: email });
            if (files && (await action.run(() => invoiceApi.reject(inv._id, reason, files), `${inv.internalRef} rejected`))) void reportSentEmails('invoice', inv._id, user, email);
          }}
        >
          {emailLabel(email, 'Reject', 'Reject & Email Vendor')}
        </button>,
      );
    }
    return out;
  };

  const isMine = (inv: Invoice) => inv.pendingAt?.role === user?.role;

  return (
    <Page
      title={user?.role === 'VENDOR' ? 'My Invoices' : 'Finance - Invoices'}
      actions={
        <>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">All statuses</option>
            {['SUBMITTED', 'MATCHED', 'EXCEPTION', 'BOOKED', 'TAX_VERIFIED', 'PAID', 'REJECTED'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          {canSubmit && !showForm && (
            <button className="btn btn-primary" onClick={() => setShowForm(true)}>
              + Submit invoice
            </button>
          )}
        </>
      }
    >
      {isFinance && <DocumentsToVerify />}
      {user?.role !== 'VENDOR' && <EmailedInvoicesToReview invoices={data} onReviewed={reload} />}
      {showForm && (
        <Modal title="Submit invoice" onClose={() => setShowForm(false)} extraWide dismissible={false}>
          <SubmitInvoiceForm
            onCancel={() => setShowForm(false)}
            onSubmitted={() => {
              setShowForm(false);
              return reload();
            }}
          />
        </Modal>
      )}
      <ErrorBanner message={error ?? action.error} onClose={action.clearError} />
      {!data?.length ? (
        <Empty>No invoices.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Ref</th>
              <th>Vendor inv #</th>
              <th>Vendor</th>
              <th>Items</th>
              <th>PO</th>
              <th>Date</th>
              <th className="num">Actual + Tax = Total</th>
              <th>Match</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.map((inv) => (
              <Fragment key={inv._id}>
                <tr>
                  <td className="mono">{inv.internalRef}</td>
                  <td>{inv.invoiceNumber}</td>
                  <td>
                    {inv.vendor?.companyName}
                    {inv.vendor?.contactPerson && <div className="muted small">{inv.vendor.contactPerson}</div>}
                  </td>
                  <td>
                    <ul className="item-list">
                      {inv.items.map((line, index) => (
                        <li key={index}>
                          <strong>{productName(line)}</strong> × {line.quantity}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="mono">{inv.purchaseOrder?.poNumber}</td>
                  <td>{formatDate(inv.invoiceDate)}</td>
                  <td className="num">
                    <PriceBreakdown compact actual={inv.subtotal} tax={inv.gstAmount} total={inv.total} />
                    {!!inv.adjustments?.length && <div className="muted small">Less notes: {formatMoney(inv.adjustments.reduce((sum, n) => sum + n.total, 0))}</div>}
                  </td>
                  <td>
                    <button className="link" onClick={() => setExpanded(expanded === inv._id ? null : inv._id)}>
                      <StatusBadge status={inv.match.status} />
                      {inv.match.exceptions.length > 0 && ` (${inv.match.exceptions.length})`}
                    </button>
                  </td>
                  <td>
                    <StatusBadge status={inv.status} />
                  </td>
                  <td>
                    <div className="row-actions">{isFinance && financeActions(inv)}</div>
                    {inv.pendingAt && !isMine(inv) && user?.role !== 'ADMIN' && <LockBanner pendingAt={inv.pendingAt} />}
                  </td>
                </tr>
                {expanded === inv._id && (
                  <tr>
                    <td colSpan={10}>
                      <div className="small">
                        <strong>Invoice copy</strong>
                        <RecordFiles key={inv._id} files={inv.files} basePath={`/invoices/${inv._id}/files`} canUpload={isFinance || user?.role === 'VENDOR'} />
                      </div>
                      {inv.match.exceptions.length > 0 && (
                        <ul className="exceptions">
                          {inv.match.exceptions.map((ex, i) => (
                            <li key={i}>
                              <strong>{ex.type.replace(/_/g, ' ')}</strong> - {ex.message}
                              {ex.expected !== undefined && (
                                <span className="muted">
                                  {' '}
                                  (expected {ex.expected}, got {ex.actual})
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {inv.exceptionDecision?.reason && <p className="small">Accepted by Finance: {inv.exceptionDecision.reason}</p>}
                      {!!inv.adjustments?.length && (
                        <ul className="grn-lines small">
                          {inv.adjustments.map((note) => (
                            <li key={note._id}>
                              <span className="mono">{note.noteNumber}</span> {note.type === 'DEBIT' ? 'Debit' : 'Credit'} note{note.vendorReference ? ` (${note.vendorReference})` : ''}:{' '}
                              <PriceBreakdown compact actual={note.taxableAmount} tax={note.gstAmount} total={note.total} /> · {note.reason}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

/**
 * Invoices emailed in that wait for the PO's buyer to accept or reject them, so this page is never an empty
 * "No invoices." while one is waiting. Each opens the PO's review panel: preview, OCR fields, Accept / Reject.
 */
function EmailedInvoicesToReview({ invoices, onReviewed }: { invoices?: Invoice[] | null; onReviewed: () => void }) {
  const { user, hasRole } = useAuth();
  const { data, error, reload } = useApi(() => poApi.list({ view: 'active' }), []);
  const [open, setOpen] = useState<PurchaseOrder | null>(null);
  // As on the journey card: a PO with a portal invoice (not rejected) is billed, so nothing waits for review
  const billed = new Set((invoices ?? []).filter((i) => i.status !== 'REJECTED').map((i) => i.purchaseOrder?._id));
  const waiting = data?.filter((po) => po.invoiceEmail?.awaiting && !billed.has(po._id)) ?? [];
  // Only Admin and the PO's buyer accept or reject; anyone else opens the panel to look
  const canReview = (po: PurchaseOrder) => user?.role === 'ADMIN' || (!!po.createdBy && po.createdBy === user?._id);
  if (error) return <ErrorBanner message={error} />;
  if (!waiting.length) return null;
  return (
    <Card title={`Emailed invoices awaiting review (${waiting.length})`}>
      <table className="table">
        <thead>
          <tr>
            <th>PO</th>
            <th>Vendor</th>
            <th>Received</th>
            <th>Check</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {waiting.map((po) => (
            <tr key={po._id}>
              <td className="mono">{po.poNumber}</td>
              <td>{po.vendor?.companyName}</td>
              <td>{formatDate(po.invoiceEmail?.at)}</td>
              <td className="small">{po.invoiceEmail?.note ?? 'Matched'}</td>
              <td>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setOpen(po)}>
                  {canReview(po) ? 'Review & Approve' : 'View Details'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && (
        <Modal title={`Review documents: ${open.poNumber} · ${open.vendor?.companyName ?? ''}`} onClose={() => setOpen(null)} wide>
          <DocumentsPanel
            ids={{ po: open._id }}
            canVerify={hasRole('FINANCE')}
            onReviewed={() => {
              setOpen(null);
              void reload();
              onReviewed();
            }}
          />
        </Modal>
      )}
    </Card>
  );
}

/**
 * Purchase orders whose PO, GRN and final invoice documents all arrived by email (the system address in CC). Finance
 * compares them side by side and marks them verified. Hidden when there is nothing to verify.
 */
function DocumentsToVerify() {
  const { data, error, reload } = useApi(() => mailApi.documentsToVerify(), []);
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <ErrorBanner message={error} />;
  if (!data?.waiting.length) return null;
  const row = data.waiting.find((r) => r.id === open);
  return (
    <Card title={`Documents to verify (${data.waiting.length})`}>
      <table className="table">
        <thead>
          <tr>
            <th>PO</th>
            <th>Vendor</th>
            <th className="num">Value</th>
            <th>All three received</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data.waiting.map((r) => (
            <tr key={r.id}>
              <td className="mono">{r.poNumber}</td>
              <td>{r.vendor}</td>
              <td className="num">{formatMoney(r.grandTotal)}</td>
              <td>{formatDate(r.readyAt ?? undefined)}</td>
              <td>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setOpen(r.id)}>
                  View PO · GRN · Invoice
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {row && (
        <Modal title={`Documents: ${row.poNumber} · ${row.vendor}`} onClose={() => setOpen(null)} extraWide>
          <DocumentsPanel
            ids={{ po: row.id }}
            canVerify
            onVerified={() => {
              setOpen(null);
              void reload();
            }}
          />
        </Modal>
      )}
    </Card>
  );
}

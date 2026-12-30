import { EmailInstead } from '../../components/EmailInstead';
import { Fragment, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { DocumentsPanel } from '../../components/MailViews';
import { RecordFiles } from '../../components/Files';
import { poApi } from '../../api/services';
import { confirmVendorEmail, emailLabel, useOutboundEmail } from '../../components/outboundEmail';
import { askReason, Modal, toast } from '../../components/overlays';
import { LockBanner, PriceBreakdown } from '../../components/Workflow';
import { Empty, ErrorBanner, Page, StatusBadge } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { useAction, useApi, useLiveRefresh } from '../../hooks/useApi';
import { useFocusRow } from '../../components/focusRow';
import type { PurchaseOrder } from '../../types';
import { ITEM_TYPE_LABELS } from '../../types';
import { formatDate, formatDateTime, formatMoney, productName } from '../../utils/format';
import { ReceiveGoodsForm } from '../grn/ReceiveGoodsForm';
import { SubmitInvoiceForm } from '../invoices/SubmitInvoiceForm';
import { InvoicePreview } from './InvoicePreview';
import { ReassignApprover } from './ReassignApprover';

/** The PO row's line about an invoice emailed in: awaiting review (with the check, for staff), accepted or rejected */
function invoiceEmailCaption(e: NonNullable<PurchaseOrder['invoiceEmail']>, vendor: boolean) {
  if (e.review?.decision === 'ACCEPTED') return `Reviewed via platform · ${formatDate(e.review.at)}`;
  if (e.review?.decision === 'REJECTED') return `Emailed invoice rejected${e.review.reason ? `: ${e.review.reason}` : ''}`;
  return `${vendor ? 'Invoice sent via email' : 'Invoice received via email'} · awaiting review · ${formatDate(e.at)}${e.note ? ` · ${e.note}` : ''}`;
}

export function PurchaseOrdersPage() {
  const { user, hasRole } = useAuth();
  const [view, setView] = useState('active');
  const [search, setSearch] = useState('');
  const [myQueue, setMyQueue] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Each popup belongs to the one PO whose row opened it.
  const [invoicing, setInvoicing] = useState<string | null>(null);
  const [receiving, setReceiving] = useState<PurchaseOrder | null>(null);
  const [viewingInvoice, setViewingInvoice] = useState<PurchaseOrder | null>(null);
  const [reassigning, setReassigning] = useState<PurchaseOrder | null>(null);
  const { data, error, reload, refresh } = useApi(
    () => poApi.list({ view, ...(myQueue ? { pendingMyApproval: 'true' } : {}) }),
    [view, myQueue],
  );
  const summary = useApi(() => poApi.summary());
  const refreshList = refresh;
  const refreshSummary = summary.refresh;
  useLiveRefresh(async () => {
    await refreshList('Purchase orders updated');
    await refreshSummary();
  });
  useFocusRow(data);
  // "Go to task" on an emailed invoice opens that PO's review panel
  const [params, setParams] = useSearchParams();
  const reviewing = params.get('review') ? params.get('focus') : null;
  const closeReview = () => {
    params.delete('review');
    setParams(params, { replace: true });
  };
  // "Upload / Record manually" from a Documents modal: open the GRN or invoice form for that PO, under the usual rules
  useEffect(() => {
    const record = params.get('record');
    const po = record && data?.find((p) => p._id === params.get('focus'));
    if (!record || !data) return;
    params.delete('record');
    setParams(params, { replace: true });
    if (!po) return void toast('That purchase order is not in this list. Try the "All" tab.', 'info');
    if (record === 'grn') {
      if (hasRole('STORE') && po.invoiceToReceive) setReceiving(po);
      else toast(`${po.poNumber}: a GRN cannot be recorded for it right now (nothing left to receive, or it is not issued yet).`, 'info');
    } else if (record === 'invoice') {
      if (hasRole('FINANCE') && po.canInvoice) setInvoicing(po._id);
      else toast(`${po.poNumber}: an invoice cannot be recorded for it right now (nothing left to invoice).`, 'info');
    }
  }, [data, params]); // eslint-disable-line react-hooks/exhaustive-deps
  const email = useOutboundEmail();
  const action = useAction(async () => {
    await Promise.all([reload(), summary.reload()]);
  });

  const term = search.trim().toLowerCase();
  const rows = data?.filter(
    (po) =>
      !term ||
      [po.poNumber, po.rfq?.rfqNumber, po.vendor?.companyName, po.vendor?.contactPerson, po.department?.code, ...po.items.flatMap((i) => [i.title, i.description])].some((v) =>
        v?.toLowerCase().includes(term),
      ),
  );
  const tabs = [
    { key: 'active', label: 'Active', count: summary.data?.active },
    { key: 'past', label: 'Past / completed', count: summary.data?.past },
    { key: 'all', label: 'All' },
  ];

  const pendingStep = (po: PurchaseOrder) => po.approvals.find((a) => a.status === 'PENDING');
  const createdByMe = (po: PurchaseOrder) => !!po.createdBy && po.createdBy === user?._id;
  const isMyApproval = (po: PurchaseOrder) => {
    const step = pendingStep(po);
    return po.status === 'PENDING_APPROVAL' && !!step && hasRole(step.role) && !createdByMe(po);
  };

  const askAndRun = async (title: string, confirmLabel: string, run: (reason: string) => Promise<unknown>, done: string) => {
    const reason = await askReason(title, 3, confirmLabel);
    if (reason) void action.run(() => run(reason), done);
  };

  /** Runs an action, then says which emails it sent (if email is on) */
  const runAndReport = async (poId: string, fn: () => Promise<unknown>, done: string) => {
    await action.run(fn, done);
  };

  /** Issuing emails the vendor: show who gets it and which files go with it first */
  const issue = async (po: PurchaseOrder, done: string) => {
    if (!user) return;
    const files = await confirmVendorEmail({ kind: 'purchaseOrder', id: po._id, title: `Issue ${po.poNumber} and email the vendor`, confirmLabel: 'Issue & Email Vendor', user, status: email });
    if (files) await runAndReport(po._id, () => poApi.issue(po._id, files), done);
  };

  const actionsFor = (po: PurchaseOrder) => {
    const step = pendingStep(po);
    const out: JSX.Element[] = [];
    if (isMyApproval(po) && step) {
      out.push(
        <button key="a" className="btn btn-sm btn-primary" disabled={action.busy} onClick={() => void runAndReport(po._id, () => poApi.approve(po._id), `${po.poNumber}: level ${step.level} approved`)}>
          {emailLabel(email, `Approve L${step.level}`, `Approve L${step.level} & Notify`)}
        </button>,
        <button key="r" className="btn btn-sm" disabled={action.busy} onClick={() => void askAndRun(`Reject ${po.poNumber}`, 'Reject', (r) => poApi.reject(po._id, r), `${po.poNumber} rejected`)}>
          Reject
        </button>,
      );
    }
    if (hasRole('PROCUREMENT')) {
      // A PO is issued automatically once approved. This is only for older POs approved before that.
      if (po.status === 'APPROVED') {
        out.push(
          <button
            key="i"
            className="btn btn-sm btn-primary"
            disabled={action.busy}
            onClick={() => void issue(po, `${po.poNumber} issued to ${po.vendor?.companyName}`)}
          >
            {emailLabel(email, 'Issue to vendor', 'Issue & Email Vendor')}
          </button>,
        );
      }
      if (['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'ISSUED', 'ACKNOWLEDGED'].includes(po.status))
        out.push(
          <button key="c" className="btn btn-sm btn-danger" disabled={action.busy} onClick={() => void askAndRun(`Cancel ${po.poNumber}`, 'Cancel PO', (r) => poApi.cancel(po._id, r), `${po.poNumber} cancelled. Its requisitions are back in the approved pool.`)}>
            Cancel
          </button>,
        );
    }
    // The creator (or Admin) may send a waiting approval to another eligible person, never to themselves.
    if (po.status === 'PENDING_APPROVAL' && (createdByMe(po) || user?.role === 'ADMIN')) {
      out.push(
        <button key="ra" className="btn btn-sm" disabled={action.busy} onClick={() => setReassigning(po)}>
          Reassign approver
        </button>,
      );
    }
    // An emailed invoice under review is not submitted again in the portal
    if (user?.role === 'VENDOR' && !po.canInvoice && po.invoiceEmail?.awaiting) {
      out.push(<span key="inv-email" className="muted small">Invoice received via email · Under review</span>);
    }
    if (user?.role === 'VENDOR' && po.canInvoice) {
      out.push(
        <button key="inv" className="btn btn-sm btn-primary" disabled={action.busy} onClick={() => setInvoicing(po._id)}>
          Submit Invoice
        </button>,
      );
    }
    // The Store records the GRN; Admin may too (its "Do it myself" opens this row)
    if (hasRole('STORE') && po.invoiceToReceive) {
      out.push(
        <button key="grn" className="btn btn-sm btn-primary" disabled={action.busy} onClick={() => setReceiving(po)} title={po.grnEmail ? `Opens the GRN form filled from ${po.grnEmail.filename}` : undefined}>
          {po.grnEmail ? 'GRN received via email · Record quantities' : 'Create GRN'}
        </button>,
      );
    }
    if (user?.role === 'STORE' && po.invoices?.length) {
      out.push(
        <button key="view-invoice" className="btn btn-sm" onClick={() => setViewingInvoice(po)}>
          View Invoice
        </button>,
      );
    }
    return out;
  };

  /** The next move, when it belongs to someone else. It reads as a lock only when it really holds this user up. */
  const lockFor = (po: PurchaseOrder) => {
    if (!po.pendingAt || user?.role === 'ADMIN' || isMyApproval(po)) return null;
    if (po.status === 'PENDING_APPROVAL' && createdByMe(po) && po.pendingAt.role === user?.role) {
      return <LockBanner message={`Action locked: ${po.pendingApprover ? `Approval pending with ${po.pendingApprover.name} (${po.pendingApprover.email}).` : `Approval pending at another ${po.pendingAt.label} user.`} You created this PO, so you cannot approve it.`} />;
    }
    if (po.pendingAt.role === user?.role) return null;
    const blocked = po.status === 'PENDING_APPROVAL' || actionsFor(po).length === 0;
    return blocked ? <LockBanner pendingAt={po.pendingAt} /> : <div className="muted small">Next step pending at {po.pendingAt.label}</div>;
  };

  return (
    <>
    {reassigning && (
      <ReassignApprover
        po={reassigning}
        onClose={() => setReassigning(null)}
        onDone={async (name) => {
          setReassigning(null);
          await action.run(async () => undefined, `${reassigning.poNumber}: approval reassigned to ${name}`);
        }}
      />
    )}
    {reviewing && (
      <Modal title="Review documents" onClose={closeReview} wide>
        <DocumentsPanel ids={{ po: reviewing }} canVerify={hasRole('FINANCE')} onVerified={() => void reload()} onReviewed={() => void reload()} />
      </Modal>
    )}
    <Page
      title="Purchase Orders"
      actions={
        <>
          <input type="search" placeholder="Search PO, RFQ, vendor, item…" aria-label="Search purchase orders" value={search} onChange={(e) => setSearch(e.target.value)} />
          {hasRole('PROCUREMENT', 'HOD', 'FINANCE') && (
            <label className="check">
              <input type="checkbox" checked={myQueue} onChange={(e) => setMyQueue(e.target.checked)} /> Pending my approval
            </label>
          )}
        </>
      }
    >
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-selected={view === t.key} className={`tab${view === t.key ? ' tab-active' : ''}`} onClick={() => setView(t.key)}>
            {t.label}
            {t.count !== undefined && ` (${t.count})`}
          </button>
        ))}
      </div>
      <ErrorBanner message={error ?? action.error} onClose={action.clearError} />
      {invoicing && (
        <Modal title={`Submit invoice for ${data?.find((p) => p._id === invoicing)?.poNumber ?? 'PO'}`} onClose={() => setInvoicing(null)} extraWide dismissible={false}>
          <SubmitInvoiceForm
            purchaseOrderId={invoicing}
            onCancel={() => setInvoicing(null)}
            onSubmitted={async () => {
              setInvoicing(null);
              await Promise.all([reload(), summary.reload()]);
            }}
          />
        </Modal>
      )}
      {receiving?.invoiceToReceive && (
        <Modal title={`Physical inspection & receipt: ${receiving.poNumber}`} onClose={() => setReceiving(null)} extraWide dismissible={false}>
          <ReceiveGoodsForm
            po={receiving}
            invoice={receiving.invoiceToReceive}
            fromEmail={receiving.grnEmail}
            onCancel={() => setReceiving(null)}
            onDone={async () => {
              setReceiving(null);
              await Promise.all([reload(), summary.reload()]);
            }}
          />
        </Modal>
      )}
      {viewingInvoice && (
        <Modal title={`Vendor invoice: ${viewingInvoice.poNumber}`} onClose={() => setViewingInvoice(null)} extraWide>
          <InvoicePreview po={viewingInvoice} onClose={() => setViewingInvoice(null)} />
        </Modal>
      )}
      {!rows?.length ? (
        <Empty>{view === 'past' ? 'No past purchase orders.' : 'No purchase orders.'}</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>PO #</th>
              <th>Vendor</th>
              <th>Items</th>
              <th>Dept</th>
              <th className="num">Actual + Tax = Total</th>
              <th className="num">Invoiced</th>
              <th className="num">Paid</th>
              <th>DoA chain</th>
              <th>Created</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((po) => (
              <Fragment key={po._id}>
                <tr id={`row-${po._id}`}>
                  <td className="mono">
                    <button className="link" onClick={() => setExpanded(expanded === po._id ? null : po._id)}>
                      {po.poNumber}
                    </button>
                    {po.isEmergency && <div><span className="badge badge-red">EMERGENCY</span></div>}
                    {po.invoiceEmail && <div><span className="step-invoice-email muted small">✉ {invoiceEmailCaption(po.invoiceEmail, user?.role === 'VENDOR')}</span></div>}
                  </td>
                  <td>
                    {po.vendor?.companyName}
                    {po.vendor?.contactPerson && <div className="muted small">{po.vendor.contactPerson}</div>}
                  </td>
                  <td>
                    <ul className="item-list">
                      {po.items.map((i) => (
                        <li key={i._id}>
                          <strong>{productName(i)}</strong> × {i.quantity} {i.uom}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td>{po.department?.code}</td>
                  <td className="num">
                    <PriceBreakdown compact actual={po.subtotal} tax={po.taxTotal} total={po.grandTotal} />
                  </td>
                  <td className="num">{formatMoney(po.invoicedAmount)}</td>
                  <td className="num">{formatMoney(po.paidAmount)}</td>
                  <td>
                    <div className="chain">
                      {po.approvals.map((a) => (
                        <span key={a.level} className={`chain-step chain-${a.status.toLowerCase()}`} title={[a.status === 'PENDING' && po.pendingApprover ? `With ${po.pendingApprover.name} (${po.pendingApprover.email})` : '', a.remarks].filter(Boolean).join(' · ') || undefined}>
                          L{a.level} {a.role}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>{formatDateTime(po.createdAt)}</td>
                  <td>
                    <StatusBadge status={po.status} />
                    {po.shortClose?.reason && <div className="muted small">{po.shortClose.reason}</div>}
                  </td>
                  <td>
                    <div className="row-actions">{actionsFor(po)}</div>
                    {lockFor(po)}
                  </td>
                </tr>
                {expanded === po._id && (
                  <tr>
                    <td colSpan={11}>
                      {po.rfq && <p className="small">From RFQ <span className="mono">{po.rfq.rfqNumber}</span> · last updated {formatDate(po.updatedAt)}</p>}
                      <div className="small">
                        <strong>PO documents</strong> <span className="muted">(a signed or external PO copy)</span>
                        {hasRole('PROCUREMENT') && po.status !== 'CANCELLED' && <EmailInstead poId={po._id} kind="po" />}
                        <RecordFiles key={po._id} files={po.files} basePath={`/purchase-orders/${po._id}/files`} canUpload={hasRole('PROCUREMENT') && po.status !== 'CANCELLED'} />
                      </div>
                      <table className="table inner">
                        <thead>
                          <tr>
                            <th>Item / Product Name</th>
                            <th>Type</th>
                            <th className="num">Qty</th>
                            <th className="num">Unit price</th>
                            <th className="num">GST %</th>
                            <th className="num">Actual + Tax = Total</th>
                            <th className="num">Received</th>
                            <th className="num">Invoiced</th>
                          </tr>
                        </thead>
                        <tbody>
                          {po.items.map((i) => {
                            const actual = i.quantity * i.unitPrice;
                            const tax = (actual * i.taxRate) / 100;
                            return (
                              <tr key={i._id}>
                                <td>
                                  {productName(i)}
                                </td>
                                <td>{ITEM_TYPE_LABELS[i.itemType ?? 'GOODS']}</td>
                                <td className="num">
                                  {i.quantity} {i.uom}
                                </td>
                                <td className="num">{formatMoney(i.unitPrice)}</td>
                                <td className="num">{i.taxRate}</td>
                                <td className="num">
                                  <PriceBreakdown compact actual={actual} tax={tax} total={actual + tax} />
                                </td>
                                <td className="num">{i.receivedQty}</td>
                                <td className="num">{i.invoicedQty}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </Page>
    </>
  );
}

import { EmailInstead } from '../../components/EmailInstead';
import { FormEvent, useState } from 'react';
import { FilePicker, uploadFiles } from '../../components/Files';
import { OcrStatus, matchLines, useOcrAutofill } from '../../components/Ocr';
import { toast } from '../../components/overlays';
import { Link } from 'react-router-dom';
import { invoiceApi, poApi } from '../../api/services';
import { PriceBreakdown } from '../../components/Workflow';
import { ErrorBanner } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { useAction, useApi } from '../../hooks/useApi';
import { poLabel, productName } from '../../utils/format';

interface Line {
  quantity: number;
  unitPrice: number;
  taxRate: number;
}

/**
 * Records a vendor invoice. Given a `purchaseOrderId` (from that PO's row) the form is fixed to that PO and
 * filled in from it: every line at the quantity still open to invoice, at the PO price and GST.
 */
export function SubmitInvoiceForm({ onSubmitted, onCancel, purchaseOrderId }: { onSubmitted: () => unknown; onCancel: () => void; purchaseOrderId?: string }) {
  const { user } = useAuth();
  const isVendor = user?.role === 'VENDOR';
  // The server decides what can be invoiced: for a vendor, only their own accepted POs with something left to bill.
  const pos = useApi(() => poApi.invoiceable());
  const [poId, setPoId] = useState(purchaseOrderId ?? '');
  const locked = !!purchaseOrderId;
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(new Date().toISOString().slice(0, 10));
  const [boxesOnPaperwork, setBoxesOnPaperwork] = useState(0);
  const [lines, setLines] = useState<Record<string, Line>>({});
  const [claimedTotal, setClaimedTotal] = useState<number | ''>('');
  const action = useAction(onSubmitted);
  // The invoice copy, uploaded to Google Drive once the invoice is saved
  const [copy, setCopy] = useState<File[]>([]);

  const po = pos.data?.find((p) => p._id === poId);
  type Po = NonNullable<typeof po>;
  const defaultsFor = (order: Po | undefined, id: string): Line => {
    const poItem = order?.items.find((i) => i._id === id);
    return { quantity: locked ? poItem?.openToInvoiceQty ?? 0 : 0, unitPrice: poItem?.unitPrice ?? 0, taxRate: poItem?.taxRate ?? 18 };
  };
  const lineFor = (id: string): Line => lines[id] ?? defaultsFor(po, id);
  const patchLine = (order: Po | undefined, id: string, patch: Partial<Line>) => setLines((l) => ({ ...l, [id]: { ...(l[id] ?? defaultsFor(order, id)), ...patch } }));
  const ocr = useOcrAutofill();
  /** A person's edit: OCR never changes that field afterwards */
  const editLine = (id: string, patch: Partial<Line>) => {
    for (const key of Object.keys(patch)) ocr.touch(`line:${id}:${key}`);
    patchLine(po, id, patch);
  };

  /** The invoice copy is read on choosing it, and fills what the person has not typed */
  const chooseCopy = async (files: File[]) => {
    setCopy(files);
    const r = await ocr.scan(files[0]);
    if (!r) return;
    let target = po;
    const quoted = !locked ? pos.data?.find((p) => r.referenceIds.some((ref) => ref.value === p.poNumber)) : undefined;
    const ref = quoted && r.referenceIds.find((x) => x.value === quoted.poNumber);
    if (quoted && ref && quoted._id !== poId && ocr.fill('po', { value: quoted._id, confidence: ref.confidence }, (id) => { setPoId(id); setLines({}); })) target = quoted;
    ocr.fill('invoiceNumber', r.documentNumber, setInvoiceNumber);
    ocr.fill('invoiceDate', r.documentDate, setInvoiceDate);
    ocr.fill('claimedTotal', r.grandTotal, (v) => setClaimedTotal(v));
    if (!target) return;
    const order = target;
    matchLines(order.items, (i) => productName(i), r.lineItems).forEach((l, n) => {
      if (!l) return;
      const id = order.items[n]._id;
      ocr.fill(`line:${id}:quantity`, l.quantity, (v) => patchLine(order, id, { quantity: v }));
      ocr.fill(`line:${id}:unitPrice`, l.rate, (v) => patchLine(order, id, { unitPrice: v }));
      ocr.fill(`line:${id}:taxRate`, l.taxPercent, (v) => patchLine(order, id, { taxRate: v }));
    });
  };

  const actual = po?.items.reduce((sum, i) => sum + lineFor(i._id).quantity * lineFor(i._id).unitPrice, 0) ?? 0;
  const tax = po?.items.reduce((sum, i) => sum + (lineFor(i._id).quantity * lineFor(i._id).unitPrice * lineFor(i._id).taxRate) / 100, 0) ?? 0;
  const computed = actual + tax;


  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!po) return;
    const items = po.items.map((i) => ({ poItemId: i._id, ...lineFor(i._id) })).filter((l) => l.quantity > 0);
    void action.run(async () => {
      const saved = await invoiceApi.submit({
        purchaseOrderId: po._id,
        invoiceNumber,
        invoiceDate,
        claimedTotal: claimedTotal === '' ? Math.round(computed * 100) / 100 : claimedTotal,
        boxesOnPaperwork,
        items,
      });
      const failed = await uploadFiles(`/invoices/${saved._id}/files`, copy);
      if (failed.length) toast(`The invoice was submitted, but its copy was not uploaded: ${failed.join('; ')}. Attach it from the invoice list.`, 'info');
    }, 'Invoice submitted');
  };

  return (
    <form className="form" onSubmit={onSubmit}>
      <ErrorBanner message={pos.error ?? action.error} onClose={action.clearError} />
      <EmailInstead poId={poId || undefined} kind="invoice" />
      {locked ? (
        <div className="grid-2">
          <label>
            Purchase order
            <input value={po ? poLabel(po) : pos.loading ? 'Loading…' : ''} readOnly />
          </label>
          <label>
            Vendor
            <input value={po?.vendor?.companyName ?? ''} readOnly />
          </label>
        </div>
      ) : (
        <label>
          Purchase order
          <select value={poId} className={ocr.mark('po')} title={ocr.title('po')} onChange={(e) => { ocr.touch('po'); setPoId(e.target.value); setLines({}); }} required>
            <option value="">{pos.loading ? 'Loading POs…' : 'Select PO…'}</option>
            {pos.data?.map((p) => (
              <option key={p._id} value={p._id}>
                {poLabel(p)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="grid-2">
        <label>
          Invoice number
          <input value={invoiceNumber} className={ocr.mark('invoiceNumber')} title={ocr.title('invoiceNumber')} onChange={(e) => { ocr.touch('invoiceNumber'); setInvoiceNumber(e.target.value); }} required />
        </label>
        <label>
          Invoice date
          <input type="date" value={invoiceDate} className={ocr.mark('invoiceDate')} title={ocr.title('invoiceDate')} onChange={(e) => { ocr.touch('invoiceDate'); setInvoiceDate(e.target.value); }} required />
        </label>
        <label>
          Boxes / cartons on paperwork
          <input type="number" min={0} step={1} value={boxesOnPaperwork} onChange={(e) => setBoxesOnPaperwork(Number(e.target.value))} />
        </label>
      </div>
      <label>
        Invoice copy <span className="muted small">(choose it first: the form fills itself from it, and you can change anything)</span>
        <FilePicker files={copy} onChange={(f) => void chooseCopy(f)} disabled={action.busy} />
        <OcrStatus ocr={ocr} />
      </label>
      {locked && pos.data && !po && <div className="alert alert-info">This purchase order has nothing left to invoice.</div>}
      {!locked && pos.data?.length === 0 && (
        <div className="alert alert-info">
          {isVendor ? (
            <span>
              No purchase orders to invoice. A PO appears here once it has been awarded and issued to your company. See{' '}
              <Link to="/purchase-orders">Purchase Orders</Link>.
            </span>
          ) : (
            <span>No issued purchase orders have anything left to invoice.</span>
          )}
        </div>
      )}
      {po && (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>PO line</th>
                <th className="num">Ordered</th>
                <th className="num">Open to invoice</th>
                <th>Qty billed</th>
                <th>Unit price</th>
                <th>GST %</th>
                <th className="num">Actual + Tax = Total</th>
              </tr>
            </thead>
            <tbody>
              {po.items.map((i) => {
                const l = lineFor(i._id);
                const lineActual = l.quantity * l.unitPrice;
                const lineTax = (lineActual * l.taxRate) / 100;
                return (
                  <tr key={i._id}>
                    <td>
                      {productName(i)}
                    </td>
                    <td className="num">{i.quantity}</td>
                    <td className="num">{i.openToInvoiceQty ?? 0}</td>
                    <td>
                      <input type="number" min={0} step="any" className={`narrow ${ocr.mark(`line:${i._id}:quantity`) ?? ''}`} title={ocr.title(`line:${i._id}:quantity`)} value={l.quantity} onChange={(e) => editLine(i._id, { quantity: Number(e.target.value) })} />
                    </td>
                    <td>
                      <input type="number" min={0} step="any" className={ocr.mark(`line:${i._id}:unitPrice`)} title={ocr.title(`line:${i._id}:unitPrice`)} value={l.unitPrice} onChange={(e) => editLine(i._id, { unitPrice: Number(e.target.value) })} />
                    </td>
                    <td>
                      <input type="number" min={0} className={`narrow ${ocr.mark(`line:${i._id}:taxRate`) ?? ''}`} title={ocr.title(`line:${i._id}:taxRate`)} value={l.taxRate} onChange={(e) => editLine(i._id, { taxRate: Number(e.target.value) })} />
                    </td>
                    <td className="num">
                      <PriceBreakdown compact actual={lineActual} tax={lineTax} total={lineActual + lineTax} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="form-footer">
            <PriceBreakdown actual={actual} tax={tax} total={computed} />
            <label className="inline">
              Invoice total as printed
              <input type="number" step="any" value={claimedTotal} className={ocr.mark('claimedTotal')} title={ocr.title('claimedTotal')} placeholder={computed.toFixed(2)} onChange={(e) => { ocr.touch('claimedTotal'); setClaimedTotal(e.target.value === '' ? '' : Number(e.target.value)); }} />
            </label>
            <div className="spacer" />
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              Cancel
            </button>
            <button className="btn btn-primary" disabled={action.busy}>
              {action.busy && copy.length ? 'Uploading…' : 'Submit invoice'}
            </button>
          </div>
        </>
      )}
    </form>
  );
}

import { EmailInstead } from '../../components/EmailInstead';
import { ChangeEvent, FormEvent, useEffect, useState } from 'react';
import { toast } from '../../components/overlays';
import { FilePicker, uploadFiles } from '../../components/Files';
import { OcrStatus, matchLines, useOcrAutofill } from '../../components/Ocr';
import { openPreview } from '../../components/DocumentPreview';
import { filesApi, grnApi } from '../../api/services';
import { confirmVendorEmail, emailLabel, useOutboundEmail } from '../../components/outboundEmail';
import { ErrorBanner } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { useAction } from '../../hooks/useApi';
import type { EmailedFile, InvoiceToReceive, OcrLine, PurchaseOrder } from '../../types';
import { BATCH_TRACKED, ITEM_TYPE_LABELS, SERIAL_TRACKED } from '../../types';
import { formatDate, productName } from '../../utils/format';

interface LineInput {
  receivedQty: number;
  acceptedQty: number;
  qualityStatus: string;
  rejectionReason: string;
  shortageReason: string;
  batchNumber: string;
  expiryDate: string;
  serials: string;
}

const EMPTY_LINE: LineInput = { receivedQty: 0, acceptedQty: 0, qualityStatus: 'PASSED', rejectionReason: '', shortageReason: '', batchNumber: '', expiryDate: '', serials: '' };
const isSerialised = (type?: string) => SERIAL_TRACKED.includes(type ?? '');
const today = () => new Date().toISOString().slice(0, 10);

/** Photos are shrunk in the browser so a GRN stays well inside the server's request limit. */
const PHOTO_MAX_SIDE = 1600;
const PHOTO_QUALITY = 0.75;
const PHOTOS_MAX_TOTAL = 4_000_000;

async function compressPhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`${file.name} could not be read as an image`));
      img.src = url;
    });
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', PHOTO_QUALITY);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The GRN for one PO, received against that PO's own vendor invoice: the PO, vendor and invoice / challan
 * number are fixed, and the quantities start from the invoice. The Store inspects and adjusts, and can
 * attach photos of the delivery.
 */
export function ReceiveGoodsForm({ po, invoice, fromEmail, onDone, onCancel }: { po: PurchaseOrder; invoice: InvoiceToReceive; fromEmail?: EmailedFile; onDone: () => unknown; onCancel: () => void }) {
  const goodsLines = po.items.filter((i) => i.itemType !== 'SERVICE');
  // From an emailed GRN the lines start at what is still to receive on the PO; what OCR reads from its file replaces that
  const invoicedQty = (poItemId: string) =>
    fromEmail ? Math.max(0, (goodsLines.find((i) => i._id === poItemId)?.quantity ?? 0) - (goodsLines.find((i) => i._id === poItemId)?.receivedQty ?? 0)) : invoice.items.find((l) => l.poItem === poItemId)?.quantity ?? 0;
  const [warehouse, setWarehouse] = useState('MAIN-WH');
  // Boxes on paperwork come from this PO's vendor invoice; the Store still counts the boxes itself.
  const [boxesExpected, setBoxesExpected] = useState(invoice.boxesOnPaperwork ?? 0);
  const [boxesCounted, setBoxesCounted] = useState(0);
  const [remarks, setRemarks] = useState('');
  // Received and accepted start at what the vendor invoiced on each line.
  const [lines, setLines] = useState<Record<string, LineInput>>(() =>
    Object.fromEntries(goodsLines.map((i) => [i._id, { ...EMPTY_LINE, receivedQty: invoicedQty(i._id), acceptedQty: invoicedQty(i._id) }])),
  );
  const [photos, setPhotos] = useState<string[]>([]);
  // The delivery challan or signed GRN as a document (PDF or image), uploaded to Google Drive once the GRN is posted
  const [grnDocs, setGrnDocs] = useState<File[]>([]);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const action = useAction(onDone);
  const { user } = useAuth();
  const email = useOutboundEmail();

  const lineFor = (id: string): LineInput => lines[id] ?? EMPTY_LINE;
  const setLine = (id: string, patch: Partial<LineInput>) => setLines((l) => ({ ...l, [id]: { ...lineFor(id), ...patch } }));
  const ocr = useOcrAutofill();
  /** The challan is read on choosing it: the quantities it shows fill the lines nobody has edited (all stay editable) */
  const fillQuantities = (read: OcrLine[]) =>
    matchLines(goodsLines, (i) => productName(i), read).forEach((l, n) => {
      const id = goodsLines[n]._id;
      if (l) ocr.fill(`line:${id}:receivedQty`, l.quantity, (qty) => setLines((all) => {
        const cur = all[id] ?? EMPTY_LINE;
        return { ...all, [id]: { ...cur, receivedQty: qty, acceptedQty: cur.qualityStatus === 'PASSED' ? qty : Math.min(cur.acceptedQty, qty) } };
      }));
    });
  const chooseDocs = async (files: File[]) => {
    setGrnDocs(files);
    const added = files.find((f) => !grnDocs.includes(f));
    // Read as a GRN of this PO: its number and items help match the lines
    const r = await ocr.scan(added, { expect: 'GRN', po: po._id });
    if (r) {
      fillQuantities(r.lineItems);
      fillBoxes(r.boxes);
    }
  };
  /** Boxes printed on the GRN or challan: the count received, and the paperwork's when the invoice gave none (both editable) */
  const fillBoxes = (boxes?: OcrLine['quantity']) => {
    ocr.fill('boxesCounted', boxes, setBoxesCounted);
    if (!invoice.boxesOnPaperwork) ocr.fill('boxesExpected', boxes, setBoxesExpected);
  };
  /** Shows a chosen or emailed file in the preview (Previous/Next through the others), to check it before saving */
  const previewFile = (file: File) => openPreview(grnDocs.map((f) => ({ name: f.name, mimeType: f.type, file: f })), grnDocs.indexOf(file));
  // The emailed GRN's file is read and attached (uploaded with the GRN once it is posted)
  const [emailFileError, setEmailFileError] = useState<string | null>(null);
  useEffect(() => {
    if (!fromEmail) return;
    let live = true;
    filesApi
      .fetch(`/mail/${fromEmail.emailId}/attachments/${fromEmail.attachmentId}`)
      .then((blob) => {
        // Attached as is: the quantities come from the read already on record, so the file is not read again
        if (live) setGrnDocs([new File([blob], fromEmail.filename, { type: fromEmail.mimeType })]);
      })
      .catch(() => {
        if (live) setEmailFileError(`The emailed GRN (${fromEmail.filename}) could not be fetched: attach it below if needed.`);
      });
    const none = { value: null, confidence: 'low' as const };
    if (typeof fromEmail.boxes === 'number') fillBoxes({ value: fromEmail.boxes, confidence: 'medium' });
    if (fromEmail.lines?.length)
      fillQuantities(fromEmail.lines.map((l) => ({ name: { value: l.name, confidence: l.confidence }, quantity: { value: l.quantity, confidence: l.confidence }, hsn: none, rate: none, taxPercent: none, amount: none })));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromEmail?.emailId]);
  const boxMismatch = boxesExpected !== boxesCounted;

  const addPhotos = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    setPhotoError(null);
    try {
      const added = await Promise.all(files.map(compressPhoto));
      const next = [...photos, ...added];
      if (next.reduce((sum, p) => sum + p.length, 0) > PHOTOS_MAX_TOTAL) {
        setPhotoError('These photos are too large together. Remove one or attach fewer.');
        return;
      }
      setPhotos(next);
    } catch (err) {
      setPhotoError((err as Error).message);
    }
  };

  // The vendor is emailed (as the server decides) only about a real problem on a line received now: still short of
  // what was ordered after this GRN, or some of it not accepted. A clean, complete delivery is not emailed.
  const deliveryIssue = goodsLines.some((i) => {
    const l = lineFor(i._id);
    return l.receivedQty > 0 && (i.receivedQty + l.receivedQty < i.quantity || l.acceptedQty < l.receivedQty);
  });
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    // With email on and a delivery issue, the vendor is told what was received: show to whom and which files go with it first.
    const files = user && deliveryIssue
      ? await confirmVendorEmail({
          kind: 'goodsReceipt',
          id: po._id,
          title: `Record the GRN for ${po.poNumber} and email the vendor`,
          confirmLabel: 'Record GRN & Email Vendor',
          photos: { count: photos.length, bytes: photos.reduce((n, p) => n + Math.floor((p.length * 3) / 4), 0) },
          user,
          status: email,
        })
      : [];
    if (files === null) return;
    const items = goodsLines
      .map((i) => ({ poItemId: i._id, ...lineFor(i._id) }))
      .filter((l) => l.receivedQty > 0)
      .map(({ serials, ...l }) => ({
        ...l,
        rejectionReason: l.rejectionReason || undefined,
        shortageReason: l.shortageReason || undefined,
        batchNumber: l.batchNumber || undefined,
        expiryDate: l.expiryDate || undefined,
        serialNumbers: serials.split(/[\s,]+/).filter(Boolean),
      }));
    await action.run(async () => {
      const saved = await grnApi.create(
          {
            purchaseOrderId: po._id,
            warehouse,
            deliveryNoteNumber: invoice.invoiceNumber,
            physicalCheck: { boxesExpected, boxesCounted },
            qcRemarks: remarks || undefined,
            photos,
            items,
          },
          files,
        );
      const failed = await uploadFiles(`/grn/${saved._id}/files`, grnDocs);
      if (failed.length) toast(`The GRN was posted, but not every document was uploaded: ${failed.join('; ')}. Attach it from Goods Receipt.`, 'info');
    }, `GRN posted for ${po.poNumber}. Accepted goods are now in stock.`);
  };

  return (
    <form className="form" onSubmit={(e) => void onSubmit(e)}>
      <ErrorBanner message={action.error} onClose={action.clearError} />
      <EmailInstead poId={po._id} kind="grn" />
      <div className="grid-3">
        <label>
          Purchase order
          <input value={po.poNumber} readOnly />
        </label>
        <label>
          Vendor
          <input value={po.vendor?.companyName ?? ''} readOnly />
        </label>
        <label>
          Vendor invoice / challan #
          <input value={invoice.invoiceNumber} readOnly title={`${invoice.internalRef}, dated ${formatDate(invoice.invoiceDate)}`} />
        </label>
        <label>
          Warehouse
          <input value={warehouse} onChange={(e) => setWarehouse(e.target.value)} required />
        </label>
        <label>
          Boxes / cartons on paperwork *
          <input type="number" min={0} step={1} value={boxesExpected} onChange={(e) => setBoxesExpected(Number(e.target.value))} required />
        </label>
        <label>
          Boxes / cartons counted *
          <input type="number" min={0} step={1} value={boxesCounted} onChange={(e) => setBoxesCounted(Number(e.target.value))} required />
        </label>
        <label>
          Inspection remarks {boxMismatch && '*'}
          <input value={remarks} onChange={(e) => setRemarks(e.target.value)} required={boxMismatch} placeholder={boxMismatch ? 'Explain the box count mismatch' : ''} />
        </label>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Item / Product Name</th>
            <th className="num">Ordered</th>
            <th className="num">Already received</th>
            <th className="num">Invoiced</th>
            <th>Received now</th>
            <th>Quality check</th>
            <th>Accepted</th>
            <th>Batch / expiry / serials</th>
            <th>Rejection reason</th>
            <th>Shortage reason</th>
          </tr>
        </thead>
        <tbody>
          {goodsLines.map((i) => {
            const l = lineFor(i._id);
            const shortage = l.receivedQty > 0 && l.receivedQty < i.quantity - i.receivedQty;
            const needsBatch = BATCH_TRACKED.includes(i.itemType ?? '') && l.acceptedQty > 0;
            const needsSerials = isSerialised(i.itemType) && l.acceptedQty > 0;
            const expired = !!l.expiryDate && l.expiryDate <= today();
            return (
              <tr key={i._id}>
                <td>
                  {productName(i)}
                  <div className="muted small">{ITEM_TYPE_LABELS[i.itemType ?? 'GOODS']}</div>
                </td>
                <td className="num">{i.quantity}</td>
                <td className="num">{i.receivedQty}</td>
                <td className="num">{invoicedQty(i._id)}</td>
                <td>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    className={`narrow ${l.receivedQty === i.quantity - i.receivedQty && ocr.mark(`line:${i._id}:receivedQty`) ? 'ocr-match' : (ocr.mark(`line:${i._id}:receivedQty`) ?? '')}`}
                    title={l.receivedQty === i.quantity - i.receivedQty && ocr.mark(`line:${i._id}:receivedQty`) ? 'Auto-filled via OCR · matches what is still to receive' : ocr.title(`line:${i._id}:receivedQty`)}
                    value={l.receivedQty}
                    onChange={(e) => {
                      ocr.touch(`line:${i._id}:receivedQty`);
                      const qty = Number(e.target.value);
                      setLine(i._id, { receivedQty: qty, acceptedQty: l.qualityStatus === 'PASSED' ? qty : Math.min(l.acceptedQty, qty) });
                    }}
                  />
                </td>
                <td>
                  <select
                    value={l.qualityStatus}
                    onChange={(e) => {
                      const qualityStatus = e.target.value;
                      setLine(i._id, { qualityStatus, acceptedQty: qualityStatus === 'PASSED' ? l.receivedQty : 0 });
                    }}
                  >
                    <option value="PASSED">Passed</option>
                    <option value="DAMAGED">Damaged</option>
                    <option value="QUALITY_FAILED">Quality failed</option>
                  </select>
                </td>
                <td>
                  <input
                    type="number"
                    min={0}
                    max={l.receivedQty}
                    step="any"
                    className="narrow"
                    value={l.acceptedQty}
                    disabled={l.qualityStatus === 'PASSED'}
                    onChange={(e) => setLine(i._id, { acceptedQty: Number(e.target.value) })}
                  />
                </td>
                <td>
                  {isSerialised(i.itemType) ? (
                    <input value={l.serials} required={needsSerials} placeholder={`${l.acceptedQty} serial no(s), comma separated`} onChange={(e) => setLine(i._id, { serials: e.target.value })} />
                  ) : (
                    <>
                      <input
                        value={l.batchNumber}
                        required={needsBatch}
                        placeholder={BATCH_TRACKED.includes(i.itemType ?? '') ? 'Batch number *' : 'Batch number'}
                        onChange={(e) => setLine(i._id, { batchNumber: e.target.value })}
                      />
                      <input type="date" value={l.expiryDate} required={needsBatch} aria-label="Expiry date" onChange={(e) => setLine(i._id, { expiryDate: e.target.value })} />
                      {expired && l.acceptedQty > 0 && <div className="expiry-past small">Expired: reject this quantity</div>}
                    </>
                  )}
                </td>
                <td>
                  <input
                    value={l.rejectionReason}
                    disabled={l.acceptedQty >= l.receivedQty}
                    required={l.acceptedQty < l.receivedQty}
                    onChange={(e) => setLine(i._id, { rejectionReason: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    value={l.shortageReason}
                    disabled={!shortage}
                    required={shortage}
                    placeholder={shortage ? `Short by ${i.quantity - i.receivedQty - l.receivedQty}` : ''}
                    onChange={(e) => setLine(i._id, { shortageReason: e.target.value })}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">This is the quality inspection: accepted goods enter stock and can be billed, and rejected goods can be returned. Two batches of one item need two GRNs.</p>
      <label>
        Attach photo
        <span className="muted small">Optional: photo of physical goods, boxes, or any damage for inspection proof (not scanned by OCR).</span>
        <input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={(e) => void addPhotos(e)} />
      </label>
      {photoError && <div className="alert alert-error">{photoError}</div>}
      <label>
        Delivery challan or signed GRN (document)
        <span className="muted small">Upload signed GRN / delivery challan (PDF or image) — scanned by OCR to auto-fill quantities &amp; boxes, and shown to Finance in Documents.</span>
        <FilePicker files={grnDocs} onChange={(f) => void chooseDocs(f)} multiple disabled={action.busy} label="Choose files" />
        <OcrStatus ocr={ocr} />
        {fromEmail && !emailFileError && <span className="muted small">From the emailed GRN: {fromEmail.filename}</span>}
        {grnDocs.map((f) => (
          <span key={`${f.name}-${f.size}`} className="small">
            <button type="button" className="btn btn-sm" onClick={() => previewFile(f)} title="Open it in a new tab to check before saving">
              Preview
            </button>{' '}
            <span className="muted">{f.name}</span>
          </span>
        ))}
        {emailFileError && <span className="alert alert-error">{emailFileError}</span>}
      </label>
      {photos.length > 0 && (
        <div className="photo-thumbs">
          {photos.map((src, index) => (
            <div key={index} className="photo-thumb">
              <img src={src} alt={`Delivery photo ${index + 1}`} />
              <button type="button" aria-label={`Remove photo ${index + 1}`} onClick={() => setPhotos((p) => p.filter((_, i) => i !== index))}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="form-footer">
        <div className="spacer" />
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={action.busy}>
          {deliveryIssue ? emailLabel(email, 'Post MW GRN', 'Record GRN & Email Vendor') : 'Post MW GRN'}
        </button>
      </div>
    </form>
  );
}

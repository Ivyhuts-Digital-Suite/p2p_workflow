import { FilterQuery, Types } from 'mongoose';
import { storedFileView } from '../../models/storedFile';
import { DRIVE_SUBFOLDERS, sendStoredFile, storeUpload } from '../../services/fileUpload.service';
import { ROLES } from '../../constants/roles';
import { INVOICE_STATUS, OVERRIDABLE_EXCEPTIONS, PO_INVOICEABLE_STATUSES, PO_STATUS } from '../../constants/status';
import { currentUser } from '../../middleware/auth';
import { IInvoice, Invoice, InvoiceDocument } from '../../models/Invoice';
import { PurchaseOrder, PurchaseOrderDocument } from '../../models/PurchaseOrder';
import { afterResponse } from '../../services/notify.service';
import { applyMatch, isCleared, performThreeWayMatch } from '../../services/matching.service';
import { invoicePendingAt, loadDirectory } from '../../services/workflow.service';
import { AuthUser } from '../../types/auth';
import { ApiError } from '../../utils/ApiError';
import { asyncHandler } from '../../utils/asyncHandler';
import { round2 } from '../../utils/money';
import { oid } from '../../utils/objectId';
import { nextDocNumber } from '../../utils/sequence';

const scope = (user: AuthUser): FilterQuery<IInvoice> => (user.role === ROLES.VENDOR ? { vendor: user.vendor } : {});

async function loadInvoice(id: string, user: AuthUser): Promise<InvoiceDocument> {
  const invoice = await Invoice.findOne({ _id: id, ...scope(user) });
  if (!invoice) throw ApiError.notFound('Invoice');
  return invoice;
}

/**
 * Vendor (via portal) or Finance (keying a paper invoice) records an invoice against a PO, as soon as the
 * PO is issued and before the goods arrive. Duplicates are blocked and the 3-way match runs straight away:
 * billed lines not yet received leave it PENDING, and it runs again when the GRN or sign-off is recorded.
 */
export const submitInvoice = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const { purchaseOrderId, items, ...header } = req.body;
  const po = await PurchaseOrder.findById(purchaseOrderId);
  if (!po || (user.role === ROLES.VENDOR && po.vendor.toString() !== user.vendor)) {
    throw ApiError.notFound('Purchase order');
  }
  const invoice = await recordInvoice(po, header, items, user);
  res.status(201).json(invoice);
});

export interface InvoiceLineInput {
  poItemId: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
}

/** Stores an invoice against a PO and runs the 3-way match: from the portal form, or an emailed invoice accepted. */
export async function recordInvoice(
  po: PurchaseOrderDocument,
  header: { invoiceNumber: string; invoiceDate: Date; dueDate?: Date; claimedTotal: number; boxesOnPaperwork?: number },
  items: InvoiceLineInput[],
  user: AuthUser,
  extra: { sourceEmail?: Types.ObjectId } = {},
): Promise<InvoiceDocument> {
  if (!PO_INVOICEABLE_STATUSES.includes(po.status)) throw ApiError.unprocessable(`Cannot invoice a PO that is ${po.status}`);
  if (await Invoice.exists({ vendor: po.vendor, invoiceNumber: header.invoiceNumber.trim().toUpperCase() })) {
    throw ApiError.conflict('Duplicate invoice blocked: this vendor has already submitted this invoice number');
  }
  const lines = items.map((line) => {
    const poItem = po.items.find((i) => i._id.equals(line.poItemId));
    if (!poItem) throw ApiError.unprocessable(`PO line ${line.poItemId} not found`);
    return { poItem: poItem._id, title: poItem.title, description: poItem.description, quantity: line.quantity, unitPrice: line.unitPrice, taxRate: line.taxRate };
  });
  const invoice = await Invoice.create({
    ...header,
    internalRef: await nextDocNumber('INV'),
    vendor: po.vendor,
    purchaseOrder: po._id,
    items: lines,
    submittedBy: user.id,
    sourceEmail: extra.sourceEmail ?? null,
  });
  applyMatch(invoice, await performThreeWayMatch(invoice), user.id);
  await invoice.save();
  // PO, GRN and invoice may now all be in: Finance is told whichever way each arrived
  afterResponse(import('../../services/mailWorkflow.service').then((m) => m.refreshDocumentSet(po._id)).catch(() => false));
  return invoice;
}

export const listInvoices = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const filter: FilterQuery<IInvoice> = scope(user);
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.purchaseOrder) filter.purchaseOrder = String(req.query.purchaseOrder);

  const invoices = await Invoice.find(filter)
    .populate('vendor', 'companyName vendorCode contactPerson')
    .populate('purchaseOrder', 'poNumber grandTotal')
    .sort({ createdAt: -1 });
  const directory = await loadDirectory(user);
  res.json(invoices.map((invoice) => ({ ...invoice.toObject(), pendingAt: invoicePendingAt(invoice, directory) })));
});

export const getInvoice = asyncHandler(async (req, res) => {
  const invoice = await loadInvoice(req.params.id, currentUser(req));
  await invoice.populate([
    { path: 'vendor', select: 'companyName vendorCode gstin pan contactPerson' },
    { path: 'purchaseOrder', select: 'poNumber items grandTotal' },
  ]);
  res.json(invoice);
});

/** Finance runs the PO vs GRN vs Invoice match. Can be re-run after new GRNs arrive. */
export const matchInvoice = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const invoice = await loadInvoice(req.params.id, user);
  if (!([INVOICE_STATUS.SUBMITTED, INVOICE_STATUS.EXCEPTION, INVOICE_STATUS.MATCHED] as string[]).includes(invoice.status)) {
    throw ApiError.unprocessable(`Invoice is ${invoice.status}`);
  }

  applyMatch(invoice, await performThreeWayMatch(invoice), user.id);
  await invoice.save();
  res.json(invoice);
});

/**
 * Books the liability for a matched invoice. The match is re-run at booking time so
 * an invoice booked in the meantime against the same PO lines cannot cause double billing.
 */
export const bookLiability = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const invoice = await loadInvoice(req.params.id, user);
  if (invoice.status !== INVOICE_STATUS.MATCHED) {
    throw ApiError.unprocessable('Only a successfully matched invoice can be booked');
  }

  const result = await performThreeWayMatch(invoice);
  if (!isCleared(invoice, result)) {
    invoice.match = { ...result, performedBy: oid(user.id), performedAt: new Date() };
    invoice.status = INVOICE_STATUS.EXCEPTION;
    await invoice.save();
    throw ApiError.unprocessable('Invoice no longer matches - see exceptions', result.exceptions);
  }

  const po = await PurchaseOrder.findById(invoice.purchaseOrder);
  if (!po) throw ApiError.notFound('Purchase order');
  for (const line of invoice.items) {
    const poItem = po.items.find((i) => i._id.equals(line.poItem))!;
    poItem.invoicedQty = round2(poItem.invoicedQty + line.quantity);
  }
  await po.save(); // optimistic concurrency guards parallel bookings

  invoice.liability = { glAccount: req.body.glAccount, bookedBy: oid(user.id), bookedAt: new Date() };
  invoice.status = INVOICE_STATUS.BOOKED;
  await invoice.save();
  res.json(invoice);
});

export const rejectInvoice = asyncHandler(async (req, res) => {
  const invoice = await loadInvoice(req.params.id, currentUser(req));
  if (!([INVOICE_STATUS.SUBMITTED, INVOICE_STATUS.EXCEPTION, INVOICE_STATUS.MATCHED] as string[]).includes(invoice.status)) {
    throw ApiError.unprocessable(`Invoice is ${invoice.status}`);
  }
  invoice.status = INVOICE_STATUS.REJECTED;
  invoice.rejectionReason = req.body.reason;
  await invoice.save();
  afterResponse(import('../../services/mailWorkflow.service').then((m) => m.refreshDocumentSet(invoice.purchaseOrder)).catch(() => false));
  res.json(invoice);
});

/**
 * Finance decides a match exception. Accepting needs a written reason and only ever covers price and
 * tax differences. Quantity, vendor and line exceptions can't be accepted, because that would mean
 * paying for goods not received or not ordered.
 */
export const decideException = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const invoice = await loadInvoice(req.params.id, user);
  if (invoice.status !== INVOICE_STATUS.EXCEPTION) throw ApiError.unprocessable('This invoice has no exception awaiting a decision');

  if (req.body.decision === 'REJECT') {
    invoice.status = INVOICE_STATUS.REJECTED;
    invoice.rejectionReason = req.body.reason;
    await invoice.save();
    return res.json(invoice);
  }

  // Decided on a fresh match, so Finance is never accepting exceptions that have since changed.
  const result = await performThreeWayMatch(invoice);
  const blocking = result.exceptions.filter((e) => !OVERRIDABLE_EXCEPTIONS.includes(e.type));
  if (blocking.length) {
    invoice.match = { ...result, performedBy: oid(user.id), performedAt: new Date() };
    await invoice.save();
    throw ApiError.unprocessable('These exceptions cannot be accepted: resolve them or reject the invoice', blocking);
  }
  invoice.exceptionDecision = {
    exceptionTypes: [...new Set(result.exceptions.map((e) => e.type))],
    reason: req.body.reason,
    decidedBy: oid(user.id),
    decidedAt: new Date(),
  };
  applyMatch(invoice, result, user.id);
  await invoice.save();
  res.json(invoice);
});

/** Adds a debit note (raised by us) or credit note (issued by the vendor). Both reduce what is paid, and must come before tax verification. */
const addNote = (type: 'DEBIT' | 'CREDIT') =>
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const invoice = await loadInvoice(req.params.id, user);
    if (([INVOICE_STATUS.TAX_VERIFIED, INVOICE_STATUS.PAID, INVOICE_STATUS.REJECTED] as string[]).includes(invoice.status)) {
      throw ApiError.unprocessable(`A note cannot be added to an invoice that is ${invoice.status}`);
    }
    const { taxableAmount, gstAmount, reason, vendorReference, returnNoteId } = req.body;
    const total = round2(taxableAmount + gstAmount);
    const existing = invoice.adjustments.reduce((sum, n) => sum + n.total, 0);
    if (round2(existing + total) >= invoice.total) {
      throw ApiError.unprocessable('These notes would cover the whole invoice: reject the invoice instead');
    }

    invoice.adjustments.push({
      type,
      noteNumber: await nextDocNumber(type === 'DEBIT' ? 'DN' : 'CN'),
      vendorReference,
      taxableAmount,
      gstAmount,
      total,
      reason,
      returnNote: returnNoteId,
      createdBy: oid(user.id),
      createdAt: new Date(),
    } as InvoiceDocument['adjustments'][number]);
    await invoice.save();
    res.status(201).json(invoice);
  });

export const addDebitNote = addNote('DEBIT');
export const addCreditNote = addNote('CREDIT');

// ---- The invoice copy (Google Drive) ------------------------------------------------------

/** The vendor attaches the copy of their own invoice, or Finance the copy of one it keyed in. */
export const uploadInvoiceFile = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const invoice = await loadInvoice(req.params.id, user);
  const file = await storeUpload(req, DRIVE_SUBFOLDERS.poGrnInvoices, user.id, invoice.internalRef);
  await Invoice.updateOne({ _id: invoice._id }, { $push: { files: file } });
  res.status(201).json({ files: [...invoice.files, file].map(storedFileView) });
});

export const downloadInvoiceFile = asyncHandler(async (req, res) => {
  const invoice = await loadInvoice(req.params.id, currentUser(req));
  await sendStoredFile(res, invoice.files, req.params.fileId);
});

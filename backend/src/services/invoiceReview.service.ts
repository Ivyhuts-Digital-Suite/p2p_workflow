import { Types } from 'mongoose';
import { EmailMessage, EmailMessageDocument } from '../models/EmailMessage';
import { Invoice } from '../models/Invoice';
import { PurchaseOrder, PurchaseOrderDocument } from '../models/PurchaseOrder';
import { User } from '../models/User';
import { InvoiceLineInput, recordInvoice } from '../modules/invoice/invoice.controller';
import { AuthUser } from '../types/auth';
import { ApiError } from '../utils/ApiError';
import { billableByPo, checkInvoiceEmail } from './emailGuide.service';
import { afterResponse, notifyRecord } from './notify.service';

type InvoiceHeader = { invoiceNumber: string; invoiceDate: Date; claimedTotal: number };

/**
 * Accepts an emailed invoice: creates the portal invoice from the reviewed fields, linked to the email, and runs the
 * 3-way match. Claimed first, so two clicks (or a click and the automatic check) cannot create two invoices.
 */
export async function acceptEmailedInvoice(message: EmailMessageDocument, po: PurchaseOrderDocument, header: InvoiceHeader, items: InvoiceLineInput[], user: AuthUser, auto = false) {
  const claimed = await EmailMessage.updateOne(
    { _id: message._id, invoiceReview: { $exists: false } },
    { $set: { invoiceReview: { decision: 'ACCEPTED', by: new Types.ObjectId(user.id), at: new Date(), ...(auto && { auto: true }) } } },
  );
  if (!claimed.modifiedCount) throw ApiError.conflict('This invoice was already reviewed');
  try {
    const invoice = await recordInvoice(po, header, items, user, { sourceEmail: message._id });
    await EmailMessage.updateOne({ _id: message._id }, { $set: { 'invoiceReview.invoice': invoice._id, 'links.invoice': invoice._id } });
    afterResponse(notifyRecord('invoice', invoice.id, user.id));
    return invoice;
  } catch (err) {
    await EmailMessage.updateOne({ _id: message._id }, { $unset: { invoiceReview: '' } });
    throw err;
  }
}

const key = (v?: string | null) => (v ?? '').trim().toUpperCase();

/**
 * Once OCR has read an emailed invoice on a PO: accepted on its own, on behalf of the PO's buyer, only when every check
 * is clean (high confidence; this PO's number; its vendor; the total left to bill; no duplicate vendor + invoice
 * number). Otherwise it waits for the buyer, with what did not match kept for the card and the review panel.
 */
export async function autoAcceptEmailedInvoice(emailId: Types.ObjectId): Promise<boolean> {
  const message = await EmailMessage.findById(emailId);
  if (!message || message.direction !== 'IN' || message.document?.type !== 'INVOICE' || !message.document.purchaseOrder || message.invoiceReview || !message.ocr) return false;
  const po = await PurchaseOrder.findById(message.document.purchaseOrder).populate('vendor', 'companyName');
  if (!po) return false;
  const vendor = po.vendor as unknown as { _id: Types.ObjectId; companyName?: string };
  const ocr = message.ocr;
  const billable = (await billableByPo([po])).get(po.id) ?? po.grandTotal;
  const check = checkInvoiceEmail(ocr, { poNumber: po.poNumber, billable, vendorName: vendor.companyName }, message.document.at);
  const number = key(ocr.documentNumber);
  let why: string | undefined;
  if (check.state !== 'verified') why = check.note?.replace(/^(Invoice mismatch|Needs review): /, '');
  else if (ocr.confidence !== 'high') why = `OCR is not sure it read it right (${ocr.confidence} confidence)`;
  else if (!ocr.vendorName) why = 'the vendor name could not be read';
  else if (!number) why = 'the invoice number could not be read';
  else if (await Invoice.exists({ vendor: vendor._id, invoiceNumber: number })) why = `invoice number ${number} is already in the portal`;
  else if (await EmailMessage.exists({ _id: { $ne: message._id }, direction: 'IN', 'document.type': 'INVOICE', 'ocr.documentNumber': ocr.documentNumber, $or: [{ 'links.vendor': vendor._id }, { 'document.purchaseOrder': po._id }] })) {
    why = `invoice number ${number} was also emailed before`;
  }
  const lines = po.items.filter((i) => i.quantity > (i.invoicedQty ?? 0));
  if (!why && !lines.length) why = 'nothing is left to bill on the PO';
  if (why) {
    await EmailMessage.updateOne({ _id: message._id }, { $set: { invoiceAutoCheck: why } });
    return false;
  }
  const buyer = po.createdBy ? await User.findById(po.createdBy).select('name email role department doaLimit isActive') : null;
  if (!buyer) return false;
  const today = new Date().toISOString().slice(0, 10);
  const date = ocr.documentDate && ocr.documentDate <= today ? new Date(ocr.documentDate) : message.receivedAt;
  const user: AuthUser = { id: buyer.id, name: buyer.name, email: buyer.email, role: buyer.role, department: buyer.department?.toString(), doaLimit: buyer.doaLimit };
  try {
    await acceptEmailedInvoice(
      message,
      po,
      { invoiceNumber: number, invoiceDate: date, claimedTotal: ocr.grandTotal ?? billable },
      lines.map((i) => ({ poItemId: i._id.toString(), quantity: i.quantity - (i.invoicedQty ?? 0), unitPrice: i.unitPrice, taxRate: i.taxRate })),
      user,
      true,
    );
    await EmailMessage.updateOne({ _id: message._id }, { $unset: { invoiceAutoCheck: '' } });
    return true;
  } catch (err) {
    await EmailMessage.updateOne({ _id: message._id }, { $set: { invoiceAutoCheck: `it could not be accepted on its own (${(err as Error).message})` } });
    return false;
  }
}

import { Types } from 'mongoose';
import { ROLES } from '../constants/roles';
import { EmailMessage } from '../models/EmailMessage';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { User } from '../models/User';
import { Vendor } from '../models/Vendor';
import { loadSettings } from './integrations.service';

/** The document someone can email in instead of using the portal */
export type GuideKind = 'po' | 'grn' | 'invoice';

export interface EmailGuide {
  to: string[];
  /** The connected Pulse Save mailbox; without it nothing sent by email is picked up */
  cc: string | null;
  subject: string;
}

interface GuidePo {
  poNumber: string;
  vendor?: Types.ObjectId | null;
  createdBy?: Types.ObjectId | null;
}

const emails = async (filter: Record<string, unknown>) => (await User.find({ ...filter, isActive: true }).select('email').limit(10)).map((u) => u.email);

/**
 * How to send a PO, GRN or final invoice by email so Pulse Save files it on its own: the real addresses from the
 * database (the vendor, the PO's buyer, Finance), the connected mailbox in CC, and a subject the rules recognise.
 */
export async function emailGuide(kind: GuideKind, po: GuidePo): Promise<EmailGuide> {
  const cc = (await loadSettings()).gmailEmail ?? null;
  if (kind === 'po') {
    const vendor = po.vendor ? await Vendor.findById(po.vendor).select('email') : null;
    return { to: vendor?.email ? [vendor.email] : [], cc, subject: `Purchase Order ${po.poNumber}` };
  }
  const finance = await emails({ role: ROLES.FINANCE });
  if (kind === 'invoice') return { to: finance, cc, subject: `Invoice ${po.poNumber}` };
  const buyer = po.createdBy ? await emails({ _id: po.createdBy }) : [];
  return { to: [...new Set([...buyer, ...finance])], cc, subject: `GRN ${po.poNumber}` };
}

/** The guide as one line for a workflow email */
export function guideLine(what: string, g: EmailGuide, extra = ''): string | null {
  if (!g.cc || !g.to.length) return null;
  return `How to send by email: ${what} To: ${g.to.join(', ')} · CC: ${g.cc} · Subject: ${g.subject}.${extra ? ` ${extra}` : ''}`;
}

/** An emailed invoice checked against its PO: only a verified one completes the card's Invoice step */
export interface InvoiceEmailCheck {
  at: Date;
  state: 'verified' | 'review' | 'mismatch';
  /** Why it was not verified, in plain words */
  note?: string;
}

const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
const money = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/**
 * Checks what Gemini read from the attachment against the PO: an invoice, naming this PO's number, for its total
 * (within ₹1 or 0.5% for rounding), from its vendor when a name was read. Unread or unclear stays "Needs review".
 */
const UNREAD: Record<string, string> = {
  too_large: 'Needs review: file too large to read (over 4 MB)',
  download_failed: 'Needs review: the attachment could not be downloaded',
  timeout: 'Needs review: reading the invoice timed out',
  ocr_failed: 'Needs review: the invoice could not be read',
};

export function checkInvoiceEmail(
  ocr: { documentType: string; referenceIds: string[]; vendorName?: string | null; grandTotal?: number | null } | undefined,
  po: { poNumber: string; grandTotal: number; vendorName?: string },
  at: Date,
  failed?: { error?: string; attempts?: number },
): InvoiceEmailCheck {
  if (!ocr) {
    const why = failed?.error ? UNREAD[failed.error] : undefined;
    // A failed read is tried again (three times in all); a file too large is not
    const retrying = why && failed?.error !== 'too_large' && (failed?.attempts ?? 0) < 3 ? ', trying again' : '';
    return { at, state: 'review', note: why ? `${why}${retrying}` : 'Needs review: the attachment has not been read yet' };
  }
  if (ocr.documentType !== 'INVOICE') return { at, state: 'mismatch', note: 'Invoice mismatch: the attachment is not an invoice' };
  const orders = ocr.referenceIds.filter((r) => r.startsWith('PO-'));
  if (orders.length && !orders.includes(po.poNumber)) return { at, state: 'mismatch', note: `Invoice mismatch: it names ${orders[0]}, not ${po.poNumber}` };
  if (!orders.length) return { at, state: 'review', note: `Needs review: ${po.poNumber} was not found on the invoice` };
  if (typeof ocr.grandTotal !== 'number') return { at, state: 'review', note: 'Needs review: the invoice total could not be read' };
  if (Math.abs(ocr.grandTotal - po.grandTotal) > Math.max(1, po.grandTotal * 0.005)) {
    return { at, state: 'mismatch', note: `Invoice mismatch: total ${money(ocr.grandTotal)}, PO ${money(po.grandTotal)}` };
  }
  const word = po.vendorName ? squash(po.vendorName.split(/\s+/).find((w) => w.length >= 3) ?? po.vendorName) : '';
  if (ocr.vendorName && word && !squash(ocr.vendorName).includes(word)) return { at, state: 'mismatch', note: `Invoice mismatch: issued by ${ocr.vendorName}` };
  return { at, state: 'verified' };
}

/**
 * POs whose final invoice came in by email (an incoming email filed as Document = Invoice), each checked against
 * its PO by OCR: a verified one if any, else the latest. Submit Invoice stays available for the structured entry.
 */
export async function invoiceEmailsByPo(poIds: Types.ObjectId[]): Promise<Map<string, InvoiceEmailCheck>> {
  if (!poIds.length) return new Map();
  const found = await EmailMessage.find({ direction: 'IN', 'document.type': 'INVOICE', 'document.purchaseOrder': { $in: poIds } })
    .select('document ocr ocrError ocrAttempts')
    .sort({ 'document.at': 1 })
    .limit(500);
  if (!found.length) return new Map();
  const pos = await PurchaseOrder.find({ _id: { $in: found.map((m) => m.document!.purchaseOrder) } }).select('poNumber grandTotal vendor').populate('vendor', 'companyName');
  const byId = new Map(pos.map((po) => [po._id.toString(), po]));
  const byPo = new Map<string, InvoiceEmailCheck>();
  for (const m of found) {
    const po = byId.get(m.document?.purchaseOrder?.toString() ?? '');
    if (!po) continue;
    const vendorName = (po.vendor as unknown as { companyName?: string } | null)?.companyName;
    const check = checkInvoiceEmail(m.ocr, { poNumber: po.poNumber, grandTotal: po.grandTotal, vendorName }, m.document!.at, { error: m.ocrError, attempts: m.ocrAttempts });
    if (byPo.get(po._id.toString())?.state !== 'verified') byPo.set(po._id.toString(), check);
  }
  return byPo;
}

import { Types } from 'mongoose';
import { ROLES } from '../constants/roles';
import { EmailMessage } from '../models/EmailMessage';
import { INVOICE_STATUS } from '../constants/status';
import { Invoice } from '../models/Invoice';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { User } from '../models/User';
import { Vendor } from '../models/Vendor';
import { loadSettings } from './integrations.service';

/** The document someone can email in instead of using the portal */
export type GuideKind = 'po' | 'grn' | 'invoice';

export interface EmailGuide {
  to: string[];
  /** The same addresses with whose they are, e.g. "Finance (finance@…)" */
  toLabels: string[];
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
    const to = vendor?.email ? [vendor.email] : [];
    return { to, toLabels: to.map((e) => `Vendor (${e})`), cc, subject: `Purchase Order ${po.poNumber}` };
  }
  const finance = await emails({ role: ROLES.FINANCE });
  if (kind === 'invoice') return { to: finance, toLabels: finance.map((e) => `Finance (${e})`), cc, subject: `Invoice - ${po.poNumber}` };
  const buyer = po.createdBy ? await emails({ _id: po.createdBy }) : [];
  const labels = [...buyer.map((e) => `Procurement buyer (${e})`), ...finance.filter((e) => !buyer.includes(e)).map((e) => `Finance (${e})`)];
  return { to: [...new Set([...buyer, ...finance])], toLabels: labels, cc, subject: `GRN - ${po.poNumber}` };
}

/** "Action needed" wording for sending a document by email: To (role and address), CC the mailbox, reply or subject */
export function sendSteps(what: string, g: EmailGuide): string {
  const to = g.toLabels.length ? g.toLabels.join(' and ') : 'the hospital team';
  const cc = g.cc ? `the Pulse Save mailbox (${g.cc})` : 'the Pulse Save mailbox';
  return `To: ${to} · CC: ${cc}. Reply directly to this email with the ${what} attached, or send a new email with the subject "${g.subject}".`;
}

/** The guide as one line for a workflow email */
export function guideLine(what: string, g: EmailGuide, extra = ''): string | null {
  if (!g.cc || !g.to.length) return null;
  return `How to send by email: ${what} To: ${g.to.join(', ')} · CC: ${g.cc} · Subject: ${g.subject}.${extra ? ` ${extra}` : ''}`;
}

/** An emailed invoice checked against its PO by OCR, and its buyer's review once there is one */
export interface InvoiceEmailCheck {
  at: Date;
  emailId: string;
  state: 'verified' | 'review' | 'mismatch';
  /** Why it was not verified, in plain words */
  note?: string;
  review?: { decision: 'ACCEPTED' | 'REJECTED'; at: Date; reason?: string };
}

/** One or two characters off (a likely misread of the same number, e.g. 00001 read as 00012) */
export function nearNumber(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 2) return false;
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length] <= 2;
}

const money = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
/** Within ₹1 or 0.5%, for rounding */
const sameAmount = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.005);
/** Words that differ between how a company writes its name and how it is registered, ignored when comparing */
const LEGAL_WORDS = new Set(['the', 'private', 'pvt', 'limited', 'ltd', 'llp', 'llc', 'inc', 'incorporated', 'co', 'company', 'corp', 'corporation']);
/** A vendor's name reduced to its own words: lower case, "M/s." and punctuation and legal suffixes dropped, "&" as "and" */
const vendorKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/^\s*m\s*\/\s*s\b\.?/, ' ')
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !LEGAL_WORDS.has(w))
    .join('');
/** The whole name must match, not one word of it, so "TechNova Labs" is not taken for "TechNova Systems" */
const otherVendor = (read: string, vendorName?: string) => !!vendorName && !!vendorKey(vendorName) && vendorKey(read) !== vendorKey(vendorName);

const UNREAD: Record<string, string> = {
  too_large: 'Needs review: file too large to read (over 4 MB)',
  download_failed: 'Needs review: the attachment could not be downloaded',
  timeout: 'Needs review: reading the invoice timed out',
  ocr_failed: 'Needs review: the invoice could not be read',
};

type OcrRead = { documentType: string; referenceIds: string[]; vendorName?: string | null; grandTotal?: number | null };
type Failed = { error?: string; attempts?: number };

function unreadNote(failed?: Failed) {
  const why = failed?.error ? UNREAD[failed.error] : undefined;
  // A failed read is tried again (three times in all); a file too large is not
  const retrying = why && failed?.error !== 'too_large' && (failed?.attempts ?? 0) < 3 ? ', trying again' : '';
  return why ? `${why}${retrying}` : 'Needs review: the attachment has not been read yet';
}

/**
 * Checks what Gemini read from the attachment against the PO: an invoice, naming this PO's number, for what is left
 * to bill on it (within ₹1 or 0.5%), from its vendor when a name was read. Unread or unclear stays "Needs review".
 */
export function checkInvoiceEmail(ocr: OcrRead | undefined, po: { poNumber: string; billable: number; vendorName?: string }, at: Date, failed?: Failed): Omit<InvoiceEmailCheck, 'emailId'> {
  if (!ocr) return { at, state: 'review', note: unreadNote(failed) };
  if (ocr.documentType !== 'INVOICE') return { at, state: 'mismatch', note: 'Invoice mismatch: the attachment is not an invoice' };
  const orders = ocr.referenceIds.filter((r) => r.startsWith('PO-'));
  if (orders.length && !orders.includes(po.poNumber) && orders.some((o) => nearNumber(o, po.poNumber))) return { at, state: 'review', note: `Needs review: possible misread of the PO number (reads ${orders.find((o) => nearNumber(o, po.poNumber))}, expected ${po.poNumber})` };
  if (orders.length && !orders.includes(po.poNumber)) return { at, state: 'mismatch', note: `Invoice mismatch: it names ${orders[0]}, not ${po.poNumber}` };
  if (!orders.length) return { at, state: 'review', note: `Needs review: ${po.poNumber} was not found on the invoice` };
  if (typeof ocr.grandTotal !== 'number') return { at, state: 'review', note: 'Needs review: the invoice total could not be read' };
  if (!sameAmount(ocr.grandTotal, po.billable)) return { at, state: 'mismatch', note: `Invoice mismatch: total ${money(ocr.grandTotal)}, remaining billable ${money(po.billable)}` };
  if (ocr.vendorName && otherVendor(ocr.vendorName, po.vendorName)) return { at, state: 'mismatch', note: `Invoice mismatch: issued by ${ocr.vendorName}` };
  return { at, state: 'verified' };
}

/** The review panel's banner for one PO, GRN or invoice document: matched, or what differs */
export interface DocumentCheck {
  matched?: string;
  flags: string[];
  notes: string[];
}

/**
 * Compares a document as OCR read it with the records: its PO number, vendor, and total (a PO against the PO's total,
 * an invoice against what is left to bill). An invoice before any GRN gets a neutral note: quantities are Finance's
 * 3-way match. A duplicate vendor + invoice number is flagged.
 */
export function documentCheck(
  type: 'PO' | 'GRN' | 'INVOICE',
  ocr: (OcrRead & { documentNumber?: string | null }) | undefined,
  ctx: { poNumber: string; poTotal: number; billable: number; vendorName?: string; grnNumbers: string[]; duplicateOf?: string; failed?: Failed },
): DocumentCheck {
  const flags: string[] = [];
  const notes: string[] = [];
  if (type === 'INVOICE' && !ctx.grnNumbers.length) notes.push('GRN not received yet');
  if (ctx.duplicateOf) flags.push(`Flag: Duplicate invoice number (${ctx.duplicateOf})`);
  if (!ocr) return { flags, notes: [unreadNote(ctx.failed).replace(/^Needs review: /, 'Not read by OCR: '), ...notes] };
  if (ocr.documentType !== type) flags.push(`Flag: Reads as ${ocr.documentType.toLowerCase()}, not ${type === 'INVOICE' ? 'an invoice' : `a ${type}`}`);
  // The PO numbers it reads: its own number (a PO's "PO NUMBER") as well as the ones it refers to
  const orders = [...new Set([ocr.documentNumber ?? '', ...ocr.referenceIds].map((r) => r.trim().toUpperCase()).filter((r) => r.startsWith('PO-')))];
  const misread = orders.length && !orders.includes(ctx.poNumber) ? orders.find((o) => nearNumber(o, ctx.poNumber)) : undefined;
  if (misread) notes.push(`Possible misread: reads ${misread}, expected ${ctx.poNumber}`);
  else if (orders.length && !orders.includes(ctx.poNumber)) flags.push(`Flag: PO number mismatch (${orders[0]})`);
  else if (!orders.length) notes.push(`${ctx.poNumber} not found on the document`);
  if (type !== 'GRN' && ocr.vendorName && otherVendor(ocr.vendorName, ctx.vendorName)) flags.push(`Flag: Vendor mismatch (${ocr.vendorName})`);
  if (typeof ocr.grandTotal === 'number') {
    if (type === 'INVOICE' && !sameAmount(ocr.grandTotal, ctx.billable)) flags.push(`Flag: Total ${money(ocr.grandTotal)} ≠ remaining billable PO ${money(ctx.billable)}`);
    if (type === 'PO' && !sameAmount(ocr.grandTotal, ctx.poTotal)) flags.push(`Flag: Total ${money(ocr.grandTotal)} ≠ PO ${money(ctx.poTotal)}`);
  } else if (type === 'INVOICE') notes.push('The total could not be read');
  const matched = !flags.length && orders.includes(ctx.poNumber) ? `Matched with ${ctx.poNumber}${ctx.grnNumbers.length ? ` · ${ctx.grnNumbers.join(', ')}` : ''}` : undefined;
  return { matched, flags, notes };
}

/** What is left to bill on each PO: its total less the portal invoices not rejected */
export async function billableByPo(pos: { _id: Types.ObjectId; grandTotal: number }[]): Promise<Map<string, number>> {
  const billed = await Invoice.aggregate<{ _id: Types.ObjectId; total: number }>([
    { $match: { purchaseOrder: { $in: pos.map((p) => p._id) }, status: { $ne: INVOICE_STATUS.REJECTED } } },
    { $group: { _id: '$purchaseOrder', total: { $sum: '$total' } } },
  ]);
  const byPo = new Map(billed.map((b) => [b._id.toString(), b.total]));
  return new Map(pos.map((p) => [p._id.toString(), Math.max(0, Math.round((p.grandTotal - (byPo.get(p._id.toString()) ?? 0)) * 100) / 100)]));
}

/**
 * POs whose invoice came in by email (an incoming email filed as Document = Invoice): the newest one still waiting
 * for its buyer's review, checked against the PO by OCR; else the newest one reviewed.
 */
export async function invoiceEmailsByPo(poIds: Types.ObjectId[]): Promise<Map<string, InvoiceEmailCheck>> {
  if (!poIds.length) return new Map();
  const found = await EmailMessage.find({ direction: 'IN', 'document.type': 'INVOICE', 'document.purchaseOrder': { $in: poIds } })
    .select('document ocr ocrError ocrAttempts invoiceReview invoiceAutoCheck')
    .sort({ 'document.at': 1 })
    .limit(500);
  if (!found.length) return new Map();
  const pos = await PurchaseOrder.find({ _id: { $in: found.map((m) => m.document!.purchaseOrder) } }).select('poNumber grandTotal vendor').populate('vendor', 'companyName');
  const byId = new Map(pos.map((po) => [po._id.toString(), po]));
  const billable = await billableByPo(pos);
  const pending = new Map<string, InvoiceEmailCheck>();
  const reviewed = new Map<string, InvoiceEmailCheck>();
  for (const m of found) {
    const po = byId.get(m.document?.purchaseOrder?.toString() ?? '');
    if (!po) continue;
    const id = po._id.toString();
    const vendorName = (po.vendor as unknown as { companyName?: string } | null)?.companyName;
    const check = { ...checkInvoiceEmail(m.ocr, { poNumber: po.poNumber, billable: billable.get(id) ?? po.grandTotal, vendorName }, m.document!.at, { error: m.ocrError, attempts: m.ocrAttempts }), emailId: m.id as string };
    if (m.invoiceReview) reviewed.set(id, { ...check, review: { decision: m.invoiceReview.decision, at: m.invoiceReview.at, reason: m.invoiceReview.reason } });
    else pending.set(id, m.invoiceAutoCheck ? { ...check, state: 'review', note: `Not matched — please review on your own: ${m.invoiceAutoCheck}` } : check);
  }
  return new Map(poIds.flatMap((p) => {
    const c = pending.get(p.toString()) ?? reviewed.get(p.toString());
    return c ? [[p.toString(), c] as [string, InvoiceEmailCheck]] : [];
  }));
}

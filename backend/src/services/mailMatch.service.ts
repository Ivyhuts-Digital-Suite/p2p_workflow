import { Types } from 'mongoose';
import { ROLES } from '../constants/roles';
import { EmailMessage, IMailLinks, IMailSuggestion, LinkKind, MatchMethod } from '../models/EmailMessage';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { IKnownAddress } from '../models/IntegrationSettings';
import { Invoice } from '../models/Invoice';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { PurchaseRequisition } from '../models/PurchaseRequisition';
import { RFQ } from '../models/RFQ';
import { User } from '../models/User';
import { Vendor } from '../models/Vendor';
import { ParsedMail, documentNumbers } from './mailParse';

export interface DocumentMatch {
  number: string;
  kind: LinkKind;
  id: Types.ObjectId;
  links: IMailLinks;
  /** The vendor on the document, if it has one */
  vendor?: Types.ObjectId | null;
  /** An RFQ's invited vendors; empty means an open tender */
  invited?: Types.ObjectId[];
}

/** Finds the record behind a document number, with the records around it (a PO's vendor, RFQ and PR). */
export async function resolveDocument(number: string): Promise<DocumentMatch | null> {
  const upper = number.toUpperCase();
  if (upper.startsWith('PO-')) {
    const po = await PurchaseOrder.findOne({ poNumber: upper }).select('vendor rfq requisitions');
    if (!po) return null;
    return { number: upper, kind: 'purchaseOrder', id: po._id, vendor: po.vendor, links: { purchaseOrder: po._id, vendor: po.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null } };
  }
  if (upper.startsWith('RFQ-')) {
    const rfq = await RFQ.findOne({ rfqNumber: upper }).select('requisitions invitedVendors purchaseOrder');
    if (!rfq) return null;
    return { number: upper, kind: 'rfq', id: rfq._id, invited: rfq.invitedVendors, links: { rfq: rfq._id, purchaseRequisition: rfq.requisitions[0] ?? null } };
  }
  if (upper.startsWith('PR-')) {
    const pr = await PurchaseRequisition.findOne({ prNumber: upper }).select('rfq purchaseOrder');
    if (!pr) return null;
    return { number: upper, kind: 'purchaseRequisition', id: pr._id, links: { purchaseRequisition: pr._id, rfq: pr.rfq ?? null, purchaseOrder: pr.purchaseOrder ?? null } };
  }
  if (upper.startsWith('INV-')) {
    const invoice = await Invoice.findOne({ internalRef: upper }).select('vendor purchaseOrder');
    if (!invoice) return null;
    return { number: upper, kind: 'invoice', id: invoice._id, vendor: invoice.vendor, links: { invoice: invoice._id, purchaseOrder: invoice.purchaseOrder, vendor: invoice.vendor } };
  }
  if (upper.startsWith('MW-GRN-')) {
    const grn = await GoodsReceipt.findOne({ grnNumber: upper }).select('purchaseOrder vendor');
    if (!grn) return null;
    return { number: upper, kind: 'purchaseOrder', id: grn.purchaseOrder, vendor: grn.vendor, links: { purchaseOrder: grn.purchaseOrder, vendor: grn.vendor } };
  }
  return null;
}

export interface SenderMatch {
  type: 'VENDOR' | 'INTERNAL' | 'EXTERNAL' | 'UNKNOWN';
  vendor?: Types.ObjectId | null;
  label?: string;
}

/**
 * Who sent it. Registered vendors and active user accounts are recognised automatically by their own email; the
 * Admin's list in Settings adds alternate addresses (billing@vendor…) and takes priority when it names the address.
 */
export async function matchSender(email: string, known: IKnownAddress[]): Promise<SenderMatch> {
  const address = email.trim().toLowerCase();
  const entry = known.find((a) => a.active && a.email === address);
  if (entry) return { type: entry.category === 'INTERNAL' ? 'INTERNAL' : entry.category === 'VENDOR' ? 'VENDOR' : 'EXTERNAL', vendor: entry.vendor ?? null, label: entry.label };
  const vendor = await Vendor.findOne({ email: address }).select('_id companyName');
  if (vendor) return { type: 'VENDOR', vendor: vendor._id, label: vendor.companyName };
  const user = await User.findOne({ email: address, isActive: true }).select('role vendor name');
  if (user) return user.role === ROLES.VENDOR ? { type: 'VENDOR', vendor: user.vendor ?? null, label: user.name } : { type: 'INTERNAL', label: user.name };
  return { type: 'UNKNOWN' };
}

const LINK_LABEL: Record<LinkKind, string> = { vendor: 'Vendor', purchaseRequisition: 'PR', rfq: 'RFQ', purchaseOrder: 'PO', invoice: 'Invoice' };

/** Whether this sender may be trusted with this document: staff, the document's own vendor, or a vendor invited to the RFQ. */
function senderFits(sender: SenderMatch, doc: DocumentMatch): boolean {
  if (sender.type === 'INTERNAL') return true;
  if (sender.type !== 'VENDOR' || !sender.vendor) return false;
  if (doc.vendor) return doc.vendor.equals(sender.vendor);
  if (doc.invited) return !doc.invited.length || doc.invited.some((v) => v.equals(sender.vendor!));
  return false;
}

const suggestion = (doc: DocumentMatch, source: IMailSuggestion['source']): IMailSuggestion => ({ kind: doc.kind, id: doc.id, label: `${LINK_LABEL[doc.kind]} ${doc.number}`, source });

export interface MatchResult {
  links: IMailLinks;
  method?: MatchMethod;
  senderType: SenderMatch['type'];
  suggestions: IMailSuggestion[];
}

const EMPTY_LINKS = (): IMailLinks => ({ vendor: null, purchaseRequisition: null, rfq: null, purchaseOrder: null, invoice: null });

/**
 * Links an incoming message to its records, most certain first:
 *  1. a reply to an email this app sent, recognised by its In-Reply-To or References header, from a sender Gmail
 *     verified or from one of the people that email went to (a forwarded copy carries the same headers);
 *  2. a document number in the subject, from a sender Gmail verified and who belongs on that document;
 *  3. the sender's address alone, also only when verified.
 * Anything less certain (an unverified sender, a number in the body) becomes a suggestion for a person to confirm.
 */
export async function matchMessage(mail: ParsedMail, known: IKnownAddress[]): Promise<MatchResult> {
  const sender = await matchSender(mail.from.email, known);
  const suggestions: IMailSuggestion[] = [];

  const replyIds = [mail.inReplyTo, ...mail.references].filter((v): v is string => !!v);
  if (replyIds.length) {
    const original = await EmailMessage.findOne({ direction: 'OUT', messageIdHeader: { $in: replyIds } }).select('links to subject');
    if (original) {
      const from = mail.from.email.trim().toLowerCase();
      const recipient = original.to.some((a) => a.email.trim().toLowerCase() === from);
      if (mail.senderVerified || recipient) return { links: { ...EMPTY_LINKS(), ...pickLinks(original.links) }, method: 'reply', senderType: sender.type, suggestions };
      // Anyone else: the records it replies to are only suggested, for Procurement to confirm
      const about = original.subject.split(':')[0].slice(0, 40);
      for (const [kind, id] of Object.entries(pickLinks(original.links)) as [LinkKind, Types.ObjectId | null][]) {
        if (id) suggestions.push({ kind, id, label: `${LINK_LABEL[kind]} · reply to ${about}`, source: 'rules' });
      }
    }
  }

  const fromSubject: DocumentMatch[] = [];
  for (const number of documentNumbers(mail.subject)) {
    const doc = await resolveDocument(number);
    if (doc) fromSubject.push(doc);
  }
  const trusted = mail.senderVerified ? fromSubject.find((doc) => senderFits(sender, doc)) : undefined;
  for (const doc of fromSubject) if (doc !== trusted) suggestions.push(suggestion(doc, 'rules'));

  const subjectNumbers = new Set(fromSubject.map((d) => d.number));
  const fromBody: DocumentMatch[] = [];
  for (const number of documentNumbers(mail.bodyText.slice(0, 5000)).filter((n) => !subjectNumbers.has(n)).slice(0, 5)) {
    const doc = await resolveDocument(number);
    if (doc) fromBody.push(doc);
  }
  // With no number in the subject, a PO or PR number in the body links it, under the same trust as the subject
  const bodyOrders = fromBody.filter((d) => d.kind === 'purchaseOrder' || d.kind === 'purchaseRequisition');
  const trustedBody = !trusted && !fromSubject.length && mail.senderVerified && bodyOrders.length === 1 && senderFits(sender, bodyOrders[0]) ? bodyOrders[0] : undefined;
  for (const doc of fromBody) if (doc !== trustedBody) suggestions.push(suggestion(doc, 'rules'));

  if (trusted) return { links: { ...EMPTY_LINKS(), ...trusted.links }, method: 'subject', senderType: sender.type, suggestions: dedupe(suggestions) };
  if (trustedBody) return { links: { ...EMPTY_LINKS(), ...trustedBody.links }, method: 'body', senderType: sender.type, suggestions: dedupe(suggestions) };

  if (sender.type === 'VENDOR' && sender.vendor) {
    if (mail.senderVerified) return { links: { ...EMPTY_LINKS(), vendor: sender.vendor }, method: 'sender', senderType: sender.type, suggestions: dedupe(suggestions) };
    suggestions.unshift({ kind: 'vendor', id: sender.vendor, label: `Vendor ${sender.label ?? ''}`.trim(), source: 'sender' });
  }
  return { links: EMPTY_LINKS(), senderType: sender.type, suggestions: dedupe(suggestions) };
}

function pickLinks(links: IMailLinks): IMailLinks {
  return { vendor: links.vendor ?? null, purchaseRequisition: links.purchaseRequisition ?? null, rfq: links.rfq ?? null, purchaseOrder: links.purchaseOrder ?? null, invoice: links.invoice ?? null };
}

function dedupe(list: IMailSuggestion[]): IMailSuggestion[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const key = `${s.kind}:${s.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

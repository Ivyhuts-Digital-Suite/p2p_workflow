import { Types } from 'mongoose';
import { inflateSync } from 'zlib';
import { ROLES, Role } from '../constants/roles';
import { APPROVAL_STATUS, INVOICE_STATUS, PO_STATUS, PR_STATUS } from '../constants/status';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { Invoice } from '../models/Invoice';
import { DOCUMENT_TYPES, DocumentType, EmailMessage, EmailMessageDocument, IEmailMessage } from '../models/EmailMessage';
import { PurchaseOrder, PurchaseOrderDocument } from '../models/PurchaseOrder';
import { EMAIL_APPROVAL_REMARK, PurchaseRequisition } from '../models/PurchaseRequisition';
import { User } from '../models/User';
import { Vendor } from '../models/Vendor';
import { approvePrAs, rejectPrAs } from '../modules/requisition/requisition.controller';
import { approvePoAs, rejectPoAs } from '../modules/purchase-order/purchaseOrder.controller';
import { AuthUser } from '../types/auth';
import { loadSettings } from './integrations.service';
import { resolveDocument } from './mailMatch.service';
import { documentNumbers } from './mailParse';
import { notifyPoReplyRefused, notifyRecord, notifyReplyRefused } from './notify.service';
import { OCR_MIME_TYPES, OcrContext, OcrResult, ocrConfigured, readDocument } from './ocr.service';
import { readDriveFile } from './driveStorage.service';
import { accessTokenFor } from './integrations.service';
import { gateway } from './googleGateway.service';
import { MAX_UPLOAD_BYTES } from './fileUpload.service';

/*
 * What incoming email does to the workflow, after it is saved and linked:
 *  1. an approver's reply of "Approved" to a PR approval email approves that PR, as them; "Reject: <reason>" rejects it;
 *  2. an email carrying the PO, the GRN or the final invoice (the system address in CC) attaches that document to its
 *     purchase order; once all three are there, the PO is flagged for Finance to verify.
 * Each step is strict: when anything is uncertain, nothing changes and the email waits for a person in the Mailbox.
 */

// ---- 1. Approval by reply -------------------------------------------------------------------------------------

/** The reply's own text: everything before the quoted email (a line starting ">", "On … wrote:", "From:", "-----Original Message"). */
export function replyText(body: string): string {
  const lines = body.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('>') || /^-{2,}\s*original message/i.test(line) || /^_{5,}$/.test(line) || /^from:\s/i.test(line)) break;
    // Gmail's "On Tue, 1 Dec 2026 at 10:00, Name <a@b> wrote:" can wrap over two lines
    if (/^on\s.+/i.test(line) && /wrote:\s*$/i.test(`${line} ${lines[i + 1]?.trim() ?? ''}`)) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

const NEGATIVE = /\b(not|no|don'?t|do not|never|reject(ed)?|declined?|hold|cancel(led)?|wait|query|question|but)\b/i;

/**
 * Whether a reply approves: its first line starts with "Approved" or "Approve" ("Yes, approved", "I approve" too) and says
 * nothing against it. Anything else ("Not approved", "Approved, but…", a question) is left for the approver in the app.
 */
export function isApprovalReply(body: string): boolean {
  const first = replyText(body).split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  if (first.length > 120) return false;
  return /^(yes[\s,.!-]+)?(i\s+)?approved?\b/i.test(first) && !NEGATIVE.test(first);
}

/** The most a rejection reason taken from an email keeps */
const MAX_REASON = 500;

export type ReplyDecision = { kind: 'approve' } | { kind: 'reject'; reason: string } | { kind: 'unclear'; hint: string } | null;

const HINT = 'to approve, reply "Approved"; to send it back, reply "Reject: <your reason>"';

/**
 * What a reply to an approval email asks for. Only its first paragraph counts, so a sign-off or signature after a blank
 * line is not part of a rejection reason.
 *  - "Approved" (see isApprovalReply) approves;
 *  - "Reject" or "Rejected", then ":", "-", "," or a space and a reason, rejects with that reason;
 *  - a bare "Reject", "Rejected?" or a "Not approved" is unclear: nothing changes and the approver is told how to reply;
 *  - anything else (a question, "Approved, but…") is just an email.
 */
export function replyDecision(body: string, reasonOptional = false): ReplyDecision {
  if (isApprovalReply(body)) return { kind: 'approve' };
  const paragraph = (replyText(body).split(/\n\s*\n/)[0] ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
  const reject = paragraph.match(/^(?:i\s+)?reject(?:ed)?\b\s*([:\-\u2013,]?)\s*([\s\S]*)$/i);
  if (reject) {
    const reason = reject[2].trim().slice(0, MAX_REASON);
    if (/^\?/.test(reason)) return { kind: 'unclear', hint: `Not applied: it was not clear whether you meant to reject it; ${HINT}` };
    if (!/[\p{L}\p{N}]/u.test(reason) && reasonOptional) return { kind: 'reject', reason: '' };
    if (!/[\p{L}\p{N}]/u.test(reason)) return { kind: 'unclear', hint: 'Not applied: a rejection needs a reason. Reply "Reject: <your reason>" to send it back' };
    return { kind: 'reject', reason };
  }
  if (/^(?:not|no|don'?t|do not)\b[^.?!]{0,40}\bapprov/i.test(paragraph)) return { kind: 'unclear', hint: `Not applied: it did not say clearly whether to approve or reject; ${HINT}` };
  return null;
}

/** The approval email this replies to (by its In-Reply-To or References header), if it is one. */
async function approvalEmailFor(message: Pick<IEmailMessage, 'inReplyTo' | 'references'>) {
  const ids = [message.inReplyTo, ...(message.references ?? [])].filter((v): v is string => !!v);
  if (!ids.length) return null;
  return EmailMessage.findOne({ direction: 'OUT', event: { $in: ['pr.approval', 'po.approval'] }, messageIdHeader: { $in: ids } }).sort({ sentAt: -1 }).select('event dedupeKey to recipientUserIds links');
}

const authUserOf = (u: { _id: Types.ObjectId; name: string; email: string; role: string; department?: Types.ObjectId | null; vendor?: Types.ObjectId | null; doaLimit?: number }): AuthUser => ({
  id: u._id.toString(),
  name: u.name,
  email: u.email,
  role: u.role as Role,
  department: u.department?.toString(),
  vendor: u.vendor?.toString(),
  doaLimit: u.doaLimit ?? 0,
});

/**
 * Applies an emailed "Approved" to the requisition it answers. Every condition must hold:
 *  - it replies to a PR approval email, for the round and level still waiting (not an older one);
 *  - Gmail verified the sender, and the sender is an active account that the approval email went to;
 *  - that person may take the step (the same checks as the Approve button, budget included).
 * The outcome is kept on the email, so it is applied once and a refusal is visible in the Mailbox.
 */
export async function applyEmailApproval(message: EmailMessageDocument): Promise<IEmailMessage['workflowAction'] | null> {
  if (message.direction !== 'IN' || message.category === 'SPAM' || message.workflowAction) return null;
  const original = await approvalEmailFor(message);
  if (!original?.dedupeKey) return null;
  if (original.event === 'po.approval') return applyPoEmailApproval(message, original);
  const decision = replyDecision(message.bodyText ?? '');
  if (!decision) return null;
  const [, prId, round, level] = original.dedupeKey.split(':');
  if (!Types.ObjectId.isValid(prId)) return null;

  const kind = decision.kind === 'reject' ? ('PR_REJECTION' as const) : ('PR_APPROVAL' as const);
  const refuse = (detail: string, by?: Types.ObjectId | null) => ({ kind, result: 'REFUSED' as const, detail, record: new Types.ObjectId(prId), by: by ?? null, at: new Date() });
  const from = message.from.email.trim().toLowerCase();
  const user = await User.findOne({ email: from, isActive: true }).select('name email role department vendor doaLimit');
  let action: NonNullable<IEmailMessage['workflowAction']>;
  const pr = await PurchaseRequisition.findById(prId);
  const pending = pr?.approvals.find((a) => a.status === APPROVAL_STATUS.PENDING);
  const currentRound = pr ? pr.history.filter((h) => h.action === 'SUBMITTED').length : 0;
  const wentTo = !!user && ((original.recipientUserIds ?? []).some((id) => id.equals(user._id)) || original.to.some((a) => a.email.trim().toLowerCase() === from));

  if (!message.senderVerified) action = refuse('Not applied: Gmail could not verify the sender, so approve in Pulse Save', user?._id);
  else if (!user || !wentTo) action = refuse('Not applied: the reply did not come from the approver this email was sent to', user?._id);
  else if (!pr || pr.status !== PR_STATUS.SUBMITTED || !pending) action = refuse(`Not applied: the requisition is ${pr?.status ?? 'missing'}, not waiting for approval`, user._id);
  else if (String(currentRound) !== round || String(pending.level) !== level) action = refuse('Not applied: this replies to an older approval request (the requisition changed since)', user._id);
  else if (decision.kind === 'unclear') action = refuse(decision.hint, user._id);
  else {
    try {
      if (decision.kind === 'reject') {
        await rejectPrAs(pr, authUserOf(user), decision.reason, 'email');
        action = { kind, result: 'APPLIED', detail: `Rejected ${pr.prNumber} as ${user.name}: ${decision.reason}`, record: pr._id, by: user._id, at: new Date() };
      } else {
        await approvePrAs(pr, authUserOf(user), EMAIL_APPROVAL_REMARK, 'email');
        action = { kind, result: 'APPLIED', detail: `Approved ${pr.prNumber} as ${user.name}`, record: pr._id, by: user._id, at: new Date() };
      }
    } catch (err) {
      action = refuse(`Not applied: ${(err as Error).message}`, user._id);
    }
  }
  // Claimed once: a second sync of the same email changes nothing
  const claimed = await EmailMessage.updateOne({ _id: message._id, workflowAction: { $exists: false } }, { $set: { workflowAction: action } });
  message.workflowAction = action;
  if (claimed.modifiedCount && action.result === 'APPLIED') await notifyRecord('requisition', prId, user!._id.toString());
  // A refused reply from a staff account is answered, so the approver knows to act in Pulse Save
  if (claimed.modifiedCount && action.result === 'REFUSED' && user) await notifyReplyRefused(message._id, prId, user._id, action.detail);
  return action;
}

export const PO_EMAIL_APPROVAL_REMARK = 'Approved via email';
export const PO_EMAIL_REJECTION_REMARK = 'Rejected via email';

/**
 * An emailed "Approved" or "Rejected" on a PO approval email. Strict maker-checker: only the person the waiting level
 * is assigned to now (or, with no one assigned, someone the email went to), never the PO's creator, and only for the
 * request still current (the same level, not since reassigned).
 */
async function applyPoEmailApproval(message: EmailMessageDocument, original: NonNullable<Awaited<ReturnType<typeof approvalEmailFor>>>) {
  const decision = replyDecision(message.bodyText ?? '', true);
  if (!decision) return null;
  const [, poId, level, round] = original.dedupeKey!.split(':');
  if (!Types.ObjectId.isValid(poId)) return null;
  const kind = decision.kind === 'reject' ? ('PO_REJECTION' as const) : ('PO_APPROVAL' as const);
  const refuse = (detail: string, by?: Types.ObjectId | null) => ({ kind, result: 'REFUSED' as const, detail, record: new Types.ObjectId(poId), by: by ?? null, at: new Date() });
  const from = message.from.email.trim().toLowerCase();
  const user = await User.findOne({ email: from, isActive: true }).select('name email role department vendor doaLimit');
  const po = await PurchaseOrder.findById(poId);
  const pending = po?.approvals.find((a) => a.status === APPROVAL_STATUS.PENDING);
  const wentTo = !!user && ((original.recipientUserIds ?? []).some((id) => id.equals(user._id)) || original.to.some((a) => a.email.trim().toLowerCase() === from));
  const sameRequest = !!pending && String(pending.level) === level && (round ? `r${pending.reassignments ?? 0}` === round : !pending.reassignments);
  let action: NonNullable<IEmailMessage['workflowAction']>;

  if (!message.senderVerified) action = refuse('Not applied: Gmail could not verify the sender, so approve in Pulse Save', user?._id);
  else if (user && po?.createdBy.equals(user._id)) action = refuse('Not applied: the PO creator cannot approve or reject their own PO', user._id);
  else if (!user || !wentTo) action = refuse('Not applied: the reply did not come from the approver this email was sent to', user?._id);
  else if (!po || po.status !== PO_STATUS.PENDING_APPROVAL || !pending) action = refuse(`Not applied: the purchase order is ${po?.status ?? 'missing'}, not waiting for approval`, user._id);
  else if (!sameRequest) action = refuse('Not applied: this replies to an older approval request (the PO was reassigned or moved on since)', user._id);
  else if (pending.assignedTo && !pending.assignedTo.equals(user._id)) action = refuse('Not applied: the approval is now assigned to someone else', user._id);
  else if (decision.kind === 'unclear') action = refuse(decision.hint, user._id);
  else {
    try {
      if (decision.kind === 'reject') {
        const remarks = decision.reason ? `${PO_EMAIL_REJECTION_REMARK}: ${decision.reason}` : PO_EMAIL_REJECTION_REMARK;
        await rejectPoAs(po, authUserOf(user), remarks);
        action = { kind, result: 'APPLIED', detail: `Rejected ${po.poNumber} as ${user.name}${decision.reason ? `: ${decision.reason}` : ''}`, record: po._id, by: user._id, at: new Date() };
      } else {
        await approvePoAs(po, authUserOf(user), PO_EMAIL_APPROVAL_REMARK);
        action = { kind, result: 'APPLIED', detail: `Approved ${po.poNumber} as ${user.name}`, record: po._id, by: user._id, at: new Date() };
      }
    } catch (err) {
      action = refuse(`Not applied: ${(err as Error).message}`, user._id);
    }
  }
  const claimed = await EmailMessage.updateOne({ _id: message._id, workflowAction: { $exists: false } }, { $set: { workflowAction: action } });
  message.workflowAction = action;
  if (claimed.modifiedCount) {
    const { AuditLog } = await import('../models/AuditLog');
    await AuditLog.create({ actor: user?._id, actorEmail: from, actorRole: user?.role, module: 'purchase-orders', action: action.result === 'APPLIED' ? (kind === 'PO_APPROVAL' ? 'approve-email' : 'reject-email') : 'email-reply-refused', method: 'EMAIL', path: `/purchase-orders/${poId}/email-reply`, entityId: poId, statusCode: action.result === 'APPLIED' ? 200 : 422, success: action.result === 'APPLIED', remarks: action.detail }).catch(() => undefined);
  }
  if (claimed.modifiedCount && action.result === 'APPLIED') await notifyRecord('purchaseOrder', poId, user!._id.toString());
  if (claimed.modifiedCount && action.result === 'REFUSED' && user) await notifyPoReplyRefused(message._id, poId, user._id, action.detail);
  return action;
}

// ---- 2. PO, GRN and invoice documents -------------------------------------------------------------------------

const DOCUMENT_FILE = /\.(pdf|png|jpe?g|gif|webp|tiff?|heic|docx?|xlsx?|csv)$/i;
const DOCUMENT_MIME = /^(application\/pdf|image\/|application\/(msword|vnd\.openxmlformats|vnd\.ms-excel))/i;
const isDocumentFile = (a: { filename: string; mimeType: string }) => DOCUMENT_FILE.test(a.filename) || DOCUMENT_MIME.test(a.mimeType);

const WORDS: Record<DocumentType, RegExp> = {
  INVOICE: /\b(tax\s+invoice|final\s+invoice|invoice|bill\s+(no|number))\b|\binv[-_\s#]?\d/i,
  GRN: /\b(g\.?r\.?n|goods\s+rece(i|ie)pt(\s+note)?|material\s+receipt|receiving\s+report|m\.?r\.?n)\b/i,
  // A bare PO number ("PO-2026-00001") is a reference, not a word naming the document: it does not count here
  PO: /\b(purchase\s+order|p\.?o\.?\s*(no|number|#))\b/i,
};

/** Which documents the words of an email name: the subject decides first, then the attachments' names. */
function namedTypes(subject: string, filenames: string[]): DocumentType[] {
  const inSubject = DOCUMENT_TYPES.filter((t) => WORDS[t].test(subject));
  if (inSubject.length) return inSubject;
  return DOCUMENT_TYPES.filter((t) => filenames.some((f) => WORDS[t].test(f.replace(/[_.]/g, ' '))));
}

/** A cancelled or rejected PO takes no documents; one also closed takes none without its number */
const DEAD_PO: string[] = [PO_STATUS.CANCELLED, PO_STATUS.REJECTED];
const FINISHED_PO: string[] = [...DEAD_PO, PO_STATUS.CLOSED, PO_STATUS.SHORT_CLOSED];
/** Not a final invoice */
const NOT_FINAL = /\b(pro\s*-?\s*forma|quotation|quote|estimate)\b/i;

interface Sender {
  kind: 'VENDOR' | 'STORE' | 'INTERNAL' | null;
  vendor?: Types.ObjectId | null;
}

/** Who sent it, for documents: a vendor (theirs is the invoice), the Store (the GRN) or other staff (the PO). */
async function senderOf(email: string): Promise<Sender> {
  const address = email.trim().toLowerCase();
  const known = (await loadSettings()).knownAddresses.find((a) => a.active && a.email === address);
  if (known?.category === 'VENDOR' && known.vendor) return { kind: 'VENDOR', vendor: known.vendor };
  if (known?.category === 'INTERNAL') return { kind: 'INTERNAL' };
  const vendor = await Vendor.findOne({ email: address }).select('_id');
  if (vendor) return { kind: 'VENDOR', vendor: vendor._id };
  const user = await User.findOne({ email: address, isActive: true }).select('role vendor');
  if (!user) return { kind: null };
  if (user.role === ROLES.VENDOR) return user.vendor ? { kind: 'VENDOR', vendor: user.vendor } : { kind: null };
  return { kind: user.role === ROLES.STORE ? 'STORE' : 'INTERNAL' };
}

/** Every address a vendor is known by: its own, its users', and the Admin's list. */
async function vendorAddresses(vendorId: Types.ObjectId): Promise<Set<string>> {
  const [vendor, users, settings] = await Promise.all([Vendor.findById(vendorId).select('email'), User.find({ vendor: vendorId }).select('email'), loadSettings()]);
  const known = settings.knownAddresses.filter((a) => a.active && a.vendor && a.vendor.equals(vendorId)).map((a) => a.email);
  return new Set([vendor?.email, ...users.map((u) => u.email), ...known].filter((e): e is string => !!e).map((e) => e.trim().toLowerCase()));
}

const recipientsOf = (m: Pick<IEmailMessage, 'to' | 'cc'>) => [...m.to, ...m.cc].map((a) => a.email.trim().toLowerCase());

/** The purchase orders the document numbers in an email point to (a PR, RFQ, PO, GRN or invoice number all lead to one). */
async function numberedOrders(texts: string[]): Promise<Set<string> & { explicit?: boolean }> {
  // A PO named outright (its number, or a GRN or invoice of it) wins: a PR or RFQ number only finds a PO when no PO
  // is named, so a document's PR reference that points at another PO never overrides its own PO number.
  const explicit = new Set<string>();
  const derived = new Set<string>();
  const numbers = [...new Set(texts.flatMap((t) => documentNumbers(t)))].slice(0, 10);
  for (const number of numbers) {
    const doc = await resolveDocument(number);
    if (!doc) continue;
    if (doc.kind === 'purchaseRequisition' || doc.kind === 'rfq') {
      // Only an order still open for documents: not a dead or closed one
      const po = await PurchaseOrder.findOne({ ...(doc.kind === 'rfq' ? { rfq: doc.id } : { requisitions: doc.id }), status: { $nin: [...DEAD_PO, PO_STATUS.CLOSED] } }).select('_id');
      if (po) derived.add(po._id.toString());
    } else if (doc.links.purchaseOrder) explicit.add(doc.links.purchaseOrder.toString());
  }
  return explicit.size ? Object.assign(explicit, { explicit: true }) : derived;
}

/** Open POs that do not have this document yet */
async function waitingFor(type: DocumentType, filter: Record<string, unknown>): Promise<PurchaseOrderDocument[]> {
  const pos = await PurchaseOrder.find({ ...filter, status: { $nin: FINISHED_PO } }).sort({ createdAt: -1 }).limit(50);
  if (!pos.length) return [];
  const have = new Set((await EmailMessage.find({ 'document.purchaseOrder': { $in: pos.map((p) => p._id) }, 'document.type': type }).distinct('document.purchaseOrder')).map(String));
  return pos.filter((p) => !have.has(p._id.toString()));
}

export interface DocumentDecision {
  type: DocumentType;
  purchaseOrder: Types.ObjectId;
}

/**
 * Which document an email carries and which PO it belongs to, or null when that is not certain:
 *  - it must come from a sender Gmail verified, outside Spam, with a PDF, image, Word or Excel file attached;
 *  - the type is named in the subject or a file name, and must suit the sender: the final invoice from the PO's own
 *    vendor, the GRN from the Store (or an address the Admin listed as internal), the PO from staff or the PO system,
 *    sent to that PO's vendor;
 *  - the PO is the one its document numbers (PR, RFQ, PO, GRN or invoice number, in the subject, file names or the
 *    reply's text) point to, or the link already made. Without a number, the only open PO of that vendor still waiting
 *    for this document. Two different POs, or none, and nothing is attached.
 */
export async function decideDocument(message: EmailMessageDocument, hint?: OcrHint, why?: string[]): Promise<DocumentDecision | null> {
  // Why it was not filed, for the "Needs linking" note (only when asked)
  const no = (reason: string) => {
    why?.push(reason);
    return null;
  };
  if (message.direction !== 'IN' || message.category === 'SPAM') return null;
  if (!message.senderVerified) return no('Gmail could not verify the sender');
  const files = message.attachments.filter(isDocumentFile);
  if (!files.length) return null;
  const sender = await senderOf(message.from.email);
  if (!sender.kind) return no('The sender is not a Pulse Save user, vendor or known address (add it under Admin, known addresses)');
  // What OCR read (when sure) stands in for words the subject and file names did not have
  const fromWords = namedTypes(message.subject, files.map((f) => f.filename));
  const named = fromWords.length || !hint?.type ? fromWords : [hint.type];
  // Each sender sends one kind: a vendor the invoice, the Store the GRN, other staff the PO
  const fits: Record<NonNullable<Sender['kind']>, DocumentType> = { VENDOR: 'INVOICE', STORE: 'GRN', INTERNAL: 'PO' };
  let type: DocumentType | undefined = named.length === 1 ? named[0] : named.find((t) => t === fits[sender.kind!]);
  // Staff other than the Store may forward a GRN too, when the words say so plainly
  if (!type && sender.kind === 'INTERNAL' && named.length === 1 && named[0] === 'GRN') type = 'GRN';
  if (!type) return no('It does not say which document it is (PO, GRN or invoice)');
  if (type === 'INVOICE' && (sender.kind !== 'VENDOR' || NOT_FINAL.test(message.subject))) return no('Only the vendor sends a final invoice (not a pro-forma or quote)');
  if (type === 'GRN' && sender.kind === 'VENDOR') return no('A GRN comes from the hospital, not the vendor');
  // A PO from the Store or the vendor counts only when it names the PO outright (checked once the numbers are read)

  const texts = [message.subject, ...files.map((f) => f.filename), replyText(message.bodyText ?? '').slice(0, 5000)];
  const orders = await numberedOrders(texts);
  if (message.links?.purchaseOrder) orders.add(message.links.purchaseOrder.toString());
  // The numbers OCR read count only when the email itself names no PO: a misread never overrides or conflicts with it
  // ...and only numbers that exist (numberedOrders resolves real records only) on this vendor's own orders
  if (!orders.size && hint?.texts.length) {
    for (const id of await numberedOrders(hint.texts)) {
      if (sender.vendor && !(await PurchaseOrder.exists({ _id: id, vendor: sender.vendor }))) continue;
      orders.add(id);
    }
  }
  // Named outright (its own number, or in the subject or body), not found from a PR, RFQ or an earlier thread
  const poNamed = !!orders.explicit || (!!hint?.texts.length && !!(await numberedOrders(hint.texts)).explicit);
  if (type === 'PO' && sender.kind !== 'INTERNAL' && !poNamed) return no(`A PO from ${sender.kind === 'STORE' ? 'the Store' : 'the vendor'} is filed only when it names the PO number`);
  let po: PurchaseOrderDocument | null = null;
  if (orders.size > 1) return no('It names more than one purchase order, or a different one from the thread it was sent in');
  if (orders.size === 1) po = await PurchaseOrder.findOne({ _id: [...orders][0], status: { $nin: DEAD_PO } });
  else if (type === 'INVOICE') {
    const open = await waitingFor('INVOICE', { vendor: sender.vendor });
    po = open.length === 1 ? open[0] : null;
  } else if (type === 'PO') {
    // The PO goes to its vendor: the vendor among the recipients with exactly one awarded order waiting for it
    const to = new Set(recipientsOf(message));
    const candidates: PurchaseOrderDocument[] = [];
    for (const candidate of await waitingFor('PO', {})) {
      const addresses = await vendorAddresses(candidate.vendor);
      if ([...addresses].some((a) => to.has(a))) candidates.push(candidate);
    }
    po = candidates.length === 1 ? candidates[0] : null;
  } else {
    // A GRN without a number: the only order waiting for one whose vendor is named, or whose requester it was sent to
    const text = `${message.subject}\n${replyText(message.bodyText ?? '').slice(0, 5000)}`.toLowerCase();
    const to = new Set(recipientsOf(message));
    const candidates: PurchaseOrderDocument[] = [];
    for (const candidate of await waitingFor('GRN', {})) {
      const vendor = await Vendor.findById(candidate.vendor).select('companyName');
      const vendorNamed = !!vendor?.companyName && vendor.companyName.trim().length >= 3 && text.includes(vendor.companyName.trim().toLowerCase());
      const requesters = await PurchaseRequisition.find({ _id: { $in: candidate.requisitions } }).populate<{ requester: { email: string } }>('requester', 'email');
      const sentToRequester = requesters.some((r) => r.requester?.email && to.has(r.requester.email.toLowerCase()));
      if (vendorNamed || sentToRequester) candidates.push(candidate);
    }
    po = candidates.length === 1 ? candidates[0] : null;
  }
  if (!po) return no('No open purchase order could be found for it');

  // The sender must belong on this order
  if (type === 'INVOICE' && !(sender.vendor && po.vendor.equals(sender.vendor))) return no('The invoice is not from this PO\u2019s vendor');
  if (type === 'PO') {
    // The PO's own vendor: a reference copy of its PO, only when it names it (nothing about the PO changes)
    if (sender.kind === 'VENDOR') {
      if (!sender.vendor || !po.vendor.equals(sender.vendor)) return no('The PO belongs to another vendor');
    } else if (!poNamed) {
      // Staff or the Store naming the PO outright need not copy the vendor; otherwise the vendor must be on it
      const addresses = await vendorAddresses(po.vendor);
      if (!recipientsOf(message).some((a) => addresses.has(a))) return no('The PO\u2019s vendor is not in To or Cc, and no PO number was found on it');
    }
  }
  // An email already linked to another order or vendor is not moved
  if (message.links?.purchaseOrder && !message.links.purchaseOrder.equals(po._id)) return no('It is linked to another purchase order (sent in that PO\u2019s thread)');
  if (message.links?.vendor && !message.links.vendor.equals(po.vendor)) return no('It is linked to another vendor');
  return { type, purchaseOrder: po._id };
}

/** Attaches an email's document to its PO (links included) and updates the PO's set. A person's choice is never changed. */
export async function captureDocument(message: EmailMessageDocument): Promise<DocumentDecision | null> {
  if (message.document?.source === 'manual') return null;
  if (message.document?.purchaseOrder) return { type: message.document.type as DocumentType, purchaseOrder: message.document.purchaseOrder };
  // Zero-cost first (subject, file names, numbers); only when that is not enough is the attachment read
  let decision = await decideDocument(message);
  let via: 'ocr' | undefined;
  if (!decision) {
    const hint = await ocrHint(message);
    decision = hint ? await decideDocument(message, hint) : null;
    if (decision) via = 'ocr';
  }
  if (!decision) return null;
  const po = await PurchaseOrder.findById(decision.purchaseOrder).select('vendor rfq requisitions');
  if (!po) return null;
  const set: Record<string, unknown> = { document: { type: decision.type, purchaseOrder: po._id, source: 'auto', at: new Date(), by: null, ...(via && { via }) } };
  // Only empty links are filled: anything already linked stays as it is
  const fill = { purchaseOrder: po._id, vendor: po.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null };
  for (const [field, value] of Object.entries(fill)) if (value && !message.links?.[field as keyof typeof fill]) set[`links.${field}`] = value;
  if (!message.matchMethod) set.matchMethod = 'subject';
  // The category follows the document, unless a person chose it (a PO has no category of its own)
  const category = decision.type === 'INVOICE' ? 'INVOICE' : decision.type === 'GRN' ? 'DELIVERY' : undefined;
  if (category && message.category !== category && message.categorySource !== 'manual') Object.assign(set, { category, categorySource: 'rules' });
  const done = await EmailMessage.updateOne({ _id: message._id, $or: [{ document: { $exists: false } }, { document: null }] }, { $set: set, $pull: { suggestions: { id: po._id } } });
  if (!done.modifiedCount) return null;
  await refreshDocumentSet(po._id);
  // A GRN placed by its words is read once now, so its quantities are on record for the Store (never read twice)
  if (decision.type === 'GRN' && !message.ocrAt) await ocrHint(message, { expect: { type: 'GRN', purchaseOrder: po._id } }).catch(() => null);
  // Read by OCR before it was placed (OCR decided it): accepted on its own when every check is clean
  if (decision.type === 'INVOICE') await autoAccept(message._id);
  return decision;
}

// ---- OCR of an attachment, when the words were not enough ------------------------------------------------------

export interface OcrHint {
  type?: DocumentType;
  texts: string[];
}

const OCR_TIMEOUT_MS = 12_000;
/** At most this many attachments are read a minute, so a burst of mail cannot hold up the sync or run up costs */
const OCR_PER_MINUTE = 4;
let ocrWindow: number[] = [];
/** Clears the per-minute count (tests read many attachments back to back) */
export function resetOcrRateLimit() {
  ocrWindow = [];
}
/** A failed read is tried at most this many times in all */
export const OCR_MAX_ATTEMPTS = 3;
/** A read is not started with less time than this left before a deadline */
const OCR_MIN_READ_MS = 6_000;
const MIME_BY_EXT: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const OCR_CATEGORY: Partial<Record<string, IEmailMessage['category']>> = { INVOICE: 'INVOICE', GRN: 'DELIVERY', QUOTE: 'RFQ_QUOTE' };

/**
 * Reads an email's first PDF or image with OCR (once per email) and keeps what it found. Its type and our reference
 * numbers count only when OCR is sure ("high"); the category is set too, unless a person set it by hand.
 * Returns null on any failure: the email simply waits for a person, as before. A failed read is tried again later
 * (at most OCR_MAX_ATTEMPTS in all) and its reason kept; a file over the size limit is not tried, only noted.
 * With a deadline it starts only if a whole read fits, and never waits past it.
 */
export async function ocrHint(message: EmailMessageDocument, opts: { deadline?: number; expect?: { type?: DocumentType; purchaseOrder?: Types.ObjectId } } = {}): Promise<OcrHint | null> {
  if (message.direction !== 'IN' || message.category === 'SPAM' || !message.senderVerified || message.ocrAt) return null;
  if (message.senderType !== 'VENDOR' && message.senderType !== 'INTERNAL') return null;
  if ((message.ocrAttempts ?? 0) >= OCR_MAX_ATTEMPTS || !ocrConfigured()) return null;
  const file = pickOcrAttachment(message);
  if (!file) return null;
  if (file === 'too_large') {
    await EmailMessage.updateOne({ _id: message._id, ocrAt: { $exists: false } }, { $set: { ocrAt: new Date(), ocrError: 'too_large' } });
    return null;
  }
  const timeoutMs = opts.deadline === undefined ? OCR_TIMEOUT_MS : Math.min(OCR_TIMEOUT_MS, opts.deadline - Date.now() - 500);
  if (timeoutMs < OCR_MIN_READ_MS) return null;
  const now = Date.now();
  ocrWindow = ocrWindow.filter((t) => now - t < 60_000);
  if (ocrWindow.length >= OCR_PER_MINUTE) return null;
  ocrWindow.push(now);
  // Claimed first, so the same email is never read twice, even by two syncs at once
  const claimed = await EmailMessage.updateOne({ _id: message._id, ocrAt: { $exists: false } }, { $set: { ocrAt: new Date() } });
  if (!claimed.modifiedCount) return null;
  let result: OcrResult;
  let stage: 'download_failed' | 'read' = 'download_failed';
  try {
    const data = file.driveFileId ? (await readDriveFile(file.driveFileId)).data : await gateway().getAttachment(await accessTokenFor('gmail'), message.gmailId!, file.gmailAttachmentId!);
    stage = 'read';
    const mime = OCR_MIME_TYPES.includes(file.mimeType) ? file.mimeType : MIME_BY_EXT[file.filename.split('.').pop()!.toLowerCase()];
    // The PO the email is linked to (and its items), to help match the lines; what is printed still wins
    const poId = opts.expect?.purchaseOrder ?? message.document?.purchaseOrder ?? message.links?.purchaseOrder;
    const expected = poId ? await PurchaseOrder.findById(poId).select('poNumber items.title items.description') : null;
    const context: OcrContext = {
      expectedType: opts.expect?.type ?? message.document?.type,
      poNumber: expected?.poNumber,
      items: expected?.items.map((i) => i.title || i.description).filter(Boolean),
    };
    result = await readDocument(data, mime, timeoutMs, context);
  } catch (err) {
    const e = err as { message?: string; code?: string; name?: string };
    const reason = stage === 'download_failed' ? 'download_failed' : e.code === 'ECONNABORTED' || /timeout/i.test(e.message ?? '') ? 'timeout' : 'ocr_failed';
    console.warn(`[mail] attachment not read (${reason})`);
    // Released for another try unless that was the last one; the reason is kept for the card either way
    const attempts = (message.ocrAttempts ?? 0) + 1;
    message.ocrAttempts = attempts;
    await EmailMessage.updateOne(
      { _id: message._id },
      { $set: { ocrAttempts: attempts, ocrError: reason }, ...(attempts < OCR_MAX_ATTEMPTS && { $unset: { ocrAt: '' } }) },
    );
    return null;
  }
  const sure = result.documentType.confidence === 'high';
  // The document's own number first when it is a PO number (a PO's "PO NUMBER"), then the references it names
  const ownPo = result.documentNumber.confidence !== 'low' && result.documentNumber.value && /^PO-\d{4}-\d{5}$/i.test(result.documentNumber.value.trim()) ? [result.documentNumber.value.trim().toUpperCase()] : [];
  const refs = [...ownPo, ...result.referenceIds.filter((r) => r.confidence === 'high').map((r) => r.value)];
  const set: Record<string, unknown> = {
    ocr: {
      documentType: result.documentType.value,
      confidence: result.documentType.confidence,
      documentNumber: result.documentNumber.value,
      referenceIds: result.referenceIds.map((r) => r.value),
      vendorName: result.vendorName.value,
      grandTotal: result.grandTotal.value,
      documentDate: result.documentDate.value,
      boxes: result.boxes.confidence !== 'low' ? result.boxes.value : null,
      lines: result.lineItems.filter((l) => l.quantity.value !== null).slice(0, 100).map((l) => ({ name: l.name.value, quantity: l.quantity.value, confidence: l.quantity.confidence })),
      filename: file.filename,
      at: new Date(),
    },
  };
  const category = sure ? OCR_CATEGORY[result.documentType.value] : undefined;
  // The document itself is better evidence than the email's words, but a person's choice stands
  if (category && message.category !== category && message.categorySource !== 'manual') Object.assign(set, { category, categorySource: 'gemini' });
  await EmailMessage.updateOne({ _id: message._id }, { $set: set, $unset: { ocrError: '' } });
  if (set.category) message.category = category!;
  // An emailed invoice already on a PO: accepted on its own when every check is clean
  if (message.document?.type === 'INVOICE' && message.document.purchaseOrder) await autoAccept(message._id);
  const type = sure && (DOCUMENT_TYPES as readonly string[]).includes(result.documentType.value) ? (result.documentType.value as DocumentType) : undefined;
  return type || refs.length ? { type, texts: refs } : null;
}

/** Accepts an emailed invoice on its own when OCR's read of it is clean (loaded when needed: it creates invoices) */
const autoAccept = (id: Types.ObjectId) =>
  import('./invoiceReview.service').then((m) => m.autoAcceptEmailedInvoice(id)).catch((err) => {
    console.warn(`[mail] emailed invoice not checked (${(err as Error).name})`);
    return false;
  });

const RECHECK_DAYS = 30;

/**
 * The attachment to read: one named as an invoice ("invoice", "inv") first, else the largest readable PDF or image
 * under the size limit. "too_large" when the only readable files are over it; null when there is none at all.
 */
function pickOcrAttachment(message: EmailMessageDocument) {
  const readable = message.attachments.filter((a) => {
    const mime = OCR_MIME_TYPES.includes(a.mimeType) ? a.mimeType : MIME_BY_EXT[a.filename.split('.').pop()?.toLowerCase() ?? ''];
    return !!mime && (!!a.driveFileId || !!a.gmailAttachmentId);
  });
  const fits = readable.filter((a) => a.size <= MAX_UPLOAD_BYTES).sort((x, y) => y.size - x.size);
  if (!fits.length) return readable.length ? ('too_large' as const) : null;
  return fits.find((a) => /inv/i.test(a.filename)) ?? fits[0];
}

/**
 * Invoices emailed in and linked to a PO, from the last 30 days, that OCR has not read yet (or failed fewer than
 * three times): read newest first, a few per sync, only while a whole read still fits before the deadline.
 */
export async function backfillInvoiceOcr(opts: { limit: number; deadline: number }): Promise<number> {
  if (!ocrConfigured()) return 0;
  const waiting = await EmailMessage.find({
    direction: 'IN',
    'document.type': 'INVOICE',
    'document.purchaseOrder': { $ne: null },
    ocr: { $exists: false },
    ocrAt: { $exists: false },
    $or: [{ ocrAttempts: { $exists: false } }, { ocrAttempts: { $lt: OCR_MAX_ATTEMPTS } }],
    receivedAt: { $gte: new Date(Date.now() - RECHECK_DAYS * 24 * 3600_000) },
  })
    .sort({ receivedAt: -1 })
    .limit(opts.limit);
  let read = 0;
  for (const message of waiting) {
    if (opts.deadline - Date.now() < OCR_MIN_READ_MS + 500) break;
    if (await ocrHint(message, { deadline: opts.deadline }).catch(() => null)) read++;
  }
  return read;
}

/**
 * The daily retry for "Needs linking" mail whose attachment was never read (OCR busy, rate-limited or failing when it
 * arrived): read again, three tries at most in all, and matched and filed as usual if a PO or PR turns up.
 */
export async function retryNeedsLinkingOcr(opts: { limit: number; deadline: number }): Promise<number> {
  if (!ocrConfigured()) return 0;
  let read = 0;
  const unread = await EmailMessage.find({
    direction: 'IN',
    needsLinking: true,
    ocrAt: { $exists: false },
    $or: [{ ocrAttempts: { $exists: false } }, { ocrAttempts: { $lt: OCR_MAX_ATTEMPTS } }],
    receivedAt: { $gte: new Date(Date.now() - RECHECK_DAYS * 24 * 3600_000) },
  })
    .sort({ receivedAt: -1 })
    .limit(opts.limit);
  for (const message of unread) {
    if (opts.deadline - Date.now() < OCR_MIN_READ_MS + 500) break;
    await captureDocument(message).catch(() => null);
    if ((await linkFromAttachments(message).catch(() => null)) !== 'needs_linking') read++;
  }
  return read;
}

/**
 * Emails whose document could not be placed because their PR or RFQ had no PO yet (a PO emailed before the award was
 * saved, say) are looked at again once it has one: for one PO when it is created, or a few at a time on each sync.
 * Each email is looked at again once; the same rules apply, so nothing is attached that would not have been.
 */
export async function recheckWaitingDocuments(opts: { poId?: Types.ObjectId; limit?: number } = {}): Promise<number> {
  const filter: Record<string, unknown> = {
    direction: 'IN',
    category: { $ne: 'SPAM' },
    senderVerified: true,
    $and: [{ $or: [{ document: { $exists: false } }, { document: null }] }],
    documentRecheckedAt: { $exists: false },
    'attachments.0': { $exists: true },
    receivedAt: { $gte: new Date(Date.now() - RECHECK_DAYS * 24 * 3600_000) },
  };
  if (opts.poId) {
    const po = await PurchaseOrder.findById(opts.poId).select('rfq requisitions');
    if (!po) return 0;
    (filter.$and as unknown[]).push({ $or: [{ 'links.purchaseRequisition': { $in: po.requisitions } }, { 'links.rfq': po.rfq }] });
  } else {
    const ordered = await PurchaseRequisition.find({ purchaseOrder: { $ne: null }, updatedAt: { $gte: new Date(Date.now() - RECHECK_DAYS * 24 * 3600_000) } }).distinct('_id');
    if (!ordered.length) return 0;
    filter['links.purchaseRequisition'] = { $in: ordered };
  }
  const waiting = await EmailMessage.find(filter).sort({ receivedAt: -1 }).limit(opts.limit ?? 20);
  let placed = 0;
  for (const message of waiting) {
    await EmailMessage.updateOne({ _id: message._id }, { $set: { documentRecheckedAt: new Date() } });
    try {
      if (await captureDocument(message)) placed++;
    } catch (err) {
      console.warn(`[mail] document recheck failed (${(err as Error).name})`);
    }
  }
  return placed;
}

/** Sets a document by hand (Procurement or Finance): a type and the PO, or NONE to say the email is not one. */
export async function setDocument(message: EmailMessageDocument, type: DocumentType | 'NONE' | null, purchaseOrder: Types.ObjectId | null, by: string) {
  const before = message.document?.purchaseOrder ?? null;
  if (type === null) await EmailMessage.updateOne({ _id: message._id }, { $unset: { document: '' } });
  else {
    await EmailMessage.updateOne(
      { _id: message._id },
      { $set: { document: { type, purchaseOrder: type === 'NONE' ? null : purchaseOrder, source: 'manual', at: new Date(), by: new Types.ObjectId(by) }, ...(type !== 'NONE' && purchaseOrder && !message.links?.purchaseOrder && { 'links.purchaseOrder': purchaseOrder }) } },
    );
  }
  if (before) await refreshDocumentSet(before);
  if (purchaseOrder && (!before || !before.equals(purchaseOrder))) await refreshDocumentSet(purchaseOrder);
}

export interface DocumentSet {
  PO: EmailMessageDocument[];
  GRN: EmailMessageDocument[];
  INVOICE: EmailMessageDocument[];
}

/** The documents attached to a PO, newest first, by type */
export async function documentSet(poId: Types.ObjectId): Promise<DocumentSet> {
  const rows = await EmailMessage.find({ 'document.purchaseOrder': poId, 'document.type': { $in: DOCUMENT_TYPES } }).sort({ receivedAt: -1 }).limit(60);
  return { PO: rows.filter((r) => r.document?.type === 'PO'), GRN: rows.filter((r) => r.document?.type === 'GRN'), INVOICE: rows.filter((r) => r.document?.type === 'INVOICE') };
}

/**
 * Flags the PO for Finance once its PO, GRN and invoice documents are all attached (and emails Finance once), or
 * clears the flag if one was taken off before Finance verified it.
 */
export async function refreshDocumentSet(poId: Types.ObjectId): Promise<boolean> {
  // Ready for Finance only once the Store has posted a GRN in the portal (an emailed GRN is a raw file, not yet
  // inspected or accepted), with the PO on record and a portal invoice not rejected: an emailed invoice counts only
  // once its buyer accepts it, which creates that portal invoice.
  const [grn, invoice] = await Promise.all([GoodsReceipt.exists({ purchaseOrder: poId }), Invoice.exists({ purchaseOrder: poId, status: { $ne: INVOICE_STATUS.REJECTED } })]);
  const complete = !!grn && !!invoice;
  if (complete) {
    const flagged = await PurchaseOrder.updateOne({ _id: poId, 'documentReview.readyAt': { $exists: false } }, { $set: { 'documentReview.readyAt': new Date() } });
    if (flagged.modifiedCount) await notifyRecord('purchaseOrder', poId.toString());
  } else {
    await PurchaseOrder.updateOne({ _id: poId, 'documentReview.readyAt': { $exists: true }, 'documentReview.verifiedAt': { $exists: false } }, { $unset: { 'documentReview.readyAt': '' } });
  }
  return complete;
}

/** Runs after an email is saved. Never throws: the sync must go on whatever happens here. */
export async function afterImport(message: EmailMessageDocument): Promise<void> {
  try {
    await applyEmailApproval(message);
  } catch (err) {
    console.warn(`[mail] approval reply not applied (${(err as Error).name})`);
  }
  try {
    await captureDocument(message);
  } catch (err) {
    console.warn(`[mail] document not attached (${(err as Error).name})`);
  }
  try {
    await linkFromAttachments(message);
  } catch (err) {
    console.warn(`[mail] attachment reference not read (${(err as Error).name})`);
  }
}

// ---- 3. No PO or PR in the words: the attachment's own reference, else a person links it ------------------------

const ORDER_NUMBER = /\b(PO|PR)-\d{4}-\d{5}\b/gi;
const orderNumbers = (text: string) => [...new Set([...text.matchAll(ORDER_NUMBER)].map((m) => m[0].toUpperCase()))].slice(0, 10);
const MAX_PDF_STREAMS = 200;

/**
 * The text of a PDF, roughly: what its text operators show, from plain and Flate-compressed content streams.
 * A number split by kerning ("[(PO-2026-)-20(00001)] TJ") is joined again. Fonts with custom encodings give nothing:
 * those are left to OCR. Never throws.
 */
export function pdfText(data: Buffer): string {
  const raw = data.toString('latin1');
  const contents = [raw];
  let streams = 0;
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    if (++streams > MAX_PDF_STREAMS) break;
    try {
      contents.push(inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'));
    } catch {
      /* not compressed, or not Flate: the raw text above already has it */
    }
  }
  const literal = /\(((?:[^()\\]|\\.)*)\)/g;
  return contents
    .map((c) =>
      [...c.matchAll(/\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^()\\]|\\.)*)\)\s*Tj/g)]
        .map((m) => (m[1] !== undefined ? [...m[1].matchAll(literal)].map((x) => x[1]).join('') : m[2]))
        .join(' '),
    )
    .join('\n')
    .replace(/\\([()\\])/g, '$1');
}

/** A PO or PR number that exists and that this sender may send about: staff any, a vendor only its own POs */
async function trustedOrder(numbers: string[], sender: Sender) {
  // PO numbers before PR numbers: a document's own PO wins over the PR it mentions
  for (const number of [...numbers].sort((a, b) => Number(b.startsWith('PO-')) - Number(a.startsWith('PO-')))) {
    const doc = await resolveDocument(number);
    if (!doc || (doc.kind !== 'purchaseOrder' && doc.kind !== 'purchaseRequisition')) continue;
    if (sender.kind === 'VENDOR' && !(doc.kind === 'purchaseOrder' && sender.vendor && doc.vendor?.equals(sender.vendor))) continue;
    if (!sender.kind) continue;
    return doc;
  }
  return null;
}

/**
 * Incoming mail with a document attached but no PO or PR found in its subject or body: the PDF's text is searched
 * for a PO-/PR- number first (free), then OCR's reading of the attachment (rate-limited; any failure just skips it).
 * A real, trusted number links it ("attachment") and the usual document rules run. Otherwise it is flagged
 * "Needs linking" for Procurement, never silently dropped.
 */
export async function linkFromAttachments(message: EmailMessageDocument): Promise<'linked' | 'needs_linking' | null> {
  const fresh = await EmailMessage.findById(message._id);
  if (!fresh || fresh.direction !== 'IN' || fresh.category === 'SPAM') return null;
  if (fresh.links?.purchaseOrder) return flagIfUnfiled(fresh._id);
  if (fresh.links?.purchaseRequisition) {
    if (fresh.needsLinking) await EmailMessage.updateOne({ _id: fresh._id }, { $set: { needsLinking: false }, $unset: { needsLinkingReason: '' } });
    return null;
  }
  const files = fresh.attachments.filter(isDocumentFile);
  if (!files.length) return null;
  let doc: Awaited<ReturnType<typeof trustedOrder>> = null;
  if (fresh.senderVerified) {
    const sender = await senderOf(fresh.from.email);
    for (const f of files.filter((a) => /pdf/i.test(a.mimeType) || /\.pdf$/i.test(a.filename)).slice(0, 3)) {
      if (doc || f.size > MAX_UPLOAD_BYTES || (!f.driveFileId && !f.gmailAttachmentId)) continue;
      try {
        const data = f.driveFileId ? (await readDriveFile(f.driveFileId)).data : await gateway().getAttachment(await accessTokenFor('gmail'), fresh.gmailId!, f.gmailAttachmentId!);
        doc = await trustedOrder(orderNumbers(pdfText(data)), sender);
      } catch {
        /* unreadable now: OCR or a person instead */
      }
    }
    if (!doc) {
      // OCR's reading (one read per email, shared with the document rules), only the PO/PR numbers it found
      if (!fresh.ocrAt) await ocrHint(fresh).catch(() => null);
      const read = await EmailMessage.findById(fresh._id).select('ocr');
      doc = await trustedOrder(orderNumbers([read?.ocr?.documentNumber ?? '', ...(read?.ocr?.referenceIds ?? [])].join(' ')), sender);
    }
  }
  if (!doc) {
    await EmailMessage.updateOne({ _id: fresh._id }, { $set: { needsLinking: true, needsLinkingReason: 'No PO or PR number was found in the subject, body or attachment' } });
    return 'needs_linking';
  }
  const set: Record<string, unknown> = { matchMethod: 'attachment', needsLinking: false };
  for (const [field, value] of Object.entries(doc.links)) if (value && !fresh.links?.[field as keyof typeof fresh.links]) set[`links.${field}`] = value;
  await EmailMessage.updateOne({ _id: fresh._id }, { $set: set, $pull: { suggestions: { id: doc.id } } });
  const linked = await EmailMessage.findById(fresh._id);
  if (linked && !linked.document) await captureDocument(linked).catch(() => null);
  return (await flagIfUnfiled(fresh._id)) ?? 'linked';
}

/**
 * An email on a PO with a document attached that could not be filed (the vendor not copied, a sender who may not send
 * it, another PO's thread…): flagged "Needs linking" with the reason, never silently left. Cleared once it is filed.
 */
const UNFILED_FLAGGED = /vendor is not in To or Cc|is filed only when it names|belongs to another vendor|more than one purchase order|linked to another (purchase order|vendor)/;

async function flagIfUnfiled(id: Types.ObjectId): Promise<'needs_linking' | null> {
  const m = await EmailMessage.findById(id);
  if (!m?.links?.purchaseOrder || !m.attachments.some(isDocumentFile)) return null;
  if (m.document) {
    if (m.needsLinking) await EmailMessage.updateOne({ _id: id }, { $set: { needsLinking: false }, $unset: { needsLinkingReason: '' } });
    return null;
  }
  // The same decision the filing made, with what OCR read, to say why
  const why: string[] = [];
  const ownPo = m.ocr?.documentNumber && /^PO-\d{4}-\d{5}$/i.test(m.ocr.documentNumber.trim()) ? [m.ocr.documentNumber.trim().toUpperCase()] : [];
  const read = m.ocr ? { type: m.ocr.confidence === 'high' && (DOCUMENT_TYPES as readonly string[]).includes(m.ocr.documentType ?? '') ? (m.ocr.documentType as DocumentType) : undefined, texts: [...ownPo, ...(m.ocr.referenceIds ?? [])] } : undefined;
  if (await decideDocument(m, read, why)) return null;
  // Only the cases a person must sort out: the vendor not copied, a sender who may not send it unnamed, another PO or vendor
  if (!why[0] || !UNFILED_FLAGGED.test(why[0])) return null;
  const reason = `Linked to its PO, but the document was not filed: ${why[0]}. Set its document type here to file it.`;
  await EmailMessage.updateOne({ _id: id }, { $set: { needsLinking: true, needsLinkingReason: reason } });
  return 'needs_linking';
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { waitUntil } from '@vercel/functions';
import { Request, RequestHandler } from 'express';
import { Types } from 'mongoose';
import { env } from '../config/env';
import { ROLES, Role } from '../constants/roles';
import { ITEM_TYPE, PAYMENT_STATUS, PO_STATUS, PR_STATUS, RFQ_STATUS, VENDOR_STATUS } from '../constants/status';
import { EmailMessage, IMailAddress, IMailLinks, IOutAttachment } from '../models/EmailMessage';
import { purchaseOrderPdf } from './pdf.service';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { Invoice } from '../models/Invoice';
import { Payment } from '../models/Payment';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { PurchaseRequisition } from '../models/PurchaseRequisition';
import { RFQ } from '../models/RFQ';
import { User } from '../models/User';
import { Vendor } from '../models/Vendor';
/** INR 1,23,456.00 */
const formatMoney = (n?: number) => `INR ${(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
import { GoogleError, gateway } from './googleGateway.service';
import { emailGuide, guideLine, sendSteps } from './emailGuide.service';
import { accessTokenFor, loadSettings } from './integrations.service';
import { ATTACHMENTS_HEADER, Attachable, LoadedFile, MAX_EMAIL_ATTACHMENTS, listAttachables, loadAttachment, parseAttachmentKeys, resolveAttachments } from './outboundAttachments.service';
import { activeRole } from './workflow.service';

/** A send is given up after this many attempts and shown as failed */
const MAX_ATTEMPTS = 5;
/** A claimed send with no outcome after this long is assumed lost and tried again */
const STALE_CLAIM_MS = 2 * 60_000;

export const emailEnabled = () => env.emailProvider === 'gmail';

// ---- Message building ------------------------------------------------------------------------------

const noBreaks = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
const encodeWord = (value: string) => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`);
const formatAddress = (a: IMailAddress) => (a.name ? `${encodeWord(`"${noBreaks(a.name).replace(/["\\]/g, '')}"`)} <${a.email}>` : a.email);
const base64Lines = (text: string) => Buffer.from(text, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const base64Buffer = (data: Buffer) => data.toString('base64').replace(/.{76}/g, '$&\r\n');
/** A file name safe inside a quoted MIME parameter */
const mimeFileName = (name: string) => encodeWord(noBreaks(name).replace(/["\\]/g, '_').slice(0, 150) || 'attachment');
const mimeType = (value: string) => (/^[\w.+-]+\/[\w.+-]+$/.test(value) ? value : 'application/octet-stream');

/**
 * A complete MIME message with a plain-text and an HTML part, and any attached files (then multipart/mixed).
 * Header values are stripped of line breaks.
 */
export function buildMime(opts: { from: IMailAddress; to: IMailAddress[]; subject: string; text: string; html: string; inReplyTo?: string; references?: string[]; attachments?: LoadedFile[] }): string {
  const boundary = `pulse_${new Types.ObjectId().toString()}`;
  const files = opts.attachments ?? [];
  const head = [
    `From: ${formatAddress(opts.from)}`,
    `To: ${opts.to.map(formatAddress).join(', ')}`,
    `Reply-To: ${formatAddress(opts.from)}`,
    `Subject: ${encodeWord(noBreaks(opts.subject))}`,
    'MIME-Version: 1.0',
    ...(opts.inReplyTo ? [`In-Reply-To: ${noBreaks(opts.inReplyTo)}`] : []),
    ...(opts.references?.length ? [`References: ${opts.references.map(noBreaks).join(' ')}`] : []),
  ];
  const alternative = (b: string) => [
    `--${b}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(opts.text),
    `--${b}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(opts.html),
    `--${b}--`,
  ];
  if (!files.length) return [...head, `Content-Type: multipart/alternative; boundary="${boundary}"`, '', ...alternative(boundary), ''].join('\r\n');
  const inner = `${boundary}_alt`;
  return [
    ...head,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    `Content-Type: multipart/alternative; boundary="${inner}"`,
    '',
    ...alternative(inner),
    ...files.flatMap((f) => [
      `--${boundary}`,
      `Content-Type: ${mimeType(f.mimeType)}; name="${mimeFileName(f.name)}"`,
      `Content-Disposition: attachment; filename="${mimeFileName(f.name)}"`,
      'Content-Transfer-Encoding: base64',
      '',
      base64Buffer(f.data),
    ]),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

interface Template {
  heading: string;
  /** Why this person is getting it, in plain words: shown first */
  why: string;
  /** What they need to do next, or that nothing is needed */
  todo: string;
  /** One line: what happens once they act */
  next: string;
  lines: string[];
  /** A path in the app, such as /purchase-orders */
  path?: string;
  /** The link's label; "Open in Pulse Save" by default */
  button?: string;
}

/**
 * The footer says what a reply can and cannot do. Staff are told replies do not approve anything; vendors that a
 * quote must go through the portal (an emailed quote is stored and linked, but is not a bid).
 */
export function footerFor(audience: 'VENDOR' | 'INTERNAL', threadKey: string, event?: string): string {
  // The one email a reply can act on: an approver's "Approved" approves the requisition (mailWorkflow.service.ts)
  // The Store's GRN request: a reply with the GRN attached is filed on the PO (mailWorkflow.service.ts)
  if (event === 'grn.request') return 'This is an automatic message from Pulse Save. Reply to this email with the GRN attached to send it in, or record it in Pulse Save. Any other reply doesn\'t change the purchase order.';
  if (event === 'pr.approval') return 'This is an automatic message from Pulse Save. To approve, reply "Approved" from this email address; to send it back, reply "Reject: <your reason>". You can also approve or reject in Pulse Save. Any other reply doesn\'t change the requisition.';
  if (event === 'po.approval') return 'This is an automatic message from Pulse Save. To approve, reply "Approved" from this email address; to reject, reply "Rejected" (a reason after it is optional). You can also approve or reject in Pulse Save. Any other reply doesn\'t change the purchase order.';
  if (audience === 'VENDOR') return 'This is an automatic message from Pulse Save. Submit quotes through the Vendor Portal: emailed quotes are not counted as bids. Replies reach the procurement team.';
  const record = threadKey.startsWith('pr:') ? 'requisition' : threadKey.startsWith('po:') ? 'purchase order' : 'record';
  return `This is an automatic message from Pulse Save. Approve or reject in Pulse Save: replies don't change the ${record}.`;
}

const WHY = 'Why';
const TODO = 'Action needed';
const NEXT = 'What happens next';
const NO_ACTION = 'Nothing. This is for your records.';

function render(t: Template, footer: string) {
  const top = [`${WHY}: ${t.why}`, `${TODO}: ${t.todo}`, `${NEXT}: ${t.next}`];
  const url = t.path && env.publicAppUrl ? `${env.publicAppUrl}${t.path}` : undefined;
  const text = [t.heading, '', ...top, '', ...t.lines, ...(url ? ['', `${t.button ?? 'Open in Pulse Save'}: ${url}`] : []), '', footer].join('\n');
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1f1630;line-height:1.5">
<h2 style="color:#4b2a7a;margin:0 0 12px">${escapeHtml(t.heading)}</h2>
<p style="margin:0 0 8px"><strong>${WHY}:</strong> ${escapeHtml(t.why)}</p>
<p style="margin:0 0 8px"><strong>${TODO}:</strong> ${escapeHtml(t.todo)}</p>
<p style="margin:0 0 16px"><strong>${NEXT}:</strong> ${escapeHtml(t.next)}</p>
${t.lines.map((l) => (l ? `<p style="margin:0 0 8px">${escapeHtml(l)}</p>` : '<br>')).join('\n')}
${url ? `<p style="margin:16px 0"><a href="${escapeHtml(url)}">${escapeHtml(t.button ?? 'Open in Pulse Save')}</a></p>` : ''}
<p style="color:#777;font-size:12px;margin-top:20px">${escapeHtml(footer)}</p>
</body></html>`;
  return { text, html };
}

// ---- Queueing --------------------------------------------------------------------------------------

/** An address, and the user account behind it when it is a member of staff */
type Recipient = IMailAddress & { userId?: Types.ObjectId };

interface Outgoing {
  event: string;
  journeyStep: string;
  audience: 'VENDOR' | 'INTERNAL';
  audienceLabel: string;
  to: Recipient[];
  threadKey: string;
  /** The same for every message in a thread: Gmail threads by subject as well as by headers */
  threadSubject: string;
  dedupeKey: string;
  links: IMailLinks;
  template: Template;
  /** The goods receipt it reports, so its photos can be attached */
  grn?: Types.ObjectId;
  /** Files chosen by the event itself (Finance's PO, GRN and invoice), already within the size limit */
  files?: IOutAttachment[];
  /** What the person whose action sent it is told ("PO approval mail sent to … for …"), instead of the generic note */
  toast?: string;
}

/**
 * Records an outgoing email once (the dedupe key is unique), ready to send. Returns its id, or null if it was already queued.
 * Files chosen in the send dialog go on vendor emails only, and only those that belong to the email's own records.
 */
async function enqueue(out: Outgoing, triggeredBy?: string, attachmentKeys: string[] = []): Promise<Types.ObjectId | null> {
  const to = out.to.filter((a, i, all) => a.email && all.findIndex((b) => b.email === a.email) === i).map((a) => ({ name: a.name, email: a.email }));
  if (!to.length) return null;
  // Every account it goes to, so each sees it in their own Received tab with their own read state
  const recipientUserIds = out.to.flatMap((a) => (a.userId ? [a.userId] : [])).filter((id, i, all) => all.findIndex((o) => o.equals(id)) === i);
  const { text, html } = render(out.template, footerFor(out.audience, out.threadKey, out.event));
  const settings = await loadSettings();
  const outAttachments = out.files?.length
    ? out.files
    : out.audience === 'VENDOR' && attachmentKeys.length
      ? await resolveAttachments(attachmentKeys, { purchaseOrder: out.links.purchaseOrder, rfq: out.links.rfq, invoice: out.links.invoice, grn: out.grn })
      : [];
  try {
    const doc = await EmailMessage.create({
      direction: 'OUT',
      from: { name: env.emailFromName, email: settings.gmailEmail ?? '' },
      to,
      subject: out.threadSubject,
      snippet: `${out.template.heading}: ${out.template.why} ${out.template.todo}`.slice(0, 300),
      bodyText: text,
      bodyHtml: html,
      receivedAt: new Date(),
      senderVerified: true,
      senderType: 'INTERNAL',
      links: out.links,
      matchMethod: 'outbound',
      category: 'OTHER',
      status: 'REVIEWED',
      event: out.event,
      journeyStep: out.journeyStep,
      audience: out.audience,
      audienceLabel: out.audienceLabel,
      threadKey: out.threadKey,
      dedupeKey: out.dedupeKey,
      triggeredBy: triggeredBy && Types.ObjectId.isValid(triggeredBy) ? new Types.ObjectId(triggeredBy) : null,
      recipientUserIds,
      sendStatus: 'QUEUED',
      outAttachments,
    });
    // Reported to whoever's action queued it, when the mailbox can send and the address is a real one
    const real = to.filter((a) => !(skipReserved && isReservedAddress(a.email))).map((a) => a.email);
    const canSend = settings.gmailConnectedAt && !settings.gmailNeedsReconnect && settings.gmailEmail;
    if (real.length && canSend) queuedThisRequest.getStore()?.push({ from: settings.gmailEmail!, to: real, audience: out.audience, ...(out.toast && { message: out.toast }) });
    // An email the sender is counting on is reported even when the mailbox cannot send it
    else if (out.toast) {
      const why = !canSend ? 'Gmail is not connected' : `their email address (${to.map((a) => a.email).join(', ')}) cannot receive mail. Update it in Admin → Users`;
      reportEmailNote(`${out.toast.replace(/ mail sent to /, ' mail NOT sent to ')}: ${why}. Ask them to act in Pulse Save.`);
    }
    return doc._id;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return null;
    throw err;
  }
}

/** Sends one queued email, in its record's Gmail thread. A failure is kept for the next try; nothing is thrown. */
async function sendOne(id: Types.ObjectId, token: string, fromEmail: string): Promise<void> {
  const now = new Date();
  const claimed = await EmailMessage.findOneAndUpdate(
    {
      _id: id,
      sendAttempts: { $lt: MAX_ATTEMPTS },
      $or: [{ sendStatus: 'QUEUED' }, { sendStatus: 'SENDING', sendClaimedAt: { $lt: new Date(now.getTime() - STALE_CLAIM_MS) } }],
    },
    { $set: { sendStatus: 'SENDING', sendClaimedAt: now }, $inc: { sendAttempts: 1 } },
    { new: true },
  );
  if (!claimed) return;
  // Reserved test addresses (demo accounts) are never emailed: they could only bounce back into the mailbox.
  const deliverable = claimed.to.filter((a) => !(skipReserved && isReservedAddress(a.email)));
  if (!deliverable.length) {
    await EmailMessage.updateOne({ _id: claimed._id }, { $set: { sendStatus: 'SKIPPED', lastSendError: 'reserved_address' } });
    return;
  }
  try {
    const earlier = await EmailMessage.find({ threadKey: claimed.threadKey, sendStatus: 'SENT', _id: { $ne: claimed._id } }).sort({ sentAt: 1 }).select('gmailThreadId messageIdHeader');
    const threadId = earlier.find((m) => m.gmailThreadId)?.gmailThreadId;
    const references = earlier.map((m) => m.messageIdHeader).filter((v): v is string => !!v).slice(-20);
    // Files are fetched now, not when queued. A file that cannot be read yet fails this try (the next one retries);
    // on the last try the email goes without it rather than not at all. The size limit is checked on the real bytes.
    const files: LoadedFile[] = [];
    let total = 0;
    for (const a of claimed.outAttachments ?? []) {
      try {
        for (const file of await loadAttachment(a)) {
          if (total + file.data.length > MAX_EMAIL_ATTACHMENTS) continue;
          total += file.data.length;
          files.push(file);
        }
      } catch (err) {
        if (claimed.sendAttempts < MAX_ATTEMPTS) throw err;
        console.warn(`[mail] attachment left out (${err instanceof GoogleError ? err.code : 'error'})`);
      }
    }
    const mime = buildMime({
      from: { name: env.emailFromName, email: fromEmail },
      to: deliverable,
      subject: claimed.subject,
      text: claimed.bodyText,
      html: claimed.bodyHtml ?? escapeHtml(claimed.bodyText),
      inReplyTo: references[references.length - 1],
      references,
      attachments: files,
    });
    const sent = await gateway().sendMessage(token, mime, threadId);
    // Gmail sets its own Message-ID; read it back so replies can be recognised.
    const copy = await gateway().getMessage(token, sent.id).catch(() => null);
    const messageId = copy?.payload?.headers?.find((h) => h.name.toLowerCase() === 'message-id')?.value?.match(/<[^<>\s]+>/)?.[0];
    await EmailMessage.updateOne(
      { _id: claimed._id },
      { $set: { sendStatus: 'SENT', sentAt: new Date(), gmailId: sent.id, gmailThreadId: sent.threadId, messageIdHeader: messageId, 'from.email': fromEmail }, $unset: { lastSendError: '' } },
    );
  } catch (err) {
    const code = err instanceof GoogleError ? err.code : 'error';
    console.warn(`[mail] send failed (${code})`);
    await EmailMessage.updateOne({ _id: claimed._id }, { $set: { sendStatus: claimed.sendAttempts >= MAX_ATTEMPTS ? 'FAILED' : 'QUEUED', lastSendError: code } });
  }
}

/**
 * Sends queued email until the deadline: the given ones, or the oldest waiting. Nothing is sent unless
 * EMAIL_PROVIDER is gmail and Gmail is connected; queued mail then simply waits.
 */
export async function drainOutbox(deadline = Date.now() + 8000, ids?: Types.ObjectId[]): Promise<number> {
  if (!emailEnabled()) return 0;
  const settings = await loadSettings();
  if (!settings.gmailConnectedAt || settings.gmailNeedsReconnect || !settings.gmailEmail) return 0;
  let token: string;
  try {
    token = await accessTokenFor('gmail');
  } catch {
    return 0;
  }
  const stale = new Date(Date.now() - STALE_CLAIM_MS);
  const waiting = ids?.length
    ? ids
    : (
        await EmailMessage.find({ direction: 'OUT', sendAttempts: { $lt: MAX_ATTEMPTS }, $or: [{ sendStatus: 'QUEUED' }, { sendStatus: 'SENDING', sendClaimedAt: { $lt: stale } }] })
          .sort({ createdAt: 1 })
          .limit(20)
          .select('_id')
      ).map((m) => m._id);
  let sent = 0;
  for (const id of waiting) {
    if (Date.now() > deadline) break;
    await sendOne(id, token, settings.gmailEmail);
    sent++;
  }
  return sent;
}

// ---- Recipients --------------------------------------------------------------------------------------

const TEAM: Record<string, string> = { HOD: 'HOD', FINANCE: 'Finance', PROCUREMENT: 'Procurement', STORE: 'the Store', REQUESTER: 'the requester' };

/**
 * The active staff in a role. An HOD is always one department's: with no department there is no HOD to tell, rather
 * than every HOD in the hospital.
 */
async function staff(role: Role, department?: Types.ObjectId | null): Promise<Recipient[]> {
  const filter: Record<string, unknown> = { role: activeRole(role), isActive: true };
  if (activeRole(role) === ROLES.HOD) {
    if (!department) return [];
    filter.department = department;
  }
  const users = await User.find(filter).select('name email').limit(25);
  return users.map((u) => ({ name: u.name, email: u.email, userId: u._id }));
}

async function person(id?: Types.ObjectId | null): Promise<Recipient[]> {
  if (!id) return [];
  const user = await User.findById(id).select('name email isActive');
  return user?.isActive ? [{ name: user.name, email: user.email, userId: user._id }] : [];
}

/** Domains reserved for testing and documentation (RFC 2606, RFC 6761): mail to them can never be delivered. */
const RESERVED_TLDS = ['local', 'test', 'example', 'invalid', 'localhost'];
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
let skipReserved = true;
/** Tests whose fake Gmail stands in for real delivery treat the demo addresses as real; the default is to skip them. */
export const setSkipReservedAddresses = (on: boolean) => {
  skipReserved = on;
};
export function isReservedAddress(email: string): boolean {
  const domain = email.trim().toLowerCase().split('@').pop() ?? '';
  return RESERVED_TLDS.includes(domain.split('.').pop() ?? '') || RESERVED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

async function vendorAddress(id?: Types.ObjectId | null): Promise<{ to: IMailAddress[]; name: string }> {
  if (!id) return { to: [], name: '' };
  const vendor = await Vendor.findById(id).select('companyName contactPerson email');
  return vendor ? { to: [{ name: vendor.contactPerson || vendor.companyName, email: vendor.email }], name: vendor.companyName } : { to: [], name: '' };
}

const approvalLabel = (role: string) => (activeRole(role) === ROLES.HOD ? 'HOD approval' : `${activeRole(role).charAt(0)}${activeRole(role).slice(1).toLowerCase()} approval`);
const dateText = (d?: Date) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

/**
 * A clear subject under 90 characters: the record's code first (replies are matched by it), the item, then what the
 * email is for: "PR-2026-00003: Keyboards — Approval needed (HOD) | Pulse Save"
 */
export function subjectLine(reference: string, title: string, tag?: string, prefix = ''): string {
  const end = `${tag ? ` — ${tag}` : ''} | Pulse Save`;
  const room = 90 - prefix.length - reference.length - 2 - end.length;
  const name = title.length > room ? `${title.slice(0, Math.max(room - 1, 12)).trimEnd()}…` : title;
  return `${prefix}${reference}: ${name}${end}`;
}

/** What each workflow email is for, in its subject */
const TAG = {
  prApproval: (role: string) => `Approval needed (${approvalLabel(role).replace(' approval', '')})`,
  prReady: 'Approved, raise RFQ',
  prRejected: 'Sent back, edit and resubmit',
  replyRefused: 'Reply not applied',
  rfq: 'Quote requested',
  poApproval: 'PO approval needed',
  poRejected: 'PO rejected',
  awarded: 'Bid selected',
  documents: 'Ready for 3-way match (Finance)',
  issued: 'Purchase order issued',
  grn: 'Delivery issue, action needed',
  grnRequest: 'Goods received? Send GRN',
  invoiceRejected: 'Invoice rejected, resubmit',
  invoiceReceived: 'Invoice to verify (Finance)',
  paid: 'Payment released',
};


/**
 * Finance's PO, GRN and invoice for the documents email: the files that came in by email for each (the PO as a PDF
 * when it was not emailed), within the size limit. Anything that does not fit is named with an in-app download link.
 */
async function documentPack(poId: Types.ObjectId): Promise<{ files: IOutAttachment[]; lines: string[] }> {
  const [docs, grns, invoices] = await Promise.all([
    EmailMessage.find({ direction: 'IN', 'document.purchaseOrder': poId, 'document.type': { $in: ['PO', 'GRN', 'INVOICE'] }, $or: [{ 'document.type': { $ne: 'INVOICE' } }, { 'invoiceReview.decision': 'ACCEPTED' }] })
      .sort({ receivedAt: -1 })
      .select('document attachments ocr'),
    GoodsReceipt.find({ purchaseOrder: poId }).select('grnNumber files'),
    Invoice.find({ purchaseOrder: poId, status: { $ne: 'REJECTED' } }).select('invoiceNumber total status files'),
  ]);
  const candidates: IOutAttachment[] = [];
  const add = (type: string) => {
    const m = docs.find((d) => d.document?.type === type);
    for (const a of m?.attachments ?? []) if (a.driveFileId || a.gmailAttachmentId) candidates.push({ key: `mail:${m!.id}:${a._id}`, name: a.filename, mimeType: a.mimeType, size: a.size });
    return !!m;
  };
  if (!add('PO')) {
    const pdf = await purchaseOrderPdf(poId.toString()).catch(() => null);
    if (pdf) candidates.push({ key: `pdf:po:${poId}`, name: pdf.name, mimeType: 'application/pdf', size: pdf.data.length });
  }
  // A GRN or invoice entered in the portal: the files saved with it
  const saved = (records: { files: { driveFileId: string; name: string; mimeType: string; size: number }[] }[]) => {
    for (const f of records.flatMap((r) => r.files)) candidates.push({ key: `drive:${f.driveFileId}`, name: f.name, mimeType: f.mimeType, size: f.size });
  };
  if (!add('GRN')) saved(grns);
  if (!add('INVOICE')) saved(invoices);
  const files: IOutAttachment[] = [];
  const tooBig: string[] = [];
  let total = 0;
  for (const c of candidates) {
    if (total + c.size > MAX_EMAIL_ATTACHMENTS) tooBig.push(c.name);
    else {
      total += c.size;
      files.push(c);
    }
  }
  const download = env.publicAppUrl ? `${env.publicAppUrl}/purchase-orders?focus=${poId}&review=1` : 'Pulse Save, Purchase Orders, Documents';
  const invoiceOcr = docs.find((d) => d.document?.type === 'INVOICE')?.ocr;
  return {
    files,
    lines: [
      grns.length ? `Goods receipt: ${grns.map((g) => g.grnNumber).join(', ')}` : 'Goods receipt: emailed by the Store',
      ...invoices.map((i) => `Invoice: ${i.invoiceNumber} · ${formatMoney(i.total)} · 3-way match ${i.status.toLowerCase()}`),
      ...(invoiceOcr ? [`Read from the emailed invoice: ${[invoiceOcr.documentNumber, invoiceOcr.documentDate, typeof invoiceOcr.grandTotal === 'number' ? formatMoney(invoiceOcr.grandTotal) : null].filter(Boolean).join(' · ')}`] : []),
      ...tooBig.map((name) => `Too large to attach: ${name}. Download it in Pulse Save: ${download}`),
    ],
  };
}

/** The vendor hears that their emailed invoice was not accepted, and why: the same email as a rejected portal invoice. */
export async function notifyEmailedInvoiceRejected(emailId: Types.ObjectId, triggeredBy: string): Promise<void> {
  if (!emailEnabled()) return;
  const message = await EmailMessage.findById(emailId).select('document invoiceReview ocr');
  const po = message?.document?.purchaseOrder ? await PurchaseOrder.findById(message.document.purchaseOrder).select('poNumber rfq requisitions vendor') : null;
  if (!message?.invoiceReview || !po) return;
  const vendor = await vendorAddress(po.vendor);
  const title = (await RFQ.findById(po.rfq).select('title'))?.title ?? po.poNumber;
  const number = message.ocr?.documentNumber ? ` ${message.ocr.documentNumber}` : '';
  const guide = await emailGuide('invoice', po);
  const id = await enqueue(
    {
      event: 'invoice.rejected',
      journeyStep: 'Invoice',
      audience: 'VENDOR',
      audienceLabel: 'the vendor',
      to: vendor.to,
      threadKey: `po:${po._id}:vendor`,
      threadSubject: subjectLine(po.poNumber, title, TAG.invoiceRejected),
      dedupeKey: `invoice.rejected:email:${message._id}`,
      links: { purchaseOrder: po._id, vendor: po.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null, invoice: null },
      template: {
        heading: `Invoice${number} was not accepted`,
        why: `The invoice you emailed for purchase order ${po.poNumber} could not be accepted. Reason: ${message.invoiceReview.reason ?? ''}`,
        todo: `Send the corrected invoice. ${sendSteps('corrected invoice', guide)} You can also submit it in the Vendor Portal.`,
        next: 'Once a corrected invoice comes in, the buyer reviews it again.',
        lines: [],
        path: '/purchase-orders',
      },
    },
    triggeredBy,
  );
  if (id) await sendQueued([id], 5000);
}

// ---- Events ------------------------------------------------------------------------------------------

/** Emails for a requisition's current state: its next approver, or the requester once it is decided. */
async function requisitionEmails(id: string): Promise<Outgoing[]> {
  const pr = await PurchaseRequisition.findById(id);
  if (!pr) return [];
  const thread = { threadKey: `pr:${pr._id}`, threadSubject: subjectLine(pr.prNumber, pr.title), audience: 'INTERNAL' as const };
  const links: IMailLinks = { purchaseRequisition: pr._id, rfq: pr.rfq ?? null, purchaseOrder: pr.purchaseOrder ?? null, vendor: null, invoice: null };
  // Each submission (a new PR, an edit, a resubmission) routes it afresh, so each one is told once.
  const rounds = (action: string) => pr.history.filter((h) => h.action === action).length;
  const submitted = rounds('SUBMITTED');
  const out: Outgoing[] = [];
  const requester = (await User.findById(pr.requester).select('name'))?.name ?? 'A colleague';
  if (pr.status === PR_STATUS.SUBMITTED) {
    const chain = pr.approvals?.length ? pr.approvals : [{ level: 1, role: ROLES.HOD, status: 'PENDING' }];
    const next = chain.find((a) => a.status === 'PENDING');
    if (next) {
      out.push({
        ...thread,
        threadSubject: subjectLine(pr.prNumber, pr.title, TAG.prApproval(next.role)),
        event: 'pr.approval',
        journeyStep: approvalLabel(next.role),
        audienceLabel: TEAM[activeRole(next.role)] ?? activeRole(next.role),
        to: await staff(next.role as Role, pr.department),
        dedupeKey: `pr.approval:${pr._id}:${submitted}:${next.level}`,
        links,
        template: {
          heading: `Your approval is needed for ${pr.prNumber}`,
          why: `${requester} asked to buy "${pr.title}" (about ${formatMoney(pr.totalEstimate)}), and you are the ${approvalLabel(next.role).replace(' approval', '')} approver.`,
          todo: 'Reply to this email with the word "Approved" to approve it, or with "Reject: <your reason>" to send it back. You can also do either in Pulse Save.',
          next: 'Once approved, it goes to the next approver, or to Procurement to raise an RFQ.',
          lines: [`Requisition: ${pr.prNumber}`, `Priority: ${pr.priority}`, pr.neededBy ? `Needed by: ${dateText(pr.neededBy)}` : ''].filter(Boolean),
          path: '/requisitions',
        },
      });
    }
  }
  if (pr.status === PR_STATUS.APPROVED) {
    const last = [...(pr.approvals ?? [])].reverse().find((a) => a.status === 'APPROVED');
    // The requester is not emailed: the PR's status and journey card show the approval.
    out.push({
      ...thread,
      threadSubject: subjectLine(pr.prNumber, pr.title, TAG.prReady),
      event: 'pr.ready',
      journeyStep: last ? approvalLabel(last.role) : 'HOD approval',
      audienceLabel: 'Procurement',
      to: await staff(ROLES.PROCUREMENT),
      dedupeKey: `pr.ready:${pr._id}:${submitted}`,
      links,
      template: {
        heading: `${pr.prNumber} is approved and ready for sourcing`,
        why: `${requester}'s request for "${pr.title}" (about ${formatMoney(pr.totalEstimate)}) has been fully approved${last?.source === 'email' ? ' (by email reply)' : ''}.`,
        todo: 'Raise an RFQ, or an emergency purchase, for it in Pulse Save.',
        next: 'Once the RFQ is published, the invited vendors are emailed to quote.',
        lines: [`Requisition: ${pr.prNumber}`, `Estimated value: ${formatMoney(pr.totalEstimate)}`],
        path: '/requisitions',
      },
    });
  }
  if (pr.status === PR_STATUS.REJECTED) {
    const rejected = [...(pr.approvals ?? [])].reverse().find((a) => a.status === 'REJECTED');
    out.push({
      ...thread,
      threadSubject: subjectLine(pr.prNumber, pr.title, TAG.prRejected),
      event: 'pr.rejected',
      journeyStep: 'PR raised',
      audienceLabel: 'the requester',
      to: await person(pr.requester),
      dedupeKey: `pr.rejected:${pr._id}:${rounds('REJECTED')}`,
      links,
      template: {
        heading: `${pr.prNumber} was sent back to you`,
        why: `Your request for "${pr.title}" was not approved${rejected?.remarks ? `. Reason: ${rejected.remarks}` : '.'}`,
        todo: 'Edit the requisition in Pulse Save and submit it again, or leave it if it is no longer needed.',
        next: 'Once you resubmit it, it goes back for approval.',
        lines: [`Requisition: ${pr.prNumber}`],
        path: '/requisitions',
      },
    });
  }
  return out;
}

/** A published RFQ goes to each invited vendor on their own (vendors never see each other); an open tender to every approved vendor. */
async function rfqEmails(id: string): Promise<Outgoing[]> {
  const rfq = await RFQ.findById(id);
  if (!rfq) return [];
  if (rfq.status === RFQ_STATUS.AWARDED && rfq.purchaseOrder) return purchaseOrderEmails(rfq.purchaseOrder.toString());
  if (rfq.status !== RFQ_STATUS.PUBLISHED || rfq.isEmergency) return [];
  const vendors = rfq.invitedVendors.length
    ? await Vendor.find({ _id: { $in: rfq.invitedVendors } }).select('companyName contactPerson email')
    : await Vendor.find({ status: VENDOR_STATUS.APPROVED }).select('companyName contactPerson email').limit(100);
  return vendors.map((vendor) => ({
    event: 'rfq.published',
    journeyStep: 'RFQ published',
    audience: 'VENDOR' as const,
    audienceLabel: 'the vendor',
    to: [{ name: vendor.contactPerson || vendor.companyName, email: vendor.email }],
    threadKey: `rfq:${rfq._id}:vendor:${vendor._id}`,
    threadSubject: subjectLine(rfq.rfqNumber, rfq.title, TAG.rfq),
    dedupeKey: `rfq.published:${rfq._id}:${vendor._id}`,
    links: { rfq: rfq._id, vendor: vendor._id, purchaseRequisition: null, purchaseOrder: null, invoice: null },
    template: {
      heading: `Please quote for ${rfq.rfqNumber}: ${rfq.title}`,
      why: `Dear ${vendor.contactPerson || vendor.companyName}, the hospital invites you to quote for the items below.`,
      todo: `Submit your bid in the Vendor Portal before ${dateText(rfq.closeAt)}. Quotes sent by email are not counted.`,
      next: 'Once bidding closes, the hospital compares the bids and emails the selected vendor.',
      lines: rfq.items.slice(0, 15).map((i) => `• ${i.title || i.description}: ${i.quantity} ${i.uom}`),
      path: '/vendor/rfqs',
    },
  }));
}

/** A PO waiting on approval goes to the approver; an issued PO goes to its vendor. */
async function purchaseOrderEmails(id: string): Promise<Outgoing[]> {
  const po = await PurchaseOrder.findById(id);
  if (!po) return [];
  const rfq = await RFQ.findById(po.rfq).select('title');
  const title = rfq?.title ?? po.poNumber;
  const links: IMailLinks = { purchaseOrder: po._id, vendor: po.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null, invoice: null };
  const out: Outgoing[] = [];
  if (po.status === PO_STATUS.PENDING_APPROVAL) {
    const next = po.approvals.find((a) => a.status === 'PENDING');
    // Sent to the one approver chosen for it, or else to everyone who can take that level
    const chosen = next?.assignedTo ? await person(next.assignedTo) : [];
    const creator = await User.findById(po.createdBy).select('name');
    if (next) {
      const approverLabel = chosen[0]?.name ?? TEAM[activeRole(next.role)] ?? activeRole(next.role);
      out.push({
        event: 'po.approval',
        journeyStep: 'PO generated',
        audience: 'INTERNAL',
        audienceLabel: approverLabel,
        to: chosen.length ? chosen : await staff(next.role as Role, po.department),
        // The PO itself, so it can be read before approving
        files: await resolveAttachments(['pdf:po'], { purchaseOrder: po._id, rfq: null, invoice: null }),
        toast: `PO approval mail sent to ${approverLabel} for ${po.poNumber}`,
        threadKey: `po:${po._id}:internal`,
        threadSubject: subjectLine(po.poNumber, title, TAG.poApproval),
        dedupeKey: `po.approval:${po._id}:${next.level}${next.reassignments ? `:r${next.reassignments}` : ''}`,
        links,
          template: {
          heading: `Your approval is needed for ${po.poNumber}`,
          why: `The purchase order for "${title}" (${formatMoney(po.grandTotal)} including tax) is above its creator's approval limit, and ${chosen.length ? 'you were chosen to approve it' : 'you are the next approver'}.`,
          todo: 'Approve or reject it in Pulse Save, or reply to this email with "Approved", or "Rejected" (a reason after it is optional). The PO is attached.',
          next: 'Once approved, the purchase order is issued and emailed to the vendor.',
          lines: [
            `Sent for approval by: ${creator?.name ?? 'the PO creator'}`,
            `Purchase order: ${po.poNumber} — ${title} (${formatMoney(po.grandTotal)})`,
            activeRole(next.role) === ROLES.PROCUREMENT ? guideLine('once approved, the PO goes to the vendor on its own. To send it yourself,', await emailGuide('po', po)) ?? '' : '',
          ].filter(Boolean),
          path: '/purchase-orders',
        },
      });
    }
  }
  // The creator hears when the PO is rejected (in Pulse Save or by an emailed "Rejected")
  if (po.status === PO_STATUS.REJECTED) {
    const step = po.approvals.find((a) => a.status === 'REJECTED');
    const by = step?.actedBy ? await User.findById(step.actedBy).select('name') : null;
    out.push({
      event: 'po.rejected',
      journeyStep: 'PO generated',
      audience: 'INTERNAL',
      audienceLabel: 'the PO creator',
      to: await person(po.createdBy),
      threadKey: `po:${po._id}:internal`,
      threadSubject: subjectLine(po.poNumber, title, TAG.poRejected),
      dedupeKey: `po.rejected:${po._id}`,
      links,
      template: {
        heading: `${po.poNumber} was rejected`,
        why: `${by?.name ?? 'The approver'} rejected the purchase order for "${title}" (${formatMoney(po.grandTotal)} including tax)${step?.remarks ? `: ${step.remarks}` : '.'}`,
        todo: 'Review it in Pulse Save: cancel it to return its requisitions for re-sourcing.',
        next: 'The PO is not sent to the vendor.',
        lines: [`Purchase order: ${po.poNumber}`],
        path: '/purchase-orders',
      },
    });
  }
  // The winner hears at once that they were selected; the PO itself follows (issued here, or from the PO system)
  const award = await RFQ.findById(po.rfq).select('rfqNumber awardedAt');
  // Only around the award itself: an older PO still in approval is not announced late
  const justAwarded = !!award?.awardedAt && Date.now() - award.awardedAt.getTime() < 3 * 24 * 3600_000;
  if (([PO_STATUS.PENDING_APPROVAL, PO_STATUS.APPROVED] as string[]).includes(po.status) && !po.isEmergency && justAwarded) {
    const vendor = await vendorAddress(po.vendor);
    const rfqNumber = award?.rfqNumber ?? '';
    out.push({
      event: 'rfq.awarded',
      journeyStep: 'Vendor selected',
      audience: 'VENDOR',
      audienceLabel: 'the vendor',
      to: vendor.to,
      threadKey: `rfq:${po.rfq}:vendor:${po.vendor}`,
      threadSubject: subjectLine(rfqNumber || po.poNumber, title, TAG.awarded),
      dedupeKey: `rfq.awarded:${po.rfq}:${po.vendor}`,
      links,
      template: {
        heading: `Your bid was selected for ${rfqNumber || title}`,
        why: `Dear ${vendor.name}, your bid for "${title}" (${formatMoney(po.grandTotal)} including tax) was selected.`,
        todo: 'Nothing yet. The purchase order will follow by email: please wait for it before you dispatch.',
        next: 'Once the purchase order is approved, it is emailed to you.',
        lines: [],
        path: '/vendor/rfqs',
      },
    });
  }
  // Its PO, GRN and invoice are all in, whichever way each arrived: Finance gets them attached, to verify in the portal
  if (po.documentReview?.readyAt && !po.documentReview.verifiedAt) {
    const pack = await documentPack(po._id);
    out.push({
      event: 'po.documents',
      journeyStep: 'Invoice',
      audience: 'INTERNAL',
      audienceLabel: 'Finance',
      to: await staff(ROLES.FINANCE),
      threadKey: `po:${po._id}:internal`,
      threadSubject: subjectLine(po.poNumber, title, TAG.documents),
      dedupeKey: `po.documents:${po._id}`,
      links,
      files: pack.files,
      template: {
        heading: `${po.poNumber}: PO, GRN and invoice ready for your 3-way match`,
        why: `The purchase order, goods receipt and invoice for "${title}" (${formatMoney(po.grandTotal)}) are all in Pulse Save. The attached documents are for reference only.`,
        todo: 'Complete the verification, 3-way match and payment release in the Pulse Save portal: they cannot be done by replying to this email (APPROVE/REJECT replies are not applied here).',
        next: 'Once you verify the match, the invoice moves on to booking and payment.',
        lines: [`Purchase order: ${po.poNumber} · ${formatMoney(po.grandTotal)}`, ...pack.lines],
        path: `/purchase-orders?focus=${po._id}`,
        button: 'Review in Portal',
      },
    });
  }
  if (([PO_STATUS.ISSUED, PO_STATUS.ACKNOWLEDGED] as string[]).includes(po.status)) {
    const vendor = await vendorAddress(po.vendor);
    out.push({
      event: 'po.issued',
      journeyStep: 'PO generated',
      audience: 'VENDOR',
      audienceLabel: 'the vendor',
      to: vendor.to,
      threadKey: `po:${po._id}:vendor`,
      threadSubject: subjectLine(po.poNumber, title, TAG.issued),
      dedupeKey: `po.issued:${po._id}`,
      links,
      template: {
        heading: `Purchase order ${po.poNumber} for ${title}`,
        why: `Dear ${vendor.name}, the hospital has placed this order with you for "${title}" (${formatMoney(po.grandTotal)} including tax).`,
        todo: `Deliver the items below${po.expectedDeliveryDate ? ` by ${dateText(po.expectedDeliveryDate)}` : ''}, and quote ${po.poNumber} on your invoice and delivery challan. Send your final invoice: ${sendSteps('invoice', await emailGuide('invoice', po))}`,
        next: 'Once delivered, the store records the goods receipt, and your invoice is then matched and paid.',
        lines: [
          ...po.items.slice(0, 20).map((i) => `• ${i.title || i.description}: ${i.quantity} ${i.uom} at ${formatMoney(i.unitPrice)} + ${i.taxRate}% tax`),
          `Total: ${formatMoney(po.grandTotal)} including tax`,
          `Payment terms: ${po.paymentTerms}`,
          po.expectedDeliveryDate ? `Expected delivery: ${dateText(po.expectedDeliveryDate)}` : '',
          po.deliveryAddress ? `Deliver to: ${po.deliveryAddress}` : '',
        ].filter(Boolean),
        path: '/purchase-orders',
      },
    });
  }
  return out;
}

/** The vendor hears what the Store received, accepted and rejected. */
async function goodsReceiptEmails(id: string): Promise<Outgoing[]> {
  const grn = await GoodsReceipt.findById(id);
  if (!grn) return [];
  const po = await PurchaseOrder.findById(grn.purchaseOrder).select('poNumber rfq requisitions vendor items');
  if (!po) return [];
  // A clean, complete delivery is not emailed: only one with rejected or still-outstanding items
  const rejected = grn.items.some((i) => (i.rejectedQty ?? 0) > 0);
  const short = grn.items.some((i) => {
    const line = po.items.find((p) => p._id.equals(i.poItem));
    return !!line && (line.receivedQty ?? 0) < line.quantity;
  });
  if (!rejected && !short) return [];
  const rfq = await RFQ.findById(po.rfq).select('title');
  const vendor = await vendorAddress(grn.vendor);
  return [
    {
      event: 'grn.recorded',
      journeyStep: 'Goods receipt & inspection',
      audience: 'VENDOR',
      audienceLabel: 'the vendor',
      to: vendor.to,
      threadKey: `po:${po._id}:vendor`,
      threadSubject: subjectLine(po.poNumber, rfq?.title ?? po.poNumber, TAG.grn),
      dedupeKey: `grn.recorded:${grn._id}`,
      grn: grn._id,
      links: { purchaseOrder: po._id, vendor: po.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null, invoice: null },
      template: {
        heading: `Delivery against ${po.poNumber}: some items ${rejected ? 'were not accepted' : 'are still to come'}`,
        why: `The hospital's store checked your delivery (goods receipt ${grn.grnNumber}) and found items ${rejected && short ? 'rejected or short' : rejected ? 'rejected' : 'short'}.`,
        todo: rejected ? 'Arrange replacements for the rejected items, and invoice only what was accepted.' : 'Deliver the remaining quantity, and invoice only what was received.',
        next: 'Once the rest arrives, the store records it and your invoice can be matched.',
        lines: [
          `Goods receipt ${grn.grnNumber}${grn.deliveryNoteNumber ? `, your challan ${grn.deliveryNoteNumber}` : ''}.`,
          ...grn.items.map((i) => `• ${i.title || i.description}: received ${i.receivedQty}, accepted ${i.acceptedQty}${i.rejectedQty ? `, rejected ${i.rejectedQty}${i.rejectionReason ? ` (${i.rejectionReason})` : ''}` : ''}`),
        ],
        path: '/purchase-orders',
      },
    },
  ];
}

/** A new invoice goes to Finance to verify; a rejected one back to its vendor. */
async function invoiceEmails(id: string): Promise<Outgoing[]> {
  const invoice = await Invoice.findById(id);
  if (!invoice) return [];
  const po = await PurchaseOrder.findById(invoice.purchaseOrder).select('poNumber rfq requisitions vendor documentReview items grandTotal createdBy');
  if (!po) return [];
  const rfq = await RFQ.findById(po.rfq).select('title');
  const title = rfq?.title ?? po.poNumber;
  const links: IMailLinks = { invoice: invoice._id, purchaseOrder: po._id, vendor: invoice.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null };
  const total = (invoice as unknown as { total?: number }).total;
  if (invoice.status === 'REJECTED') {
    const vendor = await vendorAddress(invoice.vendor);
    return [
      {
        event: 'invoice.rejected',
        journeyStep: 'Invoice',
        audience: 'VENDOR',
        audienceLabel: 'the vendor',
        to: vendor.to,
        threadKey: `po:${po._id}:vendor`,
        threadSubject: subjectLine(po.poNumber, title, TAG.invoiceRejected),
        dedupeKey: `invoice.rejected:${invoice._id}`,
        links,
        template: {
          heading: `Invoice ${invoice.invoiceNumber} was not accepted`,
          why: `Finance could not accept your invoice for purchase order ${po.poNumber}${invoice.rejectionReason ? `. Reason: ${invoice.rejectionReason}` : '.'}`,
          todo: 'Correct it and submit a new invoice in the Vendor Portal.',
          next: 'Once a new invoice is submitted, Finance verifies it again.',
          lines: [],
          path: '/purchase-orders',
        },
      },
    ];
  }
  if (invoice.status === 'SUBMITTED' || invoice.status === 'MATCHED' || invoice.status === 'EXCEPTION') {
    const out: Outgoing[] = [];
    // With the invoice in, the PO waits for the Store to receive and inspect the goods: asked once per PO
    const goods = po.items.some((i) => i.itemType !== ITEM_TYPE.SERVICE);
    // Recorded in the portal (inspected and accepted) vs only emailed in (a raw file the Store still records)
    const recordedGrn = !!(await GoodsReceipt.exists({ purchaseOrder: po._id }));
    const hasGrn = recordedGrn || !!(await EmailMessage.exists({ direction: 'IN', 'document.purchaseOrder': po._id, 'document.type': 'GRN' }));
    if (goods && !hasGrn) {
      const guide = await emailGuide('grn', po);
      out.push({
        event: 'grn.request',
        journeyStep: 'Goods receipt & inspection',
        audience: 'INTERNAL',
        audienceLabel: 'the Store',
        to: await staff(ROLES.STORE),
        threadKey: `po:${po._id}:internal`,
        threadSubject: subjectLine(po.poNumber, title, TAG.grnRequest),
        dedupeKey: `grn.request:${po._id}`,
        links,
        template: {
          heading: `${po.poNumber}: ready for goods receipt`,
          why: `The invoice and PO for "${title}" (${formatMoney(total ?? po.grandTotal)}) are ready for goods receipt and inspection.`,
          todo: `Once the goods arrive, send the GRN. ${sendSteps('GRN', guide)} You can also record it directly in Pulse Save.`,
          next: 'Once the GRN is received, it moves to Finance for the 3-way match.',
          lines: [`Purchase order: ${po.poNumber} · ${formatMoney(po.grandTotal)}`],
          path: '/purchase-orders',
        },
      });
    }
    // Finance is emailed once, with the PO, GRN and invoice together (po.documents): never before the GRN arrives,
    // and not beside that email. A services-only PO has no GRN, so its invoice is sent on its own.
    // An emailed GRN is not enough: Finance waits for the GRN posted in the portal
    if ((goods && !recordedGrn) || (po.documentReview?.readyAt && !po.documentReview.verifiedAt)) return out;
    return [
      ...out,
      {
        event: 'invoice.received',
        journeyStep: 'Invoice verification & 3-way match',
        audience: 'INTERNAL',
        audienceLabel: 'Finance',
        to: await staff(ROLES.FINANCE),
        threadKey: `po:${po._id}:internal`,
        threadSubject: subjectLine(po.poNumber, title, TAG.invoiceReceived),
        dedupeKey: `invoice.received:${invoice._id}`,
        links,
        template: {
          heading: `Invoice ${invoice.invoiceNumber} to verify for ${po.poNumber}`,
          why: `The vendor's invoice for "${title}"${total ? ` (${formatMoney(total)})` : ''} has arrived.`,
          todo: 'Open Pulse Save to verify it and run the 3-way match.',
          next: 'Once it matches, you book the liability and it moves on to payment.',
          lines: [`Reference: ${invoice.internalRef}`],
          path: '/invoices',
        },
      },
    ];
  }
  return [];
}

/** The vendor gets a remittance advice once a payment is released. */
async function paymentEmails(id: string): Promise<Outgoing[]> {
  const payment = await Payment.findById(id);
  if (!payment || !([PAYMENT_STATUS.PROCESSING, PAYMENT_STATUS.RELEASED] as string[]).includes(payment.status)) return [];
  const invoice = await Invoice.findById(payment.invoice).select('invoiceNumber purchaseOrder');
  const po = invoice ? await PurchaseOrder.findById(invoice.purchaseOrder).select('poNumber rfq requisitions vendor') : null;
  if (!invoice || !po) return [];
  const rfq = await RFQ.findById(po.rfq).select('title');
  const vendor = await vendorAddress(payment.vendor);
  return [
    {
      event: 'payment.released',
      journeyStep: 'Payment release',
      audience: 'VENDOR',
      audienceLabel: 'the vendor',
      to: vendor.to,
      threadKey: `po:${po._id}:vendor`,
      threadSubject: subjectLine(po.poNumber, rfq?.title ?? po.poNumber, TAG.paid),
      dedupeKey: `payment.released:${payment._id}`,
      links: { invoice: invoice._id, purchaseOrder: po._id, vendor: payment.vendor, rfq: po.rfq, purchaseRequisition: po.requisitions[0] ?? null },
      template: {
        heading: `Payment released for invoice ${invoice.invoiceNumber}`,
        why: `The hospital has paid your invoice ${invoice.invoiceNumber} for purchase order ${po.poNumber}.`,
        todo: NO_ACTION,
        next: 'The order is complete once the bank confirms the transfer.',
        lines: [
          `Payment reference: ${payment.paymentRef}`,
          `Gross amount: ${formatMoney(payment.grossAmount)}`,
          payment.tdsAmount ? `TDS deducted: ${formatMoney(payment.tdsAmount)}` : '',
          `Net amount: ${formatMoney(payment.netAmount)}`,
          payment.manualRelease ? `Paid by ${payment.mode ?? 'bank transfer'} outside Pulse Save${payment.utr && !payment.utr.startsWith('MANUAL-') ? `, UTR ${payment.utr}` : ''}. Reference: ${payment.utr}. Any payment receipt is attached.` : payment.utr ? `Bank UTR: ${payment.utr}` : 'The bank reference follows once the transfer settles.',
        ].filter(Boolean),
        path: '/invoices',
      },
    },
  ];
}

/**
 * Answers an approver whose "Approved" or "Reject" reply could not be applied, with the reason, in the requisition's thread.
 * Sent once per reply. Never throws.
 */
/** Tells a staff member why their emailed "Approved"/"Rejected" on a PO was not applied. */
export async function notifyPoReplyRefused(messageId: Types.ObjectId, poId: string, userId: Types.ObjectId, reason: string): Promise<void> {
  if (!emailEnabled()) return;
  try {
    const po = await PurchaseOrder.findById(poId).select('poNumber rfq vendor requisitions status');
    if (!po) return;
    const waiting = po.status === PO_STATUS.PENDING_APPROVAL;
    const id = await enqueue({
      event: 'po.reply-refused',
      journeyStep: 'PO generated',
      audience: 'INTERNAL',
      audienceLabel: 'the approver',
      to: await person(userId),
      threadKey: `po:${po._id}:internal`,
      threadSubject: subjectLine(po.poNumber, po.poNumber, TAG.replyRefused),
      dedupeKey: `po.reply-refused:${messageId}`,
      links: { purchaseOrder: po._id, rfq: po.rfq ?? null, vendor: po.vendor ?? null, purchaseRequisition: po.requisitions[0] ?? null, invoice: null },
      template: {
        heading: `Your reply about ${po.poNumber} was not applied`,
        why: `We received your reply, but could not use it: ${reason.replace(/^Not applied:\s*/i, '')}.`,
        todo: waiting ? 'Approve or reject it in Pulse Save.' : NO_ACTION,
        next: 'Nothing else changes.',
        lines: [`Purchase order: ${po.poNumber}`],
        path: '/purchase-orders',
      },
    });
    if (id) await drainOutbox(Date.now() + 10_000, [id]);
  } catch (err) {
    console.warn(`[mail] reply-refused notice failed (${(err as Error).name})`);
  }
}

export async function notifyReplyRefused(messageId: Types.ObjectId, prId: string, userId: Types.ObjectId, reason: string): Promise<void> {
  if (!emailEnabled()) return;
  try {
    const pr = await PurchaseRequisition.findById(prId).select('prNumber title rfq purchaseOrder approvals');
    if (!pr) return;
    const pending = pr.approvals.find((a) => a.status === 'PENDING');
    const id = await enqueue({
      event: 'pr.reply-refused',
      journeyStep: pending ? approvalLabel(pending.role) : 'HOD approval',
      audience: 'INTERNAL',
      audienceLabel: 'the approver',
      to: await person(userId),
      threadKey: `pr:${pr._id}`,
      threadSubject: subjectLine(pr.prNumber, pr.title, TAG.replyRefused),
      dedupeKey: `pr.reply-refused:${messageId}`,
      links: { purchaseRequisition: pr._id, rfq: pr.rfq ?? null, purchaseOrder: pr.purchaseOrder ?? null, vendor: null, invoice: null },
      template: {
        heading: `Your reply about ${pr.prNumber} was not applied`,
        why: `We received your reply, but could not use it: ${reason.replace(/^Not applied:\s*/i, '')}.`,
        todo: pending ? 'Reply again with "Approved" or "Reject: <your reason>", or approve or reject it in Pulse Save.' : NO_ACTION,
        next: pending ? 'Once a valid reply or decision arrives, the requisition moves on.' : 'Nothing else changes.',
        lines: [`Requisition: ${pr.prNumber} (${pr.title})`],
        path: '/requisitions',
      },
    });
    if (id) await drainOutbox(Date.now() + 10_000, [id]);
  } catch (err) {
    console.warn(`[mail] reply-refused notice failed (${(err as Error).name})`);
  }
}

/**
 * A follow-up to the approver a requisition is waiting on: the approval email again, marked as a reminder. It is a
 * `pr.approval` email, so an "Approved" or "Reject: <reason>" reply to it works the same. Returns false if there is
 * nobody to send it to.
 */
export async function notifyFollowUp(prId: string, triggeredBy: string, at: Date): Promise<boolean> {
  const ask = (await requisitionEmails(prId)).find((o) => o.event === 'pr.approval');
  if (!ask) return false;
  const id = await enqueue(
    {
      ...ask,
      threadSubject: `Reminder: ${ask.threadSubject}`,
      dedupeKey: `${ask.dedupeKey}:reminder:${at.getTime()}`,
      template: { ...ask.template, heading: `Reminder: ${ask.template.heading.charAt(0).toLowerCase()}${ask.template.heading.slice(1)}`, why: `This is a reminder. ${ask.template.why}` },
    },
    triggeredBy,
  );
  if (!id) return false;
  await drainOutbox(Date.now() + 10_000, [id]).catch(() => 0);
  return true;
}

/**
 * The PO's buyer (or Admin) reminds the Store to receive the goods: the GRN request again, as a reminder, in the PO's
 * thread. False when there is nothing to ask for (no invoice yet, or a GRN already in).
 */
export async function notifyStoreFollowUp(poId: string, triggeredBy: string, at: Date): Promise<boolean> {
  const invoice = await Invoice.findOne({ purchaseOrder: poId, status: { $ne: 'REJECTED' } }).select('_id');
  const ask = invoice ? (await invoiceEmails(invoice.id)).find((o) => o.event === 'grn.request') : undefined;
  if (!ask) return false;
  const po = await PurchaseOrder.findById(poId).select('poNumber rfq');
  const title = (po && (await RFQ.findById(po.rfq).select('title'))?.title) ?? po?.poNumber ?? '';
  const id = await enqueue(
    {
      ...ask,
      // Under 90 characters with the prefix, the PO code kept whole
      threadSubject: subjectLine(po?.poNumber ?? '', title, TAG.grnRequest, 'Reminder: '),
      dedupeKey: `${ask.dedupeKey}:reminder:${at.getTime()}`,
      template: { ...ask.template, heading: `Reminder: ${ask.template.heading}`, why: `This is a reminder. ${ask.template.why}` },
    },
    triggeredBy,
  );
  if (!id) return false;
  await sendQueued([id]);
  return true;
}

export const EMAIL_EVENTS = {
  requisition: requisitionEmails,
  rfq: rfqEmails,
  purchaseOrder: purchaseOrderEmails,
  goodsReceipt: goodsReceiptEmails,
  invoice: invoiceEmails,
  payment: paymentEmails,
};
export type EmailEventKind = keyof typeof EMAIL_EVENTS;

/**
 * Queues and sends the emails for one record's new state. Never throws: email must not affect the workflow.
 * `triggeredBy` is the person whose action caused it, so the emails show in their Sent tab.
 */
export async function notifyRecord(kind: EmailEventKind, id: string, triggeredBy?: string, attachmentKeys: string[] = []): Promise<void> {
  await sendQueued(await queueRecord(kind, id, triggeredBy, attachmentKeys));
}

/** Queues the emails a record's new state calls for, without sending them. Never throws. */
export async function queueRecord(kind: EmailEventKind, id: string, triggeredBy?: string, attachmentKeys: string[] = []): Promise<Types.ObjectId[]> {
  const queued: Types.ObjectId[] = [];
  if (!emailEnabled() || !Types.ObjectId.isValid(id)) return queued;
  try {
    for (const out of await EMAIL_EVENTS[kind](id)) {
      const queuedId = await enqueue(out, triggeredBy, attachmentKeys);
      if (queuedId) queued.push(queuedId);
    }
  } catch (err) {
    console.warn(`[mail] ${kind} notification failed (${(err as Error).name})`);
  }
  return queued;
}

/** Sends queued emails: after the response when inside a request (so it is not held up), otherwise now. */
export async function sendQueued(ids: Types.ObjectId[], ms = 10_000): Promise<void> {
  if (!ids.length) return;
  const work = drainOutbox(Date.now() + ms, ids).catch((err) => console.warn(`[mail] sending failed (${(err as Error).name})`));
  if (queuedThisRequest.getStore()) afterResponse(work);
  else await work;
}

// ---- "Email sent" for the person whose action sent it ----------------------------------------------

interface QueuedNote {
  from: string;
  to: string[];
  audience: 'VENDOR' | 'INTERNAL';
  message?: string;
  failed?: boolean;
}
/** The emails queued while handling one request */
const queuedThisRequest = new AsyncLocalStorage<QueuedNote[]>();
export const SENT_EMAILS_HEADER = 'X-Sent-Emails';
/** A notice for the person whose action this is, when an email they count on was not sent */
export const reportEmailNote = (message: string) => queuedThisRequest.getStore()?.push({ from: '', to: [], audience: 'INTERNAL', message, failed: true });

/**
 * App middleware: the response to an action carries the emails it queued (from, to) in a header, so the app can say
 * "Email sent" without asking again. A vendor is not shown staff addresses, only that the hospital team was emailed.
 */
export const reportQueuedEmails: RequestHandler = (req, res, next) => {
  const notes: QueuedNote[] = [];
  const json = res.json.bind(res);
  res.json = (payload) => {
    if (notes.length && !res.headersSent) {
      const vendor = req.user?.role === ROLES.VENDOR;
      const shown = notes.map((n) => ({ from: n.from, to: vendor && n.audience === 'INTERNAL' ? ['the hospital team'] : n.to, ...(!vendor && n.message && { message: n.message, failed: n.failed }) }));
      res.setHeader(SENT_EMAILS_HEADER, encodeURIComponent(JSON.stringify(shown)));
    }
    return json(payload);
  };
  queuedThisRequest.run(notes, () => next());
};

/** Work started after the response. On Vercel the function stays alive until it finishes; locally it simply runs. */
export function afterResponse(work: Promise<unknown>) {
  try {
    waitUntil(work);
  } catch {
    /* not on Vercel */
  }
}

type IdOf = (req: Request, body: Record<string, unknown> | undefined) => unknown;
const idOf = (value: unknown): string | undefined => {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  if (value instanceof Types.ObjectId) return value.toString();
  const id = (value as { _id?: unknown })._id;
  return id ? String(id) : undefined;
};

/**
 * Route middleware: after a successful response, emails whoever the record's new state concerns.
 * It reads only the record id from the response, then reloads the record, so it adds nothing to the
 * request and works the same whichever way the record changed.
 */
export const notifyAfter =
  (kind: EmailEventKind, pick: IdOf = (req) => req.params.id): RequestHandler =>
  (req, res, next) => {
    if (!emailEnabled()) return next();
    // Checked before the action runs, so a malformed list is refused instead of half-applied
    let attachmentKeys: string[];
    try {
      attachmentKeys = parseAttachmentKeys(req.get(ATTACHMENTS_HEADER));
    } catch (err) {
      return next(err);
    }
    const json = res.json.bind(res);
    // Started from inside the handler's own call, so the work stays tied to this request on Vercel.
    res.json = (payload) => {
      const id = res.statusCode < 300 ? idOf(pick(req, payload as Record<string, unknown> | undefined)) : undefined;
      if (!id) return json(payload);
      // Queued before the response, so it can say who was emailed; sent just after it
      void queueRecord(kind, id, req.user?.id, attachmentKeys).then((queued) => {
        json(payload);
        return sendQueued(queued);
      });
      return res;
    };
    next();
  };

// ---- The send dialog and the confirmation after it ----------------------------------------------------

/** Whether workflow actions send email right now, and from which address. */
export async function outboundStatus() {
  const settings = await loadSettings();
  const enabled = emailEnabled() && !!settings.gmailConnectedAt && !settings.gmailNeedsReconnect && !!settings.gmailEmail;
  return { enabled, from: enabled ? { name: env.emailFromName, email: settings.gmailEmail ?? '' } : null };
}

/** The vendor-facing actions the send dialog appears before, and who may take each one */
export const COMPOSE_KINDS = {
  rfq: [ROLES.PROCUREMENT],
  purchaseOrder: [ROLES.PROCUREMENT],
  goodsReceipt: [ROLES.STORE],
  invoice: [ROLES.FINANCE],
  payment: [ROLES.FINANCE],
} as const;
export type ComposeKind = keyof typeof COMPOSE_KINDS;

export interface ComposePreview {
  subject: string;
  recipients: { name: string; email: string; label: string }[];
  attachables: Attachable[];
  maxBytes: number;
}

/**
 * What an action is about to send: to whom, the subject and the files that can go with it. For a goods
 * receipt the id is the purchase order's, as the receipt does not exist yet. Null when the record does not exist.
 */
export async function composePreview(kind: ComposeKind, id: string): Promise<ComposePreview | null> {
  const vendorRecipients = async (vendorId?: Types.ObjectId | null) => (await vendorAddress(vendorId)).to.map((a) => ({ name: a.name ?? '', email: a.email, label: 'Vendor' }));
  const poSubject = async (po: { poNumber: string; rfq: Types.ObjectId }, tag: string) => subjectLine(po.poNumber, (await RFQ.findById(po.rfq).select('title'))?.title ?? po.poNumber, tag);
  const base = { maxBytes: MAX_EMAIL_ATTACHMENTS };
  if (kind === 'rfq') {
    const rfq = await RFQ.findById(id);
    if (!rfq) return null;
    const vendors = rfq.invitedVendors.length
      ? await Vendor.find({ _id: { $in: rfq.invitedVendors } }).select('companyName contactPerson email')
      : await Vendor.find({ status: VENDOR_STATUS.APPROVED }).select('companyName contactPerson email').limit(100);
    return {
      ...base,
      subject: subjectLine(rfq.rfqNumber, rfq.title, TAG.rfq),
      recipients: vendors.map((v) => ({ name: v.contactPerson || v.companyName, email: v.email, label: `Vendor · ${v.companyName}` })),
      attachables: await listAttachables({ rfq: rfq._id }, { rfqPdf: true }),
    };
  }
  if (kind === 'purchaseOrder' || kind === 'goodsReceipt') {
    const po = await PurchaseOrder.findById(id).select('poNumber rfq vendor');
    if (!po) return null;
    return {
      ...base,
      subject: await poSubject(po, kind === 'goodsReceipt' ? TAG.grn : TAG.issued),
      recipients: await vendorRecipients(po.vendor),
      attachables: await listAttachables({ purchaseOrder: po._id, rfq: po.rfq }, { poPdf: true, grnPhotos: kind === 'goodsReceipt' }),
    };
  }
  const invoice = kind === 'invoice' ? await Invoice.findById(id).select('purchaseOrder vendor') : null;
  const payment = kind === 'payment' ? await Payment.findById(id).select('invoice vendor') : null;
  const invoiceId = invoice?._id ?? payment?.invoice;
  const inv = invoice ?? (invoiceId ? await Invoice.findById(invoiceId).select('purchaseOrder vendor') : null);
  const po = inv ? await PurchaseOrder.findById(inv.purchaseOrder).select('poNumber rfq vendor') : null;
  if (!inv || !po) return null;
  return {
    ...base,
    subject: await poSubject(po, payment ? TAG.paid : TAG.invoiceRejected),
    recipients: await vendorRecipients(payment?.vendor ?? inv.vendor),
    // The PO is offered, unticked: the vendor already has it, but it can help with a dispute
    attachables: (await listAttachables({ purchaseOrder: po._id, invoice: inv._id }, { poPdf: true })).map((a) => (a.key === 'pdf:po' ? { ...a, selected: false } : a)),
  };
}

/** Emails this person's action just queued for a record, newest first: what the confirmation after an action reports. */
export async function recentSentBy(userId: string, kind: ComposeKind | 'requisition', id: string) {
  const field = { rfq: 'links.rfq', purchaseOrder: 'links.purchaseOrder', goodsReceipt: 'links.purchaseOrder', invoice: 'links.invoice', payment: 'links.invoice', requisition: 'links.purchaseRequisition' }[kind];
  let recordId = new Types.ObjectId(id);
  if (kind === 'payment') {
    const payment = await Payment.findById(id).select('invoice');
    if (!payment) return [];
    recordId = payment.invoice;
  }
  const since = new Date(Date.now() - 2 * 60_000);
  const messages = await EmailMessage.find({ direction: 'OUT', triggeredBy: new Types.ObjectId(userId), [field]: recordId, createdAt: { $gte: since } })
    .sort({ createdAt: -1 })
    .limit(50)
    .select('to audience audienceLabel sendStatus event outAttachments from');
  return messages.map((m) => ({
    id: m.id,
    to: m.to.map((a) => ({ name: a.name ?? null, email: a.email })),
    audience: m.audience ?? null,
    audienceLabel: m.audienceLabel ?? null,
    sendStatus: m.sendStatus ?? null,
    event: m.event ?? null,
    from: m.from.email || null,
    attachments: (m.outAttachments ?? []).map((a) => a.name),
  }));
}

export const bodyId: IdOf = (_req, body) => body;
export const bodyField =
  (field: string): IdOf =>
  (_req, body) =>
    body?.[field];

// ---- One-time backfill ---------------------------------------------------------------------------------

export interface RecipientBackfillItem {
  id: string;
  subject: string;
  date: string;
  /** Names of the staff accounts found for its addresses (none: a vendor or an unknown address) */
  users: string[];
  done?: boolean;
}

/**
 * Records the recipient accounts on emails sent before they were recorded, by matching their To and Cc addresses to
 * staff accounts (vendors have no Mailbox). Every such email gets the list, even an empty one, which marks it done:
 * running it again changes nothing. With `apply` unset it only lists what it would do.
 */
export async function backfillRecipientUserIds(opts: { apply: boolean; limit?: number }): Promise<RecipientBackfillItem[]> {
  const pending = await EmailMessage.find({ direction: 'OUT', recipientUserIds: { $exists: false } })
    .sort({ receivedAt: 1 })
    .limit(opts.limit ?? 5000)
    .select('to cc subject receivedAt sentAt');
  const addresses = [...new Set(pending.flatMap((m) => [...m.to, ...m.cc].map((a) => a.email.trim().toLowerCase())))];
  const users = await User.find({ email: { $in: addresses }, role: { $ne: ROLES.VENDOR } }).select('email name');
  const byEmail = new Map(users.map((u) => [u.email, u]));
  const items: RecipientBackfillItem[] = [];
  for (const message of pending) {
    const found = [...message.to, ...message.cc].map((a) => byEmail.get(a.email.trim().toLowerCase())).filter((u, i, all): u is NonNullable<typeof u> => !!u && all.indexOf(u) === i);
    const item: RecipientBackfillItem = { id: message.id, subject: message.subject, date: (message.sentAt ?? message.receivedAt).toISOString(), users: found.map((u) => u.name) };
    if (opts.apply) {
      // Only while still unset, so a run alongside a new send, or a second run, never overwrites a recorded list
      const result = await EmailMessage.updateOne({ _id: message._id, recipientUserIds: { $exists: false } }, { $set: { recipientUserIds: found.map((u) => u._id) } });
      item.done = result.modifiedCount > 0;
    }
    items.push(item);
  }
  return items;
}

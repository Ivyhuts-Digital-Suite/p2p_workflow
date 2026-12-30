import { Request, Response } from 'express';
import { FilterQuery, Types } from 'mongoose';
import { ROLES } from '../../constants/roles';
import { currentUser } from '../../middleware/auth';
import { DocumentType, EmailMessage, EmailMessageDocument, IEmailMessage, LinkKind, MAIL_CATEGORIES } from '../../models/EmailMessage';
import { Invoice } from '../../models/Invoice';
import { PurchaseOrder } from '../../models/PurchaseOrder';
import { PurchaseRequisition } from '../../models/PurchaseRequisition';
import { RFQ } from '../../models/RFQ';
import { Vendor } from '../../models/Vendor';
import { readDriveFile, saveAttachmentToDrive } from '../../services/driveStorage.service';
import { GoogleError, gateway } from '../../services/googleGateway.service';
import { accessTokenFor, loadSettings } from '../../services/integrations.service';
import { hasCompanyMailbox, mailScope, mailTab } from '../../services/mailAccess.service';
import { paymentChangeAlert } from '../../services/mailClassify.service';
import { resolveDocument } from '../../services/mailMatch.service';
import { reclassify, syncMailbox } from '../../services/mailSync.service';
import { captureDocument, documentSet, ocrHint, refreshDocumentSet, setDocument } from '../../services/mailWorkflow.service';
import { billableByPo, documentCheck } from '../../services/emailGuide.service';
import { InvoiceLineInput } from '../invoice/invoice.controller';
import { acceptEmailedInvoice } from '../../services/invoiceReview.service';
import { oid } from '../../utils/objectId';
import { GoodsReceipt } from '../../models/GoodsReceipt';
import { storedFileView } from '../../models/storedFile';
import { afterResponse, COMPOSE_KINDS, notifyEmailedInvoiceRejected, ComposeKind, composePreview, outboundStatus as outboundStatus_, recentSentBy } from '../../services/notify.service';
import { AuthUser } from '../../types/auth';
import { ApiError } from '../../utils/ApiError';
import { asyncHandler } from '../../utils/asyncHandler';

const PAGE_SIZE = 25;

/** What this person may see of the mailbox (see mailScope: everything for the Admin, Auditor and Procurement; their own mail for others). */
const scopeFor = (user: AuthUser) => mailScope(user);

/** Starts the usual sync after the reply has gone, outside this request (Vercel keeps the function alive for it). */
const syncAfterResponse = (res: Response) =>
  afterResponse(new Promise<void>((done) => { res.once('finish', done); res.once('close', done); }).then(() => syncMailbox()).catch(() => null));

const LINK_POPULATE = [
  { path: 'links.vendor', select: 'companyName vendorCode' },
  { path: 'links.purchaseRequisition', select: 'prNumber title' },
  { path: 'links.rfq', select: 'rfqNumber title' },
  { path: 'links.purchaseOrder', select: 'poNumber' },
  { path: 'links.invoice', select: 'invoiceNumber internalRef' },
];

type Populated = { _id: Types.ObjectId; [key: string]: unknown } | null | undefined;
const LABEL: Record<LinkKind, (d: Populated) => string> = {
  vendor: (d) => String(d?.companyName ?? ''),
  purchaseRequisition: (d) => String(d?.prNumber ?? ''),
  rfq: (d) => String(d?.rfqNumber ?? ''),
  purchaseOrder: (d) => String(d?.poNumber ?? ''),
  invoice: (d) => `${d?.invoiceNumber ?? ''}${d?.internalRef ? ` (${d.internalRef})` : ''}`,
};

function linksView(message: EmailMessageDocument) {
  const links = (message.links ?? {}) as unknown as Record<LinkKind, Populated>;
  return (Object.keys(LABEL) as LinkKind[]).flatMap((kind) => {
    const doc = links[kind];
    if (!doc) return [];
    const id = doc instanceof Types.ObjectId ? doc.toString() : String(doc._id);
    return [{ kind, id, label: doc instanceof Types.ObjectId ? '' : LABEL[kind](doc) }];
  });
}

const addressText = (a: { name?: string; email: string }) => ({ name: a.name ?? null, email: a.email });

function summaryView(message: EmailMessageDocument, user: AuthUser) {
  return {
    id: message.id,
    direction: message.direction,
    threadId: message.gmailThreadId ?? null,
    from: addressText(message.from),
    to: message.to.slice(0, 5).map(addressText),
    subject: message.subject,
    snippet: message.snippet,
    receivedAt: message.sentAt ?? message.receivedAt,
    category: message.category,
    categorySource: message.categorySource,
    status: message.status,
    unread: !message.readBy.some((id) => id.equals(user.id)),
    attachmentCount: message.attachments.length,
    senderVerified: message.senderVerified,
    senderType: message.senderType,
    // Saved when it arrived; older mail is checked here (the list has the snippet, the full view the whole text)
    paymentAlert: message.direction === 'IN' && (!!message.paymentAlert || paymentChangeAlert({ senderVerified: message.senderVerified, subject: message.subject, bodyText: message.bodyText ?? message.snippet })),
    links: linksView(message),
    suggestionCount: message.suggestions.length,
    matchMethod: message.matchMethod ?? null,
    needsLinking: !!message.needsLinking,
    needsLinkingReason: message.needsLinking ? (message.needsLinkingReason ?? null) : null,
    sendStatus: message.sendStatus ?? null,
    audienceLabel: message.audienceLabel ?? null,
    // The PO, GRN or invoice document it carries, and what a reply did (an emailed approval)
    document: message.document ? { type: message.document.type, source: message.document.source, via: message.document.via ?? null, purchaseOrder: message.document.purchaseOrder?.toString() ?? null } : null,
    workflowAction: message.workflowAction ? { kind: message.workflowAction.kind, result: message.workflowAction.result, detail: message.workflowAction.detail } : null,
    ocr: message.ocr ? { documentType: message.ocr.documentType, confidence: message.ocr.confidence, documentNumber: message.ocr.documentNumber ?? null, referenceIds: message.ocr.referenceIds, vendorName: message.ocr.vendorName ?? null, grandTotal: message.ocr.grandTotal ?? null, filename: message.ocr.filename } : null,
  };
}

function fullView(message: EmailMessageDocument, user: AuthUser) {
  return {
    ...summaryView(message, user),
    to: message.to.map(addressText),
    cc: message.cc.map(addressText),
    bodyText: message.bodyText,
    summary: message.summary ?? null,
    matchMethod: message.matchMethod ?? null,
    suggestions: message.suggestions.map((s) => ({ kind: s.kind, id: s.id.toString(), label: s.label, source: s.source })),
    attachments: message.attachments.map((a) => ({
      id: a._id.toString(),
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
      savedToDrive: !!a.driveFileId,
      // Opens in Google Drive for people the Drive folder is shared with; the download button works for everyone
      driveUrl: a.driveFileId ? `https://drive.google.com/file/d/${encodeURIComponent(a.driveFileId)}/view` : null,
      driveSkipped: a.driveSkipped ?? null,
    })),
    event: message.event ?? null,
    lastSendError: message.lastSendError ?? null,
  };
}

const asText = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const asId = (value: unknown) => {
  const text = asText(value);
  return text && Types.ObjectId.isValid(text) ? new Types.ObjectId(text) : undefined;
};

async function findInScope(req: Request): Promise<EmailMessageDocument> {
  const user = currentUser(req);
  if (!Types.ObjectId.isValid(req.params.id)) throw ApiError.notFound('Email');
  const message = await EmailMessage.findOne({ $and: [{ _id: req.params.id }, await scopeFor(user)] }).populate(LINK_POPULATE);
  if (!message) throw ApiError.notFound('Email');
  return message;
}

/** The mailbox: newest first, searched and filtered, within what the caller's role may see. */
export const listMail = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  // Opening the page and its refresh ask for a sync; it runs after this reply (the list never waits for Gmail), and the
  // server skips it if one ran in the last 30 seconds. New mail shows on the next refresh.
  const sync = null as Awaited<ReturnType<typeof syncMailbox>> | null;
  if (req.query.sync === '1') syncAfterResponse(res);

  const and: FilterQuery<IEmailMessage>[] = [await scopeFor(user)];
  const q = asText(req.query.q);
  if (q) and.push({ $text: { $search: q.slice(0, 200) } });
  // A tab: Gmail's direction in the company mailbox, the person's own point of view in "My mail"
  const direction = asText(req.query.direction);
  if (direction === 'IN' || direction === 'OUT') and.push(await mailTab(user, direction));
  const category = asText(req.query.category);
  if (category && (MAIL_CATEGORIES as readonly string[]).includes(category)) and.push({ category });
  else if (category === 'ALL') {
    // Every category, spam included
  } else if (req.query.work === '1') and.push({ category: { $nin: NOT_WORK } });
  else and.push({ category: { $ne: 'SPAM' } });
  const status = asText(req.query.status);
  if (status === 'NEW' || status === 'REVIEWED' || status === 'DISMISSED') and.push({ status });
  else if (status !== 'ALL') and.push({ status: { $ne: 'DISMISSED' } });
  if (req.query.linked === 'yes') and.push({ $or: LINK_FIELDS.map((f) => ({ [f]: { $ne: null } })) });
  if (req.query.linked === 'no') and.push(Object.fromEntries(LINK_FIELDS.map((f) => [f, null])));
  // The "Needs linking" queue: a document attached, but no PO or PR found for it
  if (req.query.linked === 'needs') and.push({ needsLinking: true });
  if (req.query.unverified === '1') and.push({ direction: 'IN', senderVerified: false });
  if (req.query.attachments === '1') and.push({ 'attachments.0': { $exists: true } });
  if (req.query.unread === '1') and.push({ readBy: { $ne: new Types.ObjectId(user.id) } });
  for (const [param, field] of [['po', 'links.purchaseOrder'], ['pr', 'links.purchaseRequisition'], ['rfq', 'links.rfq'], ['vendor', 'links.vendor']] as const) {
    const id = asId(req.query[param]);
    if (id) and.push({ [field]: id });
  }
  const from = asText(req.query.from);
  const to = asText(req.query.to);
  if (from || to) {
    const range: Record<string, Date> = {};
    if (from && !Number.isNaN(Date.parse(from))) range.$gte = new Date(from);
    if (to && !Number.isNaN(Date.parse(to))) range.$lte = new Date(new Date(to).getTime() + 86_399_999);
    if (Object.keys(range).length) and.push({ receivedAt: range });
  }

  const page = Math.max(1, Math.min(200, Number(req.query.page) || 1));
  const filter = { $and: and };
  const [items, total, settings] = await Promise.all([
    EmailMessage.find(filter)
      // "Received order": when Pulse Save took it in, so a wrongly dated email is still on top
      .sort(req.query.order === 'arrived' ? { createdAt: -1, receivedAt: -1 } : { receivedAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .select('-bodyText -bodyHtml')
      .populate(LINK_POPULATE),
    EmailMessage.countDocuments(filter),
    loadSettings(),
  ]);
  res.json({
    items: items.map((m) => summaryView(m, user)),
    total,
    page,
    pageSize: PAGE_SIZE,
    canManage: MANAGERS.includes(user.role),
    view: hasCompanyMailbox(user) ? 'company' : 'personal',
    mailbox: {
      connected: !!settings.gmailConnectedAt,
      needsReconnect: settings.gmailNeedsReconnect,
      email: settings.gmailEmail ?? null,
      lastSyncAt: sync?.lastSyncAt ?? settings.gmailLastSyncAt ?? null,
      more: sync?.more ?? false,
    },
  });
});

/**
 * Incoming mail the Received tab hides by default (`work=1`) and the badge leaves out: only Spam, which is Gmail's
 * verdict (or a person's). Other stays visible: a real person's email filed there must not go unseen.
 */
const NOT_WORK = ['SPAM'];

/**
 * What counts as unread for each tab, per person: the tab itself (mailTab, the same filter its list uses), not read by
 * them. Received matches the Received tab's default view (no Spam, nothing dismissed); Sent counts emails Pulse Save
 * actually delivered.
 */
async function unreadFilters(user: AuthUser) {
  const notRead = { readBy: { $ne: new Types.ObjectId(user.id) } };
  return {
    IN: { $and: [await mailTab(user, 'IN'), notRead, { category: { $nin: NOT_WORK }, status: { $ne: 'DISMISSED' } }] },
    OUT: { $and: [await mailTab(user, 'OUT'), notRead, { sendStatus: 'SENT' }] },
  } as Record<'IN' | 'OUT', FilterQuery<IEmailMessage>>;
}

/** The unread badges: Received and Sent. `sync=1` (the app's background refresh) first asks for new mail; the server throttles it. */
export const unreadCounts = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  if (req.query.sync === '1') syncAfterResponse(res);
  const filters = await unreadFilters(user);
  const [received, sent] = await Promise.all([EmailMessage.countDocuments(filters.IN), EmailMessage.countDocuments(filters.OUT)]);
  res.json({ received, sent, total: received + sent });
});

/** Marks every unread email on one tab as read, for the caller only. */
export const markAllRead = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const direction = req.body.direction as 'IN' | 'OUT';
  const result = await EmailMessage.updateMany((await unreadFilters(user))[direction], { $addToSet: { readBy: new Types.ObjectId(user.id) } });
  res.json({ updated: result.modifiedCount });
});

const LINK_FIELDS = ['links.vendor', 'links.purchaseRequisition', 'links.rfq', 'links.purchaseOrder', 'links.invoice'];
const MANAGERS: string[] = [ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.ADMIN];

export const getMail = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const message = await findInScope(req);
  await EmailMessage.updateOne({ _id: message._id }, { $addToSet: { readBy: new Types.ObjectId(user.id) } });
  message.readBy.push(new Types.ObjectId(user.id));
  res.json(fullView(message, user));
});

/** Every message in one Gmail thread that the caller may see, oldest first. */
export const getThread = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const threadId = String(req.params.threadId).slice(0, 100);
  const messages = await EmailMessage.find({ $and: [{ gmailThreadId: threadId }, await scopeFor(user)] })
    .sort({ receivedAt: 1 })
    .limit(100)
    .populate(LINK_POPULATE);
  if (!messages.length) throw ApiError.notFound('Thread');
  await EmailMessage.updateMany({ _id: { $in: messages.map((m) => m._id) } }, { $addToSet: { readBy: new Types.ObjectId(user.id) } });
  res.json(messages.map((m) => fullView(m, user)));
});

/** The emails on one journey card: everything linked to its PR, RFQ or PO. */
export const recordMail = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const or: FilterQuery<IEmailMessage>[] = [];
  const pr = asId(req.query.pr);
  const rfq = asId(req.query.rfq);
  const po = asId(req.query.po);
  if (pr) or.push({ 'links.purchaseRequisition': pr });
  if (rfq) or.push({ 'links.rfq': rfq });
  if (po) or.push({ 'links.purchaseOrder': po });
  if (!or.length) return res.json([]);
  const messages = await EmailMessage.find({ $and: [{ $or: or }, await scopeFor(user)] })
    .sort({ receivedAt: -1 })
    .limit(50)
    .select('-bodyHtml')
    .populate(LINK_POPULATE);
  res.json(messages.map((m) => fullView(m, user)));
});

/** Check now: a sync that skips the 30-second wait (but not a 5-second one). */
export const syncNow = asyncHandler(async (_req, res) => {
  const result = await syncMailbox({ force: true });
  if (result.status === 'not_connected') throw ApiError.unprocessable('Gmail is not connected. An administrator can connect it in Settings.');
  if (result.status === 'reconnect') throw ApiError.conflict('Gmail access was revoked or has expired. Reconnect Gmail.');
  if (result.status === 'failed') throw new ApiError(502, 'Could not reach Gmail right now. Try again in a moment.');
  res.json(result);
});

/** Downloads an attachment, from Drive if a copy is saved there, else from Gmail. Always as a download, never shown in the page. */
export const downloadAttachment = asyncHandler(async (req, res: Response) => {
  const message = await findInScope(req);
  const attachment = message.attachments.find((a) => a._id.equals(req.params.attachmentId));
  if (!attachment) throw ApiError.notFound('Attachment');
  let data: Buffer;
  try {
    if (attachment.driveFileId) data = (await readDriveFile(attachment.driveFileId)).data;
    else if (message.gmailId && attachment.gmailAttachmentId) data = await gateway().getAttachment(await accessTokenFor('gmail'), message.gmailId, attachment.gmailAttachmentId);
    else throw ApiError.notFound('Attachment');
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, `The attachment could not be fetched right now${err instanceof GoogleError && err.reauthRequired ? ': reconnect Google in Settings' : ''}.`);
  }
  const filename = attachment.filename.replace(/[^\w.\- ()]+/g, '_').slice(0, 150) || 'attachment';
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(data);
});

export const saveToDrive = asyncHandler(async (req, res) => {
  const message = await findInScope(req);
  try {
    await saveAttachmentToDrive(message.id, String(req.params.attachmentId));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, 'Could not save to Drive right now. Try again in a moment.');
  }
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, currentUser(req)));
});

/** Whether workflow actions send email now, and the shared address they go from */
export const outboundStatus = asyncHandler(async (_req, res) => {
  res.json(await outboundStatus_());
});

const isComposeKind = (value: unknown): value is ComposeKind => typeof value === 'string' && Object.prototype.hasOwnProperty.call(COMPOSE_KINDS, value);

/** The send dialog: recipients, subject and attachable files for one vendor-facing action, for the people who take it. */
export const outboundPreview = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const kind = req.query.kind;
  const id = asId(req.query.id);
  if (!isComposeKind(kind) || !id) throw ApiError.unprocessable('Choose a record');
  if (user.role !== ROLES.ADMIN && !(COMPOSE_KINDS[kind] as readonly string[]).includes(user.role)) throw ApiError.forbidden('You do not take this action');
  const preview = await composePreview(kind, id.toString());
  if (!preview) throw ApiError.notFound('Record');
  res.json(preview);
});

/** What the caller's action on a record just emailed, for the confirmation shown after it. Only their own sends. */
export const outboundRecent = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const kind = req.query.kind;
  const id = asId(req.query.id);
  if (!(isComposeKind(kind) || kind === 'requisition') || !id) throw ApiError.unprocessable('Choose a record');
  res.json(await recentSentBy(user.id, kind, id.toString()));
});

async function recordExists(kind: LinkKind, id: string): Promise<boolean> {
  const models = { vendor: Vendor, purchaseRequisition: PurchaseRequisition, rfq: RFQ, purchaseOrder: PurchaseOrder, invoice: Invoice } as const;
  return !!(await (models[kind] as typeof Vendor).exists({ _id: id }));
}

/** Confirms a link: a suggestion, or one a person chose. Only records that exist can be linked. */
/** Open POs and PRs to pick from when linking an email by hand ("Needs linking"), newest first */
export const linkTargets = asyncHandler(async (_req, res) => {
  const [pos, prs] = await Promise.all([
    PurchaseOrder.find({ status: { $nin: ['CANCELLED', 'CLOSED'] } }).select('poNumber vendor rfq grandTotal').populate('vendor', 'companyName').populate('rfq', 'title').sort({ createdAt: -1 }).limit(40),
    PurchaseRequisition.find({ status: { $nin: ['CANCELLED', 'DRAFT'] } }).select('prNumber title').sort({ createdAt: -1 }).limit(40),
  ]);
  res.json([
    ...pos.map((p) => ({ kind: 'purchaseOrder', id: p._id, label: `${p.poNumber} · ${(p.rfq as unknown as { title?: string } | null)?.title ?? ''} · ${(p.vendor as unknown as { companyName?: string } | null)?.companyName ?? ''}`.replace(/ · (?= · |$)/g, '') })),
    ...prs.map((p) => ({ kind: 'purchaseRequisition', id: p._id, label: `${p.prNumber} · ${p.title}` })),
  ]);
});

export const linkMail = asyncHandler(async (req, res) => {
  const message = await findInScope(req);
  const { kind, id, number } = req.body as { kind?: LinkKind; id?: string; number?: string };
  const set: Record<string, unknown> = {};
  let linkedId: Types.ObjectId;
  if (number) {
    // A typed number links the record and the ones around it (a PO's vendor, RFQ and PR).
    const doc = await resolveDocument(number.trim());
    if (!doc) throw ApiError.unprocessable(`No PR, RFQ, PO, invoice or GRN numbered ${number.trim()}`);
    for (const [field, value] of Object.entries(doc.links)) if (value) set[`links.${field}`] = value;
    linkedId = doc.id;
  } else {
    if (!(await recordExists(kind!, id!))) throw ApiError.unprocessable('That record does not exist');
    linkedId = new Types.ObjectId(id);
    set[`links.${kind}`] = linkedId;
    if (kind === 'purchaseOrder' && !message.links?.vendor) {
      const po = await PurchaseOrder.findById(id).select('vendor');
      if (po) set['links.vendor'] = po.vendor;
    }
  }
  if (!message.matchMethod) set.matchMethod = 'manual';
  set.needsLinking = false;
  await EmailMessage.updateOne({ _id: message._id }, { $set: set, $pull: { suggestions: { id: linkedId } } });
  // Linked to its PO by hand, a PO, GRN or invoice document can now be attached
  const linked = await EmailMessage.findById(message._id);
  if (linked && !linked.document) await captureDocument(linked).catch(() => null);
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, currentUser(req)));
});

export const unlinkMail = asyncHandler(async (req, res) => {
  const message = await findInScope(req);
  const { kind } = req.body as { kind: LinkKind };
  await EmailMessage.updateOne({ _id: message._id }, { $set: { [`links.${kind}`]: null } });
  // Unlinked from its PO, a document read automatically goes with it (one a person set stays)
  const poId = message.document?.purchaseOrder;
  if (kind === 'purchaseOrder' && poId && message.document?.source === 'auto') {
    await EmailMessage.updateOne({ _id: message._id }, { $unset: { document: '' } });
    await refreshDocumentSet(poId);
  }
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, currentUser(req)));
});

export const setStatus = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const message = await findInScope(req);
  const status = req.body.status as string;
  await EmailMessage.updateOne(
    { _id: message._id },
    status === 'NEW' ? { $set: { status }, $unset: { reviewedBy: '', reviewedAt: '' } } : { $set: { status, reviewedBy: new Types.ObjectId(user.id), reviewedAt: new Date() } },
  );
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, user));
});

export const setCategory = asyncHandler(async (req, res) => {
  const message = await findInScope(req);
  await EmailMessage.updateOne({ _id: message._id }, { $set: { category: req.body.category, categorySource: 'manual', classifyPending: false } });
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, currentUser(req)));
});

export const reclassifyMail = asyncHandler(async (req, res) => {
  const message = await findInScope(req);
  if (message.direction !== 'IN') throw ApiError.unprocessable('Only incoming mail is sorted');
  const fresh = await EmailMessage.findById(message._id);
  await reclassify(fresh!, true);
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, currentUser(req)));
});

// ---- PO, GRN and invoice documents read from email --------------------------------------------------------

const documentView = (m: EmailMessageDocument) => ({
  id: m.id,
  type: m.document?.type,
  source: m.document?.source,
  from: addressText(m.from),
  subject: m.subject,
  receivedAt: m.receivedAt,
  attachments: m.attachments.map((a) => ({ id: a._id.toString(), filename: a.filename, mimeType: a.mimeType, size: a.size })),
});

/** Roles that see every PO's documents: they verify, source or oversee them */
const ALL_DOCUMENTS = [ROLES.ADMIN, ROLES.AUDITOR, ROLES.PROCUREMENT, ROLES.FINANCE] as string[];

/** The PO behind a PR or PO id, if the caller may see its documents */
async function documentOrder(req: Request) {
  const user = currentUser(req);
  const po = asId(req.query.po);
  const pr = asId(req.query.pr);
  const order = po
    ? await PurchaseOrder.findById(po).select('poNumber vendor requisitions documentReview')
    : pr
      ? await PurchaseOrder.findOne({ requisitions: pr, status: { $nin: ['CANCELLED', 'REJECTED'] } }).sort({ createdAt: -1 }).select('poNumber vendor requisitions documentReview')
      : null;
  if (!order) return null;
  if (!ALL_DOCUMENTS.includes(user.role)) {
    // Others see the documents their Mailbox would show them on this order
    const visible = await EmailMessage.exists({ $and: [{ 'links.purchaseOrder': order._id }, await scopeFor(user)] });
    if (!visible && user.role !== ROLES.STORE) return null;
  }
  return order;
}

/** The PO's buyer reviews an emailed invoice (Admin may too) */
const mayReviewInvoice = (user: AuthUser, po: { createdBy?: Types.ObjectId | null }) => user.role === ROLES.ADMIN || (user.role === ROLES.PROCUREMENT && po.createdBy?.toString() === user.id);

/**
 * One PO's PO, GRN and invoice documents side by side, each with what OCR read and a match / flag banner against the
 * records, the portal records themselves, Finance's review, and for its buyer the emailed invoices to accept or reject.
 */
/**
 * The same document emailed more than once (same files by name and size, same number and total as OCR read them)
 * is shown once: the latest copy, or the one already reviewed. Every email stays in the PO's email thread.
 */
function distinctDocuments(rows: EmailMessageDocument[]): (EmailMessageDocument & { copies?: number })[] {
  const signature = (m: EmailMessageDocument) =>
    [
      m.attachments.map((a) => `${a.filename.trim().toLowerCase()}:${a.size}`).sort().join('|'),
      (m.ocr?.documentNumber ?? '').trim().toUpperCase(),
      m.ocr?.grandTotal ?? '',
    ].join('#');
  const byKey = new Map<string, { keep: EmailMessageDocument; copies: number }>();
  // Newest first already; a copy with a review decision is kept over an unreviewed one
  for (const m of [...rows].sort((a, b) => Number(!!b.invoiceReview) - Number(!!a.invoiceReview))) {
    const k = m.attachments.length ? signature(m) : m.id;
    const seen = byKey.get(k);
    if (seen) seen.copies += 1;
    else byKey.set(k, { keep: m, copies: 1 });
  }
  const kept = new Map([...byKey.values()].map((v) => [v.keep.id as string, v.copies]));
  return rows.filter((m) => kept.has(m.id)).map((m) => Object.assign(m, { copies: kept.get(m.id) }));
}

export const recordDocuments = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const found = await documentOrder(req);
  if (!found) return res.json(null);
  const order = (await PurchaseOrder.findById(found._id).populate('vendor', 'companyName'))!;
  const set = await documentSet(order._id);
  const review = order.documentReview;
  const [grns, invoices, billable] = await Promise.all([
    GoodsReceipt.find({ purchaseOrder: order._id }).select('grnNumber createdAt files').sort({ createdAt: 1 }),
    Invoice.find({ purchaseOrder: order._id }).select('invoiceNumber internalRef total status sourceEmail vendor'),
    billableByPo([order]),
  ]);
  const vendorName = (order.vendor as unknown as { companyName?: string } | null)?.companyName;
  const vendorId = (order.vendor as unknown as { _id: Types.ObjectId })._id;
  const grnNumbers = grns.map((g) => g.grnNumber);
  const canReview = mayReviewInvoice(user, order);
  // The same vendor and invoice number, in the portal or in another emailed invoice
  const key = (v?: string | null) => (v ?? '').trim().toUpperCase();
  const numbers = set.INVOICE.map((m) => key(m.ocr?.documentNumber)).filter(Boolean);
  const [others, vendorInvoices] = numbers.length
    ? await Promise.all([
        EmailMessage.find({ direction: 'IN', 'document.type': 'INVOICE', $or: [{ 'links.vendor': vendorId }, { 'document.purchaseOrder': order._id }], 'ocr.documentNumber': { $ne: null } }).select('ocr.documentNumber receivedAt'),
        Invoice.find({ vendor: vendorId, invoiceNumber: { $in: numbers } }).select('invoiceNumber internalRef sourceEmail'),
      ])
    : [[], []];
  const duplicateOf = (m: EmailMessageDocument) => {
    const no = key(m.ocr?.documentNumber);
    if (!no) return undefined;
    const portal = vendorInvoices.find((i) => key(i.invoiceNumber) === no && !i.sourceEmail?.equals(m._id));
    if (portal) return `already in the portal as ${portal.internalRef}`;
    const emailed = others.find((o) => !o._id.equals(m._id) && key(o.ocr?.documentNumber) === no);
    return emailed ? `also emailed ${emailed.receivedAt.toISOString().slice(0, 10)}` : undefined;
  };
  const view = (m: EmailMessageDocument & { copies?: number }) => ({
    ...documentView(m),
    // The same document emailed again: shown once, with how many times it came
    ...((m.copies ?? 1) > 1 && { copies: m.copies }),
    ocr: m.ocr ? { documentType: m.ocr.documentType, confidence: m.ocr.confidence, documentNumber: m.ocr.documentNumber ?? null, documentDate: m.ocr.documentDate ?? null, referenceIds: m.ocr.referenceIds, vendorName: m.ocr.vendorName ?? null, grandTotal: m.ocr.grandTotal ?? null } : null,
    check: documentCheck(m.document!.type as 'PO' | 'GRN' | 'INVOICE', m.ocr, {
      poNumber: order.poNumber,
      poTotal: order.grandTotal,
      billable: billable.get(order.id) ?? order.grandTotal,
      vendorName,
      grnNumbers,
      duplicateOf: m.document?.type === 'INVOICE' ? duplicateOf(m) : undefined,
      failed: { error: m.ocrError, attempts: m.ocrAttempts },
    }),
    ...(m.document?.type === 'INVOICE' && !m.invoiceReview && m.invoiceAutoCheck && { autoCheck: `Not matched — please review on your own: ${m.invoiceAutoCheck}` }),
    ...(m.document?.type === 'INVOICE' && {
      review: m.invoiceReview ? { decision: m.invoiceReview.decision, at: m.invoiceReview.at, reason: m.invoiceReview.reason ?? null } : null,
      canReview: canReview && !m.invoiceReview,
    }),
  });
  res.json({
    purchaseOrder: { id: order.id, poNumber: order.poNumber, vendor: vendorName ?? '', grandTotal: order.grandTotal, billable: billable.get(order.id) ?? order.grandTotal },
    // What the Accept form starts from: each line still open to invoice, at the PO's price and tax
    lines: canReview ? order.items.filter((i) => i.quantity > (i.invoicedQty ?? 0)).map((i) => ({ id: i._id.toString(), title: i.title || i.description, open: i.quantity - (i.invoicedQty ?? 0), uom: i.uom, unitPrice: i.unitPrice, taxRate: i.taxRate })) : [],
    portal: {
      grns: grnNumbers,
      // Each portal GRN's attached files (signed GRN, delivery challan), opened at /grn/:id/files/:fileId
      grnFiles: grns.filter((g) => g.files?.length).map((g) => ({ grnId: g.id as string, grnNumber: g.grnNumber, files: g.files.map(storedFileView) })),
      invoices: invoices.filter((i) => i.status !== 'REJECTED').map((i) => ({ number: i.invoiceNumber, total: i.total, status: i.status, fromEmail: !!i.sourceEmail })),
    },
    PO: distinctDocuments(set.PO).map(view),
    GRN: distinctDocuments(set.GRN).map(view),
    INVOICE: distinctDocuments(set.INVOICE).map(view),
    review: { readyAt: review?.readyAt ?? null, verifiedAt: review?.verifiedAt ?? null, remarks: review?.remarks ?? null },
  });
});

/**
 * The PO's buyer accepts an emailed invoice, which creates the portal invoice from the reviewed fields (the email
 * kept as its source, so nothing is typed twice) and runs the 3-way match; or rejects it with a reason, which the
 * vendor is emailed, and the Invoice step goes back to waiting on the vendor.
 */
export const reviewEmailedInvoice = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const message = await EmailMessage.findById(req.params.id);
  if (!message || message.direction !== 'IN' || message.document?.type !== 'INVOICE' || !message.document.purchaseOrder) throw ApiError.notFound('Emailed invoice');
  const po = await PurchaseOrder.findById(message.document.purchaseOrder);
  if (!po) throw ApiError.notFound('Purchase order');
  if (!mayReviewInvoice(user, po)) throw ApiError.forbidden('Only the buyer who created this PO reviews its emailed invoices');
  if (message.invoiceReview) throw ApiError.conflict(`This invoice was already ${message.invoiceReview.decision.toLowerCase()}`);
  const { decision, reason, items, ...header } = req.body as { decision: 'ACCEPT' | 'REJECT'; reason?: string; items?: InvoiceLineInput[]; invoiceNumber: string; invoiceDate: Date; claimedTotal: number };
  if (decision === 'REJECT') {
    const done = await EmailMessage.updateOne({ _id: message._id, invoiceReview: { $exists: false } }, { $set: { invoiceReview: { decision: 'REJECTED', by: oid(user.id), at: new Date(), reason: reason!.trim() } } });
    if (!done.modifiedCount) throw ApiError.conflict('This invoice was already reviewed');
    await notifyEmailedInvoiceRejected(message._id, user.id);
    return res.json({ decision: 'REJECTED' });
  }
  const invoice = await acceptEmailedInvoice(message, po, header, items!, user);
  res.status(201).json({ decision: 'ACCEPTED', invoice });
});

/** POs whose three documents are in and Finance has not verified, oldest first (and the last few verified). */
export const documentsToVerify = asyncHandler(async (_req, res) => {
  const [waiting, verified] = await Promise.all([
    PurchaseOrder.find({ 'documentReview.readyAt': { $exists: true }, 'documentReview.verifiedAt': { $exists: false } }).sort({ 'documentReview.readyAt': 1 }).limit(100).populate('vendor', 'companyName'),
    PurchaseOrder.find({ 'documentReview.verifiedAt': { $exists: true } }).sort({ 'documentReview.verifiedAt': -1 }).limit(10).populate('vendor', 'companyName'),
  ]);
  const row = (po: (typeof waiting)[number]) => ({
    id: po.id,
    poNumber: po.poNumber,
    vendor: (po.vendor as unknown as { companyName?: string } | null)?.companyName ?? '',
    grandTotal: po.grandTotal,
    readyAt: po.documentReview?.readyAt ?? null,
    verifiedAt: po.documentReview?.verifiedAt ?? null,
  });
  res.json({ waiting: waiting.map(row), verified: verified.map(row) });
});

/** Finance confirms the PO, GRN and invoice documents agree. */
export const verifyDocuments = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  if (!Types.ObjectId.isValid(req.params.poId)) throw ApiError.notFound('Purchase order');
  const done = await PurchaseOrder.updateOne(
    { _id: req.params.poId, 'documentReview.readyAt': { $exists: true }, 'documentReview.verifiedAt': { $exists: false } },
    { $set: { 'documentReview.verifiedAt': new Date(), 'documentReview.verifiedBy': new Types.ObjectId(user.id), 'documentReview.remarks': req.body.remarks } },
  );
  if (!done.modifiedCount) throw ApiError.unprocessable('These documents are not waiting for verification');
  res.json({ ok: true });
});

/** Procurement or Finance says which document an email carries and for which order, that it is none, or clears it. */
export const setMailDocument = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const message = await findInScope(req);
  if (message.direction !== 'IN') throw ApiError.unprocessable('Only received email carries documents');
  const { type, number } = req.body as { type: DocumentType | 'NONE' | null; number?: string };
  let po: Types.ObjectId | null = null;
  if (type && type !== 'NONE') {
    const doc = await resolveDocument(number!);
    po = doc?.links.purchaseOrder ?? (doc?.links.purchaseRequisition ? ((await PurchaseOrder.findOne({ requisitions: doc.links.purchaseRequisition }).sort({ createdAt: -1 }).select('_id'))?._id ?? null) : null);
    if (!po && doc?.kind === 'rfq') po = (await PurchaseOrder.findOne({ rfq: doc.id }).sort({ createdAt: -1 }).select('_id'))?._id ?? null;
    if (!po) throw ApiError.unprocessable(`No purchase order found for ${number}`);
  }
  await setDocument(message, type, po, user.id);
  // Set by hand as an invoice: read once, so the card can check it against the PO
  if (type === 'INVOICE') afterResponse(ocrHint(message).catch(() => null));
  res.json(fullView((await EmailMessage.findById(message._id).populate(LINK_POPULATE))!, user));
});

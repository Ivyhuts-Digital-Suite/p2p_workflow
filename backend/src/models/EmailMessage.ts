import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const MAIL_CATEGORIES = ['RFQ_QUOTE', 'INVOICE', 'DELIVERY', 'QUERY', 'SPAM', 'OTHER'] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export const MAIL_STATUSES = ['NEW', 'REVIEWED', 'DISMISSED'] as const;
export type MailStatus = (typeof MAIL_STATUSES)[number];

/** SKIPPED: every recipient is a reserved test address (.local, .test, .example…), so nothing was emailed */
export const SEND_STATUSES = ['QUEUED', 'SENDING', 'SENT', 'FAILED', 'SKIPPED'] as const;
export type SendStatus = (typeof SEND_STATUSES)[number];

export const LINK_KINDS = ['vendor', 'purchaseRequisition', 'rfq', 'purchaseOrder', 'invoice'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** How a message came to be linked to its records */
export const MATCH_METHODS = ['subject', 'body', 'attachment', 'reply', 'sender', 'manual', 'outbound'] as const;
export type MatchMethod = (typeof MATCH_METHODS)[number];

/** A document read from an email: the PO, the GRN or the final invoice. NONE: a person said it is not one. */
export const DOCUMENT_TYPES = ['PO', 'GRN', 'INVOICE'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export interface ICapturedDocument {
  type: DocumentType | 'NONE';
  /** The purchase order it belongs to */
  purchaseOrder?: Types.ObjectId | null;
  /** auto: read by the sync; manual: set by Procurement or Finance, and never changed by the sync again */
  source: 'auto' | 'manual';
  at: Date;
  by?: Types.ObjectId | null;
  /** Set when the type or the PO came from reading the attachment (OCR), not only the subject and file names */
  via?: 'ocr';
}

/** What reading an attachment (OCR) found, kept for review. The full result is not stored. */
export interface IOcrSummary {
  documentType: string;
  confidence: 'high' | 'medium' | 'low';
  documentNumber?: string | null;
  referenceIds: string[];
  vendorName?: string | null;
  grandTotal?: number | null;
  documentDate?: string | null;
  /** The lines' quantities as read (a GRN's, for recording it without reading it again) */
  lines?: { name: string; quantity: number; confidence: 'high' | 'medium' | 'low' }[];
  /** Boxes or cartons printed on it, when read with some confidence */
  boxes?: number | null;
  filename: string;
  at: Date;
}

/** What a reply did to the workflow: an approver's "Approved" applied, or why it was not. */
export interface IWorkflowAction {
  /** PR_APPROVAL: an "Approved" reply, or an unclear one. PR_REJECTION: a "Reject: <reason>" reply. */
  kind: 'PR_APPROVAL' | 'PR_REJECTION' | 'PO_APPROVAL' | 'PO_REJECTION';
  result: 'APPLIED' | 'REFUSED';
  detail: string;
  record?: Types.ObjectId | null;
  by?: Types.ObjectId | null;
  at: Date;
}

export interface IMailAddress {
  name?: string;
  email: string;
}

export interface IMailAttachment {
  _id: Types.ObjectId;
  filename: string;
  mimeType: string;
  size: number;
  /** Gmail's id for fetching the bytes; empty on outbound mail */
  gmailAttachmentId?: string;
  /** Set once a copy is saved in the app's Drive folder. Only the id and details are kept here, never the file. */
  driveFileId?: string;
  driveSavedAt?: Date;
  /** Why it was not saved to Drive (too large, Drive not connected), so the sync does not retry it forever */
  driveSkipped?: string;
}

export interface IMailLinks {
  vendor?: Types.ObjectId | null;
  purchaseRequisition?: Types.ObjectId | null;
  rfq?: Types.ObjectId | null;
  purchaseOrder?: Types.ObjectId | null;
  invoice?: Types.ObjectId | null;
}

/** A link the rules or Gemini propose. Nothing is linked until a person confirms it. */
export interface IMailSuggestion {
  kind: LinkKind;
  id: Types.ObjectId;
  label: string;
  source: 'rules' | 'gemini' | 'sender';
}

/**
 * One email, incoming (synced from Gmail) or outgoing (a workflow notification sent through Gmail).
 * Only plain text is kept, cut to a safe length; attachments are kept as details, with the bytes fetched
 * from Gmail or Drive on demand.
 */
export interface IEmailMessage {
  direction: 'IN' | 'OUT';
  /** Gmail's message id. Unique when present; an outgoing message has one once it is sent. */
  gmailId?: string;
  gmailThreadId?: string;
  /** The RFC 822 Message-ID header, used to recognise replies */
  messageIdHeader?: string;
  inReplyTo?: string;
  references: string[];
  from: IMailAddress;
  to: IMailAddress[];
  cc: IMailAddress[];
  subject: string;
  snippet: string;
  bodyText: string;
  receivedAt: Date;
  attachments: IMailAttachment[];
  /** The sender passed Gmail's DMARC, DKIM or SPF check for its own domain */
  senderVerified: boolean;
  /** What the sender is to us: a vendor, staff, a known external address, or unknown */
  senderType: 'VENDOR' | 'INTERNAL' | 'EXTERNAL' | 'UNKNOWN';
  links: IMailLinks;
  matchMethod?: MatchMethod;
  /** Incoming mail with a document attached but no PO or PR found (subject, body or attachment): for a person to link */
  needsLinking?: boolean;
  /** Why it needs a person: no PO/PR found, or linked to a PO whose document could not be filed */
  needsLinkingReason?: string;
  suggestions: IMailSuggestion[];
  category: MailCategory;
  /**
   * Who chose the category. Spam is Gmail's call only: the rules and Gemini sort Inbox mail into work categories or Other.
   * gmail: Gmail filed it as spam. It stays Spam until it leaves Gmail's spam folder, or a person re-files it here.
   */
  categorySource: 'rules' | 'gemini' | 'manual' | 'gmail';
  /** Whether Gmail had it in its spam folder when last seen. Moves are mirrored when this changes. Unset on older mail. */
  gmailSpam?: boolean;
  /** An unverified sender mentions bank, account or payment details: shown with a warning to confirm by phone */
  paymentAlert?: boolean;
  /** Gemini could not be asked yet (time or a failed call); a later sync tries again */
  classifyPending: boolean;
  summary?: string;
  status: MailStatus;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  readBy: Types.ObjectId[];
  /** Incoming only: the PO, GRN or invoice document this email carries */
  document?: ICapturedDocument;
  /** Incoming only: what OCR read from its first document, once (ocrAt stops it being read again) */
  ocr?: IOcrSummary;
  ocrAt?: Date;
  /** Failed OCR reads so far (at most 3 are tried), and why the last one failed */
  ocrAttempts?: number;
  /** An emailed invoice reviewed by the PO's buyer: accepted (a portal invoice was created from it) or rejected */
  invoiceReview?: { decision: 'ACCEPTED' | 'REJECTED'; by: Types.ObjectId; at: Date; reason?: string; invoice?: Types.ObjectId | null; auto?: boolean };
  /** An emailed invoice that could not be accepted on its own after OCR: what did not match */
  invoiceAutoCheck?: string;
  ocrError?: 'too_large' | 'download_failed' | 'timeout' | 'ocr_failed';
  /** When its document was looked for again because a PO for its PR or RFQ appeared after it arrived */
  documentRecheckedAt?: Date;
  /** Incoming only: a reply that approved a requisition (or was refused) */
  workflowAction?: IWorkflowAction;

  // ---- Outgoing only ----
  /** The workflow event behind it, such as po.issued */
  event?: string;
  /** The journey step it belongs to, shown as a breadcrumb on that step */
  journeyStep?: string;
  /** Who it went to, in words a journey card can show ("the vendor", "HOD") */
  audienceLabel?: string;
  /** VENDOR mail is shown to that vendor's own users; INTERNAL mail only to staff */
  audience?: 'VENDOR' | 'INTERNAL';
  /** One Gmail thread per record and audience, such as po:<id>:vendor */
  threadKey?: string;
  /** Stops the same event sending twice, even if the request is retried */
  dedupeKey?: string;
  /** The person whose action caused this email (submitting, approving, issuing…), for their Sent tab */
  triggeredBy?: Types.ObjectId | null;
  /**
   * The user accounts it was sent to, recorded when it is queued, for their own Received tab ("My mail"). Unset on
   * mail sent before it was recorded (the backfill script fills it in); those are matched by address until then.
   */
  recipientUserIds?: Types.ObjectId[];
  sendStatus?: SendStatus;
  sendAttempts: number;
  sendClaimedAt?: Date;
  lastSendError?: string;
  sentAt?: Date;
  bodyHtml?: string;
  /**
   * Files chosen in the send dialog, by reference only (the bytes are fetched when it is sent):
   * pdf:po:<id>, pdf:rfq:<id>, grn:<id> (that GRN's photos) or mail:<messageId>:<attachmentId>.
   */
  outAttachments: IOutAttachment[];
}

export interface IOutAttachment {
  key: string;
  name: string;
  mimeType: string;
  /** Known or estimated size in bytes */
  size: number;
}

export type EmailMessageDocument = HydratedDocument<IEmailMessage>;

const addressSchema = new Schema<IMailAddress>({ name: String, email: { type: String, lowercase: true, trim: true } }, { _id: false });

const attachmentSchema = new Schema<IMailAttachment>({
  filename: { type: String, default: 'attachment' },
  mimeType: { type: String, default: 'application/octet-stream' },
  size: { type: Number, default: 0 },
  gmailAttachmentId: String,
  driveFileId: String,
  driveSavedAt: Date,
  driveSkipped: String,
});

const ref = (to: string) => ({ type: Schema.Types.ObjectId, ref: to, default: null as Types.ObjectId | null });

const emailMessageSchema = new Schema<IEmailMessage>(
  {
    direction: { type: String, enum: ['IN', 'OUT'], required: true },
    gmailId: String,
    gmailThreadId: { type: String, index: true },
    messageIdHeader: { type: String, index: true },
    inReplyTo: String,
    references: { type: [String], default: [] },
    from: { type: addressSchema, required: true },
    to: { type: [addressSchema], default: [] },
    cc: { type: [addressSchema], default: [] },
    subject: { type: String, default: '' },
    snippet: { type: String, default: '' },
    bodyText: { type: String, default: '' },
    receivedAt: { type: Date, required: true },
    attachments: { type: [attachmentSchema], default: [] },
    senderVerified: { type: Boolean, default: false },
    senderType: { type: String, enum: ['VENDOR', 'INTERNAL', 'EXTERNAL', 'UNKNOWN'], default: 'UNKNOWN' },
    links: {
      vendor: ref('Vendor'),
      purchaseRequisition: ref('PurchaseRequisition'),
      rfq: ref('RFQ'),
      purchaseOrder: ref('PurchaseOrder'),
      invoice: ref('Invoice'),
    },
    matchMethod: { type: String, enum: MATCH_METHODS },
    needsLinking: { type: Boolean, default: false, index: true },
    needsLinkingReason: String,
    suggestions: {
      type: [{ _id: false, kind: { type: String, enum: LINK_KINDS }, id: Schema.Types.ObjectId, label: String, source: { type: String, enum: ['rules', 'gemini', 'sender'] } }],
      default: [],
    },
    category: { type: String, enum: MAIL_CATEGORIES, default: 'OTHER' },
    categorySource: { type: String, enum: ['rules', 'gemini', 'manual', 'gmail'], default: 'rules' },
    classifyPending: { type: Boolean, default: false },
    gmailSpam: Boolean,
    paymentAlert: { type: Boolean, default: false },
    summary: String,
    status: { type: String, enum: MAIL_STATUSES, default: 'NEW' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    readBy: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    document: {
      type: new Schema<ICapturedDocument>(
        {
          type: { type: String, enum: [...DOCUMENT_TYPES, 'NONE'], required: true },
          purchaseOrder: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder', default: null },
          source: { type: String, enum: ['auto', 'manual'], required: true },
          at: { type: Date, required: true },
          by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
          via: { type: String, enum: ['ocr'] },
        },
        { _id: false },
      ),
      default: undefined,
    },
    ocr: {
      type: new Schema<IOcrSummary>(
        {
          documentType: String,
          confidence: { type: String, enum: ['high', 'medium', 'low'] },
          documentNumber: String,
          referenceIds: { type: [String], default: [] },
          vendorName: String,
          grandTotal: Number,
          documentDate: String,
          lines: { type: [{ _id: false, name: String, quantity: Number, confidence: String }], default: undefined },
          boxes: Number,
          filename: String,
          at: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },
    ocrAt: Date,
    ocrAttempts: Number,
    invoiceAutoCheck: String,
    invoiceReview: {
      type: new Schema(
        { decision: { type: String, enum: ['ACCEPTED', 'REJECTED'], required: true }, by: { type: Schema.Types.ObjectId, ref: 'User', required: true }, at: { type: Date, required: true }, reason: String, invoice: { type: Schema.Types.ObjectId, ref: 'Invoice', default: null }, auto: Boolean },
        { _id: false },
      ),
      default: undefined,
    },
    ocrError: { type: String, enum: ['too_large', 'download_failed', 'timeout', 'ocr_failed'] },
    documentRecheckedAt: Date,
    workflowAction: {
      type: new Schema<IWorkflowAction>(
        {
          kind: { type: String, enum: ['PR_APPROVAL', 'PR_REJECTION', 'PO_APPROVAL', 'PO_REJECTION'], required: true },
          result: { type: String, enum: ['APPLIED', 'REFUSED'], required: true },
          detail: { type: String, default: '' },
          record: { type: Schema.Types.ObjectId, default: null },
          by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    event: String,
    journeyStep: String,
    audienceLabel: String,
    audience: { type: String, enum: ['VENDOR', 'INTERNAL'] },
    threadKey: { type: String, index: true },
    dedupeKey: String,
    triggeredBy: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    // No default: an unset list marks older mail, matched by address until the backfill fills it in
    recipientUserIds: { type: [Schema.Types.ObjectId], ref: 'User', default: undefined, index: true },
    sendStatus: { type: String, enum: SEND_STATUSES },
    sendAttempts: { type: Number, default: 0 },
    sendClaimedAt: Date,
    lastSendError: String,
    sentAt: Date,
    bodyHtml: String,
    outAttachments: { type: [{ _id: false, key: String, name: String, mimeType: String, size: Number }], default: [] },
  },
  { timestamps: true },
);

emailMessageSchema.index({ gmailId: 1 }, { unique: true, partialFilterExpression: { gmailId: { $type: 'string' } } });
emailMessageSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
emailMessageSchema.index({ receivedAt: -1 });
// The Mailbox tabs (Received / Sent), by date or by when Pulse Save took the email in ("Received order")
emailMessageSchema.index({ direction: 1, receivedAt: -1 });
emailMessageSchema.index({ direction: 1, createdAt: -1 });
emailMessageSchema.index({ 'links.purchaseOrder': 1 });
emailMessageSchema.index({ 'links.purchaseRequisition': 1 });
emailMessageSchema.index({ 'links.rfq': 1 });
emailMessageSchema.index({ 'links.vendor': 1 });
emailMessageSchema.index({ 'document.purchaseOrder': 1 });
emailMessageSchema.index({ sendStatus: 1, sendClaimedAt: 1 });
emailMessageSchema.index({ subject: 'text', snippet: 'text', bodyText: 'text', 'from.email': 'text', 'from.name': 'text' }, { name: 'mail_search', weights: { subject: 5, 'from.email': 3, 'from.name': 3, snippet: 2, bodyText: 1 } });

export const EmailMessage = model<IEmailMessage>('EmailMessage', emailMessageSchema);

import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const MAIL_CATEGORIES = ['RFQ_QUOTE', 'INVOICE', 'DELIVERY', 'QUERY', 'SPAM', 'OTHER'] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export const MAIL_STATUSES = ['NEW', 'REVIEWED', 'DISMISSED'] as const;
export type MailStatus = (typeof MAIL_STATUSES)[number];

export const SEND_STATUSES = ['QUEUED', 'SENDING', 'SENT', 'FAILED'] as const;
export type SendStatus = (typeof SEND_STATUSES)[number];

export const LINK_KINDS = ['vendor', 'purchaseRequisition', 'rfq', 'purchaseOrder', 'invoice'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** How a message came to be linked to its records */
export const MATCH_METHODS = ['subject', 'reply', 'sender', 'manual', 'outbound'] as const;
export type MatchMethod = (typeof MATCH_METHODS)[number];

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
  suggestions: IMailSuggestion[];
  category: MailCategory;
  categorySource: 'rules' | 'gemini' | 'manual';
  /** Gemini could not be asked yet (time or a failed call); a later sync tries again */
  classifyPending: boolean;
  summary?: string;
  status: MailStatus;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  readBy: Types.ObjectId[];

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
    suggestions: {
      type: [{ _id: false, kind: { type: String, enum: LINK_KINDS }, id: Schema.Types.ObjectId, label: String, source: { type: String, enum: ['rules', 'gemini', 'sender'] } }],
      default: [],
    },
    category: { type: String, enum: MAIL_CATEGORIES, default: 'OTHER' },
    categorySource: { type: String, enum: ['rules', 'gemini', 'manual'], default: 'rules' },
    classifyPending: { type: Boolean, default: false },
    summary: String,
    status: { type: String, enum: MAIL_STATUSES, default: 'NEW' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    readBy: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    event: String,
    journeyStep: String,
    audienceLabel: String,
    audience: { type: String, enum: ['VENDOR', 'INTERNAL'] },
    threadKey: { type: String, index: true },
    dedupeKey: String,
    triggeredBy: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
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
emailMessageSchema.index({ 'links.purchaseOrder': 1 });
emailMessageSchema.index({ 'links.purchaseRequisition': 1 });
emailMessageSchema.index({ 'links.rfq': 1 });
emailMessageSchema.index({ 'links.vendor': 1 });
emailMessageSchema.index({ sendStatus: 1, sendClaimedAt: 1 });
emailMessageSchema.index({ subject: 'text', snippet: 'text', bodyText: 'text', 'from.email': 'text', 'from.name': 'text' }, { name: 'mail_search', weights: { subject: 5, 'from.email': 3, 'from.name': 3, snippet: 2, bodyText: 1 } });

export const EmailMessage = model<IEmailMessage>('EmailMessage', emailMessageSchema);

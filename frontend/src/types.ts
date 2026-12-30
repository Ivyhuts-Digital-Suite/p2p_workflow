export type Role = 'REQUESTER' | 'HOD' | 'PROCUREMENT' | 'STORE' | 'FINANCE' | 'AUDITOR' | 'VENDOR' | 'ADMIN';

export interface Ref {
  _id: string;
  name?: string;
  code?: string;
  companyName?: string;
  vendorCode?: string;
  contactPerson?: string;
}

/** Who a document is waiting on */
export interface PendingAt {
  role: Role;
  department?: string;
  userName?: string;
  label: string;
}

export type ItemType =
  | 'GOODS'
  | 'BATCH'
  | 'SERIAL'
  | 'EQUIPMENT'
  | 'SERVICE'
  | 'SURGICAL_INSTRUMENT'
  | 'CAPITAL_EQUIPMENT'
  | 'LAB_REAGENT'
  | 'IT_ELECTRONICS'
  | 'MAINTENANCE';

export const ITEM_TYPE_LABELS: Record<ItemType, string> = {
  GOODS: 'General goods',
  BATCH: 'Drug / consumable (batch & expiry)',
  SERIAL: 'Device (serial numbers)',
  EQUIPMENT: 'Equipment (serials & commissioning)',
  SERVICE: 'Service',
  SURGICAL_INSTRUMENT: 'Surgical Instruments',
  CAPITAL_EQUIPMENT: 'Capital Equipment / Medical Assets',
  LAB_REAGENT: 'Laboratory Reagents & Lab Supplies',
  IT_ELECTRONICS: 'IT & Electronics',
  MAINTENANCE: 'Maintenance & Facility Items',
};

/** How each type is received, matching the server. Other types are received as general goods. */
export const BATCH_TRACKED: string[] = ['BATCH', 'LAB_REAGENT'];
export const SERIAL_TRACKED: string[] = ['SERIAL', 'EQUIPMENT', 'CAPITAL_EQUIPMENT'];
export const NEEDS_COMMISSIONING: string[] = ['EQUIPMENT', 'CAPITAL_EQUIPMENT'];

export interface CatalogItem {
  description: string;
  uom: string;
  estimatedUnitPrice?: number;
}

/** The signed-in user's unread messages, for the badge on each journey card: by PR, and by RFQ for vendor conversations */
export interface ChatUnread {
  prs: Record<string, number>;
  rfqs: Record<string, number>;
}

/** One vendor's conversation on an RFQ, as Procurement lists them */
export interface VendorThread {
  vendorId: string;
  companyName: string;
  unread: number;
  lastMessageAt?: string;
}

export interface PrMessage {
  _id: string;
  sender: string;
  senderName: string;
  senderRole: string;
  text: string;
  createdAt: string;
  readBy: { user: string; name: string; at: string }[];
}


export const LICENCE_LABELS: Record<string, string> = {
  DRUG_LICENCE: 'Drug licence',
  MEDICAL_DEVICE_LICENCE: 'Medical device licence',
  BIOMEDICAL_WASTE_AUTHORISATION: 'Biomedical waste authorisation',
  ISO_CERTIFICATE: 'ISO certificate',
  OTHER: 'Other',
};

export interface Approval {
  level: number;
  role: Role;
  status: string;
  remarks?: string;
  assignedTo?: string | null;
}

export type OcrConfidence = 'high' | 'medium' | 'low';
export interface OcrField<T> {
  value: T;
  confidence: OcrConfidence;
}
export interface OcrLine {
  name: OcrField<string>;
  hsn: OcrField<string | null>;
  quantity: OcrField<number | null>;
  rate: OcrField<number | null>;
  taxPercent: OcrField<number | null>;
  amount: OcrField<number | null>;
}
/** What OCR read from a document, each field with a confidence */
export interface OcrResult {
  documentType: OcrField<'PO' | 'GRN' | 'INVOICE' | 'QUOTE' | 'OTHER'>;
  documentNumber: OcrField<string | null>;
  referenceIds: OcrField<string>[];
  vendorName: OcrField<string | null>;
  gstin: OcrField<string | null>;
  documentDate: OcrField<string | null>;
  currency: OcrField<string | null>;
  lineItems: OcrLine[];
  subtotal: OcrField<number | null>;
  tax: OcrField<number | null>;
  grandTotal: OcrField<number | null>;
  /** Boxes or cartons printed on the document */
  boxes?: OcrField<number | null>;
}

export interface JourneyStep {
  group?: string;
  label: string;
  /** What has happened, or what it is waiting for, in plain words */
  status: string;
  state: 'done' | 'current' | 'blocked' | 'locked';
  detail?: string;
  /** When bidding ends, or when it closed */
  deadline?: { label: 'Ends' | 'Closed'; at: string };
  /** Workflow emails at this step: sent, still on their way, or failed */
  emails?: { to: string; count: number; at: string; what?: string; state?: 'sent' | 'sending' | 'failed' }[];
  /** On the Invoice step: when the vendor's final invoice came in by email */
  invoiceEmailAt?: string;
  /** An emailed invoice OCR could not verify against the PO, and why */
  invoiceEmailNote?: string;
  /** On the Invoice step: an emailed invoice accepted by its buyer, and where */
  reviewed?: { via: 'platform' | 'email'; at: string };
  /** Staff only: the emailed invoice on this step waits for review, on the PO's review panel */
  invoiceAwaiting?: boolean;
  /** The PO's buyer or Admin: the goods receipt is still waiting after the invoice, so they may remind the Store, once an hour */
  storeFollowUp?: { lastAt?: string; nextAt?: string };
  /** How, by whom and when a requisition approval was given; `emailId` (the reply) only for Auditors */
  approval?: { source: 'email' | 'portal'; by: string; at: string; emailId?: string; decision?: 'approved' | 'rejected'; reason?: string; override?: boolean };
  /** Admin only, on the current approval or sign-off: what "Do it myself" acts on */
  adminTask?: { kind: 'pr' | 'po' | 'signoff'; id: string };
  /** An emailed "Approved" reply that could not be applied, and why */
  replyNotice?: string;
  /** On a waiting approval: the last follow-up, and whether this person may send one (and from when) */
  followUp?: { lastAt?: string; canSend: boolean; nextAt?: string };
}

export interface JourneyTrack {
  id: string;
  reference: string;
  title: string;
  description?: string;
  steps: JourneyStep[];
  pendingAt?: PendingAt;
  message: string;
  yourAction: boolean;
  /** What the user has to do when it is their action, e.g. "Approve PR" or "Record GRN" */
  actionLabel?: string;
  prId?: string;
  /** The RFQ behind the track, for vendor conversations */
  rfqId?: string;
  /** The PO behind this track, once there is one */
  poId?: string;
  /** Emails on this card's PR, RFQ or PO that the viewer may see; only sent to people with a Mailbox */
  emailCount?: number;
  /** How many of those the viewer has not read yet */
  emailUnread?: number;
  /** PO cards: PO, GRN and invoice documents read from email, and Finance's flag */
  documents?: { po: number; grn: number; grnEmailed?: number; invoice: number; ready: boolean; verified: boolean };
}

export interface User {
  _id: string;
  name: string;
  email: string;
  role: Role;
  department?: Ref;
  vendor?: Ref & { status?: string };
  doaLimit: number;
  isActive: boolean;
  lastLoginAt?: string;
}

export interface VendorRegistration {
  companyName: string;
  contactPerson: string;
  email: string;
  phone: string;
  password: string;
  gstin: string;
  pan: string;
  categories: string[];
}

export interface InternalRegistration {
  role: Role;
  name: string;
  email: string;
  password: string;
  department?: string;
  registrationCode?: string;
}

export interface SignupOptions {
  claimedRoles: Role[];
  departments: { _id: string; name: string; code: string; hodClaimed: boolean }[];
  internalSignupEnabled: boolean;
  registrationCodeRequired: boolean;
}

export interface Department {
  _id: string;
  name: string;
  code: string;
  costCenter?: string;
  hod?: { _id: string; name: string; email: string };
  budget: { fiscalYear: string; allocated: number; committed: number; consumed: number };
  isActive: boolean;
}

export type DoaDocumentType = 'PO' | 'PR' | 'PAYMENT';

export interface DoaRule {
  _id: string;
  name: string;
  documentType?: DoaDocumentType;
  minAmount: number;
  maxAmount: number | null;
  levels: { level: number; role: Role }[];
  isActive: boolean;
}

export interface AuditLogEntry {
  _id: string;
  at: string;
  actorEmail?: string;
  actorRole?: string;
  module: string;
  action: string;
  docRef?: string;
  statusCode: number;
  success: boolean;
  remarks?: string;
}

export interface AwardRecord {
  _id: string;
  rfqNumber: string;
  title: string;
  awardJustification?: string;
  awardedAt?: string;
  awardedBy?: { name: string; role: Role };
  awardedBid?: { totalAmount: number; rank?: number; vendor: Ref };
}

export interface ComplianceReport {
  invoices: Invoice[];
  payments: (Payment & { releasedBy?: { _id: string; name: string } })[];
  vendors: Vendor[];
}

export interface BankDetails {
  accountName: string;
  accountNumber: string;
  ifsc: string;
  bankName: string;
}

export interface PrItem {
  _id?: string;
  /** Product title; older lines have none and fall back to the description */
  title?: string;
  description: string;
  category?: string;
  quantity: number;
  uom: string;
  estimatedUnitPrice: number;
  estimatedTotal?: number;
  itemType?: ItemType;
}

export interface Requisition {
  /** Documents uploaded to Google Drive */
  files?: StoredFile[];
  _id: string;
  prNumber: string;
  title: string;
  justification?: string;
  department: Ref;
  requester: Ref & { email?: string };
  items: PrItem[];
  totalEstimate: number;
  priority: string;
  status: string;
  isActive: boolean;
  neededBy?: string;
  createdAt: string;
  approvals: Approval[];
  pendingAt?: PendingAt;
  isEmergency?: boolean;
  emergencyReason?: string;
  ratification?: { status?: string; remarks?: string };
  /** The RFQ raised for this PR, once there is one */
  rfq?: string;
}

export interface Vendor {
  _id: string;
  vendorCode: string;
  companyName: string;
  contactPerson: string;
  email: string;
  phone?: string;
  gstin?: string;
  pan?: string;
  categories: string[];
  bankDetails?: BankDetails;
  rating: number;
  status: string;
  tdsSection: string;
  documents?: VendorDocument[];
}

export interface VendorDocument {
  /** A copy uploaded to Google Drive (or the vendor shared referenceUrl instead) */
  file?: StoredFile;
  _id: string;
  type: string;
  number: string;
  issuedBy?: string;
  expiryDate: string;
  referenceUrl?: string;
  status: string;
  remarks?: string;
}

export interface RfqItem {
  _id: string;
  title?: string;
  description: string;
  quantity: number;
  uom: string;
  specifications?: string;
  itemType?: ItemType;
}

export interface Rfq {
  /** Documents uploaded to Google Drive */
  files?: StoredFile[];
  _id: string;
  rfqNumber: string;
  title: string;
  description?: string;
  items: RfqItem[];
  openAt: string;
  closeAt: string;
  status: string;
  awardedBid?: { _id: string; vendor?: Ref; totalAmount?: number; taxAmount?: number; grandTotal?: number; rank?: number };
  awardedAt?: string;
  department?: Ref;
  requiredLicences?: string[];
  isEmergency?: boolean;
  budgetEstimate?: number;
  budgetEscalation?: { status: string; shortfall: number; overrun: number; reason: string; remarks?: string };
  purchaseOrder?: { _id: string; poNumber: string; status: string };
  /** Internal: not sent to vendors */
  requisitions?: string[];
}

export interface Bid {
  /** Documents uploaded to Google Drive */
  files?: StoredFile[];
  _id: string;
  rfq: string;
  vendor: Ref & { rating?: number };
  items: { rfqItem: string; quantity: number; unitPrice: number; taxRate?: number; lineTotal: number; title?: string; description?: string; uom?: string }[];
  totalAmount: number;
  taxAmount?: number;
  grandTotal?: number;
  deliveryDays: number;
  qualityScore?: number;
  priceScore?: number;
  rank?: number;
  revision: number;
  status: string;
  submittedAt: string;
}

export interface DashboardRow {
  rfqId: string;
  rfqNumber: string;
  title: string;
  status: string;
  isLive: boolean;
  closeAt: string;
  timeRemainingMs: number;
  totalBids: number;
  items?: string[];
  lowestBid: number | null;
  rankings: { rank: number; companyName: string; totalAmount: number }[];
  topVendor: null | {
    companyName: string;
    vendorCode: string;
    totalAmount: number;
    rank?: number;
    awarded: boolean;
  };
}

export interface PoItem {
  _id: string;
  /** Product title; older lines have none and fall back to the description */
  title?: string;
  description: string;
  quantity: number;
  uom: string;
  unitPrice: number;
  taxRate: number;
  lineTotal: number;
  itemType?: ItemType;
  receivedQty: number;
  invoicedQty: number;
  commissionedQty?: number;
  /** How much the Store or a sign-off has cleared for billing; only on the invoiceable list */
  clearedQty?: number;
  /** Ordered, less what the vendor's live invoices already bill */
  openToInvoiceQty?: number;
}

/** The vendor invoice the Store receives a PO's goods against, and what is still to arrive on it */
export interface InvoiceToReceive {
  invoiceId: string;
  invoiceNumber: string;
  internalRef: string;
  invoiceDate: string;
  /** Boxes / cartons on the vendor's paperwork, from the invoice */
  boxesOnPaperwork?: number;
  items: { poItem: string; quantity: number }[];
}

/** A vendor invoice on one PO, as the Store reads it from that PO's row */
export interface PoInvoice {
  _id: string;
  internalRef: string;
  invoiceNumber: string;
  invoiceDate: string;
  status: string;
  boxesOnPaperwork: number;
  items: { poItem: string; title?: string; description: string; quantity: number; unitPrice: number; taxRate: number; lineTotal: number }[];
  subtotal: number;
  gstAmount: number;
  total: number;
  /** The vendor's original file(s) */
  files?: StoredFile[];
}

/** A document's file in an incoming email */
export interface EmailedFile {
  emailId: string;
  attachmentId: string;
  filename: string;
  mimeType: string;
  /** A GRN's line quantities as OCR read them when it came in */
  lines?: { name: string; quantity: number; confidence: OcrConfidence }[];
  /** Boxes or cartons printed on it */
  boxes?: number;
}

export interface PurchaseOrder {
  /** Documents uploaded to Google Drive */
  files?: StoredFile[];
  _id: string;
  poNumber: string;
  vendor: Ref;
  department: Ref;
  /** The RFQ title is the PO's title */
  rfq?: { _id: string; rfqNumber: string; title?: string };
  items: PoItem[];
  subtotal: number;
  taxTotal: number;
  grandTotal: number;
  approvals: Approval[];
  status: string;
  isEmergency?: boolean;
  createdBy?: string;
  shortClose?: { reason?: string; at?: string; releasedBudget?: number };
  pendingAt?: PendingAt;
  /** Who holds the waiting approval, when it was sent to one person */
  pendingApprover?: { _id: string; name: string; email: string };
  createdAt: string;
  updatedAt: string;
  /** Total of booked and paid invoices */
  invoicedAmount: number;
  /** When the vendor's final invoice came in by email (filed as Document = Invoice) */
  /** An invoice emailed in: awaiting its buyer's review (with the check, for staff), or the outcome */
  invoiceEmail?: { at: string; awaiting: boolean; note?: string; review?: { decision: 'ACCEPTED' | 'REJECTED'; at: string; reason?: string } };
  paidAmount: number;
  /** The vendor can still invoice part of this PO */
  canInvoice?: boolean;
  /** This PO's vendor invoice with goods still to receive, for the Store */
  invoiceToReceive?: InvoiceToReceive;
  /** This PO's submitted vendor invoices; sent to the Store only */
  invoices?: PoInvoice[];
  /** A GRN emailed in, with no portal quantities yet (staff only) */
  grnEmail?: EmailedFile;
  /** The newest invoice emailed in, for opening the vendor's original file (staff only) */
  invoiceOriginal?: EmailedFile;
}

export interface PoSummary {
  active: number;
  past: number;
  pendingMyApproval: number;
}

export interface GoodsReceipt {
  /** Documents uploaded to Google Drive */
  files?: StoredFile[];
  _id: string;
  grnNumber: string;
  purchaseOrder: { _id: string; poNumber: string };
  vendor: Ref;
  warehouse: string;
  deliveryNoteNumber?: string;
  physicalCheck?: { boxesExpected: number; boxesCounted: number };
  qcRemarks?: string;
  /** Photos of the delivery, as image data URLs */
  photos?: string[];
  status: string;
  items: {
    _id: string;
    title?: string;
    description: string;
    orderedQty: number;
    receivedQty: number;
    acceptedQty: number;
    rejectedQty: number;
    rejectionReason?: string;
    qualityStatus?: string;
    shortageQty?: number;
    shortageReason?: string;
    batchNumber?: string;
    expiryDate?: string;
    serialNumbers?: string[];
    qcReleasedQty?: number;
    qcRejectedQty?: number;
    returnedQty?: number;
  }[];
  receivedAt: string;
}

export interface ReturnNote {
  _id: string;
  returnNumber: string;
  grn: { _id: string; grnNumber: string };
  purchaseOrder: { _id: string; poNumber: string };
  vendor: Ref;
  description: string;
  quantity: number;
  reason: string;
  resolution: 'REPLACE' | 'CREDIT';
  status: string;
  carrierReference?: string;
  createdAt: string;
}

export interface NearExpiryRow {
  description: string;
  warehouse: string;
  uom: string;
  batchNumber?: string;
  expiryDate: string;
  quantity: number;
  daysLeft: number;
  expired: boolean;
}

export interface ServiceEntry {
  _id: string;
  entryNumber: string;
  type: 'SERVICE' | 'COMMISSIONING';
  purchaseOrder: { _id: string; poNumber: string };
  vendor: Ref;
  description: string;
  quantity: number;
  completedOn: string;
  remarks?: string;
  status: string;
  raisedBy?: { _id: string; name: string };
  decidedBy?: { name: string };
  decisionRemarks?: string;
}

export interface InventoryItem {
  _id: string;
  itemKey: string;
  description: string;
  warehouse: string;
  uom: string;
  quantity: number;
  batches?: { batchNumber?: string; expiryDate?: string; quantity: number }[];
}

export interface MatchException {
  type: string;
  message: string;
  expected?: number;
  actual?: number;
}

export interface Invoice {
  /** Documents uploaded to Google Drive */
  files?: StoredFile[];
  _id: string;
  invoiceNumber: string;
  internalRef: string;
  vendor: Ref & { gstin?: string; pan?: string; tdsSection?: string };
  purchaseOrder: { _id: string; poNumber: string };
  invoiceDate: string;
  dueDate?: string;
  items: { title?: string; description: string; quantity: number; unitPrice: number; taxRate: number }[];
  adjustments?: { _id: string; type: 'DEBIT' | 'CREDIT'; noteNumber: string; vendorReference?: string; taxableAmount: number; gstAmount: number; total: number; reason: string }[];
  exceptionDecision?: { exceptionTypes?: string[]; reason?: string };
  pendingAt?: PendingAt;
  submittedBy?: string;
  subtotal: number;
  gstAmount: number;
  total: number;
  claimedTotal: number;
  match: { status: string; exceptions: MatchException[]; performedBy?: { name: string; role: Role }; performedAt?: string };
  tax?: {
    verified: boolean;
    gstinValid?: boolean;
    panValid?: boolean;
    verifiedBy?: { name: string; role: Role };
    verifiedAt?: string;
    tdsSection: string;
    tdsRate: number;
    tdsAmount: number;
    netPayable: number;
    issues: { code: string; message: string; blocking: boolean }[];
  };
  status: string;
}

export interface Payment {
  _id: string;
  paymentRef: string;
  vendor: Ref;
  invoice: { _id: string; invoiceNumber: string; internalRef: string; dueDate?: string; subtotal?: number; gstAmount?: number; total?: number; items?: { description: string }[] };
  grossAmount: number;
  tdsAmount: number;
  netAmount: number;
  adjustmentTotal?: number;
  mode?: string;
  utr?: string;
  status: string;
  failureReason?: string;
  simulated?: boolean;
  /** Released by hand: paid outside the app, no bank connected */
  manualRelease?: boolean;
  approvals?: Approval[];
  attempts?: number;
  pendingAt?: PendingAt;
  verifiedBy?: { _id: string; name: string };
  releasedByName?: string;
  releasedAt?: string;
}

export interface BudgetCheck {
  code: 'BUDGET_OVERRUN' | 'BUDGET_EXCEEDED';
  estimate: number;
  quote: number;
  overrun: number;
  available: number;
  shortfall: number;
  department: string;
  escalation?: string;
}

export type AddressCategory = 'INTERNAL' | 'VENDOR' | 'EXTERNAL';

export interface KnownAddress {
  label: string;
  category: AddressCategory;
  email: string;
  /** Vendor record this address belongs to, for a Vendor address */
  vendor: string | null;
  notes: string;
  active: boolean;
}

export interface IntegrationStatus {
  configured: boolean;
  missingConfig: string[];
  emailProvider: string;
  geminiConfigured: boolean;
  gmail: {
    connected: boolean;
    email: string | null;
    connectedAt: string | null;
    lastCheckedAt: string | null;
    lastSyncAt: string | null;
    lastSyncError: string | null;
    pushStatus: 'NOT_STARTED' | 'ACTIVE' | 'ERROR';
    needsReconnect: boolean;
  };
  drive: { connected: boolean; email: string | null; folderName: string; connectedAt: string | null; needsReconnect: boolean; grnsWithStoredPhotos: number };
  knownAddresses: KnownAddress[];
  /** Present after Check Mail Now */
  sync?: { status: string; saved: number; more: boolean };
}

export type MailCategory = 'RFQ_QUOTE' | 'INVOICE' | 'DELIVERY' | 'QUERY' | 'SPAM' | 'OTHER';
export type MailLinkKind = 'vendor' | 'purchaseRequisition' | 'rfq' | 'purchaseOrder' | 'invoice';

export interface MailSummary {
  id: string;
  direction: 'IN' | 'OUT';
  threadId: string | null;
  from: { name: string | null; email: string };
  to: { name: string | null; email: string }[];
  subject: string;
  snippet: string;
  receivedAt: string;
  category: MailCategory;
  categorySource: 'rules' | 'gemini' | 'manual' | 'gmail';
  status: 'NEW' | 'REVIEWED' | 'DISMISSED';
  unread: boolean;
  attachmentCount: number;
  senderVerified: boolean;
  /** An unverified sender mentions bank, account or payment details */
  paymentAlert: boolean;
  senderType: 'VENDOR' | 'INTERNAL' | 'EXTERNAL' | 'UNKNOWN';
  links: { kind: MailLinkKind; id: string; label: string }[];
  suggestionCount: number;
  matchMethod?: string | null;
  /** A document attached, but no PO or PR found in the subject, body or attachment */
  needsLinking?: boolean;
  needsLinkingReason?: string | null;
  sendStatus: 'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'SKIPPED' | null;
  audienceLabel: string | null;
  /** The PO, GRN or invoice document it carries (NONE: a person said it is not one) */
  document: { type: MailDocumentType | 'NONE'; source: 'auto' | 'manual'; via?: 'ocr' | null; purchaseOrder: string | null } | null;
  /** What OCR read from its first document, when the subject and file names were not enough */
  ocr?: { documentType: string; confidence: 'high' | 'medium' | 'low'; documentNumber: string | null; referenceIds: string[]; vendorName: string | null; grandTotal: number | null; filename: string } | null;
  /** What a reply did: an emailed "Approved" applied to its requisition, or why not */
  workflowAction: { kind?: 'PR_APPROVAL' | 'PR_REJECTION' | 'PO_APPROVAL' | 'PO_REJECTION'; result: 'APPLIED' | 'REFUSED'; detail: string } | null;
}

export type MailDocumentType = 'PO' | 'GRN' | 'INVOICE';

export interface RecordDocument {
  id: string;
  /** The same document emailed this many times (shown once) */
  copies?: number;
  type: MailDocumentType;
  source: 'auto' | 'manual';
  from: { name: string | null; email: string };
  subject: string;
  receivedAt: string;
  attachments: { id: string; filename: string; mimeType: string; size: number }[];
  /** What OCR read from its attachment */
  ocr: { documentType: string; confidence: string; documentNumber: string | null; documentDate: string | null; referenceIds: string[]; vendorName: string | null; grandTotal: number | null } | null;
  /** The match / flag banner against the PO and GRN records */
  check: { matched?: string; flags: string[]; notes: string[] };
  /** An emailed invoice: its buyer's review, and whether this user may give it */
  review?: { decision: 'ACCEPTED' | 'REJECTED'; at: string; reason: string | null } | null;
  canReview?: boolean;
  /** Why an emailed invoice was not accepted on its own: "Not matched — please review on your own: ..." */
  autoCheck?: string;
}

/** One PO's documents, emailed or in the portal, side by side, with checks, Finance's review and the buyer's Accept form */
export interface RecordDocuments {
  purchaseOrder: { id: string; poNumber: string; vendor: string; grandTotal: number; billable: number };
  /** Lines still open to invoice, for accepting an emailed invoice */
  lines: { id: string; title: string; open: number; uom: string; unitPrice: number; taxRate: number }[];
  portal: { grns: string[]; grnFiles?: { grnId: string; grnNumber: string; files: StoredFile[] }[]; invoices: { number: string; total: number; status: string; fromEmail: boolean }[] };
  PO: RecordDocument[];
  GRN: RecordDocument[];
  INVOICE: RecordDocument[];
  review: { readyAt: string | null; verifiedAt: string | null; remarks: string | null };
}

export interface DocumentReviewRow {
  id: string;
  poNumber: string;
  vendor: string;
  grandTotal: number;
  readyAt: string | null;
  verifiedAt: string | null;
}

export interface MailMessage extends MailSummary {
  cc: { name: string | null; email: string }[];
  bodyText: string;
  summary: string | null;
  matchMethod: string | null;
  suggestions: { kind: MailLinkKind; id: string; label: string; source: 'rules' | 'gemini' | 'sender' }[];
  attachments: { id: string; filename: string; mimeType: string; size: number; savedToDrive: boolean; driveUrl: string | null; driveSkipped: string | null }[];
  event: string | null;
  lastSendError: string | null;
}

/** Unread mail for the signed-in person: the Received and Sent tab badges and their sum on the sidebar */
export interface MailUnread {
  received: number;
  sent: number;
  total: number;
}

/** Whether workflow actions send email right now, and the shared address they go from */
export interface OutboundStatus {
  enabled: boolean;
  from: { name: string; email: string } | null;
}

/** The vendor-facing actions that show the send dialog first (for a goods receipt the id is the PO's) */
export type ComposeKind = 'rfq' | 'purchaseOrder' | 'goodsReceipt' | 'invoice' | 'payment';

export interface ComposeAttachable {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  source: 'generated' | 'grn' | 'email';
  detail?: string;
  selected: boolean;
}

export interface ComposePreview {
  subject: string;
  recipients: { name: string; email: string; label: string }[];
  attachables: ComposeAttachable[];
  maxBytes: number;
}

export interface RecentSentEmail {
  id: string;
  to: { name: string | null; email: string }[];
  audience: 'VENDOR' | 'INTERNAL' | null;
  audienceLabel: string | null;
  sendStatus: 'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'SKIPPED' | null;
  event: string | null;
  from: string | null;
  attachments: string[];
}

export interface MailList {
  items: MailSummary[];
  total: number;
  page: number;
  pageSize: number;
  canManage: boolean;
  /** company: the shared mailbox, tabs by Gmail's direction. personal: "My mail", tabs from the person's own view. */
  view: 'company' | 'personal';
  mailbox: { connected: boolean; needsReconnect: boolean; email: string | null; lastSyncAt: string | null; more: boolean };
}

/** A file uploaded to the app's Google Drive folder, opened through the API */
export interface StoredFile {
  _id: string;
  name: string;
  mimeType: string;
  size: number;
  uploadedAt: string;
}

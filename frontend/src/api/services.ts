import type {
  OcrResult,
  StoredFile,
  DocumentReviewRow,
  MailDocumentType,
  RecordDocuments,
  ChatUnread,
  ComposeKind,
  ComposePreview,
  OutboundStatus,
  RecentSentEmail,
  VendorThread,
  AuditLogEntry,
  AwardRecord,
  BankDetails,
  Bid,
  CatalogItem,
  ComplianceReport,
  DashboardRow,
  Department,
  DoaRule,
  GoodsReceipt,
  InternalRegistration,
  IntegrationStatus,
  MailCategory,
  MailLinkKind,
  MailList,
  MailUnread,
  MailMessage,
  KnownAddress,
  InventoryItem,
  Invoice,
  JourneyTrack,
  NearExpiryRow,
  PendingAt,
  Payment,
  PoSummary,
  PrMessage,
  PrItem,
  PurchaseOrder,
  Requisition,
  ReturnNote,
  Rfq,
  Role,
  ServiceEntry,
  SignupOptions,
  User,
  Vendor,
  VendorRegistration,
} from '../types';
import { api } from './client';

const data = <T>(p: Promise<{ data: T }>) => p.then((r) => r.data);

/**
 * Files in Google Drive, on any record that takes them. A file goes as the raw request body (its type and name in
 * headers) to `<record path>/files`, and is opened from `<record path>/files/<id>` with the sign-in token.
 */
export const filesApi = {
  upload: <T = { files: StoredFile[] }>(path: string, file: File) =>
    data<T>(api.post(path, file, { headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, timeout: 60_000 })),
  fetch: (path: string) => api.get<Blob>(path, { responseType: 'blob' }).then((r) => r.data),
};

/** Reads a PDF or image (nothing is stored) to pre-fill a form */
export const ocrApi = {
  scan: (file: File, ctx?: { expect?: 'GRN'; po?: string }) =>
    data<OcrResult>(api.post('/ocr/scan', file, { params: ctx, headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, timeout: 45_000 })),
};

/** Files chosen in the send dialog, for a vendor-facing action's email. The server checks each belongs to the record. */
const emailOpts = (keys?: string[]) => (keys?.length ? { headers: { 'X-Email-Attachments': keys.join(',') } } : undefined);

export const authApi = {
  login: (email: string, password: string, roles?: Role[]) =>
    data<{ token: string; user: User }>(api.post('/auth/login', { email, password, roles })),
  me: () => data<User>(api.get('/auth/me')),
  signupOptions: () => data<SignupOptions>(api.get('/auth/signup-options')),
  registerVendor: (body: VendorRegistration) =>
    data<{ token: string; user: User; message: string }>(api.post('/auth/register-vendor', body)),
  registerInternal: (body: InternalRegistration) =>
    data<{ message: string; token?: string; user?: User }>(api.post('/auth/register-internal', body)),
};

export const adminApi = {
  users: () => data<User[]>(api.get('/admin/users')),
  createUser: (body: { name: string; email: string; password: string; role: Role; department?: string; doaLimit: number }) =>
    data<User>(api.post('/admin/users', body)),
  updateUser: (id: string, body: Partial<{ role: Role; department: string | null; doaLimit: number; isActive: boolean }>) =>
    data<User>(api.patch(`/admin/users/${id}`, body)),
  /** Removes the user for good, freeing their role or department slot */
  deleteUser: (id: string) => data<{ removed: string; name: string }>(api.delete(`/admin/users/${id}`)),
  departments: () => data<Department[]>(api.get('/admin/departments')),
  createDepartment: (body: { name: string; code: string; costCenter?: string; budget: { fiscalYear: string; allocated: number } }) =>
    data<Department>(api.post('/admin/departments', body)),
  updateDepartment: (id: string, body: { budget?: { allocated?: number } }) =>
    data<Department>(api.patch(`/admin/departments/${id}`, body)),
  doaRules: () => data<DoaRule[]>(api.get('/admin/doa-rules')),
  createDoaRule: (body: Omit<DoaRule, '_id'>) => data<DoaRule>(api.post('/admin/doa-rules', body)),
  updateDoaRule: (id: string, body: Partial<Omit<DoaRule, '_id'>>) => data<DoaRule>(api.patch(`/admin/doa-rules/${id}`, body)),
};

export const auditApi = {
  activity: (params?: Record<string, string>) => data<AuditLogEntry[]>(api.get('/audit/activity', { params })),
  matching: () => data<Invoice[]>(api.get('/audit/matching')),
  compliance: () => data<ComplianceReport>(api.get('/audit/compliance')),
  awards: () => data<AwardRecord[]>(api.get('/audit/awards')),
};

export const requisitionApi = {
  list: (params?: Record<string, string>) => data<Requisition[]>(api.get('/requisitions', { params })),
  create: (body: { title: string; department: string; justification?: string; priority: string; items: PrItem[]; isEmergency?: boolean; emergencyReason?: string }) =>
    data<Requisition>(api.post('/requisitions', body)),
  submit: (id: string) => data<Requisition>(api.post(`/requisitions/${id}/submit`)),
  approve: (id: string, remarks?: string) => data<Requisition>(api.post(`/requisitions/${id}/approve`, { remarks })),
  reject: (id: string, remarks: string) => data<Requisition>(api.post(`/requisitions/${id}/reject`, { remarks })),
  cancel: (id: string, reason: string) => data<Requisition>(api.post(`/requisitions/${id}/cancel`, { reason })),
  update: (id: string, body: { title: string; department: string; justification?: string; priority: string; items: PrItem[]; isEmergency?: boolean; emergencyReason?: string }) =>
    data<Requisition>(api.patch(`/requisitions/${id}`, body)),
  journey: (id: string) => data<JourneyTrack>(api.get(`/requisitions/${id}/journey`)),
  followUp: (id: string) => data<{ lastReminderAt: string; nextAt: string }>(api.post(`/requisitions/${id}/follow-up`)),
  messages: (id: string) => data<PrMessage[]>(api.get(`/requisitions/${id}/messages`)),
  sendMessage: (id: string, text: string) => data<PrMessage>(api.post(`/requisitions/${id}/messages`, { text })),
  ratify: (id: string, decision: 'RATIFY' | 'REJECT', remarks?: string) => data<Requisition>(api.post(`/requisitions/${id}/ratify`, { decision, remarks })),
};

export const integrationsApi = {
  status: () => data<IntegrationStatus>(api.get('/admin/settings/integrations')),
  /** The Google consent address; the page opens it. A plain redirect could not carry the sign-in token. */
  connect: (kind: 'gmail' | 'drive') => data<{ url: string }>(api.get(`/admin/integrations/${kind}/connect`)),
  checkNow: () => data<IntegrationStatus>(api.post('/admin/integrations/gmail/check-now')),
  disconnect: (kind: 'gmail' | 'drive') => data<IntegrationStatus>(api.post(`/admin/integrations/${kind}/disconnect`)),
  saveAddresses: (addresses: KnownAddress[]) => data<{ knownAddresses: KnownAddress[] }>(api.put('/admin/settings/known-addresses', { addresses })),
  migratePhotos: () => data<{ grns: number; photos: number; remaining: number; failed: number; status: IntegrationStatus }>(api.post('/admin/integrations/drive/migrate-photos')),
};

export const mailApi = {
  list: (params: Record<string, string>) => data<MailList>(api.get('/mail', { params })),
  get: (id: string) => data<MailMessage>(api.get(`/mail/${id}`)),
  thread: (threadId: string) => data<MailMessage[]>(api.get(`/mail/thread/${encodeURIComponent(threadId)}`)),
  forRecord: (ids: { pr?: string; rfq?: string; po?: string }) => data<MailMessage[]>(api.get('/mail/record', { params: ids })),
  sync: () => data<{ status: string; saved: number; more: boolean; lastSyncAt: string | null }>(api.post('/mail/sync')),
  unread: (sync: boolean) => data<MailUnread>(api.get('/mail/unread', { params: sync ? { sync: '1' } : {} })),
  markAllRead: (direction: 'IN' | 'OUT') => data<{ updated: number }>(api.post('/mail/read-all', { direction })),
  link: (id: string, kind: MailLinkKind, recordId: string) => data<MailMessage>(api.post(`/mail/${id}/link`, { kind, id: recordId })),
  linkTargets: () => data<{ kind: MailLinkKind; id: string; label: string }[]>(api.get('/mail/link-targets')),
  linkNumber: (id: string, number: string) => data<MailMessage>(api.post(`/mail/${id}/link`, { number })),
  unlink: (id: string, kind: MailLinkKind) => data<MailMessage>(api.post(`/mail/${id}/unlink`, { kind })),
  setStatus: (id: string, status: MailMessage['status']) => data<MailMessage>(api.post(`/mail/${id}/status`, { status })),
  setCategory: (id: string, category: MailCategory) => data<MailMessage>(api.post(`/mail/${id}/category`, { category })),
  reclassify: (id: string) => data<MailMessage>(api.post(`/mail/${id}/reclassify`)),
  saveToDrive: (id: string, attachmentId: string) => data<MailMessage>(api.post(`/mail/${id}/attachments/${attachmentId}/drive`)),
  /** The file, as a download: attachments are never opened inside the app. */
  download: (id: string, attachmentId: string) => api.get<Blob>(`/mail/${id}/attachments/${attachmentId}`, { responseType: 'blob' }).then((r) => r.data),
  outboundStatus: () => data<OutboundStatus>(api.get('/mail/outbound/status')),
  outboundPreview: (kind: ComposeKind, id: string) => data<ComposePreview>(api.get('/mail/outbound/preview', { params: { kind, id } })),
  outboundRecent: (kind: ComposeKind | 'requisition', id: string) => data<RecentSentEmail[]>(api.get('/mail/outbound/recent', { params: { kind, id } })),
  /** The PO, GRN and invoice documents read from email for one PO (or a PR's PO) */
  documents: (ids: { po?: string; pr?: string }) => data<RecordDocuments | null>(api.get('/mail/documents', { params: ids })),
  documentsToVerify: () => data<{ waiting: DocumentReviewRow[]; verified: DocumentReviewRow[] }>(api.get('/mail/documents/review')),
  reviewInvoice: (id: string, body: { decision: 'ACCEPT'; invoiceNumber: string; invoiceDate: string; claimedTotal: number; items: { poItemId: string; quantity: number; unitPrice: number; taxRate: number }[] } | { decision: 'REJECT'; reason: string }) =>
    data<{ decision: string }>(api.post(`/mail/${id}/invoice-review`, body)),
  verifyDocuments: (poId: string, remarks?: string) => data<{ ok: true }>(api.post(`/mail/documents/${poId}/verify`, { remarks })),
  setDocument: (id: string, type: MailDocumentType | 'NONE' | null, number?: string) => data<MailMessage>(api.post(`/mail/${id}/document`, { type, number })),
};

/** An image the API serves only to signed-in users (a GRN photo kept in Drive). */
export const fetchImage = (path: string) => api.get<Blob>(path.replace(/^\/api/, ''), { responseType: 'blob' }).then((r) => r.data);

export const vendorApi = {
  list: (params?: Record<string, string>) => data<Vendor[]>(api.get('/vendors', { params })),
  approve: (id: string) => data<Vendor>(api.post(`/vendors/${id}/approve`)),
  suspend: (id: string) => data<Vendor>(api.post(`/vendors/${id}/suspend`)),
  blacklist: (id: string) => data<Vendor>(api.post(`/vendors/${id}/blacklist`)),
  me: () => data<Vendor>(api.get('/vendors/me')),
  updateMe: (body: { contactPerson?: string; phone?: string; bankDetails?: BankDetails }) =>
    data<Vendor>(api.patch('/vendors/me', body)),
  addDocument: (body: { type: string; number: string; issuedBy?: string; expiryDate: string; referenceUrl?: string }) =>
    data<Vendor>(api.post('/vendors/me/documents', body)),
  verifyDocument: (vendorId: string, documentId: string, decision: 'VERIFIED' | 'REJECTED', remarks?: string) =>
    data<Vendor>(api.post(`/vendors/${vendorId}/documents/${documentId}/verify`, { decision, remarks })),
};

export const sourcingApi = {
  dashboard: () => data<{ summary: Record<string, number>; rfqs: DashboardRow[] }>(api.get('/sourcing/dashboard')),
  listRfqs: () => data<Rfq[]>(api.get('/sourcing/rfqs')),
  createRfq: (body: {
    title: string;
    requisitionIds: string[];
    invitedVendorIds: string[];
    closeAt: string;
    requiredLicences?: string[];
  }) => data<Rfq>(api.post('/sourcing/rfqs', body)),
  publish: (id: string, emailAttachments?: string[]) => data<Rfq>(api.post(`/sourcing/rfqs/${id}/publish`, undefined, emailOpts(emailAttachments))),
  close: (id: string) => data<Rfq>(api.post(`/sourcing/rfqs/${id}/close`)),
  cancel: (id: string) => data<Rfq>(api.post(`/sourcing/rfqs/${id}/cancel`)),
  awardApprovers: (id: string, bidId: string, taxRate?: number) =>
    data<{ needsApproval: boolean; role: string | null; approvers: { id: string; name: string }[] }>(api.get(`/sourcing/rfqs/${id}/award-approvers`, { params: { bidId, taxRate } })),
  award: (id: string, body: { bidId: string; taxRate?: number; justification?: string; overrunReason?: string; approverId?: string }) =>
    data<{ po?: PurchaseOrder; poError?: string }>(api.post(`/sourcing/rfqs/${id}/award`, body)),
  escalateBudget: (id: string, bidId: string, reason: string) => data<Rfq>(api.post(`/sourcing/rfqs/${id}/budget-escalation`, { bidId, reason })),
  decideEscalation: (id: string, decision: 'APPROVE' | 'REJECT', remarks?: string) =>
    data<Rfq>(api.post(`/sourcing/rfqs/${id}/budget-escalation/decision`, { decision, remarks })),
  emergencyPurchase: (body: { requisitionId: string; vendorId: string; prices: Record<string, number>; taxRate: number; deliveryDays: number; justification: string }) =>
    data<{ po: PurchaseOrder }>(api.post('/sourcing/emergency-purchases', body)),
  bids: (rfqId: string) => data<Bid[]>(api.get(`/sourcing/rfqs/${rfqId}/bids`)),
  myBid: (rfqId: string) => data<{ bid: Bid | null; totalBids?: number }>(api.get(`/sourcing/rfqs/${rfqId}/bids`)),
  submitBid: (rfqId: string, body: { items: { rfqItemId: string; unitPrice: number; taxRate: number }[]; deliveryDays: number; notes?: string }) =>
    data<Bid>(api.post(`/sourcing/rfqs/${rfqId}/bids`, body)),
  withdrawBid: (bidId: string) => data<Bid>(api.post(`/sourcing/bids/${bidId}/withdraw`)),
  setQualityScore: (bidId: string, qualityScore: number) =>
    data<Bid>(api.patch(`/sourcing/bids/${bidId}/quality-score`, { qualityScore })),
};

/** Someone a PO's waiting approval can go to */
type PoApprover = { _id: string; name: string; email: string; department: string | null };

export const poApi = {
  list: (params?: Record<string, string>) => data<PurchaseOrder[]>(api.get('/purchase-orders', { params })),
  summary: () => data<PoSummary>(api.get('/purchase-orders/summary')),
  followUpStore: (id: string) => data<{ lastAt: string; nextAt: string }>(api.post(`/purchase-orders/${id}/follow-up-store`)),
  invoiceable: () => data<PurchaseOrder[]>(api.get('/purchase-orders/invoiceable')),
  createFromBid: (bidId: string) => data<PurchaseOrder>(api.post(`/purchase-orders/from-bid/${bidId}`, {})),
  emailGuide: (id: string, kind: 'po' | 'grn' | 'invoice') => data<{ to: string[]; cc: string | null; subject: string; filed?: boolean }>(api.get(`/purchase-orders/${id}/email-guide`, { params: { kind } })),
  approve: (id: string, remarks?: string) => data<PurchaseOrder>(api.post(`/purchase-orders/${id}/approve`, { remarks })),
  reject: (id: string, remarks: string) => data<PurchaseOrder>(api.post(`/purchase-orders/${id}/reject`, { remarks })),
  issue: (id: string, emailAttachments?: string[]) => data<PurchaseOrder>(api.post(`/purchase-orders/${id}/issue`, undefined, emailOpts(emailAttachments))),
  cancel: (id: string, reason: string) => data<PurchaseOrder>(api.post(`/purchase-orders/${id}/cancel`, { reason })),
  approvers: (id: string) =>
    data<{ level: number | null; role: string | null; current: string | null; currentApprover: PoApprover | null; approvers: PoApprover[] }>(api.get(`/purchase-orders/${id}/approvers`)),
  reassignApprover: (id: string, approverId: string) => data<PurchaseOrder>(api.post(`/purchase-orders/${id}/reassign-approver`, { approverId })),
};

export const grnApi = {
  list: () => data<GoodsReceipt[]>(api.get('/grn')),
  inventory: () => data<InventoryItem[]>(api.get('/grn/inventory')),
  nearExpiry: () => data<{ days: number; rows: NearExpiryRow[] }>(api.get('/grn/inventory/near-expiry')),
  returns: () => data<ReturnNote[]>(api.get('/grn/returns')),
  createReturn: (grnId: string, body: { grnLineId: string; quantity: number; reason: string; resolution: 'REPLACE' | 'CREDIT' }) =>
    data<ReturnNote>(api.post(`/grn/${grnId}/returns`, body)),
  dispatchReturn: (id: string, carrierReference: string) => data<ReturnNote>(api.post(`/grn/returns/${id}/dispatch`, { carrierReference })),
  create: (body: {
    purchaseOrderId: string;
    warehouse: string;
    deliveryNoteNumber: string;
    physicalCheck: { boxesExpected: number; boxesCounted: number };
    qcRemarks?: string;
    photos?: string[];
    items: {
      poItemId: string;
      receivedQty: number;
      acceptedQty: number;
      qualityStatus: string;
      rejectionReason?: string;
      shortageReason?: string;
      batchNumber?: string;
      expiryDate?: string;
      serialNumbers?: string[];
    }[];
  }, emailAttachments?: string[]) => data<GoodsReceipt>(api.post('/grn', body, emailOpts(emailAttachments))),
};

export const serviceEntryApi = {
  list: () => data<ServiceEntry[]>(api.get('/service-entries')),
  create: (body: { purchaseOrderId: string; poItemId: string; quantity: number; completedOn: string; remarks?: string }) =>
    data<ServiceEntry>(api.post('/service-entries', body)),
  accept: (id: string, remarks?: string) => data<ServiceEntry>(api.post(`/service-entries/${id}/accept`, { remarks })),
  reject: (id: string, remarks: string) => data<ServiceEntry>(api.post(`/service-entries/${id}/reject`, { remarks })),
};

export const catalogApi = {
  search: (q: string) => data<CatalogItem[]>(api.get('/catalog/items', { params: { q } })),
};

/** Unread badges, and vendor conversations: a vendor's private line to Procurement on an RFQ. */
export const chatApi = {
  unread: () => data<ChatUnread>(api.get('/chat/unread')),
  vendorThreads: (rfqId: string) => data<VendorThread[]>(api.get(`/chat/rfqs/${rfqId}/vendors`)),
  vendorMessages: (rfqId: string, vendorId: string) => data<PrMessage[]>(api.get(`/chat/rfqs/${rfqId}/vendors/${vendorId}/messages`)),
  sendToVendor: (rfqId: string, vendorId: string, text: string) => data<PrMessage>(api.post(`/chat/rfqs/${rfqId}/vendors/${vendorId}/messages`, { text })),
  myMessages: (rfqId: string) => data<PrMessage[]>(api.get(`/chat/rfqs/${rfqId}/messages`)),
  sendToBuyer: (rfqId: string, text: string) => data<PrMessage>(api.post(`/chat/rfqs/${rfqId}/messages`, { text })),
};

export const journeyApi = {
  mine: () => data<{ tracks: JourneyTrack[]; yourActions: number }>(api.get('/journey')),
};

export const invoiceApi = {
  list: (params?: Record<string, string>) => data<Invoice[]>(api.get('/invoices', { params })),
  submit: (body: {
    purchaseOrderId: string;
    invoiceNumber: string;
    invoiceDate: string;
    claimedTotal: number;
    boxesOnPaperwork?: number;
    items: { poItemId: string; quantity: number; unitPrice: number; taxRate: number }[];
  }) => data<Invoice>(api.post('/invoices', body)),
  match: (id: string) => data<Invoice>(api.post(`/invoices/${id}/match`)),
  book: (id: string) => data<Invoice>(api.post(`/invoices/${id}/book`, {})),
  reject: (id: string, reason: string, emailAttachments?: string[]) => data<Invoice>(api.post(`/invoices/${id}/reject`, { reason }, emailOpts(emailAttachments))),
  decideException: (id: string, decision: 'ACCEPT' | 'REJECT', reason: string) =>
    data<Invoice>(api.post(`/invoices/${id}/exception-decision`, { decision, reason })),
  addNote: (id: string, type: 'debit' | 'credit', body: { taxableAmount: number; gstAmount: number; reason: string; vendorReference?: string }) =>
    data<Invoice>(api.post(`/invoices/${id}/${type}-notes`, body)),
};

export const treasuryApi = {
  queue: () =>
    data<{
      awaitingTax: Invoice[];
      awaitingApproval: Payment[];
      awaitingRelease: Payment[];
      processing: Payment[];
      failed: Payment[];
      exceptions: Invoice[];
      escalations: (Pick<Rfq, '_id' | 'rfqNumber' | 'title' | 'department' | 'budgetEscalation'>)[];
      ratifications: (Pick<Requisition, '_id' | 'prNumber' | 'title' | 'emergencyReason' | 'department' | 'requester' | 'items'> & {
        purchaseOrder?: { poNumber: string; subtotal: number; taxTotal: number; grandTotal: number; status: string };
      })[];
      tdsSections: Record<string, { label: string; individualRate: number; otherRate: number }>;
    }>(api.get('/treasury/queue')),
  verifyTax: (invoiceId: string, tdsSection?: string) => data<{ payment: Payment }>(api.post(`/treasury/invoices/${invoiceId}/verify-tax`, { tdsSection })),
  release: (paymentId: string, mode: string, emailAttachments?: string[]) => data<Payment>(api.post(`/treasury/payments/${paymentId}/release`, { mode }, emailOpts(emailAttachments))),
  payments: () => data<Payment[]>(api.get('/treasury/payments')),
  myApprovals: () => data<Payment[]>(api.get('/treasury/payments/my-approvals')),
  approve: (paymentId: string, remarks?: string) => data<Payment>(api.post(`/treasury/payments/${paymentId}/approve`, { remarks })),
  reject: (paymentId: string, remarks: string) => data<Payment>(api.post(`/treasury/payments/${paymentId}/reject`, { remarks })),
  retry: (paymentId: string, mode: string) => data<Payment>(api.post(`/treasury/payments/${paymentId}/retry`, { mode })),
  checkStatus: (paymentId: string) => data<Payment>(api.post(`/treasury/payments/${paymentId}/check-status`)),
};

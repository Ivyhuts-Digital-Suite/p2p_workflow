import { Router } from 'express';
import { INTERNAL_ROLES, ROLES } from '../../constants/roles';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import * as ctrl from './mail.controller';
import { categorySchema, documentSchema, linkSchema, readAllSchema, statusSchema, unlinkSchema, verifyDocumentsSchema, invoiceReviewSchema } from './mail.validation';

/**
 * The Mailbox. The Admin, the Auditor (reads only: the shared guard blocks its writes) and Procurement see all of it;
 * Requesters, HODs, the Store and Finance see only the mail that concerns them (services/mailAccess.service.ts).
 * Procurement, Finance and the Admin manage what they see. Vendors have no Mailbox.
 */
const router = Router();
router.use(authenticate);

const readers = authorize(ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.STORE, ROLES.REQUESTER, ROLES.HOD);
const managers = authorize(ROLES.PROCUREMENT, ROLES.FINANCE);

// Workflow email: whether actions send it, the send dialog's preview, and what an action just sent (for the confirmation).
// Every member of staff takes some action that emails; who may preview which record is checked per record kind.
const staff = authorize(...INTERNAL_ROLES);
router.get('/outbound/status', staff, ctrl.outboundStatus);
router.get('/outbound/preview', staff, ctrl.outboundPreview);
router.get('/outbound/recent', staff, ctrl.outboundRecent);

// PO, GRN and invoice documents read from email: one record's set side by side, and Finance's list to verify
router.get('/documents', readers, ctrl.recordDocuments);
router.get('/documents/review', authorize(ROLES.FINANCE, ROLES.PROCUREMENT), ctrl.documentsToVerify);
router.post('/documents/:poId/verify', authorize(ROLES.FINANCE), validate(verifyDocumentsSchema), ctrl.verifyDocuments);

router.get('/link-targets', managers, ctrl.linkTargets);
router.get('/', readers, ctrl.listMail);
router.get('/record', readers, ctrl.recordMail);
router.get('/unread', readers, ctrl.unreadCounts);
router.post('/read-all', readers, validate(readAllSchema), ctrl.markAllRead);
router.get('/thread/:threadId', readers, ctrl.getThread);
router.post('/sync', readers, ctrl.syncNow);
router.get('/:id', readers, ctrl.getMail);
router.get('/:id/attachments/:attachmentId', readers, ctrl.downloadAttachment);
router.post('/:id/attachments/:attachmentId/drive', managers, ctrl.saveToDrive);
router.post('/:id/link', managers, validate(linkSchema), ctrl.linkMail);
router.post('/:id/unlink', managers, validate(unlinkSchema), ctrl.unlinkMail);
router.post('/:id/status', managers, validate(statusSchema), ctrl.setStatus);
router.post('/:id/category', managers, validate(categorySchema), ctrl.setCategory);
router.post('/:id/reclassify', managers, ctrl.reclassifyMail);
router.post('/:id/document', managers, validate(documentSchema), ctrl.setMailDocument);
// The PO's buyer (checked in the handler) accepts or rejects an emailed invoice
router.post('/:id/invoice-review', authorize(ROLES.PROCUREMENT), validate(invoiceReviewSchema), ctrl.reviewEmailedInvoice);

export default router;

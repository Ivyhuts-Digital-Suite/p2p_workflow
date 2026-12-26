import { Router } from 'express';
import { ROLES } from '../../constants/roles';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { rawUpload } from '../../services/fileUpload.service';
import { bodyId, notifyAfter } from '../../services/notify.service';
import * as ctrl from './purchaseOrder.controller';
import { approvalActionSchema, cancelSchema, createPoSchema, reassignApproverSchema, rejectionSchema } from './purchaseOrder.validation';

const router = Router();
router.use(authenticate);

const procurement = authorize(ROLES.PROCUREMENT);
// Any role may appear in a DoA chain; the DoA service enforces the exact step role.
const approvers = authorize(ROLES.PROCUREMENT, ROLES.HOD, ROLES.FINANCE);

router.get('/', ctrl.listPurchaseOrders);
router.get('/summary', ctrl.purchaseOrderSummary);
router.get('/invoiceable', authorize(ROLES.VENDOR, ROLES.FINANCE), ctrl.listInvoiceablePurchaseOrders);
router.get('/:id/email-guide', ctrl.getEmailGuide);
router.get('/:id', ctrl.getPurchaseOrder);
router.post('/:id/files', procurement, rawUpload, ctrl.uploadPoFile);
router.get('/:id/files/:fileId', ctrl.downloadPoFile);
router.get('/:id/pdf', ctrl.downloadPoPdf);
router.post('/from-bid/:bidId', procurement, validate(createPoSchema), notifyAfter('purchaseOrder', bodyId), ctrl.createFromBid);
router.post('/:id/approve', approvers, validate(approvalActionSchema), notifyAfter('purchaseOrder'), ctrl.approvePurchaseOrder);
router.post('/:id/reject', approvers, validate(rejectionSchema), notifyAfter('purchaseOrder'), ctrl.rejectPurchaseOrder);
router.post('/:id/issue', procurement, notifyAfter('purchaseOrder'), ctrl.issuePurchaseOrder);
router.get('/:id/approvers', ctrl.listPoApprovers);
router.post('/:id/reassign-approver', validate(reassignApproverSchema), notifyAfter('purchaseOrder'), ctrl.reassignPoApprover);
router.post('/:id/cancel', procurement, validate(cancelSchema), ctrl.cancelPurchaseOrder);
router.post('/:id/follow-up-store', procurement, ctrl.followUpStore);

export default router;

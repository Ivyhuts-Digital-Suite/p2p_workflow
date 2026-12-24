import { Router } from 'express';
import { ROLES } from '../../constants/roles';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { rawUpload } from '../../services/fileUpload.service';
import { bodyId, notifyAfter } from '../../services/notify.service';
import * as ctrl from './requisition.controller';
import { createPrSchema, messageSchema, ratifySchema, reasonSchema, remarksSchema, requiredRemarksSchema, updatePrSchema } from './requisition.validation';

const router = Router();
router.use(authenticate);

const viewers = authorize(ROLES.REQUESTER, ROLES.HOD, ROLES.PROCUREMENT, ROLES.FINANCE);
const requester = authorize(ROLES.REQUESTER);
// PR conversations: the controller decides which PRs each role takes part in (a vendor: only their own issued PO's).
const chatters = authorize(ROLES.REQUESTER, ROLES.HOD, ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.STORE, ROLES.VENDOR);
// A PR DoA rule may add these roles after the HOD; the controller enforces the exact step.
const approvers = authorize(ROLES.HOD, ROLES.FINANCE, ROLES.PROCUREMENT);

router.get('/', viewers, ctrl.listRequisitions);
router.get('/:id', viewers, ctrl.getRequisition);
router.post('/', requester, validate(createPrSchema), notifyAfter('requisition', bodyId), ctrl.createRequisition);
router.patch('/:id', requester, validate(updatePrSchema), notifyAfter('requisition'), ctrl.updateRequisition);
router.get('/:id/journey', viewers, ctrl.requisitionJourney);
// Files on the PR, kept in Google Drive: added by the requester, the HOD or Procurement, opened by anyone who sees the PR
router.post('/:id/files', authorize(ROLES.REQUESTER, ROLES.HOD, ROLES.PROCUREMENT), rawUpload, ctrl.uploadPrFile);
router.get('/:id/files/:fileId', viewers, ctrl.downloadPrFile);
router.get('/:id/messages', chatters, ctrl.listMessages);
router.post('/:id/messages', chatters, validate(messageSchema), ctrl.postMessage);
router.post('/:id/submit', requester, notifyAfter('requisition'), ctrl.submitRequisition);

// Department HOD / Admin actions
router.post('/:id/approve', approvers, validate(remarksSchema), notifyAfter('requisition'), ctrl.approveRequisition);
router.post('/:id/follow-up', authorize(ROLES.REQUESTER, ROLES.PROCUREMENT), ctrl.sendFollowUp);
router.post('/:id/reject', approvers, validate(requiredRemarksSchema), notifyAfter('requisition'), ctrl.rejectRequisition);
router.post('/:id/ratify', authorize(ROLES.FINANCE), validate(ratifySchema), ctrl.ratifyEmergency);
router.post('/:id/cancel', authorize(ROLES.HOD, ROLES.REQUESTER), validate(reasonSchema), ctrl.cancelRequisition);

export default router;

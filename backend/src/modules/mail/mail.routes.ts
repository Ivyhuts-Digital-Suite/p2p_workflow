import { Router } from 'express';
import { ROLES } from '../../constants/roles';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import * as ctrl from './mail.controller';
import { categorySchema, linkSchema, statusSchema, unlinkSchema } from './mail.validation';

/**
 * The Mailbox. Procurement, Finance and the Admin see and manage all of it; the Auditor reads all of it
 * (the shared guard lets the Auditor through on reads only); the Store reads mail linked to purchase orders.
 * Requesters, HODs and vendors have no Mailbox.
 */
const router = Router();
router.use(authenticate);

const readers = authorize(ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.STORE);
const managers = authorize(ROLES.PROCUREMENT, ROLES.FINANCE);

router.get('/', readers, ctrl.listMail);
router.get('/record', readers, ctrl.recordMail);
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

export default router;

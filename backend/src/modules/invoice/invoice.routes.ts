import { Router } from 'express';
import { ROLES } from '../../constants/roles';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { rawUpload } from '../../services/fileUpload.service';
import { bodyId, notifyAfter } from '../../services/notify.service';
import * as ctrl from './invoice.controller';
import { adjustmentNoteSchema, bookLiabilitySchema, exceptionDecisionSchema, rejectInvoiceSchema, submitInvoiceSchema } from './invoice.validation';

const router = Router();
router.use(authenticate);

const finance = authorize(ROLES.FINANCE);
const viewers = authorize(ROLES.FINANCE, ROLES.VENDOR);

router.get('/', viewers, ctrl.listInvoices);
router.get('/:id', viewers, ctrl.getInvoice);
router.post('/', authorize(ROLES.VENDOR, ROLES.FINANCE), validate(submitInvoiceSchema), notifyAfter('invoice', bodyId), ctrl.submitInvoice);
router.post('/:id/files', viewers, rawUpload, ctrl.uploadInvoiceFile);
router.get('/:id/files/:fileId', viewers, ctrl.downloadInvoiceFile);
router.post('/:id/match', finance, ctrl.matchInvoice);
router.post('/:id/book', finance, validate(bookLiabilitySchema), ctrl.bookLiability);
router.post('/:id/reject', finance, validate(rejectInvoiceSchema), notifyAfter('invoice'), ctrl.rejectInvoice);
router.post('/:id/exception-decision', finance, validate(exceptionDecisionSchema), ctrl.decideException);
router.post('/:id/debit-notes', finance, validate(adjustmentNoteSchema), ctrl.addDebitNote);
router.post('/:id/credit-notes', finance, validate(adjustmentNoteSchema), ctrl.addCreditNote);

export default router;

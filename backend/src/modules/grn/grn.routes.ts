import { Router } from 'express';
import { ROLES } from '../../constants/roles';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { rawUpload } from '../../services/fileUpload.service';
import { bodyId, notifyAfter } from '../../services/notify.service';
import * as ctrl from './grn.controller';
import { createGrnSchema, createReturnSchema, dispatchReturnSchema } from './grn.validation';

const router = Router();
router.use(authenticate);

const store = authorize(ROLES.STORE);
const stockViewers = authorize(ROLES.STORE, ROLES.PROCUREMENT);

// Fixed paths first: they must not be read as a GRN id.
router.get('/inventory', stockViewers, ctrl.listInventory);
router.get('/inventory/near-expiry', stockViewers, ctrl.nearExpiryReport);
router.get('/returns', authorize(ROLES.STORE, ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.VENDOR), ctrl.listReturns);
router.post('/returns/:id/dispatch', store, validate(dispatchReturnSchema), ctrl.dispatchReturn);
router.get('/', authorize(ROLES.STORE, ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.VENDOR), ctrl.listGrns);
router.get('/:id', authorize(ROLES.STORE, ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.VENDOR), ctrl.getGrn);
router.post('/:id/files', store, rawUpload, ctrl.uploadGrnFile);
router.get('/:id/files/:fileId', authorize(ROLES.STORE, ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.VENDOR), ctrl.downloadGrnFile);
router.get('/:id/photos/:n', authorize(ROLES.STORE, ROLES.PROCUREMENT, ROLES.FINANCE, ROLES.VENDOR), ctrl.grnPhoto);
router.post('/', store, validate(createGrnSchema), notifyAfter('goodsReceipt', bodyId), ctrl.createGrn);
router.post('/:id/returns', store, validate(createReturnSchema), ctrl.createReturn);

export default router;

import { Router } from 'express';
import { adminOnly, authenticate } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import * as ctrl from './integrations.controller';
import { knownAddressesSchema } from './integrations.validation';

/**
 * Mounted at /admin, ahead of the other admin routes. Each route names its own guard, because the Google
 * callbacks must be public (Google sends no token) and everything else is for the administrator alone.
 */
const router = Router();
const admin = [authenticate, adminOnly];

router.get('/integrations/gmail/callback', ctrl.callback('gmail'));
router.get('/integrations/drive/callback', ctrl.callback('drive'));

router.get('/settings/integrations', ...admin, ctrl.status);
router.put('/settings/known-addresses', ...admin, validate(knownAddressesSchema), ctrl.saveAddresses);
router.get('/integrations/:kind/connect', ...admin, ctrl.connect);
router.post('/integrations/gmail/check-now', ...admin, ctrl.checkNow);
router.post('/integrations/drive/migrate-photos', ...admin, ctrl.migratePhotos);
router.post('/integrations/:kind/disconnect', ...admin, ctrl.disconnectIntegration);

export default router;

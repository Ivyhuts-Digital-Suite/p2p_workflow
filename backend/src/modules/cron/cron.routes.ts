import { timingSafeEqual } from 'crypto';
import { RequestHandler, Router } from 'express';
import { env } from '../../config/env';
import { migrateGrnPhotos } from '../../services/driveStorage.service';
import { driveReady } from '../../services/integrations.service';
import { syncMailbox } from '../../services/mailSync.service';
import { drainOutbox } from '../../services/notify.service';
import { ApiError } from '../../utils/ApiError';
import { asyncHandler } from '../../utils/asyncHandler';

/**
 * Vercel calls these on the schedule in vercel.json (once a day on the Hobby plan), sending
 * `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET set, every call is refused.
 */
const cronOnly: RequestHandler = (req, _res, next) => {
  const expected = env.cronSecret ? Buffer.from(`Bearer ${env.cronSecret}`) : null;
  const given = Buffer.from(req.headers.authorization ?? '');
  if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected)) return next(ApiError.unauthorized('Not a scheduled call'));
  next();
};

const router = Router();

/** The daily catch-up: new mail, queued outgoing mail, and a batch of GRN photos still to move to Drive. */
router.get(
  '/mail',
  cronOnly,
  asyncHandler(async (_req, res) => {
    const sync = await syncMailbox();
    const sent = await drainOutbox(Date.now() + 8000);
    const photos = (await driveReady()) ? await migrateGrnPhotos(5, Date.now() + 15_000).catch(() => null) : null;
    res.json({ sync: sync.status, saved: sync.saved, more: sync.more, sent, photosMoved: photos?.photos ?? 0 });
  }),
);

export default router;

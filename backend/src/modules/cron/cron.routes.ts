import { backfillInvoiceOcr, retryNeedsLinkingOcr } from '../../services/mailWorkflow.service';
import { timingSafeEqual } from 'crypto';
import { RequestHandler, Router } from 'express';
import { env } from '../../config/env';
import { closeExpiredRfqs } from '../../services/bidEvaluation.service';
import { migrateGrnPhotos } from '../../services/driveStorage.service';
import { driveReady } from '../../services/integrations.service';
import { catchUpMail, syncMailbox } from '../../services/mailSync.service';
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

/** Days of received mail the daily reconcile compares with Gmail (Gmail keeps its change history about a week) */
const RECONCILE_DAYS = 7;

/**
 * The daily catch-up: new mail, then the last week of received mail brought in line with Gmail (anything missed, and
 * folder moves into or out of Spam), queued outgoing mail, and a batch of GRN photos still to move to Drive.
 */
router.get(
  '/mail',
  cronOnly,
  asyncHandler(async (_req, res) => {
    const sync = await syncMailbox();
    // Only on a healthy connection; a failure here must not stop the outgoing mail below.
    const reconciled = sync.status === 'synced' || sync.status === 'skipped'
      ? await catchUpMail({ days: RECONCILE_DAYS, apply: true, deadline: Date.now() + 12_000 }).catch((err) => {
          console.warn(`[mail] daily reconcile failed (${(err as { code?: string }).code ?? 'error'})`);
          return null;
        })
      : null;
    // A larger batch of emailed invoices still to be read by OCR, within its own time box
    const invoicesRead = await backfillInvoiceOcr({ limit: 5, deadline: Date.now() + 30_000 }).catch(() => 0);
    // "Needs linking" mail whose attachment OCR could not read when it arrived
    await retryNeedsLinkingOcr({ limit: 5, deadline: Date.now() + 30_000 }).catch(() => 0);
    const auctionsClosed = await closeExpiredRfqs().catch(() => 0);
    const sent = await drainOutbox(Date.now() + 8000);
    const photos = (await driveReady()) ? await migrateGrnPhotos(5, Date.now() + 15_000).catch(() => null) : null;
    res.json({ invoicesRead, auctionsClosed, sync: sync.status, saved: sync.saved, more: sync.more, reconciled: reconciled?.filter((i) => i.done).length ?? null, sent, photosMoved: photos?.photos ?? 0 });
  }),
);

export default router;

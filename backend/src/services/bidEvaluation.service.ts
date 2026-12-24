import { Types } from 'mongoose';
import { BID_STATUS, RFQ_STATUS } from '../constants/status';
import { Bid } from '../models/Bid';
import { RFQ } from '../models/RFQ';
import { round2 } from '../utils/money';

/**
 * Re-ranks every live bid on an RFQ by lowest pre-tax total: rank 1 is L1, rank 2 is L2, and so on.
 * Equal quotes rank by earlier submission. priceScore (lowest / this x 100) shows how far a bid is from L1.
 * A non-L1 award needs a written justification.
 */
export async function evaluateRfqBids(rfqId: Types.ObjectId | string): Promise<void> {
  const bids = await Bid.find({ rfq: rfqId, status: BID_STATUS.SUBMITTED });

  // Withdrawn bids drop out of the ranking entirely.
  await Bid.updateMany({ rfq: rfqId, status: BID_STATUS.WITHDRAWN }, { $unset: { rank: 1, priceScore: 1 } });
  if (bids.length === 0) return;

  const lowest = Math.min(...bids.map((b) => b.totalAmount));
  bids.sort((a, b) => a.totalAmount - b.totalAmount || a.submittedAt.getTime() - b.submittedAt.getTime());

  await Bid.bulkWrite(
    bids.map((bid, index) => ({
      updateOne: {
        filter: { _id: bid._id },
        update: {
          $set: { rank: index + 1, priceScore: bid.totalAmount > 0 ? round2((lowest / bid.totalAmount) * 100) : 0 },
        },
      },
    })),
  );
}

/**
 * Closes every published RFQ whose bidding time has ended, and ranks its bids. Bids are already refused after the
 * closing time; this makes the status say so too. Run when RFQs are listed or opened, and by the daily cron.
 */
export async function closeExpiredRfqs(now = new Date()): Promise<number> {
  const due = await RFQ.find({ status: RFQ_STATUS.PUBLISHED, closeAt: { $lte: now } }).select('_id').limit(100);
  let closed = 0;
  for (const { _id } of due) {
    const done = await RFQ.updateOne({ _id, status: RFQ_STATUS.PUBLISHED, closeAt: { $lte: now } }, { $set: { status: RFQ_STATUS.CLOSED } });
    if (done.modifiedCount) {
      closed++;
      await evaluateRfqBids(_id);
    }
  }
  return closed;
}

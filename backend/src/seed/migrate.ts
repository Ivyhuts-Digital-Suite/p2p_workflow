import mongoose from 'mongoose';
import { env } from '../config/env';
import { MASTER_ROLES, ROLES } from '../constants/roles';
import { PO_STATUS, RFQ_STATUS } from '../constants/status';
import { Bid } from '../models/Bid';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { EMAIL_APPROVAL_REMARK, PurchaseRequisition } from '../models/PurchaseRequisition';
import { RFQ } from '../models/RFQ';
import { User } from '../models/User';
import { evaluateRfqBids } from '../services/bidEvaluation.service';
import { consolidateRoles } from './consolidateRoles';

const DEMO_PASSWORD = 'Password@123';

/** Where each one-time step records that it has run (a plain collection: no model, no schema) */
export const MIGRATION_MARKERS = 'migrations';

/**
 * Runs a data step once per database: skipped when its marker exists, and the marker is written only after the step
 * succeeds (a failed step runs again next time). Every step stays safe to run twice, as two instances may start
 * together. A new step gets a new id, so it runs once even where older ones are done.
 */
async function once(id: string, step: () => Promise<unknown>, ran: string[]) {
  const markers = mongoose.connection.collection<{ _id: string; doneAt: Date }>(MIGRATION_MARKERS);
  if (await markers.findOne({ _id: id })) return;
  await step();
  await markers.updateOne({ _id: id }, { $set: { doneAt: new Date() } }, { upsert: true });
  ran.push(id);
}

/**
 * Brings an existing database up to the current access model. Safe to run on every start: the data steps run once
 * per database (see `once`), the user index checks every time.
 * Accounts in the merged QC, AP and Treasury roles are removed. Extra accounts in a single-account role are reported, not removed.
 * Returns the one-time steps that ran now.
 */
export async function migrateDatabase(): Promise<void> {
  await runMigrations();
}

/** The start-up work itself; returns the one-time steps that ran now (the tests check skips and reruns). */
export async function runMigrations(): Promise<string[]> {
  const ran: string[] = [];
  // QC merged into the Store, and AP and Treasury into Finance.
  await once('2026-consolidate-roles', () => consolidateRoles(), ran);

  // Item codes are no longer used: take them off existing lines so no API response carries them.
  await once('2026-drop-item-codes', async () => {
    for (const collection of [PurchaseRequisition.collection, RFQ.collection, PurchaseOrder.collection]) {
      await collection.updateMany({ 'items.itemCode': { $exists: true } }, { $unset: { 'items.$[].itemCode': '' } });
    }
  }, ran);

  // The two-envelope tender and technical review were removed: clear their fields from older RFQs and bids.
  await once('2026-drop-two-envelope', async () => {
  await RFQ.collection.updateMany(
    { $or: [{ technicalEvaluation: { $exists: true } }, { financialsOpenedAt: { $exists: true } }, { financialsOpenedBy: { $exists: true } }] },
    { $unset: { technicalEvaluation: '', financialsOpenedAt: '', financialsOpenedBy: '' } },
  );
  await Bid.collection.updateMany(
    { $or: [{ technicalStatus: { $exists: true } }, { technicalRemarks: { $exists: true } }, { technicalReviewedBy: { $exists: true } }, { technicalReviewedAt: { $exists: true } }] },
    { $unset: { technicalStatus: '', technicalRemarks: '', technicalReviewedBy: '', technicalReviewedAt: '' } },
  );
  }, ran);

  // A seeded development database also gets the new demo account.
  if (!env.isProduction && (await User.exists({ email: 'admin@p2p.local' })) && !(await User.exists({ role: ROLES.AUDITOR }))) {
    await User.create({ name: 'Asha Auditor', email: 'auditor@p2p.local', password: DEMO_PASSWORD, role: ROLES.AUDITOR });
  }

  // Bids from before vendors quoted GST: work out their tax and gross values.
  await once('2026-bid-gst-totals', async () => {
    const untaxed = await Bid.find({ grandTotal: { $exists: false } });
    for (const bid of untaxed) await bid.save();
  }, ran);

  // Ranking is now by lowest price, so refresh the ranks of RFQs that can still be awarded.
  // (Bids are ranked again whenever they change, so this is only the catch-up after the rule changed.)
  await once('2026-rank-by-lowest-price', async () => {
    const rfqs = await RFQ.find({ status: { $in: [RFQ_STATUS.PUBLISHED, RFQ_STATUS.CLOSED] } }).select('_id');
    for (const rfq of rfqs) await evaluateRfqBids(rfq._id);
  }, ran);

  // RFQs awarded before awards generated the PO: link any PO they already have.
  await once('2026-link-awarded-rfq-po', async () => {
    const unlinked = await RFQ.find({ status: RFQ_STATUS.AWARDED, purchaseOrder: { $exists: false } }).select('_id');
    for (const rfq of unlinked) {
      const po = await PurchaseOrder.findOne({ rfq: rfq._id, status: { $ne: PO_STATUS.CANCELLED } }).select('_id');
      if (po) await RFQ.updateOne({ _id: rfq._id }, { purchaseOrder: po._id });
    }
  }, ran);

  // Approval steps from before the source was recorded: an emailed reply left its remark, anything else was the portal.
  await once('2026-approval-source', async () => {
  await PurchaseRequisition.updateMany(
    { approvals: { $elemMatch: { remarks: EMAIL_APPROVAL_REMARK, source: { $exists: false } } } },
    { $set: { 'approvals.$[e].source': 'email' } },
    { arrayFilters: [{ 'e.remarks': EMAIL_APPROVAL_REMARK, 'e.source': { $exists: false } }] },
  );
  await PurchaseRequisition.updateMany(
    { approvals: { $elemMatch: { actedAt: { $exists: true }, source: { $exists: false } } } },
    { $set: { 'approvals.$[e].source': 'portal' } },
    { arrayFilters: [{ 'e.actedAt': { $exists: true }, 'e.source': { $exists: false } }] },
  );
  }, ran);

  try {
    await ensureUserIndexes();
  } catch (err) {
    const duplicates = await User.aggregate([
      { $match: { role: { $in: MASTER_ROLES }, retired: false } },
      { $group: { _id: '$role', emails: { $push: '$email' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ]);
    console.warn(
      '[migrate] Single Master Account index not applied; sign-up checks still apply. Resolve these duplicates:',
      duplicates.map((d) => `${d._id}: ${d.emails.join(', ')}`).join(' | ') || (err as Error).message,
    );
  }
  return ran;
}

/**
 * The unique indexes on User. An index left over from an older rule is dropped so it is rebuilt as it is now: the
 * Single Master Account index once covered ADMIN, and both indexes once counted deactivated accounts too. Safe to run
 * on every start, and from several instances at once.
 */
export async function ensureUserIndexes() {
  // Accounts from before `retired` existed: a deactivated one is retired, so it frees its slot
  await User.collection.updateMany({ retired: { $exists: false } }, [{ $set: { retired: { $eq: ['$isActive', false] } } }]);
  const indexes = await User.collection.indexes().catch(() => []);
  for (const name of ['single_master_account', 'single_hod_per_department']) {
    const spec = indexes.find((i) => i.name === name);
    const filter = JSON.stringify(spec?.partialFilterExpression ?? {});
    const stale = spec && (!filter.includes('retired') || (name === 'single_master_account' && filter.includes(ROLES.ADMIN)));
    if (stale) await User.collection.dropIndex(name).catch(() => undefined);
  }
  await User.createIndexes();
}

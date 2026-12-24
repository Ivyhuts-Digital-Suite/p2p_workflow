import { Bid } from '../models/Bid';
import { Counter } from '../models/Counter';
import { Department } from '../models/Department';
import { EmailMessage } from '../models/EmailMessage';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { IntegrationSettings } from '../models/IntegrationSettings';
import { Invoice } from '../models/Invoice';
import { Payment } from '../models/Payment';
import { PrMessage } from '../models/PrMessage';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { PurchaseRequisition } from '../models/PurchaseRequisition';
import { QcInspection } from '../models/QcInspection';
import { RFQ } from '../models/RFQ';
import { ReturnNote } from '../models/ReturnNote';
import { ServiceEntry } from '../models/ServiceEntry';
import { gateway } from './googleGateway.service';
import { accessTokenFor, loadSettings } from './integrations.service';

/**
 * Every transaction collection. Journeys are not stored (they are built from these), and chat is PrMessage.
 * QC inspections and return notes belong to goods receipts, so they go with them.
 */
type Collection = { countDocuments(filter: object): PromiseLike<number>; deleteMany(filter: object): PromiseLike<unknown> };
const TRANSACTIONS: [string, Collection][] = [
  ['Purchase requisitions', PurchaseRequisition],
  ['RFQs', RFQ],
  ['Bids / quotes', Bid],
  ['Purchase orders', PurchaseOrder],
  ['Goods receipts', GoodsReceipt],
  ['QC inspections', QcInspection],
  ['Return notes', ReturnNote],
  ['Service sign-offs', ServiceEntry],
  ['Invoices', Invoice],
  ['Payments', Payment],
  ['Chat messages', PrMessage],
  ['Emails (received and sent)', EmailMessage],
];

/** Document number counters of transactions; VEN (vendor codes) is master data and keeps counting. */
const TRANSACTION_PREFIXES = ['PR', 'RFQ', 'PO', 'MW-GRN', 'SES', 'INV', 'RTN', 'DN', 'CN', 'PAY'];
const counterFilter = { _id: { $regex: `^(${TRANSACTION_PREFIXES.map((p) => p.replace(/-/g, '\\-')).join('|')})-\\d{4}$` } };

export interface ResetReport {
  counts: { label: string; count: number }[];
  counters: string[];
  departments: number;
  gmail: { historyId: string | null; note?: string };
  applied: boolean;
}

/**
 * Removes every transaction and keeps users, vendors, master data and all settings. Also resets the document number
 * counters (the next PR is PR-<year>-00001 again), the departments' committed and consumed budget (only those records
 * used it; the allocation is kept), and moves the Gmail sync position to Gmail's latest, so mail already in Gmail is not
 * imported again. With `apply` unset it only counts.
 */
export async function resetTransactions(opts: { apply: boolean }): Promise<ResetReport> {
  const counts = [];
  for (const [label, model] of TRANSACTIONS) counts.push({ label, count: await model.countDocuments({}) });
  const counters = (await Counter.find(counterFilter).select('_id seq').lean()).map((c) => `${c._id} (at ${c.seq})`);
  const departments = await Department.countDocuments({ $or: [{ 'budget.committed': { $gt: 0 } }, { 'budget.consumed': { $gt: 0 } }] });

  let gmail: ResetReport['gmail'] = { historyId: null, note: 'Gmail is not connected: nothing to move' };
  const settings = await loadSettings();
  if (settings.gmailConnectedAt && !settings.gmailNeedsReconnect) {
    try {
      gmail = { historyId: (await gateway().gmailProfile(await accessTokenFor('gmail'))).historyId };
    } catch (err) {
      gmail = { historyId: null, note: `Gmail could not be reached (${(err as { code?: string }).code ?? 'error'}): the sync position was not moved` };
    }
  }

  if (opts.apply) {
    for (const [, model] of TRANSACTIONS) await model.deleteMany({});
    await Counter.deleteMany(counterFilter);
    await Department.updateMany({}, { $set: { 'budget.committed': 0, 'budget.consumed': 0 } });
    if (gmail.historyId) {
      await IntegrationSettings.updateOne({ key: 'default' }, { $set: { gmailHistoryId: gmail.historyId, gmailLastSyncAt: new Date() }, $unset: { gmailLastSyncError: '', gmailSyncLockUntil: '' } });
    }
  }
  return { counts, counters, departments, gmail, applied: opts.apply };
}

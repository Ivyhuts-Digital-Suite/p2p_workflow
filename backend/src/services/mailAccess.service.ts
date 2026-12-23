import { FilterQuery, Types } from 'mongoose';
import { ROLES, Role } from '../constants/roles';
import { IEmailMessage } from '../models/EmailMessage';
import { PurchaseOrder } from '../models/PurchaseOrder';
import { PurchaseRequisition } from '../models/PurchaseRequisition';
import { AuthUser } from '../types/auth';

/**
 * Who sees the whole company mailbox: the Admin (owner), the Auditor (read-only oversight) and Procurement, the team
 * that works the shared procurement inbox: it sorts and links incoming mail, so it must see the mail nobody else does yet.
 */
export const FULL_MAILBOX_ROLES: Role[] = [ROLES.ADMIN, ROLES.AUDITOR, ROLES.PROCUREMENT];

/** Roles with a Mailbox limited to the mail that concerns them. Vendors never have a Mailbox. */
export const SCOPED_MAILBOX_ROLES: Role[] = [ROLES.REQUESTER, ROLES.HOD, ROLES.STORE, ROLES.FINANCE];

const NOTHING: FilterQuery<IEmailMessage> = { _id: { $exists: false } };

/** The records a scoped user is involved in, for linking incoming mail to them. */
async function involvedRecords(user: AuthUser): Promise<FilterQuery<IEmailMessage>[]> {
  switch (user.role) {
    case ROLES.REQUESTER:
    case ROLES.HOD: {
      // A requester's own PRs; an HOD's department's PRs. With the RFQs and POs those PRs led to.
      const prFilter = user.role === ROLES.REQUESTER ? { requester: new Types.ObjectId(user.id) } : user.department ? { department: new Types.ObjectId(user.department) } : null;
      if (!prFilter) return [];
      const prs = await PurchaseRequisition.find(prFilter).select('_id rfq purchaseOrder').limit(5000).lean();
      const prIds = prs.map((p) => p._id);
      const rfqIds = prs.flatMap((p) => (p.rfq ? [p.rfq] : []));
      const poIds = [
        ...prs.flatMap((p) => (p.purchaseOrder ? [p.purchaseOrder] : [])),
        ...(prIds.length ? await PurchaseOrder.find({ requisitions: { $in: prIds } }).distinct('_id') : []),
      ];
      const or: FilterQuery<IEmailMessage>[] = [];
      if (prIds.length) or.push({ 'links.purchaseRequisition': { $in: prIds } });
      if (rfqIds.length) or.push({ 'links.rfq': { $in: rfqIds } });
      if (poIds.length) or.push({ 'links.purchaseOrder': { $in: poIds } });
      return or;
    }
    case ROLES.STORE:
      // The Store receives the goods on every purchase order
      return [{ 'links.purchaseOrder': { $ne: null } }];
    case ROLES.FINANCE:
      // Finance matches and pays every order: mail on a PO or an invoice, and mail sorted as an invoice
      return [{ 'links.purchaseOrder': { $ne: null } }, { 'links.invoice': { $ne: null } }, { category: 'INVOICE' }];
    default:
      return [];
  }
}

/**
 * The emails this person may see, as a filter to AND into every Mailbox query.
 *  - Admin, Auditor, Procurement: everything.
 *  - Requester, HOD, Store, Finance:
 *      Sent: emails their own action triggered, or that were sent to their address;
 *      Received: mail to, from or copied to their address, or linked to the records they are involved in.
 *  - Anyone else (vendors): nothing.
 */
export async function mailScope(user: AuthUser): Promise<FilterQuery<IEmailMessage>> {
  if (FULL_MAILBOX_ROLES.includes(user.role)) return {};
  if (!SCOPED_MAILBOX_ROLES.includes(user.role)) return NOTHING;
  const email = user.email.trim().toLowerCase();
  const addressed = [{ 'to.email': email }, { 'cc.email': email }];
  return {
    $or: [
      { direction: 'OUT', $or: [{ triggeredBy: new Types.ObjectId(user.id) }, ...addressed] },
      { direction: 'IN', $or: [...addressed, { 'from.email': email }, ...(await involvedRecords(user))] },
    ],
  };
}

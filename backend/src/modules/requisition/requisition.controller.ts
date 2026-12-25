import { FilterQuery, Types } from 'mongoose';
import { storedFileView } from '../../models/storedFile';
import { DRIVE_SUBFOLDERS, sendStoredFile, storeUpload } from '../../services/fileUpload.service';
import { ROLES } from '../../constants/roles';
import { APPROVAL_STATUS, BID_STATUS, PO_STATUS, PR_STATUS, RATIFICATION_STATUS, RFQ_STATUS } from '../../constants/status';
import { currentUser } from '../../middleware/auth';
import { Bid } from '../../models/Bid';
import { Department } from '../../models/Department';
import { FOLLOW_UP_COOLDOWN_MS, IPurchaseRequisition, PurchaseRequisition, PurchaseRequisitionDocument } from '../../models/PurchaseRequisition';
import { emailEnabled, notifyFollowUp } from '../../services/notify.service';
import { IPrMessage, PrMessage } from '../../models/PrMessage';
import { PurchaseOrder } from '../../models/PurchaseOrder';
import { RFQ } from '../../models/RFQ';
import { vendorPoScope } from '../../services/purchaseOrder.service';
import { markRead, messageView } from '../../services/chat.service';
import { optionalApprovalChain } from '../../services/doa.service';
import { trackForRequisition } from '../../services/journey.service';
import { activeRole, loadDirectory, prPendingAt } from '../../services/workflow.service';
import { AuthUser } from '../../types/auth';
import { ApiError } from '../../utils/ApiError';
import { overrideRemarks } from '../../utils/adminOverride';
import { asyncHandler } from '../../utils/asyncHandler';
import { oid } from '../../utils/objectId';
import { nextDocNumber } from '../../utils/sequence';

/** Which PRs each role may see. */
function visibilityScope(user: AuthUser): FilterQuery<IPurchaseRequisition> {
  switch (user.role) {
    case ROLES.ADMIN:
    case ROLES.AUDITOR:
    case ROLES.FINANCE:
      return {};
    case ROLES.HOD:
      return { department: user.department };
    case ROLES.PROCUREMENT:
      // Procurement also sees a PR while a PR approval step is theirs.
      return {
        $or: [
          { status: { $in: [PR_STATUS.APPROVED, PR_STATUS.SOURCING, PR_STATUS.PO_CREATED] } },
          { status: PR_STATUS.SUBMITTED, approvals: { $elemMatch: { role: ROLES.PROCUREMENT, status: APPROVAL_STATUS.PENDING } } },
        ],
      };
    default:
      return { requester: user.id };
  }
}

/**
 * The PR conversations a vendor takes part in, and when they joined each one. A vendor joins the
 * conversation of a PR from the moment Procurement selects their bid (the RFQ's `awardedAt`), through
 * the PO stage: never a losing vendor, and not once their PO is cancelled and the PR goes back to
 * sourcing (that removes the PR's link to the RFQ). Messages from before they joined stay hidden from them.
 */
export async function vendorChatWindows(user: AuthUser): Promise<{ pr: Types.ObjectId; since: Date }[]> {
  if (user.role !== ROLES.VENDOR || !user.vendor) return [];
  const wonBids = await Bid.find({ vendor: user.vendor, status: BID_STATUS.AWARDED }).distinct('rfq');
  const [wonRfqs, pos] = await Promise.all([
    RFQ.find({ _id: { $in: wonBids }, status: RFQ_STATUS.AWARDED }).select('_id awardedAt'),
    PurchaseOrder.find({ $and: [vendorPoScope(user.vendor), { status: { $ne: PO_STATUS.CANCELLED } }] }).select('_id rfq issuedAt'),
  ]);
  const poRfqs = await RFQ.find({ _id: { $in: pos.map((po) => po.rfq) } }).select('_id awardedAt');
  const awardedAt = new Map([...wonRfqs, ...poRfqs].map((r) => [r._id.toString(), r.awardedAt]));
  const poById = new Map(pos.map((po) => [po._id.toString(), po]));

  const prs = await PurchaseRequisition.find({
    $or: [{ rfq: { $in: wonRfqs.map((r) => r._id) } }, { status: PR_STATUS.PO_CREATED, purchaseOrder: { $in: pos.map((po) => po._id) } }],
  }).select('_id rfq purchaseOrder');
  return prs.map((pr) => {
    const po = pr.purchaseOrder ? poById.get(pr.purchaseOrder.toString()) : undefined;
    // The award time. An old record without one falls back to when its PO was issued, else shows nothing earlier.
    const since = awardedAt.get(pr.rfq?.toString() ?? '') ?? awardedAt.get(po?.rfq.toString() ?? '') ?? po?.issuedAt ?? new Date();
    return { pr: pr._id, since };
  });
}

/** The messages of one PR conversation this user may see: all of them for staff, and from their selection on for a vendor. */
export async function visibleMessages(prId: Types.ObjectId, user: AuthUser): Promise<FilterQuery<IPrMessage>> {
  if (user.role !== ROLES.VENDOR) return { pr: prId };
  const window = (await vendorChatWindows(user)).find((w) => w.pr.equals(prId));
  if (!window) throw ApiError.notFound('Purchase requisition');
  return { pr: prId, createdAt: { $gte: window.since } };
}

/**
 * Which PR conversations each role takes part in. Everyone who can open a PR can talk on it. The Store
 * also joins once a PR has a PO, because it receives the goods. A vendor: see vendorChatWindows.
 */
export async function chatScope(user: AuthUser): Promise<FilterQuery<IPurchaseRequisition> | null> {
  if (user.role === ROLES.VENDOR) {
    if (!user.vendor) return null;
    return { _id: { $in: (await vendorChatWindows(user)).map((w) => w.pr) } };
  }
  if (user.role === ROLES.STORE) return { status: PR_STATUS.PO_CREATED };
  return visibilityScope(user);
}

async function loadChatPr(id: string, user: AuthUser): Promise<PurchaseRequisitionDocument> {
  const scope = await chatScope(user);
  const pr = scope && (await PurchaseRequisition.findOne({ $and: [{ _id: id }, scope] }));
  if (!pr) throw ApiError.notFound('Purchase requisition');
  return pr;
}

async function loadPr(id: string, user: AuthUser): Promise<PurchaseRequisitionDocument> {
  const pr = await PurchaseRequisition.findOne({ $and: [{ _id: id }, visibilityScope(user)] });
  if (!pr) throw ApiError.notFound('Purchase requisition');
  return pr;
}

function assertOwner(pr: PurchaseRequisitionDocument, user: AuthUser) {
  if (pr.requester.toString() !== user.id) {
    throw ApiError.forbidden('Only the requester can modify this PR');
  }
}

function assertDepartmentAuthority(pr: PurchaseRequisitionDocument, user: AuthUser) {
  if (user.role === ROLES.ADMIN) return;
  if (user.role !== ROLES.HOD || pr.department.toString() !== user.department) {
    throw ApiError.forbidden('Only the HOD of the requesting department can do this');
  }
}

function assertStatus(pr: PurchaseRequisitionDocument, allowed: string[]) {
  if (!allowed.includes(pr.status)) {
    throw ApiError.unprocessable(`Action not allowed while PR is ${pr.status}`);
  }
}

/** Once the HOD has approved a PR, the requester can no longer change it. A rejected PR goes back to them to revise. */
function assertEditable(pr: PurchaseRequisitionDocument) {
  const hodApproved = pr.status !== PR_STATUS.REJECTED && pr.approvals.some((a) => activeRole(a.role) === ROLES.HOD && a.status === APPROVAL_STATUS.APPROVED);
  if (hodApproved) throw ApiError.unprocessable('Action locked: the HOD has approved this PR, so it can no longer be edited');
}

const audit = (pr: PurchaseRequisitionDocument, action: string, user: AuthUser, remarks?: string) =>
  pr.history.push({ action, by: oid(user.id), at: new Date(), remarks });

/** The HOD always comes first. A PR DoA rule adds further levels by value; an emergency PR stops at the HOD, and Finance ratifies later. */
async function approvalChain(pr: PurchaseRequisitionDocument) {
  const extra = pr.isEmergency ? [] : await optionalApprovalChain('PR', pr.totalEstimate);
  const roles = [ROLES.HOD, ...extra.map((l) => l.role).filter((role) => role !== ROLES.HOD)];
  return roles.map((role, index) => ({ level: index + 1, role, status: APPROVAL_STATUS.PENDING }));
}

/** The caller's approval step, or why they may not take it. Anyone may be Admin, who stands in for any role. */
function assertCanActOnStep(pr: PurchaseRequisitionDocument, user: AuthUser) {
  const step = pr.approvals.find((a) => a.status === APPROVAL_STATUS.PENDING);
  if (!step) throw ApiError.unprocessable('This PR has no pending approval step');
  if (user.role !== ROLES.ADMIN) {
    if (user.role !== step.role) throw ApiError.forbidden(`Action locked: this approval is pending at ${step.role}`);
    if (step.role === ROLES.HOD) assertDepartmentAuthority(pr, user);
  }
  if (pr.requester.toString() === user.id) {
    throw ApiError.forbidden('Segregation of duties: you cannot approve your own PR');
  }
  if (pr.approvals.some((a) => a.actedBy?.toString() === user.id)) {
    throw ApiError.forbidden('You have already acted on an earlier level of this PR');
  }
  return step;
}

// ---------------------------------------------------------------------------------

export const listRequisitions = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const conditions: FilterQuery<IPurchaseRequisition>[] = [visibilityScope(user)];
  if (req.query.status) conditions.push({ status: String(req.query.status) });

  const prs = await PurchaseRequisition.find({ $and: conditions })
    .populate('requester', 'name email')
    .populate('department', 'name code')
    .sort({ createdAt: -1 });
  const directory = await loadDirectory(user);
  res.json(
    prs.map((pr) => {
      const view = pr.toObject();
      const department = pr.department as unknown as { _id: IPurchaseRequisition['department'] } | undefined;
      return { ...view, pendingAt: prPendingAt({ ...view, department: department?._id } as IPurchaseRequisition, directory) };
    }),
  );
});

export const getRequisition = asyncHandler(async (req, res) => {
  const pr = await loadPr(req.params.id, currentUser(req));
  await pr.populate([
    { path: 'requester', select: 'name email' },
    { path: 'department', select: 'name code budget' },
    { path: 'history.by', select: 'name role' },
  ]);
  res.json(pr);
});

/**
 * Puts a PR in front of its approvers: checks the department and its headroom, then sets a fresh approval
 * chain. Used when a PR is created, edited, or sent back after a rejection, so a change is always re-approved.
 */
async function sendForApproval(pr: PurchaseRequisitionDocument, user: AuthUser, action: string) {
  const dept = await Department.findById(pr.department);
  if (!dept || !dept.isActive) throw ApiError.unprocessable('Select an active department');
  const available = dept.budget.allocated - dept.budget.committed;
  if (pr.totalEstimate > available) {
    throw ApiError.unprocessable('Insufficient department budget', { required: pr.totalEstimate, available });
  }
  pr.set('approvals', await approvalChain(pr));
  pr.status = PR_STATUS.SUBMITTED;
  audit(pr, action, user);
}

/** A new PR goes straight to its approvers: there are no drafts. */
export const createRequisition = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = new PurchaseRequisition({
    ...req.body,
    prNumber: await nextDocNumber('PR'),
    requester: user.id,
  });
  await pr.validate();
  await sendForApproval(pr, user, 'SUBMITTED');
  await pr.save();
  res.status(201).json(pr);
});

/**
 * The requester changes their PR after submitting it, until it is approved. Any approval already given
 * is cleared, because the PR being approved is no longer the same one.
 */
export const updateRequisition = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadPr(req.params.id, user);
  assertOwner(pr, user);
  assertStatus(pr, [PR_STATUS.DRAFT, PR_STATUS.SUBMITTED, PR_STATUS.REJECTED]);
  assertEditable(pr);

  pr.set(req.body);
  await pr.validate();
  await sendForApproval(pr, user, 'EDITED');
  await pr.save();
  res.json(pr);
});

/** Sends an older draft, or a rejected PR as it stands, for approval. */
export const submitRequisition = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadPr(req.params.id, user);
  assertOwner(pr, user);
  assertStatus(pr, [PR_STATUS.DRAFT, PR_STATUS.REJECTED]);
  await sendForApproval(pr, user, 'SUBMITTED');
  await pr.save();
  res.json(pr);
});

/**
 * Takes the next approval step. The final step atomically commits the PR estimate against the
 * department budget, so the budget is locked only once the whole chain has approved.
 */
/**
 * Approves the pending step of a submitted PR as this person, with every check the Approve button has (their step,
 * their department, segregation of duties, the budget). The last step commits the budget and approves the PR.
 * Used by the Approve button and by an approver's emailed "Approved" reply.
 */
export async function approvePrAs(pr: PurchaseRequisitionDocument, user: AuthUser, remarks?: string, source: 'email' | 'portal' = 'portal'): Promise<PurchaseRequisitionDocument> {
  assertStatus(pr, [PR_STATUS.SUBMITTED]);
  // A PR submitted before chains existed has none yet.
  if (!pr.approvals.length) pr.set('approvals', await approvalChain(pr));

  const step = assertCanActOnStep(pr, user);
  remarks = overrideRemarks(user, remarks);
  step.status = APPROVAL_STATUS.APPROVED;
  step.actedBy = oid(user.id);
  step.actedAt = new Date();
  step.remarks = remarks;
  step.source = source;

  if (pr.approvals.some((a) => a.status === APPROVAL_STATUS.PENDING)) {
    audit(pr, `APPROVED_L${step.level}`, user, remarks);
    await pr.save();
    return pr;
  }

  const committed = await Department.findOneAndUpdate(
    {
      _id: pr.department,
      isActive: true,
      $expr: { $gte: [{ $subtract: ['$budget.allocated', '$budget.committed'] }, pr.totalEstimate] },
    },
    { $inc: { 'budget.committed': pr.totalEstimate } },
    { new: true },
  );
  if (!committed) throw ApiError.unprocessable('Insufficient department budget to approve this PR');

  pr.status = PR_STATUS.APPROVED;
  pr.approval = { by: oid(user.id), at: new Date(), remarks };
  audit(pr, 'APPROVED', user, remarks);
  try {
    await pr.save();
  } catch (err) {
    await Department.updateOne({ _id: pr.department }, { $inc: { 'budget.committed': -pr.totalEstimate } });
    throw err;
  }
  return pr;
}

export const approveRequisition = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadPr(req.params.id, user);
  res.json(await approvePrAs(pr, user, req.body.remarks));
});

/** Rejects the pending step of a submitted PR as this person, back to the requester. Used by the Reject button and by an emailed "Reject: <reason>". */
export async function rejectPrAs(pr: PurchaseRequisitionDocument, user: AuthUser, remarks: string, source: 'email' | 'portal' = 'portal'): Promise<PurchaseRequisitionDocument> {
  assertStatus(pr, [PR_STATUS.SUBMITTED]);
  if (!pr.approvals.length) pr.set('approvals', await approvalChain(pr));
  const step = assertCanActOnStep(pr, user);
  remarks = overrideRemarks(user, remarks, true) ?? remarks;
  step.status = APPROVAL_STATUS.REJECTED;
  step.source = source;
  step.actedBy = oid(user.id);
  step.actedAt = new Date();
  step.remarks = remarks;

  pr.status = PR_STATUS.REJECTED;
  audit(pr, 'REJECTED', user, remarks);
  await pr.save();
  return pr;
}

/**
 * "Send follow-up": emails the approver the PR is waiting on again, at most once an hour per step. The requester (of
 * their own PR), Procurement and Admin can send it.
 */
export const sendFollowUp = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  // Procurement does not see a PR while it waits for approval, but may still chase its approver
  const pr = user.role === ROLES.PROCUREMENT ? await PurchaseRequisition.findById(req.params.id) : await loadPr(req.params.id, user);
  if (!pr) throw ApiError.notFound('Purchase requisition');
  if (user.role === ROLES.REQUESTER) assertOwner(pr, user);
  const step = pr.status === PR_STATUS.SUBMITTED ? pr.approvals.find((a) => a.status === APPROVAL_STATUS.PENDING) : undefined;
  if (!step) throw ApiError.unprocessable('This requisition is not waiting for an approval');
  if (!emailEnabled()) throw ApiError.unprocessable('Email is not set up, so a follow-up cannot be sent');
  const now = new Date();
  // Claimed in one step, so two clicks at once send one email
  const claimed = await PurchaseRequisition.updateOne(
    {
      _id: pr._id,
      status: PR_STATUS.SUBMITTED,
      approvals: { $elemMatch: { level: step.level, status: APPROVAL_STATUS.PENDING, $or: [{ lastReminderAt: { $exists: false } }, { lastReminderAt: null }, { lastReminderAt: { $lte: new Date(now.getTime() - FOLLOW_UP_COOLDOWN_MS) } }] } },
    },
    { $set: { 'approvals.$.lastReminderAt': now } },
  );
  if (!claimed.modifiedCount) {
    const next = step.lastReminderAt ? new Date(step.lastReminderAt.getTime() + FOLLOW_UP_COOLDOWN_MS) : undefined;
    throw new ApiError(429, `A follow-up was sent recently. You can send another after ${next ? next.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : 'an hour'}.`);
  }
  let sent = false;
  let failed = false;
  try {
    sent = await notifyFollowUp(pr._id.toString(), user.id, now);
  } catch (err) {
    console.warn(`[mail] approval follow-up failed (${(err as Error).name})`);
    failed = true;
  }
  if (!sent) {
    await PurchaseRequisition.updateOne({ _id: pr._id, 'approvals.level': step.level }, { $set: { 'approvals.$.lastReminderAt': step.lastReminderAt ?? null } });
    if (failed) throw new ApiError(502, 'The follow-up could not be queued. Please try again in a moment.');
    throw ApiError.unprocessable('There is no approver with an email address to send a follow-up to');
  }
  await PurchaseRequisition.updateOne({ _id: pr._id }, { $push: { history: { action: 'FOLLOW_UP_SENT', by: oid(user.id), at: now, remarks: `Follow-up sent to the level ${step.level} approver` } } });
  res.json({ lastReminderAt: now, nextAt: new Date(now.getTime() + FOLLOW_UP_COOLDOWN_MS) });
});

export const rejectRequisition = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadPr(req.params.id, user);
  res.json(await rejectPrAs(pr, user, req.body.remarks));
});

/** Finance reviews an emergency purchase after the fact. Until it is ratified, the purchase cannot be paid. */
export const ratifyEmergency = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const status = req.body.decision === 'RATIFY' ? RATIFICATION_STATUS.RATIFIED : RATIFICATION_STATUS.REJECTED;
  const pr = await PurchaseRequisition.findOneAndUpdate(
    { _id: req.params.id, isEmergency: true, 'ratification.status': RATIFICATION_STATUS.PENDING, requester: { $ne: oid(user.id) } },
    {
      $set: { 'ratification.status': status, 'ratification.by': oid(user.id), 'ratification.at': new Date(), 'ratification.remarks': req.body.remarks },
      $push: { history: { action: `EMERGENCY_${status}`, by: oid(user.id), at: new Date(), remarks: req.body.remarks } },
    },
    { new: true },
  );
  if (!pr) throw ApiError.unprocessable('This requisition has no emergency purchase awaiting ratification');
  res.json(pr);
});

/** The requester, their HOD or an Admin cancels a PR before it is sourced. Releases committed budget if it had been approved. */
export const cancelRequisition = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadPr(req.params.id, user);
  const ownPr = user.role === ROLES.REQUESTER && pr.requester.toString() === user.id;
  if (!ownPr) assertDepartmentAuthority(pr, user);
  assertStatus(pr, [PR_STATUS.DRAFT, PR_STATUS.SUBMITTED, PR_STATUS.APPROVED, PR_STATUS.REJECTED]);

  if (pr.status === PR_STATUS.APPROVED) {
    await Department.updateOne({ _id: pr.department }, { $inc: { 'budget.committed': -pr.totalEstimate } });
  }
  pr.status = PR_STATUS.CANCELLED;
  pr.cancellation = { by: oid(user.id), at: new Date(), reason: req.body.reason };
  audit(pr, 'CANCELLED', user, req.body.reason);
  await pr.save();
  res.json(pr);
});

// ---- Conversation on a PR -------------------------------------------------------

/**
 * The whole conversation on a PR, for anyone who takes part in it. Reading it marks the others' messages
 * read for the reader alone, once per message. An auditor's reading is kept out of the read receipts.
 */
export const listMessages = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadChatPr(req.params.id, user);
  // A vendor sees, and reads, only what was said from the moment they were selected.
  const visible = await visibleMessages(pr._id, user);
  await markRead(visible, user);
  const messages = await PrMessage.find(visible).sort({ createdAt: 1 });
  res.json(messages.map((m) => messageView(m, user)));
});

export const postMessage = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadChatPr(req.params.id, user);
  const message = await PrMessage.create({ pr: pr._id, sender: user.id, senderName: user.name, senderRole: user.role, text: req.body.text });
  res.status(201).json(messageView(message, user));
});

/** The full journey of one PR, through its PO once there is one. */
export const requisitionJourney = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  res.json(await trackForRequisition(await loadPr(req.params.id, user), user));
});

// ---- Attachments (Google Drive) --------------------------------------------------------

/** Attaches a file to a PR (a quotation, a specification) for anyone who can see the PR and work on it. */
export const uploadPrFile = asyncHandler(async (req, res) => {
  const user = currentUser(req);
  const pr = await loadPr(req.params.id, user);
  const file = await storeUpload(req, DRIVE_SUBFOLDERS.prAttachments, user.id, pr.prNumber);
  await PurchaseRequisition.updateOne({ _id: pr._id }, { $push: { files: file } });
  res.status(201).json({ files: [...pr.files, file].map(storedFileView) });
});

export const downloadPrFile = asyncHandler(async (req, res) => {
  const pr = await loadPr(req.params.id, currentUser(req));
  await sendStoredFile(res, pr.files, req.params.fileId);
});

import { FilterQuery, Types } from 'mongoose';
import { ROLES, Role } from '../constants/roles';
import {
  BID_STATUS,
  INVOICE_STATUS,
  ITEM_TYPE,
  NEEDS_COMMISSIONING,
  PAYMENT_STATUS,
  PO_PAST_STATUSES,
  PO_STATUS,
  PR_STATUS,
  RATIFICATION_STATUS,
  RFQ_STATUS,
  SERVICE_ENTRY_STATUS,
} from '../constants/status';
import { Bid } from '../models/Bid';
import { EmailMessage, IEmailMessage } from '../models/EmailMessage';
import { InvoiceEmailCheck, invoiceEmailsByPo } from './emailGuide.service';
import { Invoice, InvoiceDocument } from '../models/Invoice';
import { GoodsReceipt } from '../models/GoodsReceipt';
import { IPurchaseOrder, PurchaseOrder, PurchaseOrderDocument } from '../models/PurchaseOrder';
import { EMAIL_APPROVAL_REMARK, FOLLOW_UP_COOLDOWN_MS, IPurchaseRequisition, PurchaseRequisition, PurchaseRequisitionDocument } from '../models/PurchaseRequisition';
import { User } from '../models/User';
import { ADMIN_OVERRIDE } from '../utils/adminOverride';
import { Vendor } from '../models/Vendor';
import { Payment, PaymentDocument } from '../models/Payment';
import { RFQ, RfqDocument } from '../models/RFQ';
import { ServiceEntry } from '../models/ServiceEntry';
import { AuthUser } from '../types/auth';
import { FULL_MAILBOX_ROLES, SCOPED_MAILBOX_ROLES, mailScope } from './mailAccess.service';
import { Directory, PendingAt, activeRole, loadDirectory } from './workflow.service';
import { vendorRfqStatus } from './vendorRfq.service';

const MAX_TRACKS = 8;

type StepKind = 'Approval' | 'Task' | 'Process';

interface RawStep {
  label: string;
  kind: StepKind;
  done: boolean;
  owner?: PendingAt;
  /** Stops the track here, with this explanation */
  blocked?: string;
  /** Replaces the usual "pending at" message while this is the current step */
  note?: string;
  /** Consecutive steps with a group are shown together as one stage of the track */
  group?: string;
  detail?: string;
  /** What the owner does at this step, as an instruction ("Approve PR"). Defaults to ACTION_WORDS. */
  action?: string;
  /** Set when the owner has nothing to do yet at this step: what they are waiting for ("Waiting for vendor bids") */
  waiting?: string;
  /** A date shown with the step: when bidding ends, or when it closed */
  deadline?: StepDeadline;
  /** An approval or sign-off Admin may take over ("Do it myself"): what it is and its record */
  override?: AdminTask;
  /** The Invoice step, done because the vendor's invoice came in by email and OCR verified it: when it was filed */
  invoiceEmailAt?: Date;
  /** An emailed invoice OCR could not verify: why the step still waits */
  invoiceEmailNote?: string;
  /** The one person the step waits on (the PO's buyer for an emailed invoice); others in the role see it, not as theirs */
  ownerUserId?: string;
  /** An emailed invoice waiting for its buyer's review: the vendor sees only that */
  invoiceAwaiting?: boolean;
  /** The goods receipt, once invoiced: the PO's buyer, who (with Admin) may remind the Store */
  storeFollowUpBy?: string;
  /** When the Store was last reminded */
  storeFollowUpAt?: Date | null;
  /** Who reviews the emailed invoice, as other staff see it ("Procurement (Bela Buyer)") */
  reviewerLabel?: string;
  /** When the emailed invoice was accepted on the platform */
  reviewedAt?: Date;
}

/** An approval or sign-off Admin can take over, with a reason, from the journey card */
export interface AdminTask {
  kind: 'pr' | 'po' | 'signoff';
  id: string;
}

interface StepDeadline {
  label: 'Ends' | 'Closed';
  at: Date;
}

/** When bidding on an RFQ ends, or when it closed. Its closing time is the deadline, or the moment a vendor was selected early. */
function biddingDeadline(rfq: RfqDocument | undefined): StepDeadline | undefined {
  if (!rfq || rfq.status === RFQ_STATUS.DRAFT || !rfq.closeAt) return undefined;
  const open = rfq.status === RFQ_STATUS.PUBLISHED && new Date() < rfq.closeAt;
  return { label: open ? 'Ends' : 'Closed', at: rfq.closeAt };
}

export interface JourneyStep {
  group?: string;
  label: string;
  /** What has happened, or what it is waiting for, in plain words */
  status: string;
  state: 'done' | 'current' | 'blocked' | 'locked';
  detail?: string;
  /** When bidding ends, or when it closed */
  deadline?: StepDeadline;
  /** Workflow emails sent at this step, by who they went to ("the vendor", "HOD") */
  emails?: StepEmail[];
  /** On the Invoice step: when the vendor's final invoice came in by email, verified by OCR */
  invoiceEmailAt?: Date;
  /** On the Invoice step: an emailed invoice OCR could not verify ("Needs review: ...", "Invoice mismatch: ...") */
  invoiceEmailNote?: string;
  /** On the Invoice step: an emailed invoice accepted by its buyer, and where */
  reviewed?: { via: 'platform' | 'email'; at: Date };
  /** Staff only, on the current Invoice step: an emailed invoice waits for review, so its task is the review panel */
  invoiceAwaiting?: boolean;
  /** The PO's buyer or Admin, on a goods receipt still waiting after the invoice: they may remind the Store, once an hour */
  storeFollowUp?: { lastAt?: Date; nextAt?: Date };
  /** How, by whom and when a requisition approval was given. `emailId` (the reply) is sent to Auditors only. */
  approval?: { source: 'email' | 'portal'; by: string; at: Date; emailId?: string; decision?: 'approved' | 'rejected'; reason?: string; override?: boolean };
  /** An emailed "Approved" reply that could not be applied, and why */
  replyNotice?: string;
  /** Admin only, on the current approval or sign-off: what "Do it myself" acts on */
  adminTask?: AdminTask;
  /** On a waiting approval: when a follow-up was last emailed, and whether this person may send one (and from when) */
  followUp?: { lastAt?: Date; canSend: boolean; nextAt?: Date };
}

export interface JourneyTrack {
  id: string;
  reference: string;
  title: string;
  /** Shown under its own label: a PR's justification, or the RFQ description behind a PO */
  description?: string;
  steps: JourneyStep[];
  pendingAt?: PendingAt;
  message: string;
  /** True when the current step is the caller's to take now */
  yourAction: boolean;
  /** What the caller has to do, when it is their action ("Approve PR", "Record GRN") */
  actionLabel?: string;
  /** The PR behind this track, for its conversation. On a vendor track only once their PO is issued to them. */
  prId?: string;
  /** The RFQ behind this track, for the vendor conversations on it */
  rfqId?: string;
  /** The PO behind this track, once there is one */
  poId?: string;
  /** Emails linked to this track's PR, RFQ or PO that the viewer may see (only for those with a Mailbox) */
  emailCount?: number;
  /** How many of those this person has not read yet */
  emailUnread?: number;
  /** PO cards: how many PO, GRN and invoice documents arrived by email, and whether Finance was flagged and verified them */
  /** grn: GRNs posted in the portal (what Finance waits for); grnEmailed: GRNs only emailed in, still to record */
  documents?: { po: number; grn: number; grnEmailed?: number; invoice: number; ready: boolean; verified: boolean };
  startedAt: Date;
}

/** The caller's own work first, then the newest, cut to a length a dashboard can show. */
const mostRelevant = (tracks: JourneyTrack[]) =>
  [...tracks]
    .sort((a, b) => Number(b.yourAction) - Number(a.yourAction) || new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
    .slice(0, MAX_TRACKS);

const TEAM_WORD: Record<string, string> = {
  REQUESTER: 'the requester',
  HOD: 'HOD',
  PROCUREMENT: 'Procurement',
  STORE: 'the Store',
  FINANCE: 'Finance',
  VENDOR: 'the vendor',
  ADMIN: 'the administrator',
};

/** [done, pending] wording for each step. Approval levels of a PR are worded from their role. */
const STEP_WORDS: Record<string, [string, string]> = {
  'PR raised': ['PR submitted', 'Waiting for the requester to submit'],
  'HOD approval': ['HOD approval completed', 'HOD approval pending: waiting for HOD review'],
  'RFQ published': ['RFQ published to vendors', 'Waiting for Procurement to initiate the RFQ'],
  Bidding: ['Bidding closed', 'Vendors are bidding'],
  'Vendor selected': ['Vendor selected', 'Waiting for Procurement to select a vendor'],
  'Emergency PO': ['Emergency PO raised', 'Waiting for Procurement to buy directly'],
  'PO generated': ['PO generated and issued to the vendor', 'Waiting for Procurement to generate the PO'],
  'PO received': ['PO received', 'Waiting for the buyer to issue the PO'],
  'Goods receipt & inspection': ['Goods received and inspected', 'Waiting for the Store to receive and inspect the goods'],
  'Service sign-off': ['Service sign-off completed', 'Waiting for the HOD to sign off the service'],
  'Commissioning sign-off': ['Commissioning sign-off completed', 'Waiting for the HOD to sign off commissioning'],
  Invoice: ['Invoice received', 'Waiting for the vendor invoice'],
  'Invoice verification & 3-way match': ['Invoice verified and booked', 'Waiting for Finance to verify the invoice'],
  'Emergency ratification': ['Emergency purchase ratified', 'Waiting for Finance to ratify the emergency purchase'],
  'Tax verification': ['Tax verification completed', 'Waiting for Finance to verify tax'],
  'Payment approval': ['Payment approval completed', 'Waiting for payment approval'],
  'Payment release': ['Payment released', 'Waiting for Finance to release the payment'],
  Closed: ['PO closed', 'Waiting for the PO to complete'],
  'Short-closed': ['PO short-closed', 'Waiting for the PO to complete'],
  'RFQ received': ['RFQ received', 'Waiting for the RFQ'],
  'Bid submitted': ['Your bid is in', 'Waiting for your bid'],
  'Bid withdrawn': ['You withdrew your bid', 'Waiting for your bid'],
  'Bidding closed': ['Bidding closed', 'Bidding is open'],
  'Selected by the buyer': ['You were selected', 'Waiting for the buyer'],
};

/** What the owner of each step does, as the instruction shown after "Your action:". */
const ACTION_WORDS: Record<string, string> = {
  'PR raised': 'Submit PR',
  'RFQ published': 'Initiate RFQ',
  'Vendor selected': 'Select vendor',
  'Emergency PO': 'Raise the emergency PO',
  'PO generated': 'Create PO',
  'Goods receipt & inspection': 'Record GRN',
  'Service sign-off': 'Sign off the service',
  'Commissioning sign-off': 'Sign off commissioning',
  Invoice: 'Submit invoice',
  'Invoice verification & 3-way match': 'Verify invoice',
  'Emergency ratification': 'Ratify the emergency purchase',
  'Tax verification': 'Verify tax',
  'Payment approval': 'Approve payment',
  'Payment release': 'Release payment',
  'Bid submitted': 'Submit bid',
  'Bid withdrawn': 'Submit bid',
};

function stepWords(step: RawStep): [string, string] {
  const words = STEP_WORDS[step.label];
  if (words) return words;
  const role = step.owner?.role;
  return [`${step.label} completed`, `Waiting for ${role ? TEAM_WORD[role] ?? step.owner?.label : 'this step'}`];
}

/** The first unfinished step is the current one: every step after it is locked until it completes. */
function toTrack(id: string, reference: string, title: string, raw: RawStep[], user: AuthUser, finished: string, startedAt: Date, description?: string): JourneyTrack {
  const currentIndex = raw.findIndex((s) => !s.done);
  const current = raw[currentIndex];
  const steps = raw.map((s, index): JourneyStep => {
    const [doneText, pendingText] = stepWords(s);
    const vendor = user.role === ROLES.VENDOR;
    // The vendor never sees the buyer's checks on their emailed invoice, only that it is awaiting review
    const note = s.invoiceEmailNote && !(vendor && s.invoiceAwaiting) ? { invoiceEmailNote: s.invoiceEmailNote } : {};
    const shown = { label: s.label, detail: s.detail, group: s.group, deadline: s.deadline, ...note, ...(s.invoiceEmailAt && { invoiceEmailAt: s.invoiceEmailAt }), ...(s.reviewedAt && { reviewed: { via: 'platform' as const, at: s.reviewedAt } }) };
    if (s.done) return { ...shown, state: 'done', status: doneText };
    if (index === currentIndex && s.invoiceAwaiting) {
      // The reviewer is asked to act; everyone else is told who it waits on (never Admin, who may still open it)
      const status = vendor
        ? 'Invoice sent via email · awaiting review'
        : s.ownerUserId === user.id
          ? 'Invoice received via email · awaiting review'
          : `Invoice received via email · awaiting review at ${s.reviewerLabel ?? 'Procurement'}`;
      return { ...shown, state: 'current', status, ...(!vendor && { invoiceAwaiting: true }) };
    }
    if (index === currentIndex && s.storeFollowUpBy !== undefined && (user.role === ROLES.ADMIN || (user.role === ROLES.PROCUREMENT && s.storeFollowUpBy === user.id))) {
      return { ...shown, state: s.blocked ? 'blocked' : 'current', status: s.blocked ?? s.note ?? pendingText, storeFollowUp: s.storeFollowUpAt ? { lastAt: s.storeFollowUpAt, nextAt: new Date(s.storeFollowUpAt.getTime() + FOLLOW_UP_COOLDOWN_MS) } : {} };
    }
    if (index === currentIndex) {
      const adminTask = user.role === ROLES.ADMIN && !s.blocked && s.override ? s.override : undefined;
      return { ...shown, state: s.blocked ? 'blocked' : 'current', status: s.blocked ?? s.note ?? pendingText, ...(adminTask && { adminTask }) };
    }
    return { ...shown, state: 'locked', status: 'Upcoming' };
  });
  const mine = !!current && !current.blocked && current.owner?.role === user.role && (!current.ownerUserId || current.ownerUserId === user.id);
  // The owner of a step that is only waiting on someone else is told what it is waiting for, not given an action.
  const waiting = mine ? current.waiting : undefined;
  const message = !current
    ? finished
    : // The vendor is told the team only, never the buyer's name
      waiting ?? current.blocked ?? (current.invoiceAwaiting && user.role === ROLES.VENDOR ? 'Emailed invoice awaiting review at Procurement' : current.note) ?? (current.owner ? `${current.kind} pending at ${current.owner.label}` : `${current.label} is in progress`);
  const yourAction = mine && !waiting;
  return {
    id,
    reference,
    title,
    description: description?.trim() || undefined,
    steps,
    pendingAt: current?.blocked ? undefined : current?.owner,
    message,
    yourAction,
    actionLabel: yourAction ? current.action ?? ACTION_WORDS[current.label] ?? current.label : undefined,
    startedAt,
  };
}

interface PoRecords {
  invoices: InvoiceDocument[];
  payments: PaymentDocument[];
  pendingSignOff: boolean;
  /** The oldest sign-off waiting for the HOD, for Admin's "Do it myself" */
  signOffEntry?: string;
  /** When the vendor's final invoice came in by email (an incoming email filed as Document = Invoice) */
  invoiceEmail?: InvoiceEmailCheck;
  /** The PO's buyer, who reviews an emailed invoice */
  buyerName?: string;
  /** A GRN came in by email (an incoming email filed as Document = GRN) */
  grnEmailed?: boolean;
}

const PAST_BOOKING: string[] = [INVOICE_STATUS.BOOKED, INVOICE_STATUS.TAX_VERIFIED, INVOICE_STATUS.PAID];
const FINANCE_STAGE = 'Finance';
const PAST_TAX: string[] = [INVOICE_STATUS.TAX_VERIFIED, INVOICE_STATUS.PAID];

const createdAt = (doc: unknown) => (doc as { createdAt: Date }).createdAt;
const qtyDetail = (done: number, of: number) => `${done} of ${of}`;

/** The stages shared by every PO, from receipt to payment. */
function deliveryAndPaymentSteps(po: IPurchaseOrder, records: PoRecords, at: Directory): RawStep[] {
  const goods = po.items.filter((i) => i.itemType !== ITEM_TYPE.SERVICE);
  const signOff = po.items.filter((i) => i.itemType === ITEM_TYPE.SERVICE || NEEDS_COMMISSIONING.includes(i.itemType));
  const invoices = records.invoices.filter((i) => i.status !== INVOICE_STATUS.REJECTED);
  const all = (statuses: string[]) => invoices.length > 0 && invoices.every((i) => statuses.includes(i.status));
  const billedInFull = po.items.every((i) => i.invoicedQty >= i.quantity);

  // The vendor invoices on dispatch, before the goods are received and inspected.
  // An invoice emailed in (filed as Document = Invoice) completes it too; the portal form stays available.
  // Only once OCR has verified it against the PO; otherwise the step waits, with why ("Needs review", "Invoice mismatch").
  // An invoice emailed in waits for the PO's buyer to accept it (which creates the portal invoice) or reject it; the
  // vendor sees only that it is awaiting review. A rejected one sends the step back to the vendor, with the reason.
  const billed = billedInFull || invoices.length > 0;
  const emailed = records.invoiceEmail;
  const awaiting = !billed && !!emailed && !emailed.review;
  const rejected = !billed && emailed?.review?.decision === 'REJECTED';
  const accepted = billed && emailed?.review?.decision === 'ACCEPTED' ? emailed.review : undefined;
  const steps: RawStep[] = [
    awaiting
      ? {
          label: 'Invoice',
          kind: 'Task',
          done: false,
          owner: at(ROLES.PROCUREMENT),
          ownerUserId: po.createdBy?.toString(),
          action: 'Review emailed invoice',
          note: `Emailed invoice awaiting review at ${records.buyerName ? `Procurement (${records.buyerName})` : 'Procurement'}`,
          invoiceAwaiting: true,
          reviewerLabel: records.buyerName ? `Procurement (${records.buyerName})` : 'Procurement',
          invoiceEmailAt: emailed.at,
          invoiceEmailNote: emailed.state === 'verified' ? undefined : emailed.note,
        }
      : {
          label: 'Invoice',
          kind: 'Task',
          done: billed,
          owner: at(ROLES.VENDOR),
          invoiceEmailNote: rejected ? `Emailed invoice rejected: ${emailed?.review?.reason ?? ''}`.trim() : undefined,
          reviewedAt: accepted?.at,
        },
  ];
  if (goods.length) {
    const received = goods.reduce((s, i) => s + i.receivedQty, 0);
    const ordered = goods.reduce((s, i) => s + i.quantity, 0);
    steps.push({
      label: 'Goods receipt & inspection',
      kind: 'Task',
      done: received >= ordered,
      owner: at(ROLES.STORE),
      detail: received > 0 ? qtyDetail(received, ordered) : undefined,
      // The emailed GRN is in, but stock and the 3-way match still need the quantities recorded in the portal
      ...(received === 0 && records.grnEmailed && { note: 'GRN received by email; quantities to be recorded' }),
      ...(invoices.length && received === 0 && !records.grnEmailed && { storeFollowUpBy: po.createdBy?.toString() ?? '', storeFollowUpAt: po.storeFollowUpAt }),
    });
  }
  if (signOff.length) {
    const label = signOff.some((i) => NEEDS_COMMISSIONING.includes(i.itemType)) ? 'Commissioning sign-off' : 'Service sign-off';
    const finished = signOff.every((i) => (i.itemType === ITEM_TYPE.SERVICE ? i.receivedQty >= i.quantity : i.commissionedQty >= i.quantity));
    steps.push({
      label,
      kind: 'Approval',
      done: finished,
      owner: at(ROLES.HOD, po.department),
      detail: records.pendingSignOff ? 'Awaiting acceptance' : undefined,
      ...(records.signOffEntry && { override: { kind: 'signoff' as const, id: records.signOffEntry } }),
    });
  }

  const exception = invoices.find((i) => i.status === INVOICE_STATUS.EXCEPTION);
  const failed = records.payments.find((p) => p.status === PAYMENT_STATUS.FAILED);
  const awaitingApproval = records.payments.find((p) => p.status === PAYMENT_STATUS.PENDING_APPROVAL);
  const processing = records.payments.some((p) => p.status === PAYMENT_STATUS.PROCESSING);
  const nextPaymentStep = awaitingApproval?.approvals.find((a) => a.status === 'PENDING');


  // One Finance stage, from checking the invoice to paying it. Booking the liability is part of verifying the invoice.
  const finance = at(ROLES.FINANCE);
  const matched = invoices.some((i) => i.status === INVOICE_STATUS.MATCHED);
  steps.push(
    {
      group: FINANCE_STAGE,
      label: 'Invoice verification & 3-way match',
      kind: 'Process',
      done: all(PAST_BOOKING),
      owner: finance,
      detail: exception ? `${exception.match.exceptions.length} exception(s)` : matched ? 'Matched, ready to book' : undefined,
    },
    { group: FINANCE_STAGE, label: 'Tax verification', kind: 'Approval', done: all(PAST_TAX), owner: finance },
  );
  if (awaitingApproval) {
    steps.push({ group: FINANCE_STAGE, label: 'Payment approval', kind: 'Approval', done: false, owner: at(nextPaymentStep?.role as Role, po.department) });
  }
  steps.push({
    group: FINANCE_STAGE,
    label: 'Payment release',
    kind: 'Process',
    done: all([INVOICE_STATUS.PAID]),
    owner: finance,
    blocked: failed ? `Payment failed: ${failed.failureReason ?? 'see the failed-payment queue'}. Retry pending at ${finance.label}` : undefined,
    detail: processing ? 'With the bank' : undefined,
  });
  steps.push({
    label: po.shortClose?.at ? 'Short-closed' : 'Closed',
    kind: 'Task',
    done: po.status === PO_STATUS.CLOSED || po.status === PO_STATUS.SHORT_CLOSED,
    // Everything paid so far, but not everything delivered or billed: the rest is still to come.
    owner: po.items.every((i) => i.receivedQty >= i.quantity) ? at(ROLES.VENDOR) : at(ROLES.STORE),
    ...(po.items.every((i) => i.receivedQty >= i.quantity) ? { action: 'Invoice the rest of the PO' } : { waiting: 'Waiting for the PO to complete' }),
  });
  return steps;
}

/** The steps after the PO, for a requisition that has none yet: shown from the start, so the whole path is visible. */
function stepsAfterOrder(pr: IPurchaseRequisition, at: Directory): RawStep[] {
  const types = pr.items.map((i) => i.itemType);
  const steps: RawStep[] = [{ label: 'Invoice', kind: 'Task', done: false, owner: at(ROLES.VENDOR) }];
  if (types.some((t) => t !== ITEM_TYPE.SERVICE)) steps.push({ label: 'Goods receipt & inspection', kind: 'Task', done: false, owner: at(ROLES.STORE) });
  if (types.some((t) => t === ITEM_TYPE.SERVICE || NEEDS_COMMISSIONING.includes(t))) {
    steps.push({ label: types.some((t) => NEEDS_COMMISSIONING.includes(t)) ? 'Commissioning sign-off' : 'Service sign-off', kind: 'Approval', done: false, owner: at(ROLES.HOD, pr.department) });
  }
  const finance = at(ROLES.FINANCE);
  steps.push(
    { group: FINANCE_STAGE, label: 'Invoice verification & 3-way match', kind: 'Process', done: false, owner: finance },
    { group: FINANCE_STAGE, label: 'Tax verification', kind: 'Approval', done: false, owner: finance },
    { group: FINANCE_STAGE, label: 'Payment release', kind: 'Process', done: false, owner: finance },
    { label: 'Closed', kind: 'Task', done: false, owner: at(ROLES.VENDOR), waiting: 'Waiting for the PO to complete' },
  );
  return steps;
}

function requisitionSteps(pr: IPurchaseRequisition, at: Directory): RawStep[] {
  const steps: RawStep[] = [
    {
      label: 'PR raised',
      kind: 'Task',
      done: ![PR_STATUS.DRAFT, PR_STATUS.REJECTED].includes(pr.status as 'DRAFT'),
      owner: at(ROLES.REQUESTER, pr.department),
      blocked: pr.status === PR_STATUS.REJECTED ? 'Rejected: back with the requester to revise and resubmit' : undefined,
    },
  ];
  const chain = pr.approvals?.length ? pr.approvals : [{ level: 1, role: ROLES.HOD, status: 'PENDING' }];
  const approved = !([PR_STATUS.DRAFT, PR_STATUS.SUBMITTED, PR_STATUS.REJECTED] as string[]).includes(pr.status);
  for (const step of chain) {
    steps.push({
      label: activeRole(step.role) === ROLES.HOD ? 'HOD approval' : `${activeRole(step.role).charAt(0)}${activeRole(step.role).slice(1).toLowerCase()} approval`,
      kind: 'Approval',
      done: approved || step.status === 'APPROVED',
      owner: at(step.role, pr.department),
      action: 'Approve PR',
      ...(pr.status === PR_STATUS.SUBMITTED && step.status === 'PENDING' && { override: { kind: 'pr' as const, id: String((pr as IPurchaseRequisition & { _id: unknown })._id) } }),
    });
  }
  return steps;
}

/**
 * What Procurement sees at the bidding step: while it is open with no bids it only waits for vendors; once
 * bids are in it can close bidding and select one; after bidding has closed it selects a vendor, unless
 * no vendor bid at all.
 */
function biddingWords(rfq: RfqDocument | undefined, bids: number): Pick<RawStep, 'action' | 'waiting'> {
  if (!rfq || rfq.status !== RFQ_STATUS.PUBLISHED) return {};
  if (new Date() >= rfq.closeAt) return bids > 0 ? { action: 'Select vendor' } : { waiting: NO_BIDS };
  return bids > 0 ? { action: 'Close bid & select vendor' } : { waiting: 'Waiting for vendor bids' };
}

const NO_BIDS = 'No bids received';

function sourcingSteps(rfq: RfqDocument | undefined, at: Directory, emergency: boolean, bids = 0): RawStep[] {
  if (emergency) return [{ label: 'Emergency PO', kind: 'Task', done: rfq?.status === RFQ_STATUS.AWARDED, owner: at(ROLES.PROCUREMENT) }];
  const procurement = at(ROLES.PROCUREMENT);
  const closed = !!rfq && ([RFQ_STATUS.CLOSED, RFQ_STATUS.AWARDED] as string[]).includes(rfq.status);
  const steps: RawStep[] = [
    { label: 'RFQ published', kind: 'Task', done: !!rfq && rfq.status !== RFQ_STATUS.DRAFT, owner: procurement, action: rfq ? 'Publish RFQ' : 'Initiate RFQ' },
    { label: 'Bidding', kind: 'Process', done: closed, owner: procurement, detail: rfq ? rfq.rfqNumber : undefined, deadline: biddingDeadline(rfq), ...biddingWords(rfq, bids) },
  ];
  const escalation = rfq?.budgetEscalation?.status === 'PENDING';
  steps.push({
    label: 'Vendor selected',
    kind: escalation ? 'Approval' : 'Task',
    done: rfq?.status === RFQ_STATUS.AWARDED,
    owner: escalation ? at(ROLES.FINANCE) : procurement,
    action: escalation ? 'Approve the budget escalation' : 'Select vendor',
    // Bidding closed with nobody bidding: there is no vendor to select.
    ...(!escalation && rfq?.status === RFQ_STATUS.CLOSED && bids === 0 && { waiting: NO_BIDS }),
    detail: escalation ? 'Budget escalation' : undefined,
  });
  return steps;
}

/**
 * One step from the vendor selection to a PO the vendor and Store can act on. Within Procurement's authority
 * the PO is approved and issued the moment the vendor is selected. Above it, the step waits on the HOD or
 * Finance level that is still pending. An emergency PO is issued at once and ratified by Finance later.
 */
function orderSteps(po: PurchaseOrderDocument | undefined, at: Directory): RawStep[] {
  const next = po?.status === PO_STATUS.PENDING_APPROVAL ? po.approvals.find((a) => a.status === 'PENDING') : undefined;
  const generated = !!po && !([PO_STATUS.PENDING_APPROVAL, PO_STATUS.REJECTED, PO_STATUS.APPROVED] as string[]).includes(po.status);
  const approver = next ? activeRole(next.role) : undefined;
  return [
    {
      label: 'PO generated',
      kind: next ? 'Approval' : 'Task',
      done: generated,
      owner: next ? at(next.role, po?.department) : at(ROLES.PROCUREMENT),
      action: next ? 'Approve PO' : 'Create PO',
      ...(next && po && { override: { kind: 'po' as const, id: po._id.toString() } }),
      blocked: po?.status === PO_STATUS.REJECTED ? 'PO rejected at approval' : undefined,
      note: approver ? `PO approval pending: above Procurement authority, waiting for ${TEAM_WORD[approver] ?? approver}` : undefined,
    },
  ];
}

async function loadPoRecords(pos: PurchaseOrderDocument[]) {
  const ids = pos.map((po) => po._id);
  const [invoices, pendingSignOff] = await Promise.all([
    Invoice.find({ purchaseOrder: { $in: ids } }),
    ServiceEntry.find({ purchaseOrder: { $in: ids }, status: SERVICE_ENTRY_STATUS.PENDING }).select('purchaseOrder').sort({ createdAt: 1 }),
  ]);
  const payments = await Payment.find({ invoice: { $in: invoices.map((i) => i._id) } });
  const invoiceEmails = await invoiceEmailsByPo(ids).catch(() => new Map<string, InvoiceEmailCheck>());
  const buyerIds = pos.filter((po) => invoiceEmails.has(po._id.toString())).map((po) => po.createdBy);
  const buyers = new Map((buyerIds.length ? await User.find({ _id: { $in: buyerIds } }).select('name') : []).map((u) => [u._id.toString(), u.name]));
  const grnEmailed = new Set((await EmailMessage.find({ direction: 'IN', 'document.type': 'GRN', 'document.purchaseOrder': { $in: ids } }).distinct('document.purchaseOrder')).map(String));
  const signOff = new Map<string, string>();
  for (const e of pendingSignOff) if (!signOff.has(e.purchaseOrder.toString())) signOff.set(e.purchaseOrder.toString(), e._id.toString());
  return (po: PurchaseOrderDocument): PoRecords => {
    const own = invoices.filter((i) => i.purchaseOrder.equals(po._id));
    const invoiceIds = new Set(own.map((i) => i._id.toString()));
    return {
      invoices: own,
      payments: payments.filter((p) => invoiceIds.has(p.invoice.toString())),
      pendingSignOff: signOff.has(po._id.toString()),
      signOffEntry: signOff.get(po._id.toString()),
      invoiceEmail: invoiceEmails.get(po._id.toString()),
      buyerName: buyers.get(po.createdBy?.toString() ?? ''),
      grnEmailed: grnEmailed.has(po._id.toString()),
    };
  };
}

function internalPrScope(user: AuthUser): FilterQuery<IPurchaseRequisition> | null {
  switch (user.role) {
    case ROLES.REQUESTER:
      return { requester: new Types.ObjectId(user.id) };
    case ROLES.HOD:
      return { department: user.department };
    case ROLES.PROCUREMENT:
      return { status: { $in: [PR_STATUS.APPROVED, PR_STATUS.SOURCING] } };
    case ROLES.FINANCE:
    case ROLES.ADMIN:
    case ROLES.AUDITOR:
      return {};
    default:
      return null;
  }
}

function poTrack(po: PurchaseOrderDocument, pr: PurchaseRequisitionDocument | undefined, rfq: RfqDocument | undefined, records: PoRecords, at: Directory, user: AuthUser) {
  const steps: RawStep[] = [
    ...(pr ? requisitionSteps(pr, at) : []),
    ...sourcingSteps(rfq, at, po.isEmergency),
    ...orderSteps(po, at),
    ...deliveryAndPaymentSteps(po, records, at),
  ];
  if (pr?.isEmergency && pr.ratification?.status !== RATIFICATION_STATUS.RATIFIED) {
    steps.splice(steps.findIndex((s) => s.label === 'Tax verification'), 0, {
      group: FINANCE_STAGE,
      label: 'Emergency ratification',
      kind: 'Approval',
      done: false,
      owner: at(ROLES.FINANCE),
      blocked: pr.ratification?.status === RATIFICATION_STATUS.REJECTED ? 'Finance refused to ratify this emergency purchase: it cannot be paid' : undefined,
    });
  }
  // A PO's title is its RFQ title; its description the RFQ description, or the requisition's justification.
  const title = rfq?.title || pr?.title || po.poNumber;
  const description = rfq?.description || pr?.justification;
  return { ...toTrack(po._id.toString(), po.poNumber, title, steps, user, 'Complete', createdAt(po), description), prId: pr?._id.toString(), rfqId: po.rfq.toString(), poId: po._id.toString() };
}

function prTrack(pr: PurchaseRequisitionDocument, rfq: RfqDocument | undefined, at: Directory, user: AuthUser, bids = 0) {
  const steps = [...requisitionSteps(pr, at), ...sourcingSteps(rfq, at, pr.isEmergency, bids), ...orderSteps(undefined, at), ...stepsAfterOrder(pr, at)];
  if (pr.status === PR_STATUS.CANCELLED) {
    steps[0] = { ...steps[0], done: false, blocked: `Cancelled: ${pr.cancellation?.reason ?? 'no reason given'}` };
  }
  return { ...toTrack(pr._id.toString(), pr.prNumber, pr.title, steps, user, 'Complete', createdAt(pr), pr.justification), prId: pr._id.toString(), rfqId: pr.rfq?.toString() };
}

/** Live (not withdrawn) bids on each RFQ. */
async function liveBidCounts(rfqIds: Types.ObjectId[]): Promise<Map<string, number>> {
  if (!rfqIds.length) return new Map();
  const rows = await Bid.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { rfq: { $in: rfqIds }, status: { $ne: BID_STATUS.WITHDRAWN } } },
    { $group: { _id: '$rfq', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id.toString(), r.n]));
}

/** The full track for one requisition, through its PO once there is one. The caller has already been allowed to see the PR. */
export async function trackForRequisition(pr: PurchaseRequisitionDocument, user: AuthUser): Promise<JourneyTrack> {
  const at = await loadDirectory(user);
  const po = pr.purchaseOrder ? await PurchaseOrder.findById(pr.purchaseOrder) : null;
  const rfq = await RFQ.findById(po?.rfq ?? pr.rfq);
  const bids = !po && rfq ? (await liveBidCounts([rfq._id])).get(rfq._id.toString()) ?? 0 : 0;
  const track = po ? poTrack(po, pr, rfq ?? undefined, (await loadPoRecords([po]))(po), at, user) : prTrack(pr, rfq ?? undefined, at, user, bids);
  const [shown] = await attachApprovals([track], user).catch(() => [track]);
  return (await attachEmailCounts([shown], user).catch(() => [shown]))[0];
}

async function internalTracks(user: AuthUser): Promise<JourneyTrack[]> {
  const at = await loadDirectory(user);
  const prScope = internalPrScope(user);

  const poScope: FilterQuery<IPurchaseOrder> = { status: { $nin: PO_PAST_STATUSES } };
  if (user.role === ROLES.HOD) poScope.department = user.department;
  if (user.role === ROLES.REQUESTER) {
    poScope.requisitions = { $in: await PurchaseRequisition.find({ requester: user.id }).distinct('_id') };
  }
  const pos = await PurchaseOrder.find(poScope).sort({ createdAt: -1 }).limit(30);

  const openPrs: PurchaseRequisitionDocument[] = prScope
    ? await PurchaseRequisition.find({
        $and: [prScope, { status: { $in: [PR_STATUS.DRAFT, PR_STATUS.SUBMITTED, PR_STATUS.REJECTED, PR_STATUS.APPROVED, PR_STATUS.SOURCING] } }],
      })
        .sort({ createdAt: -1 })
        .limit(30)
    : [];
  const linkedPrs = await PurchaseRequisition.find({ _id: { $in: pos.flatMap((po) => po.requisitions) } });

  const rfqIds = [...pos.map((po) => po.rfq), ...openPrs.flatMap((pr) => (pr.rfq ? [pr.rfq] : []))];
  const rfqs = await RFQ.find({ _id: { $in: rfqIds } });
  const rfqById = new Map(rfqs.map((r) => [r._id.toString(), r]));
  const prById = new Map(linkedPrs.map((pr) => [pr._id.toString(), pr]));
  const recordsFor = await loadPoRecords(pos);

  const poTracks = pos.map((po) =>
    poTrack(po, prById.get(po.requisitions[0]?.toString() ?? ''), rfqById.get(po.rfq.toString()), recordsFor(po), at, user),
  );

  const bidsOn = await liveBidCounts(openPrs.flatMap((pr) => (pr.rfq ? [pr.rfq] : [])));
  const prTracks = openPrs.map((pr) => prTrack(pr, pr.rfq ? rfqById.get(pr.rfq.toString()) : undefined, at, user, pr.rfq ? bidsOn.get(pr.rfq.toString()) ?? 0 : 0));

  return mostRelevant([...poTracks, ...prTracks]);
}

/**
 * A vendor's track shows only their side, and never who else is involved by name. For a vendor who was
 * not selected it ends at "Bidding closed" and stays exactly that way before and after an award.
 */
async function vendorTracks(user: AuthUser): Promise<JourneyTrack[]> {
  const at = await loadDirectory(user);
  const rfqs = await RFQ.find({
    status: { $in: [RFQ_STATUS.PUBLISHED, RFQ_STATUS.CLOSED, RFQ_STATUS.AWARDED] },
    $or: [{ invitedVendors: user.vendor }, { invitedVendors: { $size: 0 } }],
  })
    .sort({ createdAt: -1 })
    .limit(60);
  const bids = await Bid.find({ rfq: { $in: rfqs.map((r) => r._id) }, vendor: user.vendor }).select('rfq status');
  const bidByRfq = new Map(bids.map((b) => [b.rfq.toString(), b]));

  const wonRfqs = rfqs.filter((r) => r.status === RFQ_STATUS.AWARDED && bidByRfq.get(r._id.toString())?.status === BID_STATUS.AWARDED);
  const pos = await PurchaseOrder.find({ rfq: { $in: wonRfqs.map((r) => r._id) }, vendor: user.vendor, status: { $ne: PO_STATUS.CANCELLED } });
  const poByRfq = new Map(pos.map((po) => [po.rfq.toString(), po]));
  const recordsFor = await loadPoRecords(pos);
  // The PR behind each RFQ this vendor won. A cancelled PO removes this link, so the vendor leaves its conversation.
  const wonPrs = await PurchaseRequisition.find({ rfq: { $in: wonRfqs.map((r) => r._id) } }).select('_id rfq');
  const prByRfq = new Map(wonPrs.map((pr) => [pr.rfq!.toString(), pr._id.toString()]));

  const tracks: JourneyTrack[] = [];
  for (const rfq of rfqs) {
    const key = rfq._id.toString();
    const bid = bidByRfq.get(key);
    const won = wonRfqs.includes(rfq);
    const status = vendorRfqStatus(rfq, won);
    const open = status === RFQ_STATUS.PUBLISHED;
    if (!open && !bid) continue;
    const withdrawn = bid?.status === BID_STATUS.WITHDRAWN;

    const steps: RawStep[] = [
      { label: 'RFQ received', kind: 'Task', done: true },
      { label: withdrawn ? 'Bid withdrawn' : 'Bid submitted', kind: 'Task', done: !!bid, owner: at(ROLES.VENDOR) },
      { label: 'Bidding closed', kind: 'Process', done: !open, note: 'Bidding is open. You can revise your bid until it closes.', deadline: biddingDeadline(rfq) },
    ];
    if (!won) {
      tracks.push({ ...toTrack(key, rfq.rfqNumber, rfq.title, steps, user, 'Bidding has closed. The buyer contacts the selected vendor directly.', createdAt(rfq), rfq.description), rfqId: key });
      continue;
    }

    const po = poByRfq.get(key);
    if (po && PO_PAST_STATUSES.includes(po.status)) continue;
    const issued = !!po && ![PO_STATUS.PENDING_APPROVAL, PO_STATUS.APPROVED, PO_STATUS.REJECTED].includes(po.status as 'APPROVED');
    steps.push({ label: 'Selected by the buyer', kind: 'Task', done: true });
    steps.push({ label: 'PO received', kind: 'Process', done: issued, owner: at(ROLES.PROCUREMENT) });
    if (po && issued) {
      steps.push(...deliveryAndPaymentSteps(po, recordsFor(po), at));
    }
    // From the moment they are selected, the vendor joins the order's conversation (the PR behind the RFQ and PO).
    const orderPr = prByRfq.get(key) ?? (issued && po && po.status !== PO_STATUS.CANCELLED ? po.requisitions[0]?.toString() : undefined);
    tracks.push({ ...toTrack(key, issued && po ? po.poNumber : rfq.rfqNumber, rfq.title, steps, user, 'Complete', createdAt(rfq), rfq.description), rfqId: key, prId: orderPr, poId: po?._id.toString() });
  }
  return mostRelevant(tracks);
}

/** On a vendor's own track, a step can have another name than on the buyer's. */
const VENDOR_STEP: Record<string, string> = { 'RFQ published': 'RFQ received', 'PO generated': 'PO received', 'Vendor selected': 'Selected by the buyer' };

/** What each workflow email is, for its breadcrumb ("Award email sent to TechNova") */
const EMAIL_WHAT: Record<string, string> = {
  'pr.approval': 'Approval request',
  'pr.ready': 'Sourcing request',
  'pr.rejected': 'Sent-back email',
  'pr.reply-refused': 'Reply notice',
  'rfq.published': 'RFQ invitation',
  'rfq.awarded': 'Award email',
  'po.approval': 'PO approval email',
  'po.issued': 'PO email',
  'po.documents': 'Documents email',
  'grn.recorded': 'Delivery note',
  'grn.request': 'GRN request',
  'invoice.received': 'Invoice email',
  'invoice.rejected': 'Invoice rejection',
  'payment.released': 'Payment advice',
};

export interface StepEmail {
  to: string;
  count: number;
  at: Date;
  /** "Award email"; absent for older or unknown events */
  what?: string;
  /** sent; sending (queued, not out yet); failed (not delivered, retried or given up) */
  state: 'sent' | 'sending' | 'failed';
}

/**
 * Adds "email sent" breadcrumbs to each step: the workflow emails linked to the track's PR, RFQ or PO.
 * A vendor sees only the emails sent to their own company; staff see every email on the record.
 */
export async function attachEmails(tracks: JourneyTrack[], user: AuthUser): Promise<JourneyTrack[]> {
  const ids = (pick: (t: JourneyTrack) => string | undefined) => [...new Set(tracks.map(pick).filter((v): v is string => !!v))].map((v) => new Types.ObjectId(v));
  const or = [
    { 'links.purchaseRequisition': { $in: ids((t) => t.prId) } },
    { 'links.rfq': { $in: ids((t) => t.rfqId) } },
    { 'links.purchaseOrder': { $in: ids((t) => t.poId) } },
  ];
  // Sent, and also still on its way or failed, so the card never claims an email that did not go
  const filter: FilterQuery<IEmailMessage> = { direction: 'OUT', sendStatus: { $in: ['SENT', 'QUEUED', 'SENDING', 'FAILED'] }, $or: or };
  if (user.role === ROLES.VENDOR) Object.assign(filter, { audience: 'VENDOR', 'links.vendor': user.vendor });
  const sent = tracks.length ? await EmailMessage.find(filter).select('links journeyStep audienceLabel audience event sendStatus sentAt createdAt').sort({ createdAt: 1 }).limit(500) : [];
  if (!sent.length) return tracks;
  // A vendor email names the vendor ("Award email sent to TechNova"); an RFQ invitation to many is counted instead
  const vendorIds = [...new Set(sent.filter((m) => m.audience === 'VENDOR' && m.links?.vendor).map((m) => m.links!.vendor!.toString()))];
  const vendorNames = new Map((await Vendor.find({ _id: { $in: vendorIds } }).select('companyName')).map((v) => [v._id.toString(), v.companyName]));
  const recipient = (m: (typeof sent)[number]) =>
    m.audience === 'VENDOR' && m.event !== 'rfq.published' && m.links?.vendor ? vendorNames.get(m.links.vendor.toString()) ?? m.audienceLabel ?? 'the vendor' : m.audienceLabel ?? 'recipients';
  return tracks.map((track) => {
    const mine = sent.filter(
      (m) =>
        (track.poId && m.links?.purchaseOrder?.toString() === track.poId) ||
        (track.rfqId && m.links?.rfq?.toString() === track.rfqId) ||
        (track.prId && m.links?.purchaseRequisition?.toString() === track.prId),
    );
    if (!mine.length) return track;
    const steps = track.steps.map((step) => {
      const here = mine.filter((m) => m.journeyStep && (user.role === ROLES.VENDOR ? VENDOR_STEP[m.journeyStep] ?? m.journeyStep : m.journeyStep) === step.label);
      if (!here.length) return step;
      const byAudience = new Map<string, StepEmail>();
      for (const m of here) {
        const to = recipient(m);
        const what = m.event ? EMAIL_WHAT[m.event] : undefined;
        const key = `${what ?? ''}|${to}`;
        const at = m.sentAt ?? (m as unknown as { createdAt: Date }).createdAt;
        const state: StepEmail['state'] = m.sendStatus === 'SENT' ? 'sent' : m.sendStatus === 'FAILED' ? 'failed' : 'sending';
        const entry = byAudience.get(key) ?? { to, count: 0, at, what, state };
        entry.count++;
        if (at > entry.at) entry.at = at;
        // One not out yet shows as sending; one failed shows as failed
        if (state === 'failed' || (state === 'sending' && entry.state === 'sent')) entry.state = state;
        byAudience.set(key, entry);
      }
      return { ...step, emails: [...byAudience.values()] };
    });
    return { ...track, steps };
  });
}

const approvalLabelOf = (role: string) => (activeRole(role) === ROLES.HOD ? 'HOD approval' : `${activeRole(role).charAt(0)}${activeRole(role).slice(1).toLowerCase()} approval`);

/**
 * Says on each requisition approval step how it was given (an emailed reply or the portal), by whom and when, and on a
 * waiting step whether an emailed "Approved" was refused. Vendors never see this.
 */
export async function attachApprovals(tracks: JourneyTrack[], user: AuthUser): Promise<JourneyTrack[]> {
  if (user.role === ROLES.VENDOR) return tracks;
  const prIds = [...new Set(tracks.flatMap((t) => (t.prId ? [t.prId] : [])))].map((id) => new Types.ObjectId(id));
  if (!prIds.length) return tracks;
  const [prs, replies] = await Promise.all([
    PurchaseRequisition.find({ _id: { $in: prIds } }).select('status requester approvals history'),
    EmailMessage.find({ direction: 'IN', 'workflowAction.kind': { $in: ['PR_APPROVAL', 'PR_REJECTION'] }, 'workflowAction.record': { $in: prIds } }).select('workflowAction').sort({ 'workflowAction.at': 1 }),
  ]);
  const names = new Map((await User.find({ _id: { $in: prs.flatMap((pr) => pr.approvals.flatMap((a) => (a.actedBy ? [a.actedBy] : []))) } }).select('name')).map((u) => [u._id.toString(), u.name]));
  const byPr = new Map(prs.map((pr) => [pr._id.toString(), pr]));
  return tracks.map((track) => {
    const pr = track.prId ? byPr.get(track.prId) : undefined;
    if (!pr?.approvals?.length) return track;
    const mine = replies.filter((m) => m.workflowAction?.record?.toString() === track.prId);
    const submittedAt = [...pr.history].reverse().find((h) => h.action === 'SUBMITTED')?.at;
    const steps = [...track.steps];
    let from = 0;
    for (const a of pr.approvals) {
      const index = steps.findIndex((st, i) => i >= from && st.label === approvalLabelOf(a.role));
      if (index < 0) continue;
      from = index + 1;
      const step = { ...steps[index] };
      const shown = (kind: 'PR_APPROVAL' | 'PR_REJECTION') => {
        const source = a.source ?? (a.remarks === EMAIL_APPROVAL_REMARK ? 'email' : 'portal');
        const reply = source === 'email' ? [...mine].reverse().find((m) => m.workflowAction?.kind === kind && m.workflowAction.result === 'APPLIED' && (!a.actedBy || m.workflowAction.by?.equals(a.actedBy))) : undefined;
        return { source, by: (a.actedBy && names.get(a.actedBy.toString())) || 'the approver', at: a.actedAt!, ...(a.remarks?.includes(ADMIN_OVERRIDE) && { override: true }), ...(user.role === ROLES.AUDITOR && reply && { emailId: reply._id.toString() }) };
      };
      if (a.status === 'APPROVED' && a.actedAt && step.state === 'done') {
        step.approval = { ...shown('PR_APPROVAL'), decision: 'approved' };
      } else if (a.status === 'REJECTED' && a.actedAt && pr.status === 'REJECTED') {
        // A rejected PR is back with the requester: the rejection shows on its "PR raised" step
        const raised = steps.findIndex((st) => st.label === 'PR raised');
        if (raised >= 0) steps[raised] = { ...steps[raised], approval: { ...shown('PR_REJECTION'), decision: 'rejected', reason: a.remarks } };
      } else if (a.status === 'PENDING' && step.state === 'current') {
        const refused = [...mine].reverse().find((m) => m.workflowAction?.result === 'REFUSED' && (!submittedAt || m.workflowAction.at >= submittedAt));
        if (refused) step.replyNotice = `Email reply received but not applied: ${refused.workflowAction!.detail.replace(/^Not applied:\s*/i, '')}`;
        // "Send follow-up": the requester of their own PR, Procurement and Admin
        const canSend = user.role === ROLES.PROCUREMENT || user.role === ROLES.ADMIN || (user.role === ROLES.REQUESTER && pr.requester?.toString() === user.id);
        const lastAt = a.lastReminderAt ?? undefined;
        if (canSend || lastAt) step.followUp = { canSend, lastAt, nextAt: lastAt ? new Date(lastAt.getTime() + FOLLOW_UP_COOLDOWN_MS) : undefined };
      }
      steps[index] = step;
    }
    return { ...track, steps };
  });
}

const trackRecordFilter = (track: JourneyTrack): FilterQuery<IEmailMessage>[] => [
  ...(track.prId ? [{ 'links.purchaseRequisition': new Types.ObjectId(track.prId) }] : []),
  ...(track.rfqId ? [{ 'links.rfq': new Types.ObjectId(track.rfqId) }] : []),
  ...(track.poId ? [{ 'links.purchaseOrder': new Types.ObjectId(track.poId) }] : []),
];

/**
 * The "View Email Thread (n)" count on each card: the emails on its PR, RFQ or PO that this person may see, exactly
 * the ones the card's email drawer lists (GET /mail/record, same scope). People without a Mailbox get no count.
 */
export async function attachEmailCounts(tracks: JourneyTrack[], user: AuthUser): Promise<JourneyTrack[]> {
  if (!tracks.length || ![...FULL_MAILBOX_ROLES, ...SCOPED_MAILBOX_ROLES].includes(user.role)) return tracks;
  const or = tracks.flatMap(trackRecordFilter);
  if (!or.length) return tracks;
  const rows = await EmailMessage.find({ $and: [{ $or: or }, await mailScope(user)] })
    .select('links readBy document invoiceReview')
    .limit(2000)
    .lean();
  const poIds = tracks.flatMap((t) => (t.poId ? [t.poId] : []));
  // As the document set counts them (refreshDocumentSet): the PO itself, a GRN recorded or emailed, an invoice not rejected
  const [recordedGrns, liveInvoices] = poIds.length
    ? await Promise.all([GoodsReceipt.distinct('purchaseOrder', { purchaseOrder: { $in: poIds } }), Invoice.distinct('purchaseOrder', { purchaseOrder: { $in: poIds }, status: { $ne: INVOICE_STATUS.REJECTED } })])
    : [[], []];
  const grnOn = new Set(recordedGrns.map(String));
  const invoiceOn = new Set(liveInvoices.map(String));
  const reviews = new Map((poIds.length ? await PurchaseOrder.find({ _id: { $in: poIds } }).select('documentReview').lean() : []).map((po) => [String(po._id), po.documentReview]));
  return tracks.map((track) => {
    const has = (id: unknown, want?: string) => !!want && !!id && String(id) === want;
    const mine = rows.filter((m) => has(m.links?.purchaseRequisition, track.prId) || has(m.links?.rfq, track.rfqId) || has(m.links?.purchaseOrder, track.poId));
    const emailUnread = mine.filter((m) => !(m.readBy ?? []).some((r) => String(r) === user.id)).length;
    if (!track.poId) return { ...track, emailCount: mine.length, emailUnread };
    // The PO, GRN and invoice documents read from email, for the card's Documents button
    const docs = rows.filter((m) => has(m.document?.purchaseOrder, track.poId));
    const count = (type: string) => docs.filter((m) => m.document?.type === type && !(type === 'INVOICE' && m.invoiceReview?.decision === 'REJECTED')).length;
    const review = reviews.get(track.poId);
    const documents = { po: Math.max(1, count('PO')), grn: grnOn.has(track.poId) ? 1 : 0, grnEmailed: count('GRN'), invoice: count('INVOICE') + (invoiceOn.has(track.poId) ? 1 : 0), ready: !!review?.readyAt, verified: !!review?.verifiedAt };
    return { ...track, emailCount: mine.length, emailUnread, documents };
  });
}

export async function buildJourney(user: AuthUser) {
  const built = user.role === ROLES.VENDOR ? await vendorTracks(user) : await internalTracks(user);
  // Breadcrumbs and counts are a nicety: a failure to load them never breaks the journey.
  const withApprovals = await attachApprovals(built, user).catch(() => built);
  const withEmails = await attachEmails(withApprovals, user).catch(() => withApprovals);
  const tracks = await attachEmailCounts(withEmails, user).catch(() => withEmails);
  return { tracks, yourActions: tracks.filter((t) => t.yourAction).length };
}



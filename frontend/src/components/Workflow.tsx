import { Link, useNavigate } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage, isTransientError } from '../api/client';
import { chatApi, journeyApi, poApi, requisitionApi } from '../api/services';
import { navItemsFor } from '../config/navigation';
import { useAuth } from '../context/AuthContext';
import { useMailCounts } from '../context/MailCountsContext';
import { useApi, useLiveRefresh } from '../hooks/useApi';
import type { ChatUnread, JourneyStep, JourneyTrack, PendingAt } from '../types';
import { formatDate, formatDateTime, formatMoney } from '../utils/format';
import { DocumentsPanel, RecordEmails } from './MailViews';
import { Modal, toast } from './overlays';
import { CHAT_READ_EVENT, PrChat, VendorChat } from './PrChat';
import { Card, Empty, ErrorBanner, Stat } from './ui';

/** Cards whose details are open, kept while the page lives so a refresh does not fold them again */
const openDetails = new Set<string>();

/** Actual Amount + Tax Amount = Total Amount */
export function PriceBreakdown({ actual, tax, total, compact }: { actual?: number; tax?: number; total?: number; compact?: boolean }) {
  return (
    <span className={`price${compact ? ' price-compact' : ''}`}>
      <span title="Actual amount, before tax">{formatMoney(actual)}</span>
      <span className="price-op">+</span>
      <span title="Tax amount">{formatMoney(tax)}</span>
      <span className="price-op">=</span>
      <strong title="Total amount">{formatMoney(total)}</strong>
    </span>
  );
}

/** Says why an action is unavailable and who it is waiting on. */
export function LockBanner({ pendingAt, message }: { pendingAt?: PendingAt | null; message?: string }) {
  const text = message ?? (pendingAt ? `Action locked: Process/Approval pending at ${pendingAt.label}. Please wait until completion.` : null);
  if (!text) return null;
  return (
    <div className="lock" role="status">
      <span aria-hidden="true">🔒</span> {text}
    </div>
  );
}

const STATE_LABEL = { done: 'Done', current: 'Pending', blocked: 'Blocked', locked: 'Not started' };

/** "the vendor", "3 vendors", "HOD" */
const emailRecipients = (e: { to: string; count: number }) => (e.count > 1 && e.to === 'the vendor' ? `${e.count} vendors` : e.to);

/**
 * "View Email Thread" on a journey card, for people with a Mailbox (the server sends `emailCount` only to them). It opens
 * the card's emails in a drawer; the count and the list come from the same Mailbox scope, so they always agree.
 */
function EmailThreadButton({ track }: { track: JourneyTrack }) {
  const { refresh } = useMailCounts();
  const [open, setOpen] = useState(false);
  // The server's unread count for this card; reading one in the drawer lowers it at once.
  const [unread, setUnread] = useState(track.emailUnread ?? 0);
  useEffect(() => setUnread(track.emailUnread ?? 0), [track.emailUnread]);
  if (track.emailCount === undefined || (!track.prId && !track.rfqId && !track.poId)) return null;
  const count = track.emailCount;
  return (
    <>
      <button
        type="button"
        className="btn btn-sm email-thread-btn"
        onClick={() => setOpen(true)}
        title={`${count} ${count === 1 ? 'email' : 'emails'}${unread > 0 ? `, ${unread} unread` : ''}`}
        aria-label={`View email thread for ${track.reference}: ${count} ${count === 1 ? 'email' : 'emails'}${unread > 0 ? `, ${unread} unread` : ''}`}
      >
        ✉ View Email Thread
        {/* One pill only: the unread count, hidden at 0. The total is in the tooltip. */}
        {unread > 0 && (
          <span className="count-badge email-thread-unread" aria-label={`${unread} unread`}>
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <Modal title={`Email thread: ${track.reference} ${track.title}`} onClose={() => setOpen(false)} wide>
          <RecordEmails
            ids={{ pr: track.prId, rfq: track.rfqId, po: track.poId }}
            onRead={() => {
              setUnread((n) => Math.max(0, n - 1));
              refresh();
            }}
          />
        </Modal>
      )}
    </>
  );
}

/**
 * "Documents" on a PO card: the PO, GRN and final invoice read from email, side by side. It shows how many of the three
 * are in, and whether Finance was flagged or has verified them. Finance can mark them verified from here.
 */
function DocumentsButton({ track }: { track: JourneyTrack }) {
  const { hasRole } = useAuth();
  const [open, setOpen] = useState(false);
  const docs = track.documents;
  if (!docs || !track.poId) return null;
  const have = [docs.po, docs.grn, docs.invoice].filter((n) => n > 0).length;
  // An emailed GRN is a raw file until the Store posts it in the portal: it does not count, but is shown as such
  const state = docs.verified ? ' · verified' : docs.ready ? ' · for Finance' : !docs.grn && docs.grnEmailed ? ' · GRN emailed, not recorded' : '';
  return (
    <>
      <button type="button" className={`btn btn-sm${docs.ready && !docs.verified ? ' btn-primary' : ''}`} onClick={() => setOpen(true)} aria-label={`Documents for ${track.reference}: ${have} of 3${state}`}>
        📄 Documents {have}/3{state}
      </button>
      {open && (
        <Modal title={`Documents: ${track.reference} ${track.title}`} onClose={() => setOpen(false)} wide>
          <DocumentsPanel ids={{ po: track.poId }} canVerify={hasRole('FINANCE')} />
        </Modal>
      )}
    </>
  );
}

/** "Approved via email reply by Dr. Rao · 24 Dec 2026, 10:42". For Auditors "via email reply" opens that reply. */
function ApprovalSource({ step, prId }: { step: JourneyStep; prId?: string }) {
  const [open, setOpen] = useState(false);
  const a = step.approval;
  if (!a) return null;
  const how =
    a.source === 'email' && a.emailId && prId ? (
      <button type="button" className="link-btn" onClick={() => setOpen(true)} title="Open the email reply">
        via email reply
      </button>
    ) : a.source === 'email' ? (
      'via email reply'
    ) : (
      'in portal'
    );
  return (
    <span className="step-detail">
      {a.decision === 'rejected' ? 'Rejected' : 'Approved'} {how} by {a.by}{a.override ? ' (by Admin override)' : ''} · {formatDateTime(a.at)}
      {a.reason && a.decision === 'rejected' && <> · Reason: {a.reason}</>}
      {open && (
        <Modal title={a.decision === 'rejected' ? 'Rejection email' : 'Approval email'} onClose={() => setOpen(false)} wide>
          <RecordEmails ids={{ pr: prId }} focus={a.emailId} />
        </Modal>
      )}
    </span>
  );
}

/** "Send follow-up" on a waiting approval, at most once an hour, and when the last one went. */
/** Whole minutes until a follow-up may be sent again (at least 1) */
const minutesLeft = (nextAt: string) => Math.max(1, Math.ceil((new Date(nextAt).getTime() - Date.now()) / 60_000));

function FollowUp({ step, prId }: { step: JourneyStep; prId?: string }) {
  const [sent, setSent] = useState<{ lastAt?: string; nextAt?: string }>({});
  const [busy, setBusy] = useState(false);
  const f = step.followUp;
  if (!f || !prId) return null;
  const lastAt = sent.lastAt ?? f.lastAt;
  const nextAt = sent.nextAt ?? f.nextAt;
  const waiting = !!nextAt && new Date(nextAt).getTime() > Date.now();
  const send = async () => {
    setBusy(true);
    try {
      const r = await requisitionApi.followUp(prId);
      setSent({ lastAt: r.lastReminderAt, nextAt: r.nextAt });
      toast('Follow-up sent to the approver');
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="step-detail">
      {lastAt && <>Follow-up sent · {formatDateTime(lastAt)} </>}
      {f.canSend && (
        <button type="button" className="btn btn-sm" onClick={send} disabled={busy || waiting} title={waiting ? `Follow-up already sent. You can send another after ${formatDateTime(nextAt!)}` : 'Email the approver a reminder'}>
          {busy ? 'Sending…' : waiting ? `Send follow-up · in ${minutesLeft(nextAt!)} min` : 'Send follow-up'}
        </button>
      )}
    </span>
  );
}

/** The PO's buyer or Admin reminds the Store for the GRN; the "Email sent" toast comes with the response */
function FollowUpStore({ poId, followUp }: { poId: string; followUp: { lastAt?: string; nextAt?: string } }) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<{ lastAt?: string; nextAt?: string }>({});
  const lastAt = sent.lastAt ?? followUp.lastAt;
  const nextAt = sent.nextAt ?? followUp.nextAt;
  // Disabled for an hour after it was sent, from the time on record (so a refresh keeps it disabled)
  const waiting = !!nextAt && new Date(nextAt).getTime() > Date.now();
  const send = async () => {
    setBusy(true);
    try {
      setSent(await poApi.followUpStore(poId));
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="step-detail">
      {lastAt && <>Follow-up sent · {formatDateTime(lastAt)} </>}
      <button type="button" className="btn btn-sm" onClick={send} disabled={busy || waiting} title={waiting ? `Follow-up already sent. You can send another after ${formatDateTime(nextAt!)}` : 'Email the Store a reminder to receive the goods and send the GRN'}>
        {busy ? 'Sending…' : waiting ? `Follow up Store · in ${minutesLeft(nextAt!)} min` : 'Follow up Store'}
      </button>
    </span>
  );
}

/** "✉ Award email sent to TechNova · 25 Dec", or still on its way, or failed */
function emailLine(e: NonNullable<JourneyStep['emails']>[number]) {
  const what = e.what ?? 'Email';
  if (e.state === 'sending') return `✉ ${what} to ${emailRecipients(e)} · sending…`;
  if (e.state === 'failed') return `✉ ${what} to ${emailRecipients(e)} · not sent yet, it will be retried`;
  return `✉ ${what} sent to ${emailRecipients(e)} · ${formatDate(e.at)}`;
}

/** Admin on the current approval or sign-off: straight to the page where it is done, with that record highlighted */
const ADMIN_TASK_PAGE = { pr: '/requisitions', po: '/purchase-orders', signoff: '/service-entries' } as const;
function AdminOverride({ step, prId, poId }: { step: JourneyStep; prId?: string; poId?: string }) {
  const task = step.adminTask;
  if (!task) {
    // Every other active step: the screen where that step is done (Admin may act on each), opened at its record
    // The vendor's invoice not in yet: Admin keys it on Invoices, as Finance does for a paper invoice
    const page = step.label === 'Invoice' && !step.invoiceAwaiting ? '/invoices' : taskPage(step.label, false);
    const focus = page === '/requisitions' ? prId : page === '/purchase-orders' ? poId : undefined;
    return <GoToTask step={step.label} label="Do it myself" reviewPo={step.invoiceAwaiting ? poId : undefined} focus={focus} to={page ?? undefined} secondary />;
  }
  return (
    <Link className="btn btn-sm" to={`${ADMIN_TASK_PAGE[task.kind]}?focus=${task.id}`} title="Open this record to do the step yourself; it is recorded as an Admin override">
      Do it myself
    </Link>
  );
}

/** A finished step on a compact card: one line, with how and by whom it was approved when it was */
function stepPill(step: JourneyStep) {
  const a = step.approval;
  if (step.reviewed) return `${step.status} · Reviewed via ${step.reviewed.via} · ${formatDate(step.reviewed.at)}`;
  if (!a) return step.status;
  const how = a.source === 'email' ? 'via email' : 'in portal';
  return `${step.label} · ${a.decision === 'rejected' ? 'rejected ' : ''}${how} · ${a.by}${a.override ? ' (Admin override)' : ''}`;
}

function Step({ step, prId, poId, details = true }: { step: JourneyStep; prId?: string; poId?: string; details?: boolean }) {
  const { user } = useAuth();
  const isAdmin = user?.role === 'ADMIN';
  // Finished steps fold to one line unless the card's details are open; the active and blocked steps always show everything
  if (step.state === 'done' && !details) {
    return (
      <li className="journey-step step-done step-compact" title={`${step.label}: ${step.status}`}>
        <span className="step-dot" aria-hidden="true">
          ✓
        </span>
        <span className="step-label">
          {stepPill(step)}
          <span className="sr-only"> ({STATE_LABEL.done})</span>
        </span>
      </li>
    );
  }
  return (
    <li className={`journey-step step-${step.state}`} title={`${step.label}: ${step.status}`}>
      <span className="step-dot" aria-hidden="true">
        {step.state === 'done' ? '✓' : step.state === 'locked' ? '🔒' : step.state === 'blocked' ? '!' : '●'}
      </span>
      <span className="step-label">
        {/* One status per step: what is pending, or what was done. A step not reached yet shows just its name. */}
        {step.state === 'locked' ? step.label : step.status}
        <span className="sr-only"> ({STATE_LABEL[step.state]})</span>
        {(step.detail || step.deadline) && (
          <span className="step-detail">{[step.detail, step.deadline && `${step.deadline.label} ${formatDate(step.deadline.at)}`].filter(Boolean).join(' · ')}</span>
        )}
        <ApprovalSource step={step} prId={prId} />
        {step.replyNotice && <span className="step-detail step-warning">{step.replyNotice}</span>}
        {step.invoiceEmailAt && <span className="step-detail step-invoice-email">✉ {formatDate(step.invoiceEmailAt)}</span>}
        {step.invoiceEmailNote && <span className="step-detail step-invoice-email" title="An invoice came in by email but could not be checked against this PO">✉ {step.invoiceEmailNote}</span>}
        {step.reviewed && <span className="step-detail step-invoice-email">Reviewed via {step.reviewed.via} · {formatDate(step.reviewed.at)}</span>}
        {/* The step's buttons on one row: follow-ups first, then Open task and Do it myself */}
        {step.state === 'current' && (
          <span className="step-actions">
            <FollowUp step={step} prId={prId} />
            {step.storeFollowUp && poId && <FollowUpStore poId={poId} followUp={step.storeFollowUp} />}
            {isAdmin && <GoToTask step={step.label} label="Open task" reviewPo={step.invoiceAwaiting ? poId : undefined} />}
            {isAdmin && <AdminOverride step={step} prId={prId} poId={poId} />}
          </span>
        )}
        {step.emails?.map((e) => (
          <span key={`${e.what ?? ''}|${e.to}`} className={`step-email${e.state === 'failed' ? ' step-warning' : ''}`} title={`Workflow email, ${e.state === 'sent' ? 'last sent' : 'queued'} ${formatDateTime(e.at)}`}>
            {emailLine(e)}
          </span>
        ))}
      </span>
    </li>
  );
}

/** Splits a track into runs: single steps, and consecutive steps of one stage such as Finance. */
function toStages(steps: JourneyStep[]) {
  const stages: { group?: string; steps: JourneyStep[] }[] = [];
  for (const step of steps) {
    const last = stages[stages.length - 1];
    if (step.group && last?.group === step.group) last.steps.push(step);
    else stages.push({ group: step.group, steps: [step] });
  }
  return stages;
}

/** The page where a step's work is done, for the caller's own pending step. */
function taskPage(step: string, isVendor: boolean): string | null {
  if (step === 'Payment approval') return '#payment-approvals';
  if (['Tax verification', 'Payment release', 'Emergency ratification'].includes(step)) return '/treasury';
  // The vendor invoices, and the Store records the GRN, from each PO's row on Purchase Orders.
  if (step === 'Invoice') return '/purchase-orders';
  if (step === 'Invoice verification & 3-way match') return '/invoices';
  if (step === 'Goods receipt & inspection') return '/purchase-orders';
  if (step === 'Service sign-off' || step === 'Commissioning sign-off') return '/service-entries';
  if (['PO generated', 'PO received', 'Closed'].includes(step)) return '/purchase-orders';
  if (step === 'Bid submitted' || step === 'Bidding closed') return isVendor ? '/vendor/rfqs' : '/sourcing';
  if (step === 'RFQ published' || step === 'Emergency PO') return '/requisitions';
  if (['Bidding', 'Vendor selected'].includes(step)) return '/sourcing';
  if (step === 'PR raised' || step.endsWith(' approval')) return '/requisitions';
  return null;
}

function GoToTask({ step, label = 'Go to task', reviewPo, focus, secondary, to }: { step?: string; label?: string; reviewPo?: string; focus?: string; secondary?: boolean; to?: string }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  // An emailed invoice to review opens that PO's review panel on Purchase Orders
  const page = reviewPo ? '/purchase-orders' : to ?? (step ? taskPage(step, user?.role === 'VENDOR') : null);
  // Only ever link to a page the user's role can open.
  if (!page || !user || (!page.startsWith('#') && !navItemsFor(user.role).some((item) => item.path === page))) return null;
  if (page.startsWith('#')) {
    return (
      <button
        type="button"
        className={`btn btn-sm${secondary ? '' : ' btn-primary'}`}
        onClick={() => {
          // The section is on the dashboard: from a card shown anywhere else, go there
          const section = document.getElementById(page.slice(1));
          if (section) section.scrollIntoView({ behavior: 'smooth' });
          else navigate('/');
        }}
      >
        {label}
      </button>
    );
  }
  return (
    <Link className={`btn btn-sm${secondary ? '' : ' btn-primary'}`} to={reviewPo ? `${page}?focus=${reviewPo}&review=1` : focus ? `${page}?focus=${focus}` : page}>
      {label}
    </Link>
  );
}

/** Roles that take part in a PR's conversation. A vendor joins once their bid is selected (the server sends prId then). */
const PR_CHAT_ROLES = ['REQUESTER', 'HOD', 'PROCUREMENT', 'FINANCE', 'STORE', 'ADMIN', 'AUDITOR'];
/** Roles that talk to vendors on an RFQ (the Auditor reads only). */
const VENDOR_THREAD_ROLES = ['PROCUREMENT', 'ADMIN', 'AUDITOR'];

/** The conversations one card offers this user. */
function cardThreads(track: JourneyTrack, role?: string) {
  if (role === 'VENDOR') return { pr: !!track.prId, vendors: false, own: !!track.rfqId };
  return { pr: !!track.prId && !!role && PR_CHAT_ROLES.includes(role), vendors: !!track.rfqId && !!role && VENDOR_THREAD_ROLES.includes(role), own: false };
}

/** The user's unread messages on one card: its PR conversation, plus the vendor conversations on its RFQ. */
export function cardUnread(track: JourneyTrack, unread: ChatUnread | null | undefined, role?: string) {
  if (!unread) return 0;
  const threads = cardThreads(track, role);
  return (threads.pr && track.prId ? unread.prs[track.prId] ?? 0 : 0) + ((threads.vendors || threads.own) && track.rfqId ? unread.rfqs[track.rfqId] ?? 0 : 0);
}

/** On a staff member's card: the awarded vendor reads the PR conversation once the PO is issued. */
/** The selected vendor reads the PR/PO conversation from the moment they are selected. */
const vendorJoined = (track: JourneyTrack) => track.steps.some((s) => s.label === 'Vendor selected' && s.state === 'done');

/** The chat icon on a journey card, with this user's unread count for that card's conversations. */
function ChatButton({ count, onClick, subject }: { count: number; onClick: () => void; subject: string }) {
  const label = `Chat on ${subject}: ${count ? `${count} unread` : 'no unread messages'}`;
  return (
    <button type="button" className="chat-icon" onClick={onClick} aria-label={label} title={label}>
      <span aria-hidden="true">💬</span>
      {count > 0 && (
        <span className="chat-badge" aria-hidden="true">
          {count > 99 ? '99+' : count}
        </span>
      )}
    </button>
  );
}

/**
 * The conversations behind one card. Staff get the PR's internal conversation; Procurement, Admin and the
 * Auditor also get a tab per vendor on the card's RFQ. A vendor gets only their own conversation with the buyer.
 */
function CardChat({ track }: { track: JourneyTrack }) {
  const { user } = useAuth();
  const threads = cardThreads(track, user?.role);
  const vendors = useApi(() => (threads.vendors && track.rfqId ? chatApi.vendorThreads(track.rfqId) : Promise.resolve([])), [track.rfqId, threads.vendors]);
  // A vendor's two tabs each show their own unread count.
  const counts = useApi(() => (threads.own && threads.pr ? chatApi.unread() : Promise.resolve(null)), [threads.own, threads.pr]);
  const [tab, setTab] = useState<string>(threads.pr ? 'pr' : threads.own ? 'own' : '');
  const reloadVendors = vendors.reload;
  const reloadCounts = counts.reload;

  // Keep each tab's unread count current as conversations are read.
  useEffect(() => {
    if (!threads.vendors && !threads.own) return;
    const onRead = () => {
      if (threads.vendors) void reloadVendors();
      if (threads.own && threads.pr) void reloadCounts();
    };
    window.addEventListener(CHAT_READ_EVENT, onRead);
    return () => window.removeEventListener(CHAT_READ_EVENT, onRead);
  }, [threads.vendors, threads.own, threads.pr, reloadVendors, reloadCounts]);
  // Without a PR conversation, open the first vendor conversation.
  useEffect(() => {
    if (!tab && vendors.data?.length) setTab(vendors.data[0].vendorId);
  }, [tab, vendors.data]);

  if (threads.own && track.rfqId) {
    if (!threads.pr) return <VendorChat rfqId={track.rfqId} label="Your conversation with the buyer" />;
    // Once their PO is issued, the vendor has the order's conversation as well as their private line to the buyer.
    const orderUnread = track.prId ? counts.data?.prs[track.prId] ?? 0 : 0;
    const privateUnread = counts.data?.rfqs[track.rfqId] ?? 0;
    return (
      <>
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'pr'} className={`tab${tab === 'pr' ? ' tab-active' : ''}`} onClick={() => setTab('pr')}>
            Order conversation
            {orderUnread > 0 && <span className="chat-badge chat-badge-inline">{orderUnread}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'own'} className={`tab${tab === 'own' ? ' tab-active' : ''}`} onClick={() => setTab('own')}>
            Private with the buyer
            {privateUnread > 0 && <span className="chat-badge chat-badge-inline">{privateUnread}</span>}
          </button>
        </div>
        {tab === 'pr' && track.prId && <PrChat prId={track.prId} prNumber={track.reference} />}
        {tab === 'own' && <VendorChat rfqId={track.rfqId} label="Your conversation with the buyer" />}
      </>
    );
  }
  const vendor = vendors.data?.find((v) => v.vendorId === tab);
  return (
    <>
      <ErrorBanner message={vendors.error} />
      {threads.vendors && (
        <div className="tabs" role="tablist">
          {threads.pr && (
            <button type="button" role="tab" aria-selected={tab === 'pr'} className={`tab${tab === 'pr' ? ' tab-active' : ''}`} onClick={() => setTab('pr')}>
              PR / PO conversation
            </button>
          )}
          {vendors.data?.map((v) => (
            <button key={v.vendorId} type="button" role="tab" aria-selected={tab === v.vendorId} className={`tab${tab === v.vendorId ? ' tab-active' : ''}`} onClick={() => setTab(v.vendorId)}>
              Vendor: {v.companyName}
              {v.unread > 0 && <span className="chat-badge chat-badge-inline">{v.unread}</span>}
            </button>
          ))}
        </div>
      )}
      {tab === 'pr' && track.prId && <PrChat prId={track.prId} prNumber={track.reference} vendorCanRead={vendorJoined(track)} />}
      {vendor && track.rfqId && <VendorChat rfqId={track.rfqId} vendorId={vendor.vendorId} label={`Private conversation with ${vendor.companyName}`} />}
      {!threads.pr && vendors.data && !vendors.data.length && <Empty>No vendors on this RFQ yet.</Empty>}
    </>
  );
}

/** One track: every step from start to finish, the current one highlighted, and who it waits on. */
export function TrackView({ track, withChat = false, unread = 0, onChatClosed }: { track: JourneyTrack; withChat?: boolean; unread?: number; onChatClosed?: () => void }) {
  const [details, setDetails] = useState(() => openDetails.has(track.id));
  const toggleDetails = () => {
    if (details) openDetails.delete(track.id);
    else openDetails.add(track.id);
    setDetails(!details);
  };
  const hasDetails = track.steps.some((s) => s.state === 'done');
  const { user } = useAuth();
  const [chatting, setChatting] = useState(false);
  const threads = cardThreads(track, user?.role);
  const canChat = withChat && (threads.pr || threads.vendors || threads.own);
  return (
    <article className="journey">
      <header className="journey-head">
        <div className="journey-identity">
          <div className="journey-title-row">
            <span className="journey-ref mono">{track.reference}</span>
            <strong className="journey-title">{track.title || '—'}</strong>
          </div>
          {track.description && <p className="journey-description">{track.description}</p>}
        </div>
        {/* Pinned top right on one row; the status line sits below, so a long one never moves them */}
        <span className="journey-actions">
          {track.yourAction && <GoToTask step={track.steps.find((s) => s.state === 'current')?.label} reviewPo={track.actionLabel === 'Review emailed invoice' ? track.poId : undefined} />}
          {hasDetails && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={toggleDetails} aria-expanded={details}>
              {details ? 'Hide details' : 'Show details'}
            </button>
          )}
          <EmailThreadButton track={track} />
          <DocumentsButton track={track} />
          {canChat && <ChatButton count={unread} subject={track.reference} onClick={() => setChatting(true)} />}
        </span>
      </header>
      <p className="journey-message-wrap">
        <span className={`journey-message${track.yourAction ? ' journey-message-mine' : ''}`}>
          {/* Only ever an instruction from the server, never a bare step name; without one, say what the card is waiting on. */}
          {track.yourAction && track.actionLabel ? `Your action: ${track.actionLabel}` : track.message}
        </span>
      </p>
      {chatting && (
        <Modal
          title={`Conversation: ${track.reference} ${track.title}`}
          onClose={() => {
            setChatting(false);
            onChatClosed?.();
          }}
          wide
        >
          <CardChat track={track} />
        </Modal>
      )}
      <ol className="journey-steps">
        {toStages(track.steps).map((stage, index) =>
          stage.group ? (
            <li key={index} className="journey-stage">
              <span className="journey-stage-label">{stage.group}</span>
              <ol className="journey-stage-steps">
                {stage.steps.map((step) => (
                  <Step key={step.label} step={step} prId={track.prId} poId={track.poId} details={details} />
                ))}
              </ol>
            </li>
          ) : (
            <Step key={index} step={stage.steps[0]} prId={track.prId} poId={track.poId} details={details} />
          ),
        )}
      </ol>
    </article>
  );
}

type JourneyFilter = 'all' | 'mine' | 'completed';

/** A track whose every step is done. */
function isCompleted(track: JourneyTrack) {
  return track.steps.length > 0 && track.steps.every((s) => s.state === 'done');
}

/** Each open piece of the caller's work, step by step, and who it is waiting on. */
export function JourneyPath() {
  const { user } = useAuth();
  const { data, error, reload, refresh } = useApi(() => journeyApi.mine());
  // Someone else's step (an approval, a GRN, an emailed reply) shows here without a reload
  useLiveRefresh(() => refresh('Your work was updated'));
  // The cards' email unread counts follow the server: whenever the Mailbox counts change (mail read here or on the
  // Mailbox page, or new mail found by the 60-second check), the cards are read again.
  const { counts: mailCounts } = useMailCounts();
  const mailTotal = mailCounts?.total;
  // A document set by hand in the Mailbox recounts the cards' "Documents n/3" at once
  useEffect(() => {
    const onChange = () => void reload();
    window.addEventListener('pulse:documents-changed', onChange);
    return () => window.removeEventListener('pulse:documents-changed', onChange);
  }, [reload]);
  const seenMailTotal = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (mailTotal === undefined) return;
    if (seenMailTotal.current !== undefined && seenMailTotal.current !== mailTotal) void reload();
    seenMailTotal.current = mailTotal;
  }, [mailTotal, reload]);
  // A transient failure (503 or no answer) keeps the last counts quietly; the next 15 s tick tries again.
  const lastUnread = useRef<ChatUnread>({ prs: {}, rfqs: {} });
  const unread = useApi(() =>
    chatApi.unread().then(
      (counts) => (lastUnread.current = counts),
      (err) => {
        if (isTransientError(err)) return lastUnread.current;
        throw err;
      },
    ),
  );
  const reloadUnread = unread.reload;
  const refreshUnread = useCallback(() => void reloadUnread(), [reloadUnread]);

  // Each card's unread badge stays current: every 15 seconds, on focus, and whenever a conversation is read.
  useEffect(() => {
    const timer = window.setInterval(refreshUnread, 15_000);
    window.addEventListener('focus', refreshUnread);
    window.addEventListener(CHAT_READ_EVENT, refreshUnread);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshUnread);
      window.removeEventListener(CHAT_READ_EVENT, refreshUnread);
    };
  }, [refreshUnread]);

  const [filter, setFilter] = useState<JourneyFilter>('all');
  const tracks = data?.tracks ?? [];
  const shown = filter === 'mine' ? tracks.filter((t) => t.yourAction) : filter === 'completed' ? tracks.filter(isCompleted) : tracks;

  return (
    <Card title="Your journey">
      <ErrorBanner message={error} />
      {/* A failed count must not read as "nothing unread": say so, and keep the last badges shown. */}
      {unread.error && (
        <p className="muted small" role="status">
          Unread message counts could not be loaded ({unread.error}). Retrying every 15 seconds.
        </p>
      )}
      {data && !data.tracks.length && <Empty>Nothing in progress right now.</Empty>}
      {data && data.tracks.length > 0 && (
        <div className="stats stats-3 journey-stats" role="group" aria-label="Filter your journey">
          <Stat label="Total requests" value={data.tracks.length} icon="orders" onClick={() => setFilter('all')} pressed={filter === 'all'} />
          <Stat
            label="Pending your action"
            value={data.yourActions}
            icon="clock"
            attention={data.yourActions > 0}
            onClick={() => setFilter('mine')}
            pressed={filter === 'mine'}
          />
          <Stat label="Completed" value={data.tracks.filter(isCompleted).length} icon="award" onClick={() => setFilter('completed')} pressed={filter === 'completed'} />
        </div>
      )}
      {data && data.yourActions > 0 && (
        <p className="journey-summary">
          <strong>{data.yourActions}</strong> {data.yourActions === 1 ? 'item is' : 'items are'} waiting on you.
        </p>
      )}
      {data && data.tracks.length > 0 && !shown.length && <Empty>{filter === 'mine' ? 'No actions pending for you.' : 'Nothing completed yet.'}</Empty>}
      <div className="journeys">
        {shown.map((track) => (
          <TrackView key={track.id} track={track} withChat unread={cardUnread(track, unread.data, user?.role)} onChatClosed={refreshUnread} />
        ))}
      </div>
    </Card>
  );
}

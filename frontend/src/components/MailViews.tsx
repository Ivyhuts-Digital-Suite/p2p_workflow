import { openPreview } from './DocumentPreview';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { errorMessage } from '../api/client';
import { mailApi } from '../api/services';
import { useApi, useLiveRefresh } from '../hooks/useApi';
import type { MailCategory, MailDocumentType, MailMessage, MailSummary, RecordDocument, RecordDocuments } from '../types';
import { formatDateTime, formatMoney } from '../utils/format';
import { toast } from './overlays';
import { Empty, ErrorBanner } from './ui';

export const CATEGORY_LABEL: Record<MailCategory, string> = {
  RFQ_QUOTE: 'Quote',
  INVOICE: 'Invoice',
  DELIVERY: 'Delivery / GRN',
  QUERY: 'Query',
  SPAM: 'Spam',
  OTHER: 'Other',
};

export const DOCUMENT_LABEL: Record<MailDocumentType, string> = { PO: 'purchase order', GRN: 'GRN', INVOICE: 'final invoice' };
const DOCUMENT_CHIP: Record<MailDocumentType, string> = { PO: 'PO document', GRN: 'GRN document', INVOICE: 'Invoice document' };

export const SEND_LABEL: Record<string, string> = { QUEUED: 'Queued', SENDING: 'Sending', SENT: 'Sent', FAILED: 'Not sent', SKIPPED: 'Not emailed (test address)' };

export const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export const senderText = (m: Pick<MailSummary, 'from'>) => (m.from.name ? `${decodeEntities(m.from.name)} <${m.from.email}>` : m.from.email);

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', euro: '€', pound: '£', rupee: '₹' };

/**
 * Turns HTML entities into the characters they stand for (Gmail's previews arrive escaped: You&#39;ve, &amp;). The result
 * is plain text, rendered as text by React: no HTML is ever parsed or inserted. Unknown entities stay as written.
 */
export function decodeEntities(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** Saves an attachment to the computer. It is fetched with the sign-in token, never opened inside the app. */
export async function downloadAttachment(messageId: string, attachment: { id: string; filename: string }) {
  try {
    const blob = await mailApi.download(messageId, attachment.id);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = attachment.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    toast(`Download failed: ${errorMessage(err)}`, 'info');
  }
}

/** An email's previewable attachments in the in-app preview, opened at one of them */
function openMailFiles(messageId: string, attachments: { id: string; filename: string; mimeType: string }[], at: string) {
  const shown = attachments.filter((a) => canPreview(a.mimeType));
  openPreview(shown.map((a) => ({ name: a.filename, mimeType: a.mimeType, path: `/mail/${messageId}/attachments/${a.id}` })), shown.findIndex((a) => a.id === at));
}

/** Types the browser may show itself: images and PDFs. Anything else (Word, Excel, archives…) is only ever downloaded. */
const PREVIEWABLE = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const canPreview = (mimeType: string) => PREVIEWABLE.includes(mimeType.toLowerCase());

/**
 * Opens an image or PDF attachment in a new tab. It is fetched with the sign-in token like a download, and the
 * tab is opened first (before the fetch) so the browser does not treat it as a pop-up.
 */
export async function previewAttachment(messageId: string, attachment: { id: string; filename: string; mimeType: string }) {
  if (!canPreview(attachment.mimeType)) return downloadAttachment(messageId, attachment);
  const tab = window.open('', '_blank');
  try {
    const blob = await mailApi.download(messageId, attachment.id);
    const url = URL.createObjectURL(new Blob([blob], { type: attachment.mimeType.toLowerCase() }));
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else window.location.assign(url);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    tab?.close();
    toast(`Preview failed: ${errorMessage(err)}`, 'info');
  }
}

/** The badges on a message: its category, where it came from, and anything to be careful about. */
export function MailBadges({ message }: { message: MailSummary }) {
  return (
    <span className="mail-badges">
      {message.direction === 'OUT' ? (
        <span className={`mail-chip mail-chip-out${message.sendStatus === 'FAILED' ? ' mail-chip-warn' : ''}`}>
          Sent by Pulse Save{message.sendStatus && message.sendStatus !== 'SENT' ? `: ${SEND_LABEL[message.sendStatus]}` : ''}
        </span>
      ) : (
        <span className={`mail-chip mail-cat-${message.category.toLowerCase()}`} title={message.categorySource === 'gemini' ? 'Sorted by Gemini' : message.categorySource === 'manual' ? 'Set by a person' : message.categorySource === 'gmail' ? 'Gmail filed this as spam. Mark it "Not spam" in Gmail and it is sorted again here, or change its category here.' : 'Sorted by the built-in rules'}>
          {CATEGORY_LABEL[message.category]}
        </span>
      )}
      {message.direction === 'IN' && !message.senderVerified && (
        <span className="mail-chip mail-chip-warn" title="Gmail could not confirm this sender's address. Links from it are suggestions only.">
          Unverified sender
        </span>
      )}
      {message.paymentAlert && (
        <span className="mail-chip mail-chip-warn" title="An unverified sender mentions bank, account or payment details. Confirm by phone, on a number you already have, before paying or changing anything.">
          ⚠ Payment details
        </span>
      )}
      {message.direction === 'IN' && message.needsLinking && (
        <span className="mail-chip mail-chip-warn" title={message.needsLinkingReason ?? 'A document is attached, but no PO or PR number was found in the subject, body or attachment. Link it to its PO or PR.'}>
          Needs linking
        </span>
      )}
      {message.matchMethod === 'attachment' && (
        <span className="mail-chip mail-chip-link" title="The PO or PR number was read from the attached document">
          Matched via attachment
        </span>
      )}
      {message.document && message.document.type !== 'NONE' && (
        <span className="mail-chip mail-chip-doc" title={message.document.source === 'manual' ? 'Attached by a person' : 'Read from this email and attached to its purchase order'}>
          📄 {DOCUMENT_CHIP[message.document.type]}
        </span>
      )}
      {message.workflowAction && (
        <span className={`mail-chip ${message.workflowAction.result === 'APPLIED' ? 'mail-chip-doc' : 'mail-chip-warn'}`} title={message.workflowAction.detail}>
          {message.workflowAction.result === 'APPLIED' ? (message.workflowAction.kind === 'PR_REJECTION' || message.workflowAction.kind === 'PO_REJECTION' ? '✓ Rejected by email' : '✓ Approved by email') : 'Email reply not applied'}
        </span>
      )}
      {message.links.map((l) => (
        <span key={`${l.kind}:${l.id}`} className="mail-chip mail-chip-link">
          {l.label || l.kind}
        </span>
      ))}
      {message.attachmentCount > 0 && <span className="mail-chip">📎 {message.attachmentCount}</span>}
    </span>
  );
}

/** One message in full, as plain text. The actions appear only for those who may manage the mailbox. */
export function MessageBody({ message, children }: { message: MailMessage; children?: React.ReactNode }) {
  return (
    <article className="mail-message">
      <header className="mail-message-head">
        <div>
          <strong>{senderText(message)}</strong>
          <div className="muted small">
            To {message.to.map((a) => a.email).join(', ') || '(none)'}
            {message.cc.length > 0 && ` · Cc ${message.cc.map((a) => a.email).join(', ')}`}
          </div>
        </div>
        <span className="muted small">{formatDateTime(message.receivedAt)}</span>
      </header>
      <MailBadges message={message} />
      {message.workflowAction && <p className={message.workflowAction.result === 'APPLIED' ? 'muted small' : 'save-error small'}>{message.workflowAction.detail}</p>}
      {message.paymentAlert && (
        <div className="alert alert-warning small" role="alert">
          This sender could not be verified and the email mentions bank, account or payment details. Fraudsters use emails like this to
          redirect payments. Confirm by phone, on a number you already have for this vendor, before paying or changing any details.
        </div>
      )}
      {message.summary && (
        <p className="mail-summary">
          <span className="muted small">Summary (Gemini): </span>
          {decodeEntities(message.summary)}
        </p>
      )}
      {message.direction === 'OUT' && message.lastSendError && message.sendStatus !== 'SENT' && <p className="save-error small">Last send attempt failed ({message.lastSendError}). It is retried automatically.</p>}
      <pre className="mail-body">{decodeEntities(message.bodyText) || '(no text)'}</pre>
      {message.attachments.length > 0 && (
        <ul className="mail-attachments">
          {message.attachments.map((a) => (
            <li key={a.id}>
              <button type="button" className="btn btn-sm" onClick={() => void downloadAttachment(message.id, a)}>
                ⬇ {a.filename}
              </button>
              {canPreview(a.mimeType) && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => openMailFiles(message.id, message.attachments, a.id)}>
                  Preview
                </button>
              )}
              {a.driveUrl?.startsWith('https://drive.google.com/') && (
                <a className="btn btn-sm btn-ghost" href={a.driveUrl} target="_blank" rel="noopener noreferrer" title="Opens in Google Drive for people the folder is shared with">
                  Open in Drive
                </a>
              )}
              <span className="muted small">
                {a.mimeType} · {sizeText(a.size)}
                {a.savedToDrive && ' · Saved in Drive'}
                {a.driveSkipped === 'too_large' && ' · Too large for Drive, kept in Gmail'}
              </span>
            </li>
          ))}
        </ul>
      )}
      {children}
    </article>
  );
}

/**
 * The email thread behind one journey card: every Received and Sent email on its PR, RFQ or PO that the viewer may
 * see (the server applies the same Mailbox scope), newest first. Opening one shows it in full and marks it read.
 */
export function RecordEmails({ ids, onRead, focus }: { ids: { pr?: string; rfq?: string; po?: string }; onRead?: () => void; focus?: string }) {
  const { data, error, refresh } = useApi(() => mailApi.forRecord(ids), [ids.pr, ids.rfq, ids.po]);
  useLiveRefresh(() => refresh('New email in this thread'));
  // `focus` opens one email straight away, such as the reply that approved a requisition
  const [open, setOpen] = useState<string | null>(focus ?? null);
  // Read here since the list loaded: shown as read straight away
  const [read, setRead] = useState<Set<string>>(() => new Set());
  if (error) return <ErrorBanner message={error} />;
  if (!data) return <p className="muted">Loading emails…</p>;
  if (!data.length) return <Empty>No emails on this record yet.</Empty>;
  const ordered = [...data].sort((a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime());
  const received = data.filter((m) => m.direction === 'IN').length;
  const toggle = (m: MailMessage) => {
    const next = open === m.id ? null : m.id;
    setOpen(next);
    // Reading it here counts as reading it in the Mailbox.
    if (next && m.unread && !read.has(m.id))
      void mailApi.get(m.id).then(
        () => {
          setRead((r) => new Set(r).add(m.id));
          onRead?.();
        },
        () => {},
      );
  };
  return (
    <>
      <p className="muted small mail-record-summary">
        {data.length} {data.length === 1 ? 'email' : 'emails'} · {received} received · {data.length - received} sent · newest first
      </p>
      <ul className="mail-record-list">
        {ordered.map((m) => (
          <li key={m.id}>
            <button type="button" className={`mail-record-row${m.unread && !read.has(m.id) ? ' mail-row-unread' : ''}`} aria-expanded={open === m.id} onClick={() => toggle(m)}>
              <span className={`mail-record-dir ${m.direction === 'OUT' ? 'mail-dir-out' : 'mail-dir-in'}`}>{m.direction === 'OUT' ? 'Sent' : 'Received'}</span>
              <span className="mail-record-who">{m.direction === 'OUT' ? `To ${m.audienceLabel ?? m.to[0]?.email ?? ''}` : `From ${m.from.name ? decodeEntities(m.from.name) : m.from.email}`}</span>
              <span className="mail-record-subject">{decodeEntities(m.subject) || '(no subject)'}</span>
              {m.attachments.length > 0 && <span className="muted small">📎 {m.attachments.length}</span>}
              <span className="muted small">{formatDateTime(m.receivedAt)}</span>
            </button>
            {open === m.id && (
              <div className="mail-record-open">
                <h3 className="mail-record-title">{decodeEntities(m.subject) || '(no subject)'}</h3>
                <MessageBody message={m} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

const COLUMNS: { type: MailDocumentType; title: string }[] = [
  { type: 'PO', title: 'Purchase order' },
  { type: 'INVOICE', title: 'Final invoice' },
  { type: 'GRN', title: 'Goods receipt (GRN)' },
];

/** The match / flag banner at the top of a document: matched, or each thing that differs */
function CheckBanner({ check }: { check: RecordDocument['check'] }) {
  return (
    <span className="doc-check">
      {check.matched && <span className="mail-chip mail-chip-doc">✓ {check.matched}</span>}
      {check.flags.map((f) => (
        <span key={f} className="mail-chip mail-chip-warn">
          {f}
        </span>
      ))}
      {check.notes.map((n) => (
        <span key={n} className="muted small">
          {n}
        </span>
      ))}
    </span>
  );
}

function ocrLine(ocr: NonNullable<RecordDocument['ocr']>) {
  return [
    `${ocr.documentType} (${ocr.confidence})`,
    ocr.documentNumber && `No. ${ocr.documentNumber}`,
    ocr.documentDate,
    ocr.vendorName,
    typeof ocr.grandTotal === 'number' && formatMoney(ocr.grandTotal),
    ...ocr.referenceIds,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The file shown beside the review form: an image or PDF, fetched with the user's session */
function InlinePreview({ doc }: { doc: RecordDocument }) {
  const file = doc.attachments.find((a) => canPreview(a.mimeType));
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return;
    let live = true;
    let made: string | null = null;
    mailApi.download(doc.id, file.id).then(
      (blob) => {
        made = URL.createObjectURL(blob);
        if (live) setUrl(made);
      },
      () => undefined,
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [doc.id, file]);
  if (!file) return <p className="muted small">No preview for this file type: download it above.</p>;
  if (!url) return <p className="muted small">Loading preview…</p>;
  return file.mimeType === 'application/pdf' ? <iframe className="doc-preview" src={url} title={file.filename} /> : <img className="doc-preview" src={url} alt={file.filename} />;
}

/**
 * The PO's buyer reviews an emailed invoice: the file beside the fields OCR read (all editable) and the PO's open
 * lines. Accept creates the portal invoice from them; Reject needs a reason, which the vendor is emailed.
 */
function InvoiceReview({ doc, docs, onDone }: { doc: RecordDocument; docs: RecordDocuments; onDone: () => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const [number, setNumber] = useState(doc.ocr?.documentNumber ?? '');
  const [date, setDate] = useState(doc.ocr?.documentDate && doc.ocr.documentDate <= today ? doc.ocr.documentDate : today);
  const [total, setTotal] = useState(String(doc.ocr?.grandTotal ?? docs.purchaseOrder.billable));
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(docs.lines.map((l) => [l.id, String(l.open)])));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (body: Parameters<typeof mailApi.reviewInvoice>[1], done: string) => {
    setBusy(true);
    try {
      await mailApi.reviewInvoice(doc.id, body);
      toast(done);
      onDone();
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  const items = docs.lines.filter((l) => Number(qty[l.id]) > 0).map((l) => ({ poItemId: l.id, quantity: Number(qty[l.id]), unitPrice: l.unitPrice, taxRate: l.taxRate }));
  return (
    <div className="doc-review">
      <InlinePreview doc={doc} />
      <div className="form">
        <div className="grid-3">
          <label>
            Invoice number
            <input value={number} onChange={(e) => setNumber(e.target.value)} required />
          </label>
          <label>
            Invoice date
            <input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} required />
          </label>
          <label>
            Total as printed
            <input type="number" min="0" step="0.01" value={total} onChange={(e) => setTotal(e.target.value)} required />
          </label>
        </div>
        <table className="table table-compact">
          <thead>
            <tr>
              <th>Line</th>
              <th className="num">Qty billed</th>
              <th className="num">Rate</th>
              <th className="num">GST %</th>
            </tr>
          </thead>
          <tbody>
            {docs.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.title}</td>
                <td className="num">
                  <input className="narrow" type="number" min="0" max={l.open} value={qty[l.id] ?? ''} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })} aria-label={`Quantity billed for ${l.title}`} /> / {l.open} {l.uom}
                </td>
                <td className="num">{formatMoney(l.unitPrice)}</td>
                <td className="num">{l.taxRate}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mail-action-row">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy || !number.trim() || !items.length}
            onClick={() => void run({ decision: 'ACCEPT', invoiceNumber: number.trim(), invoiceDate: new Date(date).toISOString(), claimedTotal: Number(total) || 0, items }, `${number}: accepted, the invoice is in the portal for the 3-way match`)}
          >
            Accept invoice
          </button>
          <input className="input input-sm" placeholder="Reason, to reject" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason for rejecting" />
          <button type="button" className="btn btn-sm btn-danger" disabled={busy || reason.trim().length < 3} onClick={() => void run({ decision: 'REJECT', reason: reason.trim() }, 'Rejected: the vendor is emailed the reason')}>
            Reject
          </button>
        </div>
      </div>
    </div>
  );
}

function DocumentCard({ doc, docs, onReviewed, open, onToggle, heading }: { doc: RecordDocument; docs: RecordDocuments; onReviewed: () => void; open?: boolean; onToggle?: () => void; heading?: string }) {
  return (
    <li className="doc-card">
      {/* An emailed PO sits beside the portal PO as a reference copy: it never replaces it */}
      {heading && <strong className="small">{heading}</strong>}
      {/* When the banner's flags already say what differs, the chip only says it was not accepted on its own */}
      {doc.autoCheck && <span className="mail-chip mail-chip-warn">{doc.check.flags.length ? 'Not matched — please review on your own' : doc.autoCheck}</span>}
      <CheckBanner check={doc.check} />
      <span className="small">
        <strong>{decodeEntities(doc.subject) || '(no subject)'}</strong>
      </span>
      <span className="muted small">
        From {doc.from.name ? decodeEntities(doc.from.name) : doc.from.email} · {formatDateTime(doc.receivedAt)}
        {doc.source === 'manual' && ' · attached by hand'}
        {doc.copies && doc.copies > 1 && ` · emailed ${doc.copies} times (shown once)`}
      </span>
      {doc.ocr && <span className="muted small">Read by OCR: {ocrLine(doc.ocr)}</span>}
      {doc.attachments.map((a) => (
        <span key={a.id} className="doc-file">
          <button type="button" className="btn btn-sm" onClick={() => void (canPreview(a.mimeType) ? openMailFiles(doc.id, doc.attachments, a.id) : downloadAttachment(doc.id, a))}>
            {canPreview(a.mimeType) ? '👁' : '⬇'} {a.filename}
          </button>
          {/* A previewable file can also be saved straight away */}
          {canPreview(a.mimeType) && (
            <button type="button" className="btn btn-sm" onClick={() => void downloadAttachment(doc.id, a)} title={`Download ${a.filename}`} aria-label={`Download ${a.filename}`}>
              ⬇
            </button>
          )}
          <span className="muted small">{sizeText(a.size)}</span>
        </span>
      ))}
      {doc.review && (
        <span className="small">{doc.review.decision === 'ACCEPTED' ? `✓ Reviewed via platform · ${formatDateTime(doc.review.at)}` : `Rejected${doc.review.reason ? `: ${doc.review.reason}` : ''} · ${formatDateTime(doc.review.at)}`}</span>
      )}
      {doc.type === 'INVOICE' && !doc.review && !doc.canReview && <span className="muted small">Awaiting review by the PO&apos;s buyer</span>}
      {/* The review form opens on demand, widening the column so its fields and lines have room */}
      {doc.canReview && (
        <button type="button" className="btn btn-sm" aria-expanded={!!open} onClick={onToggle}>
          {open ? 'Hide details' : 'Review details'}
        </button>
      )}
      {doc.canReview && open && <InvoiceReview doc={doc} docs={docs} onDone={onReviewed} />}
    </li>
  );
}

/**
 * The PO, GRN and final invoice documents read from email for one order, side by side, with Finance's flag. Finance
 * marks them verified here once they agree.
 */
export function DocumentsPanel({ ids, canVerify, onVerified, onReviewed }: { ids: { po?: string; pr?: string }; canVerify?: boolean; onVerified?: () => void; onReviewed?: () => void }) {
  const { data, error, loading, reload } = useApi(() => mailApi.documents(ids), [ids.po, ids.pr]);
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  // The emailed invoice whose review form is open
  const [reviewing, setReviewing] = useState<string | null>(null);
  const { hasRole } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  if (error) return <ErrorBanner message={error} />;
  if (loading && !data) return <p className="muted">Loading documents…</p>;
  if (!data) return <Empty>No purchase order on this record yet, so no documents.</Empty>;
  const docs: RecordDocuments = data;
  const verify = async () => {
    setBusy(true);
    try {
      await mailApi.verifyDocuments(docs.purchaseOrder.id, remarks.trim() || undefined);
      toast(`${docs.purchaseOrder.poNumber}: documents verified.`);
      void reload();
      onVerified?.();
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  // The records themselves, whichever way they arrived: the PO, its GRNs and its portal invoices
  const portalLine = (type: MailDocumentType) =>
    type === 'PO'
      ? `${docs.purchaseOrder.poNumber} · ${docs.purchaseOrder.vendor} · ${formatMoney(docs.purchaseOrder.grandTotal)}`
      : type === 'GRN'
        ? docs.portal.grns.join(', ')
        : docs.portal.invoices.map((i) => `${i.number} · ${formatMoney(i.total)} · ${i.status.toLowerCase()}${i.fromEmail ? ' (from email)' : ''}`).join('; ');
  const portalHas = (type: MailDocumentType) => (type === 'PO' ? true : type === 'GRN' ? docs.portal.grns.length > 0 : docs.portal.invoices.length > 0);
  return (
    <div className="doc-panel">
      <p className="small">
        {docs.review.verifiedAt ? (
          <span className="mail-chip mail-chip-doc">✓ Verified by Finance {formatDateTime(docs.review.verifiedAt)}</span>
        ) : docs.review.readyAt ? (
          <span className="mail-chip mail-chip-warn">Flagged for Finance to verify · {formatDateTime(docs.review.readyAt)}</span>
        ) : (
          <span className="muted">Waiting for {COLUMNS.filter((c) => !docs[c.type].length && !portalHas(c.type)).map((c) => c.title.toLowerCase()).join(', ')}. Email it with the system address in CC.</span>
        )}
        {docs.review.remarks && <span className="muted"> · {docs.review.remarks}</span>}
      </p>
      <div className={`doc-columns${docs.INVOICE.some((d) => d.id === reviewing) ? ' doc-columns-wide' : ''}`}>
        {COLUMNS.map((c) => (
          <section key={c.type} className="doc-column">
            <h4>
              {c.title} {docs[c.type].length > 0 || portalHas(c.type) ? '✓' : ''}
            </h4>
            {portalLine(c.type) && <p className="muted small">In the portal: {portalLine(c.type)}</p>}
            {/* A portal GRN's own files (signed GRN, delivery challan), for Finance to open or download */}
            {c.type === 'GRN' &&
              docs.portal.grnFiles?.map((g) =>
                g.files.map((f) => (
                  <p key={f._id} className="small">
                    <button type="button" className="btn btn-sm" onClick={() => openPreview(docs.portal.grnFiles!.flatMap((x) => x.files.map((y) => ({ name: y.name, mimeType: y.mimeType, path: `/grn/${x.grnId}/files/${y._id}` }))), docs.portal.grnFiles!.flatMap((x) => x.files).findIndex((y) => y._id === f._id))} title="Preview">
                      ⬇ {f.name}
                    </button>{' '}
                    <span className="muted">{g.grnNumber}</span>
                  </p>
                )),
              )}
            {docs[c.type].length ? (
              <ul className="doc-list">
                {docs[c.type].map((d) => (
                  <DocumentCard
                    heading={c.type === 'PO' ? 'PO received via email' : undefined}
                    key={d.id}
                    doc={d}
                    docs={docs}
                    open={reviewing === d.id}
                    onToggle={() => setReviewing(reviewing === d.id ? null : d.id)}
                    onReviewed={() => {
                      setReviewing(null);
                      void reload();
                      onReviewed?.();
                    }}
                  />
                ))}
              </ul>
            ) : portalHas(c.type) ? null : (
              <p className="muted small">
                Not received yet.{' '}
                {/* When the email CC was missed: the same GRN / invoice recording form as in the portal, same rules */}
                {((c.type === 'GRN' && hasRole('STORE')) || (c.type === 'INVOICE' && hasRole('FINANCE'))) && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      const to = `/purchase-orders?focus=${docs.purchaseOrder.id}&record=${c.type === 'GRN' ? 'grn' : 'invoice'}`;
                      // Already on the PO page: replace the review URL so its modal closes and the form opens
                      navigate(to, { replace: location.pathname === '/purchase-orders' });
                    }}
                  >
                    Upload / Record manually
                  </button>
                )}
              </p>
            )}
          </section>
        ))}
      </div>
      {canVerify && docs.review.readyAt && !docs.review.verifiedAt && (
        <div className="mail-action-row">
          <input className="input input-sm" placeholder="Remarks (optional)" value={remarks} onChange={(e) => setRemarks(e.target.value)} aria-label="Verification remarks" />
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void verify()}>
            Mark verified
          </button>
        </div>
      )}
    </div>
  );
}

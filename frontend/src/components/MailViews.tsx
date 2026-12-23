import { useState } from 'react';
import { errorMessage } from '../api/client';
import { mailApi } from '../api/services';
import { useApi } from '../hooks/useApi';
import type { MailCategory, MailMessage, MailSummary } from '../types';
import { formatDateTime } from '../utils/format';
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

export const SEND_LABEL: Record<string, string> = { QUEUED: 'Queued', SENDING: 'Sending', SENT: 'Sent', FAILED: 'Not sent' };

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
        <span className={`mail-chip mail-cat-${message.category.toLowerCase()}`} title={message.categorySource === 'gemini' ? 'Sorted by Gemini' : message.categorySource === 'manual' ? 'Set by a person' : 'Sorted by the built-in rules'}>
          {CATEGORY_LABEL[message.category]}
        </span>
      )}
      {message.direction === 'IN' && !message.senderVerified && (
        <span className="mail-chip mail-chip-warn" title="Gmail could not confirm this sender's address. Links from it are suggestions only.">
          Unverified sender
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
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => void previewAttachment(message.id, a)}>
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
 * see (the server applies the same Mailbox scope), oldest first. Opening one shows it in full and marks it read.
 */
export function RecordEmails({ ids, onRead }: { ids: { pr?: string; rfq?: string; po?: string }; onRead?: () => void }) {
  const { data, error } = useApi(() => mailApi.forRecord(ids), [ids.pr, ids.rfq, ids.po]);
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <ErrorBanner message={error} />;
  if (!data) return <p className="muted">Loading emails…</p>;
  if (!data.length) return <Empty>No emails on this record yet.</Empty>;
  const ordered = [...data].sort((a, b) => new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime());
  const received = data.filter((m) => m.direction === 'IN').length;
  const toggle = (m: MailMessage) => {
    const next = open === m.id ? null : m.id;
    setOpen(next);
    // Reading it here counts as reading it in the Mailbox.
    if (next && m.unread) void mailApi.get(m.id).then(() => onRead?.(), () => {});
  };
  return (
    <>
      <p className="muted small mail-record-summary">
        {data.length} {data.length === 1 ? 'email' : 'emails'} · {received} received · {data.length - received} sent · oldest first
      </p>
      <ul className="mail-record-list">
        {ordered.map((m) => (
          <li key={m.id}>
            <button type="button" className={`mail-record-row${m.unread ? ' mail-row-unread' : ''}`} aria-expanded={open === m.id} onClick={() => toggle(m)}>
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

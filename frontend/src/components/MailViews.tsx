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

export const senderText = (m: Pick<MailSummary, 'from'>) => (m.from.name ? `${m.from.name} <${m.from.email}>` : m.from.email);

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
          {message.summary}
        </p>
      )}
      {message.direction === 'OUT' && message.lastSendError && message.sendStatus !== 'SENT' && <p className="save-error small">Last send attempt failed ({message.lastSendError}). It is retried automatically.</p>}
      <pre className="mail-body">{message.bodyText || '(no text)'}</pre>
      {message.attachments.length > 0 && (
        <ul className="mail-attachments">
          {message.attachments.map((a) => (
            <li key={a.id}>
              <button type="button" className="btn btn-sm" onClick={() => void downloadAttachment(message.id, a)}>
                ⬇ {a.filename}
              </button>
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

/** The emails linked to one journey card, newest first. */
export function RecordEmails({ ids }: { ids: { pr?: string; rfq?: string; po?: string } }) {
  const { data, error } = useApi(() => mailApi.forRecord(ids), [ids.pr, ids.rfq, ids.po]);
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <ErrorBanner message={error} />;
  if (!data) return <p className="muted">Loading emails…</p>;
  if (!data.length) return <Empty>No emails on this record yet.</Empty>;
  return (
    <ul className="mail-record-list">
      {data.map((m) => (
        <li key={m.id}>
          <button type="button" className="mail-record-row" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>
            <span className="mail-record-dir">{m.direction === 'OUT' ? `→ ${m.audienceLabel ?? m.to[0]?.email ?? ''}` : `← ${m.from.name ?? m.from.email}`}</span>
            <span className="mail-record-subject">{m.subject || '(no subject)'}</span>
            <span className="muted small">{formatDateTime(m.receivedAt)}</span>
          </button>
          {open === m.id && <MessageBody message={m} />}
        </li>
      ))}
    </ul>
  );
}

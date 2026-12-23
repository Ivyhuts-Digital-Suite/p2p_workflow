import { useEffect, useState } from 'react';
import { errorMessage } from '../api/client';
import { mailApi } from '../api/services';
import { useAuth } from '../context/AuthContext';
import type { ComposeKind, ComposePreview, OutboundStatus, RecentSentEmail, Role, User } from '../types';
import { Modal, toast } from './overlays';

/**
 * Workflow email in the browser: whether actions send it (so buttons can say "& Email Vendor"), the send
 * dialog shown before a vendor-facing action, and the confirmation after an action of what was sent.
 */

const OFF: OutboundStatus = { enabled: false, from: null };
const STALE_MS = 5 * 60_000;
let cached: { value: OutboundStatus; at: number } | null = null;
let pending: Promise<OutboundStatus> | null = null;

function loadStatus(): Promise<OutboundStatus> {
  if (cached && Date.now() - cached.at < STALE_MS) return Promise.resolve(cached.value);
  pending ??= mailApi
    .outboundStatus()
    .catch(() => OFF)
    .then((value) => {
      cached = { value, at: Date.now() };
      pending = null;
      return value;
    });
  return pending;
}

/** Whether actions send email now. Off for vendors, and until the first answer arrives. */
export function useOutboundEmail(): OutboundStatus {
  const { user } = useAuth();
  const staff = !!user && user.role !== 'VENDOR';
  const [status, setStatus] = useState<OutboundStatus>(staff && cached ? cached.value : OFF);
  useEffect(() => {
    if (!staff) return;
    let live = true;
    void loadStatus().then((value) => live && setStatus(value));
    return () => {
      live = false;
    };
  }, [staff]);
  return staff ? status : OFF;
}

/** The button label: the combined one ("Issue & Email Vendor") only while email is on. */
export const emailLabel = (status: OutboundStatus, plain: string, combined: string) => (status.enabled ? combined : plain);

const SHORT_ROLE: Record<Role, string> = { REQUESTER: 'Requester', HOD: 'HOD', PROCUREMENT: 'Procurement', STORE: 'Store', FINANCE: 'Finance', AUDITOR: 'Auditor', VENDOR: 'Vendor', ADMIN: 'Admin' };

/** "Pulse Save, for Priya · Procurement": the shared inbox sends it, on this person's behalf */
const onBehalf = (fromName: string, user: Pick<User, 'name' | 'role'>) => `${fromName}, for ${user.name} · ${SHORT_ROLE[user.role]}`;

const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

// ---- The send dialog -------------------------------------------------------------------------------------

interface DialogRequest {
  kind: ComposeKind;
  id: string;
  title: string;
  confirmLabel: string;
  /** Goods receipt only: the photos about to be uploaded with it */
  photos?: { count: number; bytes: number };
  user: Pick<User, 'name' | 'role'>;
  status: OutboundStatus;
  resolve: (keys: string[] | null) => void;
}

let request: DialogRequest | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/**
 * Before a vendor-facing action: who the email goes to, from which address, and which files go with it.
 * Resolves to the chosen attachment keys, or null if the person cancels (the action should not run then).
 * With email off it resolves at once to no attachments, so the action runs as before.
 */
export function confirmVendorEmail(opts: Omit<DialogRequest, 'resolve'>): Promise<string[] | null> {
  if (!opts.status.enabled) return Promise.resolve([]);
  return new Promise((resolve) => {
    request = { ...opts, resolve };
    changed();
  });
}

/** Mounted once, next to the other overlays. */
export function EmailDialogHost() {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((v) => v + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  // Its own layer: it can open on top of another dialog (the Create RFQ or GRN form)
  return request ? (
    <div className="email-dialog-layer">
      <SendDialog key={`${request.kind}:${request.id}`} request={request} />
    </div>
  ) : null;
}

function SendDialog({ request: current }: { request: DialogRequest }) {
  const [preview, setPreview] = useState<ComposePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());

  useEffect(() => {
    let live = true;
    mailApi
      .outboundPreview(current.kind, current.id)
      .then((p) => {
        if (!live) return;
        const attachables = p.attachables.filter((a) => a.key !== 'grn:photos' || (current.photos?.count ?? 0) > 0);
        setPreview({ ...p, attachables });
        setChosen(new Set(attachables.filter((a) => a.selected).map((a) => a.key)));
      })
      .catch((err) => live && setError(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [current]);

  const close = (keys: string[] | null) => {
    request = null;
    current.resolve(keys);
    changed();
  };

  const sizeOf = (key: string, size: number) => (key === 'grn:photos' ? current.photos?.bytes ?? 0 : size);
  const total = preview?.attachables.filter((a) => chosen.has(a.key)).reduce((n, a) => n + sizeOf(a.key, a.size), 0) ?? 0;
  const tooBig = !!preview && total > preview.maxBytes;
  const recipients = preview?.recipients ?? [];
  const from = current.status.from;
  const toggle = (key: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <Modal title={current.title} onClose={() => close(null)} wide>
      <div className="send-email">
        {error && (
          <div className="alert alert-warning" role="status">
            <span>The email preview could not be loaded ({error}). The action still sends its usual email, without attachments.</span>
          </div>
        )}
        <dl className="send-email-meta">
          <dt>From</dt>
          <dd>
            {from?.email ?? 'the shared mailbox'} <span className="muted">({onBehalf(from?.name ?? 'Pulse Save', current.user)})</span>
          </dd>
          <dt>To</dt>
          <dd>
            {!preview && !error && <span className="muted">Loading…</span>}
            {preview && !recipients.length && <span className="muted">No vendor email address on file: nothing will be sent.</span>}
            {recipients.slice(0, 6).map((r) => (
              <div key={r.email}>
                {r.email} <span className="muted">({r.label})</span>
              </div>
            ))}
            {recipients.length > 6 && <div className="muted">and {recipients.length - 6} more, each in their own email</div>}
          </dd>
          {preview && (
            <>
              <dt>Subject</dt>
              <dd>{preview.subject}</dd>
            </>
          )}
        </dl>
        {current.kind === 'rfq' && recipients.length > 1 && <p className="muted small">Each vendor gets their own email and never sees the others.</p>}

        {!!preview?.attachables.length && (
          <fieldset className="send-email-files">
            <legend>Attachments</legend>
            {preview.attachables.map((a) => (
              <label key={a.key} className="send-email-file">
                <input type="checkbox" checked={chosen.has(a.key)} onChange={() => toggle(a.key)} />
                <span className="send-email-file-name">
                  {a.key === 'grn:photos' ? `Photos taken at receipt (${current.photos?.count ?? 0})` : a.name}
                  {a.source === 'generated' && <span className="send-email-tag">PDF made from the record</span>}
                  {a.detail && <span className="muted small"> · from “{a.detail}”</span>}
                </span>
                <span className="muted small">{sizeText(sizeOf(a.key, a.size))}</span>
              </label>
            ))}
            <p className={`small ${tooBig ? 'send-email-over' : 'muted'}`}>
              {sizeText(total)} of {sizeText(preview.maxBytes)} allowed{tooBig ? ': untick some files to send' : ''}
            </p>
          </fieldset>
        )}

        <div className="form-footer">
          <div className="spacer" />
          <button type="button" className="btn btn-ghost" onClick={() => close(null)}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={(!preview && !error) || tooBig} onClick={() => close(preview ? [...chosen] : [])}>
            {current.confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---- The confirmation after an action ---------------------------------------------------------------------

const reported = new Set<string>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "the vendor" → "Vendor", "the Store" → "Store" */
const audienceText = (label: string | null, audience: RecentSentEmail['audience']) => {
  const text = (label ?? (audience === 'VENDOR' ? 'vendor' : 'team')).replace(/^the\s+/i, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function recipientsText(emails: RecentSentEmail[]) {
  const groups = new Map<string, string[]>();
  for (const e of emails) {
    const key = audienceText(e.audienceLabel, e.audience);
    groups.set(key, [...(groups.get(key) ?? []), ...e.to.map((t) => t.email)]);
  }
  return [...groups.entries()]
    .map(([label, list]) => {
      const unique = [...new Set(list)];
      const shown = unique.slice(0, 3).join(', ');
      return `${shown}${unique.length > 3 ? ` and ${unique.length - 3} more` : ''} (${label}${unique.length > 1 && label === 'Vendor' ? 's' : ''})`;
    })
    .join('; ');
}

/**
 * After an action that emails: waits briefly for its emails to go, then says what was sent, from where and to whom.
 * Never throws, and says nothing when email is off or the action sent nothing.
 */
export async function reportSentEmails(kind: ComposeKind | 'requisition', id: string, user: Pick<User, 'name' | 'role'>, status: OutboundStatus) {
  if (!status.enabled || !id) return;
  try {
    let fresh: RecentSentEmail[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      await sleep(attempt === 0 ? 1200 : 2000);
      const items = await mailApi.outboundRecent(kind, id);
      fresh = items.filter((e) => !reported.has(e.id));
      if (fresh.length && fresh.every((e) => e.sendStatus === 'SENT' || e.sendStatus === 'FAILED')) break;
    }
    if (!fresh.length) return;
    fresh.forEach((e) => reported.add(e.id));
    const from = `${fresh[0].from || status.from?.email || 'the shared mailbox'} (${onBehalf(status.from?.name ?? 'Pulse Save', user)})`;
    const sent = fresh.filter((e) => e.sendStatus === 'SENT');
    const waiting = fresh.filter((e) => e.sendStatus !== 'SENT');
    const files = [...new Set(sent.flatMap((e) => e.attachments))];
    if (sent.length) toast(`Email sent: From ${from} → To ${recipientsText(sent)}${files.length ? ` · Attached: ${files.join(', ')}` : ''}`, 'success', 9000);
    if (waiting.length) toast(`Email queued, it will be retried: From ${from} → To ${recipientsText(waiting)}`, 'info', 9000);
  } catch {
    /* the confirmation is a courtesy: the action itself has already succeeded */
  }
}

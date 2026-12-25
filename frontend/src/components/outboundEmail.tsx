import { useEffect, useState } from 'react';
import { errorMessage } from '../api/client';
import { mailApi } from '../api/services';
import { useAuth } from '../context/AuthContext';
import type { ComposeKind, ComposePreview, OutboundStatus, RecentSentEmail, Role, User } from '../types';
import { Modal, toast } from './overlays';
import { FilePicker } from './Files';
import { openPreview } from './DocumentPreview';
import { filesApi } from '../api/services';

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
  /** Payment release: where an optional payment receipt (UTR slip, bank advice) is uploaded before it is attached */
  receiptUpload?: string;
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
/** Where an attachment can be opened before sending: the PO's PDF, or a file from an email; none for photos not yet saved */
function previewPath(key: string, current: { kind: ComposeKind; id: string }): string | null {
  if (key === 'pdf:po' && (current.kind === 'purchaseOrder' || current.kind === 'goodsReceipt')) return `/purchase-orders/${current.id}/pdf`;
  const mail = /^mail:([a-f0-9]{24}):([a-f0-9]{24})$/.exec(key);
  return mail ? `/mail/${mail[1]}/attachments/${mail[2]}` : null;
}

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
  const [receipts, setReceipts] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);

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
  const total = (preview?.attachables.filter((a) => chosen.has(a.key)).reduce((n, a) => n + sizeOf(a.key, a.size), 0) ?? 0) + receipts.reduce((n, f) => n + f.size, 0);
  // The receipts are uploaded to the payment first, then sent with the email as its own files
  const confirm = async () => {
    const keys = preview ? [...chosen] : [];
    if (receipts.length && current.receiptUpload) {
      setUploading(true);
      try {
        for (const file of receipts) {
          const saved = await filesApi.upload<{ files: { _id: string }[] }>(current.receiptUpload, file);
          const stored = saved.files.at(-1);
          if (stored) keys.push(`payfile:${current.id}:${stored._id}`);
        }
      } catch (err) {
        setUploading(false);
        setError(`The receipt could not be uploaded: ${errorMessage(err)}`);
        return;
      }
    }
    close(keys);
  };
  const previewables = (preview?.attachables ?? []).filter((a) => previewPath(a.key, current));
  const showAttachment = (key: string) =>
    openPreview(
      previewables.map((a) => ({ name: a.name, mimeType: a.mimeType, path: previewPath(a.key, current)! })),
      previewables.findIndex((a) => a.key === key),
    );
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

        {!!preview && (preview.attachables.length > 0 || !!current.receiptUpload) && (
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
                <span className="send-email-file-side">
                  <span className="muted small">{sizeText(sizeOf(a.key, a.size))}</span>
                  {previewPath(a.key, current) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="Preview it before sending"
                      onClick={(e) => {
                        // Inside the label: opening it must not tick or untick the file
                        e.preventDefault();
                        e.stopPropagation();
                        showAttachment(a.key);
                      }}
                    >
                      Preview
                    </button>
                  )}
                </span>
              </label>
            ))}
            {current.receiptUpload && (
              <div className="send-email-receipt">
                <span className="small">Payment receipt (optional): UTR slip or bank advice, PDF or image</span>
                <FilePicker files={receipts} onChange={setReceipts} multiple disabled={uploading} label="Browse / Attach payment receipt" />
                {receipts.map((f, i) => (
                  <span key={`${f.name}-${f.size}`} className="send-email-file-side">
                    <span className="muted small">{f.name} · {sizeText(f.size)}</span>
                    <button type="button" className="btn btn-sm" onClick={() => openPreview(receipts.map((r) => ({ name: r.name, mimeType: r.type, file: r })), i)}>
                      Preview
                    </button>
                  </span>
                ))}
              </div>
            )}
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
          <button type="button" className="btn btn-primary" disabled={(!preview && !error) || tooBig || uploading} onClick={() => void confirm()}>
            {current.confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

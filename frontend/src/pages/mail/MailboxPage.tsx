import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage, isTransientError } from '../../api/client';
import { mailApi } from '../../api/services';
import { CATEGORY_LABEL, MailBadges, MessageBody, senderText } from '../../components/MailViews';
import { toast } from '../../components/overlays';
import { Card, Empty, ErrorBanner, Page } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import type { MailCategory, MailList, MailMessage } from '../../types';
import { formatDateTime } from '../../utils/format';

/** The list refreshes (and asks the server to sync) this often while the page is open and visible. */
const POLL_MS = 60_000;
const CATEGORIES = Object.keys(CATEGORY_LABEL) as MailCategory[];

interface Filters {
  q: string;
  direction: '' | 'IN' | 'OUT';
  category: '' | MailCategory;
  status: '' | 'NEW' | 'REVIEWED' | 'DISMISSED' | 'ALL';
  unread: boolean;
  unlinked: boolean;
  attachments: boolean;
  unverified: boolean;
  from: string;
  to: string;
}
const NO_FILTERS: Filters = { q: '', direction: '', category: '', status: '', unread: false, unlinked: false, attachments: false, unverified: false, from: '', to: '' };

function toParams(f: Filters, page: number, sync: boolean): Record<string, string> {
  const p: Record<string, string> = { page: String(page) };
  if (sync) p.sync = '1';
  if (f.q.trim()) p.q = f.q.trim();
  if (f.direction) p.direction = f.direction;
  if (f.category) p.category = f.category;
  if (f.status) p.status = f.status;
  if (f.unread) p.unread = '1';
  if (f.unlinked) p.linked = 'no';
  if (f.attachments) p.attachments = '1';
  if (f.unverified) p.unverified = '1';
  if (f.from) p.from = f.from;
  if (f.to) p.to = f.to;
  return p;
}

/** The actions on the selected message, for Procurement, Finance and the Admin. */
function MessageActions({ message, onChange }: { message: MailMessage; onChange: (m: MailMessage) => void }) {
  const [busy, setBusy] = useState(false);
  const [number, setNumber] = useState('');
  const run = async (work: () => Promise<MailMessage>, done?: string) => {
    setBusy(true);
    try {
      onChange(await work());
      if (done) toast(done);
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mail-actions">
      {message.links.length > 0 && (
        <div className="mail-action-row">
          <span className="muted small">Linked to:</span>
          {message.links.map((l) => (
            <span key={`${l.kind}:${l.id}`} className="mail-chip mail-chip-link">
              {l.label || l.kind}
              <button type="button" className="mail-chip-x" disabled={busy} aria-label={`Unlink ${l.label}`} onClick={() => void run(() => mailApi.unlink(message.id, l.kind), 'Link removed.')}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {message.suggestions.length > 0 && (
        <div className="mail-action-row">
          <span className="muted small">Suggested:</span>
          {message.suggestions.map((s) => (
            <button
              key={`${s.kind}:${s.id}`}
              type="button"
              className="btn btn-sm"
              disabled={busy}
              title={s.source === 'gemini' ? 'Suggested by Gemini' : s.source === 'sender' ? "From the sender's address (not verified)" : 'Found in the email'}
              onClick={() => void run(() => mailApi.link(message.id, s.kind, s.id), `Linked to ${s.label}.`)}
            >
              Link {s.label}
            </button>
          ))}
        </div>
      )}
      <form
        className="mail-action-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (number.trim()) void run(() => mailApi.linkNumber(message.id, number.trim()), `Linked to ${number.trim().toUpperCase()}.`).then(() => setNumber(''));
        }}
      >
        <input className="input input-sm" placeholder="Link to PO-2026-00005, RFQ-…, PR-…" value={number} onChange={(e) => setNumber(e.target.value)} aria-label="Document number to link" />
        <button className="btn btn-sm" disabled={busy || !number.trim()}>
          Link
        </button>
      </form>
      <div className="mail-action-row">
        {message.direction === 'IN' && (
          <>
            <label className="small">
              Category{' '}
              <select className="input input-sm" value={message.category} disabled={busy} onChange={(e) => void run(() => mailApi.setCategory(message.id, e.target.value as MailCategory), 'Category changed.')}>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {CATEGORY_LABEL[c]}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => mailApi.reclassify(message.id), 'Sorted again.')}>
              Re-classify
            </button>
          </>
        )}
        {message.status !== 'REVIEWED' && (
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void run(() => mailApi.setStatus(message.id, 'REVIEWED'), 'Marked as reviewed.')}>
            Mark reviewed
          </button>
        )}
        {message.status !== 'DISMISSED' && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => mailApi.setStatus(message.id, 'DISMISSED'), 'Dismissed.')}>
            Dismiss
          </button>
        )}
        {message.status !== 'NEW' && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => mailApi.setStatus(message.id, 'NEW'), 'Reopened.')}>
            Reopen
          </button>
        )}
      </div>
      {message.attachments.some((a) => !a.savedToDrive && a.driveSkipped !== 'too_large') && (
        <div className="mail-action-row">
          {message.attachments
            .filter((a) => !a.savedToDrive && a.driveSkipped !== 'too_large')
            .map((a) => (
              <button key={a.id} type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => mailApi.saveToDrive(message.id, a.id), `${a.filename} saved to Drive.`)}>
                Save {a.filename} to Drive
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

/** The selected message with the rest of its thread above it, oldest first. */
function ThreadView({ id, canManage, onChanged }: { id: string; canManage: boolean; onChanged: () => void }) {
  const [messages, setMessages] = useState<MailMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string>(id);

  useEffect(() => {
    let live = true;
    setMessages(null);
    setError(null);
    setExpanded(id);
    mailApi
      .get(id)
      .then(async (message) => {
        const thread = message.threadId ? await mailApi.thread(message.threadId).catch(() => [message]) : [message];
        if (live) setMessages(thread.some((m) => m.id === id) ? thread : [...thread, message]);
      })
      .catch((err) => live && setError(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [id]);

  if (error) return <ErrorBanner message={error} />;
  if (!messages) return <p className="muted">Loading…</p>;
  const selected = messages.find((m) => m.id === id) ?? messages[messages.length - 1];
  return (
    <div className="mail-thread">
      <h2 className="mail-thread-subject">{selected.subject || '(no subject)'}</h2>
      {messages.length > 1 && <p className="muted small">{messages.length} messages in this conversation</p>}
      {messages.map((m) =>
        m.id === expanded ? (
          <MessageBody key={m.id} message={m}>
            {canManage && (
              <MessageActions
                message={m}
                onChange={(updated) => {
                  setMessages((all) => all?.map((x) => (x.id === updated.id ? updated : x)) ?? null);
                  onChanged();
                }}
              />
            )}
          </MessageBody>
        ) : (
          <button key={m.id} type="button" className="mail-collapsed" onClick={() => setExpanded(m.id)}>
            <strong>{m.direction === 'OUT' ? 'Pulse Save' : m.from.name ?? m.from.email}</strong>
            <span className="muted small">{m.snippet}</span>
            <span className="muted small">{formatDateTime(m.receivedAt)}</span>
          </button>
        ),
      )}
    </div>
  );
}

export function MailboxPage() {
  const { user } = useAuth();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [draft, setDraft] = useState(NO_FILTERS.q);
  const [page, setPage] = useState(1);
  const [list, setList] = useState<MailList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const latest = useRef(0);

  const load = useCallback(
    async (sync: boolean) => {
      const ticket = ++latest.current;
      try {
        const result = await mailApi.list(toParams(filters, page, sync));
        if (ticket === latest.current) {
          setList(result);
          setError(null);
        }
      } catch (err) {
        // A passing outage keeps the list on screen; the next refresh tries again.
        if (ticket === latest.current && !isTransientError(err)) setError(errorMessage(err));
      }
    },
    [filters, page],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  // While the page is open and visible: refresh every minute, which also asks the server for new mail.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') void load(true);
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [load]);

  const checkNow = async () => {
    setChecking(true);
    try {
      const result = await mailApi.sync();
      toast(result.status === 'skipped' ? 'Mail was checked a moment ago.' : `${result.saved} new ${result.saved === 1 ? 'message' : 'messages'}${result.more ? ', more on the next check' : ''}.`);
      await load(false);
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setChecking(false);
    }
  };

  const set = (patch: Partial<Filters>) => {
    setPage(1);
    setFilters((f) => ({ ...f, ...patch }));
  };
  const box = list?.mailbox;
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;

  return (
    <Page
      title="Mailbox"
      actions={
        <button className="btn btn-primary" disabled={checking || !box?.connected || box.needsReconnect || user?.role === 'AUDITOR'} onClick={() => void checkNow()}>
          {checking ? 'Checking…' : 'Check now'}
        </button>
      }
    >
      <ErrorBanner message={error} onClose={() => setError(null)} />
      {box && !box.connected && (
        <div className="alert alert-warning" role="status">
          <span>Gmail is not connected yet. An administrator can connect it in Settings.</span>
        </div>
      )}
      {box?.needsReconnect && (
        <div className="alert alert-warning" role="status">
          <span>Gmail access has expired. An administrator needs to reconnect it in Settings.</span>
        </div>
      )}
      {box?.connected && (
        <p className="muted small mail-sync-line">
          {box.email} · last synced {box.lastSyncAt ? formatDateTime(box.lastSyncAt) : 'never'}
          {box.more && ' · more mail is still arriving'} · refreshes every minute while this page is open
        </p>
      )}

      <Card>
        <form
          className="mail-filters"
          onSubmit={(e) => {
            e.preventDefault();
            set({ q: draft });
          }}
        >
          <input className="input" type="search" placeholder="Search subject, sender and text" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Search mail" />
          <button className="btn">Search</button>
          <select className="input" value={filters.direction} onChange={(e) => set({ direction: e.target.value as Filters['direction'] })} aria-label="Direction">
            <option value="">Incoming and sent</option>
            <option value="IN">Incoming</option>
            <option value="OUT">Sent by Pulse Save</option>
          </select>
          <select className="input" value={filters.category} onChange={(e) => set({ category: e.target.value as Filters['category'] })} aria-label="Category">
            <option value="">All categories (no spam)</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
          <select className="input" value={filters.status} onChange={(e) => set({ status: e.target.value as Filters['status'] })} aria-label="Status">
            <option value="">Open (not dismissed)</option>
            <option value="NEW">New</option>
            <option value="REVIEWED">Reviewed</option>
            <option value="DISMISSED">Dismissed</option>
            <option value="ALL">Everything</option>
          </select>
          <label className="small">
            From <input className="input input-sm" type="date" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label className="small">
            To <input className="input input-sm" type="date" value={filters.to} onChange={(e) => set({ to: e.target.value })} />
          </label>
          {(
            [
              ['unread', 'Unread'],
              ['unlinked', 'Not linked'],
              ['attachments', 'With attachments'],
              ['unverified', 'Unverified sender'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="mail-check small">
              <input type="checkbox" checked={filters[key]} onChange={(e) => set({ [key]: e.target.checked })} /> {label}
            </label>
          ))}
          {JSON.stringify(filters) !== JSON.stringify(NO_FILTERS) && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setDraft('');
                set(NO_FILTERS);
              }}
            >
              Clear filters
            </button>
          )}
        </form>
      </Card>

      <div className="mailbox">
        <section className="mail-list" aria-label="Messages">
          {list && !list.items.length && <Empty>No messages match.</Empty>}
          {!list && !error && <p className="muted">Loading…</p>}
          <ul>
            {list?.items.map((m) => (
              <li key={m.id}>
                <button type="button" className={`mail-row${m.unread ? ' mail-row-unread' : ''}${selected === m.id ? ' mail-row-active' : ''}`} onClick={() => setSelected(m.id)}>
                  <span className="mail-row-top">
                    <span className="mail-row-from">{m.direction === 'OUT' ? `To ${m.audienceLabel ?? m.to[0]?.email ?? ''}` : senderText(m)}</span>
                    <span className="muted small">{formatDateTime(m.receivedAt)}</span>
                  </span>
                  <span className="mail-row-subject">{m.subject || '(no subject)'}</span>
                  <span className="mail-row-snippet muted small">{m.snippet}</span>
                  <MailBadges message={m} />
                </button>
              </li>
            ))}
          </ul>
          {list && pages > 1 && (
            <div className="mail-pager">
              <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Newer
              </button>
              <span className="muted small">
                Page {page} of {pages} · {list.total} messages
              </span>
              <button className="btn btn-sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
                Older
              </button>
            </div>
          )}
        </section>
        <section className="mail-detail" aria-label="Message">
          {selected ? <ThreadView id={selected} canManage={!!list?.canManage} onChanged={() => void load(false)} /> : <Empty>Select a message to read it.</Empty>}
        </section>
      </div>
    </Page>
  );
}

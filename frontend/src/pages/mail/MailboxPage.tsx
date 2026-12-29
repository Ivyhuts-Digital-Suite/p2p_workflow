import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage, isTransientError } from '../../api/client';
import { mailApi } from '../../api/services';
import { CATEGORY_LABEL, DOCUMENT_LABEL, MailBadges, MessageBody, decodeEntities, senderText } from '../../components/MailViews';
import { toast } from '../../components/overlays';
import { Card, Empty, ErrorBanner, Page } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { mailboxTitle } from '../../config/navigation';
import { CountBadge, useMailCounts } from '../../context/MailCountsContext';
import type { MailCategory, MailDocumentType, MailLinkKind, MailList, MailMessage } from '../../types';
import { formatDate, formatDateTime } from '../../utils/format';

/** The list refreshes (and asks the server to sync) this often while the page is open and visible. */
const POLL_MS = 60_000;
const CATEGORIES = Object.keys(CATEGORY_LABEL) as MailCategory[];

interface Filters {
  q: string;
  /** Received only: '' = everything but Spam, 'ALL' = every category, Spam included, or one category */
  category: '' | 'ALL' | MailCategory;
  status: '' | 'NEW' | 'REVIEWED' | 'DISMISSED' | 'ALL';
  unread: boolean;
  unlinked: boolean;
  needsLinking: boolean;
  /** Newest taken in first (when Pulse Save received it), instead of by the email's own date */
  arrived: boolean;
  attachments: boolean;
  from: string;
  to: string;
}
const NO_FILTERS: Filters = { q: '', category: '', status: '', unread: false, unlinked: false, needsLinking: false, arrived: false, attachments: false, from: '', to: '' };

/** The two Mailbox sections: Received (incoming) and Sent (by Pulse Save) */
type Tab = 'IN' | 'OUT';

function toParams(tab: Tab, f: Filters, page: number, sync: boolean): Record<string, string> {
  const p: Record<string, string> = { page: String(page), direction: tab };
  if (sync) p.sync = '1';
  if (f.q.trim()) p.q = f.q.trim();
  // On Received the default hides only Spam (Gmail's spam folder); "All categories" or one category widens or narrows it.
  // Sent mail is not sorted, so the category control applies to Received only.
  if (tab === 'IN') {
    if (f.category) p.category = f.category;
    else p.work = '1';
  }
  if (f.status) p.status = f.status;
  if (f.unread) p.unread = '1';
  if (f.unlinked) p.linked = 'no';
  if (f.needsLinking) p.linked = 'needs';
  if (f.attachments) p.attachments = '1';
  if (f.arrived) p.order = 'arrived';
  if (f.from) p.from = f.from;
  if (f.to) p.to = f.to;
  return p;
}

/** The actions on the selected message, for Procurement, Finance and the Admin. */
function MessageActions({ message, onChange }: { message: MailMessage; onChange: (m: MailMessage) => void }) {
  const [busy, setBusy] = useState(false);
  const [number, setNumber] = useState('');
  // "Needs linking": open POs and PRs to pick from in one step
  const [targets, setTargets] = useState<{ kind: MailLinkKind; id: string; label: string }[] | null>(null);
  useEffect(() => {
    if (message.needsLinking) mailApi.linkTargets().then(setTargets, () => setTargets([]));
  }, [message.id, message.needsLinking]);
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
      {message.needsLinking && (
        <div className="mail-action-row">
          <span className="mail-chip mail-chip-warn">Needs linking</span>
          <select
            className="input input-sm"
            aria-label="Link to PO/PR"
            value=""
            disabled={busy || !targets?.length}
            onChange={(e) => {
              const t = targets?.find((x) => `${x.kind}:${x.id}` === e.target.value);
              if (t) void run(() => mailApi.link(message.id, t.kind, t.id), `Linked to ${t.label.split(' · ')[0]}.`);
            }}
          >
            <option value="">{targets === null ? 'Loading…' : targets.length ? 'Link to PO/PR…' : 'No open PO or PR'}</option>
            {targets?.map((t) => (
              <option key={`${t.kind}:${t.id}`} value={`${t.kind}:${t.id}`}>
                {t.label}
              </option>
            ))}
          </select>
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
      </div>
      {message.direction === 'IN' && <DocumentControl message={message} busy={busy} run={run} />}
      <div className="mail-action-row">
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

/**
 * Which document the email carries (PO, GRN or final invoice) and the order it belongs to. The sync sets it when it is
 * certain; a person sets or corrects it here, and the sync never changes their choice.
 */
export const DOCUMENTS_CHANGED = 'pulse:documents-changed';

function DocumentControl({ message, busy, run }: { message: MailMessage; busy: boolean; run: (work: () => Promise<MailMessage>, done?: string) => Promise<void> }) {
  const current = message.document?.type ?? '';
  const [type, setType] = useState<string>(current);
  const [number, setNumber] = useState('');
  useEffect(() => setType(message.document?.type ?? ''), [message.id, message.document?.type]);
  const needsNumber = type === 'PO' || type === 'GRN' || type === 'INVOICE';
  return (
    <form
      className="mail-action-row"
      onSubmit={(e) => {
        e.preventDefault();
        const chosen = type === '' ? null : (type as MailDocumentType | 'NONE');
        void run(() => mailApi.setDocument(message.id, chosen, needsNumber ? number.trim() : undefined), chosen === null ? 'Document cleared.' : chosen === 'NONE' ? 'Marked as not a document.' : `Attached as the ${DOCUMENT_LABEL[chosen]}.`).then(() => {
          setNumber('');
          // Journey cards on screen recount their documents at once
          window.dispatchEvent(new Event(DOCUMENTS_CHANGED));
        });
      }}
    >
      <label className="small">
        Document{' '}
        <select className="input input-sm" value={type} disabled={busy} onChange={(e) => setType(e.target.value)}>
          <option value="">{current ? 'Clear' : 'Not set'}</option>
          <option value="PO">Purchase order</option>
          <option value="GRN">GRN</option>
          <option value="INVOICE">Final invoice</option>
          <option value="NONE">Not a document</option>
        </select>
      </label>
      {needsNumber && <input className="input input-sm" placeholder={message.ocr?.referenceIds[0] ?? 'For PO-…, PR-… or RFQ-…'} value={number} onChange={(e) => setNumber(e.target.value)} aria-label="The order it belongs to" />}
      <button className="btn btn-sm" disabled={busy || (needsNumber && !number.trim()) || (type === current && !needsNumber)}>
        Save document
      </button>
      {message.document?.via === 'ocr' && <span className="ocr-badge">Auto-set via OCR</span>}
      {message.ocr && !message.document?.via && (
        <span className="muted small" title={message.ocr.filename}>
          OCR read: {message.ocr.documentType} ({message.ocr.confidence}){message.ocr.documentNumber ? ` · No. ${message.ocr.documentNumber}` : ''}
          {message.ocr.referenceIds.length ? ` · ${message.ocr.referenceIds.join(', ')}` : ''}
          {message.ocr.confidence !== 'high' ? ' · not sure enough to set it: please check' : ''}
        </span>
      )}
    </form>
  );
}

/** The selected message with the rest of its thread above it, oldest first. */
function ThreadView({ id, canManage, onChanged, onRead }: { id: string; canManage: boolean; onChanged: () => void; onRead: () => void }) {
  const [messages, setMessages] = useState<MailMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string>(id);
  // Opening a thread marks it read on the server; the list and the unread badges then catch up.
  const readRef = useRef(onRead);
  readRef.current = onRead;

  useEffect(() => {
    if (messages) readRef.current();
  }, [messages === null]); // eslint-disable-line react-hooks/exhaustive-deps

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
      <h2 className="mail-thread-subject">{decodeEntities(selected.subject) || '(no subject)'}</h2>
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
            <strong>{m.direction === 'OUT' ? 'Pulse Save' : m.from.name ? decodeEntities(m.from.name) : m.from.email}</strong>
            <span className="muted small">{decodeEntities(m.snippet)}</span>
            <span className="muted small">{formatDateTime(m.receivedAt)}</span>
          </button>
        ),
      )}
    </div>
  );
}

export function MailboxPage() {
  const { user } = useAuth();
  const { counts, refresh: refreshCounts, markRead } = useMailCounts();
  const [tab, setTab] = useState<Tab>('IN');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [draft, setDraft] = useState(NO_FILTERS.q);
  const [page, setPage] = useState(1);
  const [list, setList] = useState<MailList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [datesOpen, setDatesOpen] = useState(false);
  const latest = useRef(0);

  const load = useCallback(
    async (sync: boolean) => {
      const ticket = ++latest.current;
      try {
        const result = await mailApi.list(toParams(tab, filters, page, sync));
        if (ticket === latest.current) {
          setList(result);
          setError(null);
        }
      } catch (err) {
        // A passing outage keeps the list on screen; the next refresh tries again.
        if (ticket === latest.current && !isTransientError(err)) setError(errorMessage(err));
      }
    },
    [tab, filters, page],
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
      refreshCounts();
    } catch (err) {
      toast(errorMessage(err), 'info');
    } finally {
      setChecking(false);
    }
  };

  const markAllRead = async () => {
    try {
      await mailApi.markAllRead(tab);
      markRead(tab, 'all');
      await load(false);
    } catch (err) {
      toast(errorMessage(err), 'info');
    }
  };

  const switchTab = (next: Tab) => {
    setPage(1);
    setSelected(null);
    setTab(next);
  };
  const tabUnread = tab === 'IN' ? counts?.received : counts?.sent;

  const set = (patch: Partial<Filters>) => {
    setPage(1);
    setFilters((f) => ({ ...f, ...patch }));
  };
  const box = list?.mailbox;
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
  const received = tab === 'IN';
  const dateText = filters.from || filters.to ? `${filters.from ? formatDate(filters.from) : 'Any'} – ${filters.to ? formatDate(filters.to) : 'Any'}` : 'Date range';
  const toggles = [
    ['unread', 'Unread'],
    ['unlinked', 'Not linked'],
    ['needsLinking', 'Needs linking'],
    ['arrived', 'Received order'],
    ['attachments', 'With attachments'],
  ] as const;

  // The company mailbox (tabs by Gmail's direction) or "My mail" (tabs from this person's own point of view)
  const personal = list ? list.view === 'personal' : !!user && mailboxTitle(user.role) === 'My mail';
  const tabHint = personal
    ? received
      ? 'Emails Pulse Save sent you, and mail about your requisitions and orders.'
      : 'Emails your actions sent to other people.'
    : received
      ? 'Everything that came into the shared Gmail account.'
      : 'Everything Pulse Save sent from it.';

  return (
    <Page
      title={personal ? 'My mail' : 'Company mailbox'}
      subtitle={
        personal
          ? 'Only your own mail: what Pulse Save emailed you, mail on your records, and what your actions emailed to others.'
          : `${box?.email ?? 'The shared Pulse Save Gmail account'}: everything Pulse Save sends and receives`
      }
      actions={
        <button className="btn btn-primary" disabled={checking || !box?.connected || box.needsReconnect || user?.role === 'AUDITOR'} onClick={() => void checkNow()}>
          {checking ? 'Checking…' : 'Check now'}
        </button>
      }
    >
      {box?.connected && (
        <p className="muted small mail-sync-line">
          {box.email} · last synced {box.lastSyncAt ? formatDateTime(box.lastSyncAt) : 'never'}
          {box.more && ' · more mail is still arriving'} · refreshes every minute
        </p>
      )}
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

      <div className="tabs mail-tabs" role="tablist" aria-label="Mailbox sections">
        {(
          [
            ['IN', 'Received', counts?.received],
            ['OUT', 'Sent', counts?.sent],
          ] as const
        ).map(([key, label, count]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={`tab${tab === key ? ' tab-active' : ''}`} onClick={() => switchTab(key)}>
            {label}
            <CountBadge count={count} label={`unread ${label.toLowerCase()}`} />
          </button>
        ))}
        {!!tabUnread && user?.role !== 'AUDITOR' && (
          <button type="button" className="btn btn-sm mail-read-all" onClick={() => void markAllRead()}>
            Mark all as read
          </button>
        )}
      </div>
      <p className="muted small mail-tab-hint">{tabHint}</p>

      <Card>
        <div className="mail-toolbar">
          <form
            className="mail-search-row"
            onSubmit={(e) => {
              e.preventDefault();
              set({ q: draft });
            }}
          >
            <input className="input mail-search" type="search" placeholder={received ? 'Search subject, sender and text' : 'Search subject, recipient and text'} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Search mail" />
            <button className="btn">Search</button>
            {received && (
              <select className="input" value={filters.category} onChange={(e) => set({ category: e.target.value as Filters['category'] })} aria-label="Category">
                <option value="">All but spam</option>
                <option value="ALL">All, spam included</option>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {CATEGORY_LABEL[c]}
                  </option>
                ))}
              </select>
            )}
            <select className="input" value={filters.status} onChange={(e) => set({ status: e.target.value as Filters['status'] })} aria-label="Status">
              <option value="">Active</option>
              <option value="NEW">New</option>
              <option value="REVIEWED">Reviewed</option>
              <option value="DISMISSED">Dismissed</option>
              <option value="ALL">Everything</option>
            </select>
          </form>

          <div className="mail-filter-row">
            <div className="mail-toggles" role="group" aria-label="Filters">
              {toggles.map(([key, label]) => (
                <label key={key} className={`mail-toggle${filters[key] ? ' mail-toggle-on' : ''}`}>
                  <input type="checkbox" checked={filters[key]} onChange={(e) => set({ [key]: e.target.checked })} />
                  {label}
                </label>
              ))}
            </div>
            <div className="mail-filter-end">
              {JSON.stringify(filters) !== JSON.stringify(NO_FILTERS) && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setDraft('');
                    setDatesOpen(false);
                    set(NO_FILTERS);
                  }}
                >
                  Clear filters
                </button>
              )}
              <button type="button" className={`mail-toggle mail-date-toggle${filters.from || filters.to ? ' mail-toggle-on' : ''}`} aria-expanded={datesOpen} onClick={() => setDatesOpen((o) => !o)}>
                📅 {dateText}
              </button>
            </div>
          </div>

          {datesOpen && (
            <div className="mail-date-row">
              <label className="small">
                From <input className="input input-sm" type="date" value={filters.from} max={filters.to || undefined} onChange={(e) => set({ from: e.target.value })} />
              </label>
              <label className="small">
                To <input className="input input-sm" type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => set({ to: e.target.value })} />
              </label>
              {(filters.from || filters.to) && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => set({ from: '', to: '' })}>
                  Any date
                </button>
              )}
            </div>
          )}
        </div>
      </Card>

      <div className="mailbox">
        <section className="mail-list" aria-label="Messages">
          {list && !list.items.length && <Empty>{tab === 'IN' ? 'No received messages match.' : 'No sent messages match.'}</Empty>}
          {!list && !error && <p className="muted">Loading…</p>}
          <ul>
            {list?.items.map((m) => (
              <li key={m.id}>
                <button type="button" className={`mail-row${m.unread ? ' mail-row-unread' : ''}${selected === m.id ? ' mail-row-active' : ''}`} onClick={() => setSelected(m.id)}>
                  <span className="mail-row-top">
                    <span className="mail-row-from">{m.direction === 'OUT' ? `To ${m.audienceLabel ?? m.to[0]?.email ?? ''}` : senderText(m)}</span>
                    <span className="muted small">{formatDateTime(m.receivedAt)}</span>
                  </span>
                  <span className="mail-row-subject">{decodeEntities(m.subject) || '(no subject)'}</span>
                  <span className="mail-row-snippet muted small">{decodeEntities(m.snippet)}</span>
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
          {selected ? (
            <ThreadView
              id={selected}
              canManage={!!list?.canManage}
              onChanged={() => void load(false)}
              onRead={() => {
                // The badge drops at once for the row just read; the server's count then settles the rest of its thread.
                if (list?.items.find((m) => m.id === selected)?.unread) markRead(tab, 1);
                else refreshCounts();
                void load(false);
              }}
            />
          ) : (
            <Empty>Select a message to read it.</Empty>
          )}
        </section>
      </div>
    </Page>
  );
}

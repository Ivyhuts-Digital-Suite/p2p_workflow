import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { mailApi } from '../api/services';
import type { MailUnread } from '../types';

/** How often the badges refresh while the app is open and visible. Each refresh also asks for new mail; the server throttles that. */
const POLL_MS = 60_000;

interface MailCounts {
  counts: MailUnread | null;
  /** Re-reads the counts now, e.g. after a message is opened or a tab is marked read */
  refresh: () => void;
  /**
   * Lowers a tab's count straight away (by `by`, or to 0 for "all"), then re-reads it from the server, whose count
   * always has the last word. A read badge disappears at once instead of after the round trip.
   */
  markRead: (tab: 'IN' | 'OUT', by: number | 'all') => void;
}

const MailCountsContext = createContext<MailCounts>({ counts: null, refresh: () => {}, markRead: () => {} });

/** Unread mail counts for the sidebar badge and the Mailbox tabs, shared so the app polls once. */
export function MailCountsProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [counts, setCounts] = useState<MailUnread | null>(null);
  const latest = useRef(0);

  const load = useCallback(
    (sync: boolean) => {
      if (!enabled) return;
      const ticket = ++latest.current;
      mailApi.unread(sync).then(
        (result) => {
          if (ticket === latest.current) setCounts(result);
        },
        // A passing failure keeps the last counts; the next refresh tries again.
        () => {},
      );
    },
    [enabled],
  );

  useEffect(() => {
    if (!enabled) {
      setCounts(null);
      return;
    }
    load(true);
    const tick = () => {
      if (document.visibilityState === 'visible') load(true);
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [enabled, load]);

  const refresh = useCallback(() => load(false), [load]);
  const markRead = useCallback(
    (tab: 'IN' | 'OUT', by: number | 'all') => {
      // Any answer still on its way was asked for before this read, so it is set aside.
      latest.current++;
      setCounts((c) => {
        if (!c) return c;
        const key = tab === 'IN' ? 'received' : 'sent';
        const next = { ...c, [key]: by === 'all' ? 0 : Math.max(0, c[key] - by) };
        return { ...next, total: next.received + next.sent };
      });
      load(false);
    },
    [load],
  );
  return <MailCountsContext.Provider value={{ counts, refresh, markRead }}>{children}</MailCountsContext.Provider>;
}

export const useMailCounts = () => useContext(MailCountsContext);

/** A small count pill; nothing when the count is zero */
export function CountBadge({ count, label }: { count: number | undefined; label: string }) {
  if (!count) return null;
  return (
    <span className="count-badge" aria-label={`${count} ${label}`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

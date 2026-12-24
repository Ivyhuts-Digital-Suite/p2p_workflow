import { NavLink, Outlet } from 'react-router-dom';
import { ROLE_LABELS, mailboxTitle, navItemsFor } from '../config/navigation';
import { useAuth } from '../context/AuthContext';
import { CountBadge, MailCountsProvider, useMailCounts } from '../context/MailCountsContext';

/** The Mailbox link: highlighted, with the unread total (Received + Sent) */
function MailboxLink({ label }: { label: string }) {
  const { counts } = useMailCounts();
  return (
    <NavLink to="/mailbox" className="nav-mailbox">
      <span>✉ {label}</span>
      <CountBadge count={counts?.total} label="unread emails" />
    </NavLink>
  );
}

export function Layout() {
  const { user, logout } = useAuth();
  if (!user) return null;

  const items = navItemsFor(user.role);
  const hasMailbox = items.some((item) => item.path === '/mailbox');

  return (
    <MailCountsProvider enabled={hasMailbox}>
      <div className="shell">
        {/* Three parts: the brand and Mailbox stay at the top, the links scroll, the user block stays at the bottom */}
        <aside className="sidebar">
          <div className="sidebar-top">
            <div className="brand">Pulse Save</div>
            {hasMailbox && (
              <nav className="sidebar-mailbox" aria-label="Mailbox">
                <MailboxLink label={mailboxTitle(user.role)} />
              </nav>
            )}
          </div>
          <nav className="sidebar-nav" aria-label="Main">
            {items
              .filter((item) => item.path !== '/mailbox')
              .map((item) => (
                <NavLink key={item.path} to={item.path} end={item.path === '/'}>
                  {item.label}
                </NavLink>
              ))}
          </nav>
          <div className="sidebar-footer">
            <div className="user-name">{user.name}</div>
            <div className="user-role">
              {ROLE_LABELS[user.role]}
              {user.department?.code ? ` · ${user.department.code}` : ''}
              {user.vendor?.companyName ? ` · ${user.vendor.companyName}` : ''}
            </div>
            <button className="btn btn-ghost" onClick={logout}>
              Sign out
            </button>
          </div>
        </aside>
        <main className="content">
          {user.role === 'AUDITOR' && (
            <div className="readonly-banner">Read-only oversight: auditors can view every module but cannot change, approve or pay anything.</div>
          )}
          <Outlet />
        </main>
      </div>
    </MailCountsProvider>
  );
}

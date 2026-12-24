import { InputHTMLAttributes, ReactNode, useState } from 'react';

const STATUS_TONE: Record<string, string> = {
  APPROVED: 'green',
  ACCEPTED: 'green',
  MATCHED: 'green',
  AWARDED: 'green',
  RELEASED: 'green',
  PAID: 'green',
  RECEIVED: 'green',
  VERIFIED: 'green',
  RATIFIED: 'green',
  LIVE: 'blue',
  PUBLISHED: 'blue',
  SUBMITTED: 'blue',
  ISSUED: 'blue',
  ACKNOWLEDGED: 'blue',
  BOOKED: 'blue',
  TAX_VERIFIED: 'blue',
  SOURCING: 'blue',
  PO_CREATED: 'blue',
  PROCESSING: 'blue',
  DISPATCHED: 'blue',
  RAISED: 'blue',
  PENDING: 'amber',
  PENDING_APPROVAL: 'amber',
  PENDING_RELEASE: 'amber',
  PARTIALLY_RECEIVED: 'amber',
  PARTIALLY_ACCEPTED: 'amber',
  AWAITING_CLOSE: 'amber',
  PARTIALLY_RELEASED: 'amber',
  CLOSED: 'grey',
  SHORT_CLOSED: 'grey',
  DRAFT: 'grey',
  WITHDRAWN: 'grey',
  REJECTED: 'red',
  CANCELLED: 'red',
  EXCEPTION: 'red',
  FAILED: 'red',
  BLACKLISTED: 'red',
  SUSPENDED: 'red',
};

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge badge-${STATUS_TONE[status] ?? 'grey'}`}>{status.replace(/_/g, ' ')}</span>;
}

export function Page({ title, subtitle, actions, children }: { title: string; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>{title}</h1>
          {subtitle && <p className="muted small page-subtitle">{subtitle}</p>}
        </div>
        <div className="page-actions">{actions}</div>
      </header>
      {children}
    </div>
  );
}

export function ErrorBanner({ message, onClose }: { message?: string | null; onClose?: () => void }) {
  if (!message) return null;
  return (
    <div className="alert alert-error" role="alert">
      <span>{message}</span>
      {onClose && (
        <button className="link" onClick={onClose} aria-label="Dismiss">
          ×
        </button>
      )}
    </div>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="card">
      {title && <h2>{title}</h2>}
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted empty">{children}</p>;
}

/** Small stroke icons for the summary cards; they take the card's accent colour. */
const STAT_ICONS: Record<string, ReactNode> = {
  orders: (
    <>
      <path d="M9 4h6v3H9z" />
      <path d="M7 5H5v15h14V5h-2" />
      <path d="M8 12h8M8 16h5" />
    </>
  ),
  archive: (
    <>
      <path d="M3 5h18v4H3z" />
      <path d="M5 9v10h14V9" />
      <path d="M10 13h4" />
    </>
  ),
  approval: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12.5l2.5 2.5L16 9.5" />
    </>
  ),
  live: <path d="M3 12h4l2-5 4 10 2-5h6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  award: (
    <>
      <path d="M8 4h8v5a4 4 0 0 1-8 0z" />
      <path d="M8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4" />
      <path d="M12 13v4M9 20h6" />
    </>
  ),
  bids: <path d="M5 20V10M12 20V4M19 20v-7" />,
};

/**
 * A summary card: the figure, its label, an optional muted hint worked out from the same figures,
 * an optional icon, and a gold accent when the figure needs the user's attention.
 */
export function Stat({
  label,
  value,
  hint,
  icon,
  attention,
  onClick,
  pressed,
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  icon?: keyof typeof STAT_ICONS;
  attention?: boolean;
  /** Makes the card a toggle button, e.g. a filter; `pressed` marks the selected one. */
  onClick?: () => void;
  pressed?: boolean;
}) {
  const className = `stat${attention ? ' stat-attention' : ''}${onClick ? ' stat-button' : ''}${pressed ? ' stat-pressed' : ''}`;
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag className={className} {...(onClick ? { type: 'button' as const, onClick, 'aria-pressed': !!pressed } : {})}>
      <div className="stat-body">
        <div className="stat-value">{value}</div>
        <div className="stat-label">{label}</div>
        {hint && <div className="stat-hint">{hint}</div>}
      </div>
      {icon && STAT_ICONS[icon] && (
        <span className="stat-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {STAT_ICONS[icon]}
          </svg>
        </span>
      )}
    </Tag>
  );
}


/** A password field with an eye button to show or hide what was typed. Takes the props of an input, except its type. */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [shown, setShown] = useState(false);
  return (
    <span className="password-field">
      <input {...props} type={shown ? 'text' : 'password'} />
      <button type="button" className="password-toggle" onClick={() => setShown((s) => !s)} aria-label={shown ? 'Hide password' : 'Show password'} aria-pressed={shown} title={shown ? 'Hide password' : 'Show password'}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
          {shown && <path d="M3 3l18 18" />}
        </svg>
      </button>
    </span>
  );
}

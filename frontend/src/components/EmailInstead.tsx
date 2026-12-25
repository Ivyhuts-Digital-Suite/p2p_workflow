import { useEffect, useState } from 'react';
import { poApi } from '../api/services';
import { toast } from './overlays';

type Kind = 'po' | 'grn' | 'invoice';
const WHAT: Record<Kind, string> = { po: 'the PO', grn: 'the GRN', invoice: 'your final invoice' };

function CopyField({ label, value }: { label: string; value: string }) {
  const copy = () =>
    navigator.clipboard?.writeText(value).then(
      () => toast(`${label} copied`),
      () => toast('Could not copy: select the text instead', 'info'),
    );
  return (
    <span className="email-hint-field">
      <span className="muted">{label}:</span> <span className="mono">{value}</span>
      <button type="button" className="link-btn" onClick={() => void copy()} aria-label={`Copy ${label}`}>
        Copy
      </button>
    </span>
  );
}

/**
 * "Email instead?": the exact To, CC and Subject that let Pulse Save file a PO, GRN or invoice sent by email. Shown
 * only when the mailbox is connected and the role may send that document; otherwise nothing is shown.
 */
export function EmailInstead({ poId, kind }: { poId?: string; kind: Kind }) {
  const [guide, setGuide] = useState<{ to: string[]; cc: string | null; subject: string; filed?: boolean } | null>(null);
  useEffect(() => {
    setGuide(null);
    if (!poId) return;
    let live = true;
    poApi.emailGuide(poId, kind).then((g) => live && setGuide(g), () => undefined);
    return () => {
      live = false;
    };
  }, [poId, kind]);
  // Hidden once that document is already filed from a verified email
  if (!guide?.cc || !guide.to.length || guide.filed) return null;
  return (
    <div className="email-hint" role="note">
      <strong>Email instead?</strong> Send {WHAT[kind]} with the file attached:
      <CopyField label="To" value={guide.to.join(', ')} />
      <CopyField label="CC" value={guide.cc} />
      <CopyField label="Subject" value={guide.subject} />
      {kind === 'invoice' && <span className="muted small">Replying to the PO email with the invoice attached also works.</span>}
    </div>
  );
}

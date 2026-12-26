import { useEffect, useState } from 'react';
import { poApi } from '../../api/services';
import { Modal } from '../../components/overlays';
import { ErrorBanner } from '../../components/ui';
import type { PurchaseOrder } from '../../types';

type Approvers = Awaited<ReturnType<typeof poApi.approvers>>;

/** <Name> (<email>) · <Department>, without the department when there is none */
const who = (a: { name: string; email: string; department?: string | null }) => `${a.name} (${a.email})${a.department ? ` · ${a.department}` : ''}`;

/** Lets a PO's creator (or Admin) send its waiting approval to another eligible person. Never the creator. */
export function ReassignApprover({ po, onClose, onDone }: { po: PurchaseOrder; onClose: () => void; onDone: (name: string) => Promise<void> }) {
  const [list, setList] = useState<Approvers | null>(null);
  const [chosen, setChosen] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    poApi.approvers(po._id).then(setList, (e: { response?: { data?: { message?: string } } }) => setError(e.response?.data?.message ?? 'Could not load approvers'));
  }, [po._id]);

  const options = list?.approvers.filter((a) => a._id !== list.current) ?? [];
  const save = async () => {
    const pick = options.find((a) => a._id === chosen);
    if (!pick) return;
    setBusy(true);
    setError('');
    try {
      await poApi.reassignApprover(po._id, pick._id);
      await onDone(pick.name);
    } catch (e) {
      setError((e as { response?: { data?: { message?: string } } }).response?.data?.message ?? 'Could not reassign the approver');
      setBusy(false);
    }
  };

  return (
    <Modal title={`Reassign approver · ${po.poNumber}`} onClose={onClose}>
      <div className="form">
      {list && (
        <p className="muted small">
          Level {list.level} ({list.role}) is with {list.currentApprover ? who(list.currentApprover) : `any ${list.role} user`}. The PO creator can never approve it.
        </p>
      )}
      {list && !options.length && <p className="small">No other eligible approver is available for this level.</p>}
      {options.length > 0 && (
        <label>
          New approver
          <select value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="">Select…</option>
            {options.map((a) => (
              <option key={a._id} value={a._id}>
                {who(a)}
              </option>
            ))}
          </select>
        </label>
      )}
      <ErrorBanner message={error} />
      <div className="form-footer">
        <div className="spacer" />
        <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Close</button>
        <button className="btn btn-primary" onClick={() => void save()} disabled={busy || !chosen}>
          {busy ? 'Reassigning…' : 'Reassign'}
        </button>
      </div>
      </div>
    </Modal>
  );
}
